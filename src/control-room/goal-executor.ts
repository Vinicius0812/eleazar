import { z } from "zod";

import { conflict, NotStartedError, statusError } from "../core/errors.js";
import { goalNightClosedIssue, goalNightCutReason, goalNightInterruptAt, goalNightOf, goalNightStepIssue } from "../core/goal-night.js";
import type { GoalPlanStore } from "../core/goal-plan-types.js";
import { nextGoalStep, remainingStepLimits } from "../core/goal-run.js";
import type {
  GoalRun, GoalRunCheck, GoalRunEnd, GoalRunStore, GoalStepAnswer, GoalStepDispatcher, GoalStepTurn, GoalVerifier
} from "../core/goal-run-types.js";
import type { Goal, GoalStore } from "../core/goal-types.js";
import { goalFields, invalid } from "../core/goal.js";

const startSchema = z.strictObject({
  /** Created once per click. The same id never starts twice, not even after a restart. */
  requestId: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i),
  expectedRevision: goalFields.version,
  planVersion: goalFields.version,
  definitionVersion: goalFields.version,
  /** The instructions of the steps go to the providers. */
  confirmExternal: z.literal(true)
});

export interface GoalExecutorOptions {
  goals: Pick<GoalStore, "getGoal"> & Pick<GoalPlanStore, "getGoalPlan" | "goalPlanApproval">;
  runs: GoalRunStore;
  /** From `LocalGoalPlanService.assertRunnable`: registrations, policies and limits as they are now. */
  check: GoalRunCheck;
  dispatcher: GoalStepDispatcher;
  verifier: GoalVerifier;
  /** Only for defects that prevented the end from being recorded. The run stays open until `recoverInterrupted`. */
  onError?: (error: unknown) => void;
  /** How often the clock is compared with the cutoff of the night profile. */
  tickMs?: number;
  now?: () => Date;
}
interface Active { stop: AbortController; work: Promise<void> }

/**
 * Runs an approved plan, only when the operator asks, one step at a time. Any failure, doubt or interruption
 * pauses the goal; going on takes another explicit start. A step or a goal only ends through the observations of the verifier.
 */
export class GoalExecutor {
  readonly #active = new Map<string, Active>();
  #closed = false;
  constructor(private readonly options: GoalExecutorOptions) {}

  /** Returns as soon as the start is recorded. Also resumes a paused goal. Repeating a request returns its run and sends nothing. */
  start(goalId: string, input: unknown): GoalRun {
    if (this.#closed) throw conflict("O Eleazar está encerrando. Nada foi enviado.");
    const parsed = startSchema.safeParse(input);
    if (!parsed.success) throw invalid("Pedido de início inválido", parsed.error.issues);
    const { requestId, expectedRevision, planVersion, definitionVersion } = parsed.data;
    const id = requestId.toLowerCase();
    const { runs, check } = this.options;
    if (this.#active.size && !runs.getGoalRun(id)) throw conflict("Já existe uma meta em execução. Aguarde ou pause antes de iniciar.");
    const { run, created } = runs.startGoalRun({ id, goalId, expectedRevision, planVersion, definitionVersion, now: this.#now() }, check);
    if (!created) return run;
    const stop = new AbortController();
    // Starts after this method returned, so the caller always has the run before anything is sent.
    const unwatch = this.#watch(run, stop);
    const work = Promise.resolve().then(() => this.#run(run, stop.signal))
      .catch((error: unknown) => { this.options.onError?.(error); })
      .finally(() => { unwatch(); this.#active.delete(goalId); });
    this.#active.set(goalId, { stop, work });
    return run;
  }

  hasActive(goalId?: string): boolean { return goalId === undefined ? this.#active.size > 0 : this.#active.has(goalId); }

  /** Interrupts the turn in progress. Also call it after a cancellation. False when nothing was running. The first `reason` stays. */
  pause(goalId: string, reason?: string): boolean {
    const active = this.#active.get(goalId);
    active?.stop.abort(reason === undefined ? undefined : conflict(reason));
    return active !== undefined;
  }

  /** Resolves when nothing of the goal is running anymore. */
  async settled(goalId: string): Promise<void> { await this.#active.get(goalId)?.work; }

  async closeAll(): Promise<void> {
    this.#closed = true;
    const active = [...this.#active.values()];
    for (const { stop } of active) stop.abort();
    await Promise.all(active.map(({ work }) => work));
  }

  /** Once at startup, before accepting requests. Nothing is sent or resumed. */
  recoverInterrupted(): number { return this.options.runs.recoverGoalRuns(this.#now()); }

  async #run(run: GoalRun, signal: AbortSignal): Promise<void> {
    const { runs } = this.options;
    let end: GoalRunEnd;
    try { end = await this.#steps(run, signal); }
    catch (error) { end = signal.aborted ? stopped(signal) : paused(reasonOf(error)); }
    try { runs.endGoalRun(run.id, end, this.#now()); }
    catch (error) {
      // The rules refused the completion: a criterion is missing, or the goal changed meanwhile.
      if (end.to !== "completed") throw error;
      runs.endGoalRun(run.id, paused(reasonOf(error)), this.#now());
    }
  }

  /** Interrupts the run at the cutoff of the night, by the clock and not by a single timer: the computer may sleep. */
  #watch(run: GoalRun, stop: AbortController): () => void {
    const goal = this.options.goals.getGoal(run.goalId);
    const night = goal && goalNightOf(goal.definition, run);
    if (!night) return () => undefined;
    const timer = setInterval(() => {
      if (this.#now().getTime() >= goalNightInterruptAt(night.window)) stop.abort(conflict(goalNightCutReason(night)));
    }, this.options.tickMs ?? 1_000);
    timer.unref();
    return () => { clearInterval(timer); };
  }

  async #steps(run: GoalRun, signal: AbortSignal): Promise<GoalRunEnd> {
    const { goals, runs, check, dispatcher, verifier } = this.options;
    const { goalId, planVersion } = run;
    while (!signal.aborted) {
      const goal = this.#goal(goalId);
      const steps = goals.getGoalPlan(goalId, planVersion)?.plan.steps ?? [];
      const attempts = runs.listGoalStepAttempts(goalId, planVersion);
      const night = goalNightOf(goal.definition, run);
      const closed = night && goalNightClosedIssue(night, this.#now());
      if (closed) return paused(closed);

      // Already answered: only the verification is missing, also after an interruption.
      const answered = attempts.find(({ state }) => state === "verifying");
      if (answered) {
        const step = steps.find(({ id }) => id === answered.stepId)!;
        const checks = await verifier.verifyStep({ run, goal, step, attempt: answered, signal });
        if (signal.aborted) break;
        const { state } = runs.verifyGoalStep(answered.id, checks, this.#now());
        if (state === "completed") continue;
        return paused(state === "failed" ? `A etapa ${step.id} não atendeu aos critérios.` : `A etapa ${step.id} foi respondida e aguarda verificação.`);
      }

      const step = nextGoalStep(steps);
      if (!step) {
        const checks = await verifier.verifyGoal({ run, goal, signal });
        if (signal.aborted) break;
        return { to: "completed", checks };
      }
      const early = night && goalNightStepIssue(night, step.id, attempts, this.#now());
      if (early) return paused(early);
      const scope = { run, goal, step, signal };
      const { provider, model } = await dispatcher.prepare(scope);
      if (signal.aborted) break;
      const now = this.#now();
      // Choosing the agent takes time too.
      const late = night && goalNightStepIssue(night, step.id, attempts, now);
      if (late) return paused(late);
      // The revision read before choosing the agent: any change meanwhile refuses the attempt.
      const attempt = runs.beginGoalStep({ runId: run.id, stepId: step.id, provider, model, expectedRevision: goal.revision, now }, check);
      const timeoutMs = Math.max(1, Math.floor(Math.min(remainingStepLimits(step, attempts).maxDurationMinutes * 60_000,
        Date.parse(goal.definition.limits.deadline) - now.getTime(), night ? goalNightInterruptAt(night.window) - now.getTime() : Infinity)));
      const { state, failure } = runs.answerGoalStep(attempt.id, await this.#send({ ...scope, attempt, timeoutMs, assertCurrent: () => { this.#assertCurrent(run); } }), this.#now());
      if (state !== "verifying" && !signal.aborted) {
        return paused(`${state === "not_sent" ? `A etapa ${step.id} não foi enviada.` : `A etapa ${step.id} falhou.`} ${failure ?? ""}`);
      }
    }
    return stopped(signal);
  }

  async #send(turn: GoalStepTurn): Promise<GoalStepAnswer> {
    const { signal } = turn;
    try {
      const result = await this.options.dispatcher.send(turn);
      if (!result.sent) return result;
      const { ok, ...rest } = result;
      return { ...rest, outcome: ok ? "answered" : signal.aborted ? "interrupted" : "failed" };
    } catch (error) {
      if (error instanceof NotStartedError) return { sent: false, failure: "O agente recusou o início." };
      // Any other error proves nothing about the prompt.
      return { sent: true, outcome: signal.aborted ? "interrupted" : "failed", tokens: null, durationMs: null, model: null, executionId: null, failure: reasonOf(error) };
    }
  }

  /** The dispatcher works between the reservation and the prompt, and the operator may cancel meanwhile. */
  #assertCurrent(run: GoalRun): void {
    const { goalId, planVersion, definitionVersion } = run;
    const night = goalNightOf(this.#goal(goalId).definition, run);
    const closed = night && goalNightClosedIssue(night, this.#now());
    if (closed) throw conflict(closed);
    const approval = this.options.goals.goalPlanApproval(goalId);
    if (approval?.planVersion !== planVersion || approval.definitionVersion !== definitionVersion) throw conflict("A aprovação do plano não vale mais.");
  }

  #goal(goalId: string): Goal {
    const goal = this.options.goals.getGoal(goalId);
    if (!goal) throw statusError("Meta não encontrada.", 404);
    if (goal.status !== "running") throw conflict("A meta saiu da execução.");
    return goal;
  }
  #now(): Date { return this.options.now?.() ?? new Date(); }
}

const paused = (reason: string): GoalRunEnd => ({ to: "paused", reason });
/** The default reason of a signal is not a refusal with a status, so only a text of the host is shown. */
const stopped = ({ reason }: AbortSignal): GoalRunEnd =>
  paused(reason instanceof Error && "statusCode" in reason ? reason.message : "Execução interrompida. Nada será reenviado sem um novo início.");

/** Only refusals with a status were written for the operator. Anything else may have paths or account details. */
export function reasonOf(error: unknown): string {
  return error instanceof Error && "statusCode" in error ? error.message : "A execução parou por uma falha inesperada.";
}
