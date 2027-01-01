import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import { hasSecret } from "../core/coordination-review.js";
import { conflict, statusError } from "../core/errors.js";
import { goalNightOf, goalNightSettings, goalNightView, goalUnattendedAvailable, type GoalNightView } from "../core/goal-night.js";
import type { GoalPlanStore } from "../core/goal-plan-types.js";
import { nextGoalAction } from "../core/goal-run.js";
import type { GoalAnswerView, GoalCheckpoint, GoalNextAction, GoalRun, GoalRunStore, GoalRunView, GoalStepAttempt } from "../core/goal-run-types.js";
import { isTerminalGoalStatus } from "../core/goal-state.js";
import type { Goal } from "../core/goal-types.js";
import { goalFields, invalid } from "../core/goal.js";
import type { GoalExecutor } from "./goal-executor.js";
import type { GoalStepMemories } from "./goal-memories.js";
import type { LocalGoalPlanService } from "./goal-plans.js";
import type { GoalCriterionInspection, LocalGoalVerifier } from "./goal-verifier.js";
import type { GoalWorktrees } from "./goal-worktrees.js";
import type { LocalGoalService } from "./goals.js";

const { id, key, line, version } = goalFields;
const reason = line(500).refine((value) => !hasSecret(value)).nullable().default(null);
/** The rest goes to the executor, which refuses any other field. */
const resumeSchema = z.looseObject({ confirmResume: z.literal(true), retryAttemptId: id.nullable().default(null),
  /** Digests of the changes the operator saw in the worktrees. */
  acceptChanges: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(20).default([]) });
const cancelSchema = z.strictObject({ reason });
const reviewSchema = z.strictObject({
  requestId: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i), expectedRevision: version,
  attemptId: id.nullable(), source: z.enum(["goal", "step"]), criterionId: key, accepted: z.boolean(), reason
});

function read<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw invalid("Pedido inválido", result.error.issues);
  return result.data;
}

/** A night goal is not released to run alone: whoever starts it confirms that they will follow it. */
function attended({ definition }: Goal, input: unknown): unknown {
  if (goalUnattendedAvailable || !goalNightSettings(definition) || typeof input !== "object" || input === null) return input;
  const { confirmAttended, ...request } = input as Record<string, unknown>;
  if (confirmAttended !== true) throw conflict("A Madrugada sem acompanhamento está desligada até uma aprovação humana. Para iniciar agora, confirme em confirmAttended que você vai acompanhar.");
  return request;
}

export interface LocalGoalControlsOptions {
  goals: Pick<LocalGoalService, "get" | "cancel">;
  plans: Pick<LocalGoalPlanService, "move">;
  store: Pick<GoalPlanStore, "getGoalPlan" | "goalPlanApproval">;
  runs: GoalRunStore;
  executor: GoalExecutor;
  verifier: Pick<LocalGoalVerifier, "inspect">;
  /** The dispatcher, which keeps the latest answers in memory. */
  answers: { answer(attemptId: string): GoalAnswerView };
  /** Memories chosen in each start. Without it, a request that brings any is refused. */
  memories?: Pick<GoalStepMemories, "check" | "use">;
  worktrees?: Pick<GoalWorktrees, "view" | "changes" | "accept"> | undefined;
  now?: () => Date;
}
interface Progress { planVersion: number; next: GoalNextAction; found: GoalCriterionInspection[]; attemptId: string | null; stepId: string | null }

/**
 * What the operator can do with a goal in execution. Every method answers an explicit request: nothing here runs on a
 * timer, and recording a decision does not resume the goal.
 */
export class LocalGoalControls {
  constructor(private readonly options: LocalGoalControlsOptions) {}

  view(goalId: string): GoalRunView {
    const { goals, runs, executor, store } = this.options;
    const goal = goals.get(goalId);
    const progress = this.#progress(goal);
    const current = store.getGoalPlan(goalId)?.plan.version;
    const run = runs.listGoalRuns(goalId).at(-1) ?? null;
    return {
      goal, run, active: executor.hasActive(goalId), next: progress?.next ?? null,
      attempts: current === undefined ? [] : runs.listGoalStepAttempts(goalId, current),
      decisions: (goal.status === "paused" && progress?.found || []).filter(({ check }) => check === null).map(({ source, criterion, hostIssue }) => ({
        attemptId: progress!.attemptId, stepId: progress!.stepId, source, criterionId: criterion.id, description: criterion.description, kind: criterion.kind, hostIssue
      })),
      reviews: runs.listGoalReviews(goalId), worktrees: this.options.worktrees?.view(goalId) ?? [],
      checkpoint: runs.latestGoalCheckpoint(goalId), changes: this.options.worktrees?.changes(goalId) ?? [],
      approvals: runs.listGoalApprovals(goalId).filter(({ outcome }) => outcome === null), night: run && this.#night(goal, run)
    };
  }

  /** Oldest first. `next` is the `after` of the following page. */
  checkpoints(goalId: string, after: number, limit: number): { items: GoalCheckpoint[]; next: number | null } {
    this.options.goals.get(goalId);
    const items = this.options.runs.listGoalCheckpoints(goalId, after, limit);
    const last = items.at(-1);
    return { items, next: last && this.options.runs.listGoalCheckpoints(goalId, last.sequence, 1).length ? last.sequence : null };
  }

  #night({ id: goalId, definition, definitionVersion }: Goal, run: GoalRun): GoalNightView | null {
    const { runs, store } = this.options;
    const night = run.definitionVersion === definitionVersion ? goalNightOf(definition, run) : null;
    return night && goalNightView(night, run, { steps: store.getGoalPlan(goalId, run.planVersion)?.plan.steps ?? [],
      attempts: runs.listGoalStepAttempts(goalId, run.planVersion), approvals: runs.listGoalApprovals(goalId), now: this.options.now?.() ?? new Date() });
  }

  /** The first start of an approved plan. */
  start(goalId: string, input: unknown): GoalRun {
    const goal = this.options.goals.get(goalId);
    if (!this.#repeated(input) && goal.status !== "ready") throw conflict("Só uma meta aprovada pode ser iniciada. Uma meta pausada é retomada com confirmação.");
    return this.#launch(goal, input);
  }

  /** Continues a paused goal. Sending a step again also needs the id of the attempt the operator saw. */
  resume(goalId: string, input: unknown): GoalRun {
    const { confirmResume: _confirmed, retryAttemptId, acceptChanges, ...request } = read(resumeSchema, input);
    const { goals, worktrees } = this.options;
    const goal = goals.get(goalId);
    // The executor compares the revision again, so nothing below can be about another moment.
    const repeated = this.#repeated(request);
    const changes = repeated ? [] : worktrees?.changes(goalId) ?? [];
    if (!repeated) {
      if (goal.status !== "paused" && goal.status !== "blocked") throw conflict("Só uma meta pausada pode ser retomada.");
      const progress = this.#progress(goal);
      if (!progress) throw conflict("Esta versão do plano não está aprovada. Peça um novo plano.");
      const { next, found } = progress;
      if (next.action === "replan") throw conflict(next.reason);
      if (retryAttemptId !== (next.action === "retry" ? next.attemptId : null)) {
        throw conflict(next.action === "retry" ? `Repetir a etapa ${next.stepId} envia o conteúdo dela de novo. Confirme a tentativa anterior.` : "Não há tentativa para repetir. Recarregue antes de continuar.");
      }
      if (found.some(({ check }) => check === null)) throw conflict("Há critérios aguardando a sua decisão.");
      if (!isDeepStrictEqual([...new Set(changes.map(({ digest }) => digest))].sort(), [...new Set(acceptChanges)].sort())) {
        throw conflict(changes.length ? "A worktree mudou fora do Eleazar. Confira os arquivos e envie em acceptChanges o resumo de cada mudança."
          : "Não há mudança externa para aceitar. Recarregue antes de continuar.");
      }
    }
    const run = this.#launch(goal, request);
    // The executor only begins to work after this method returned. If this fails, its first check pauses the goal again.
    if (changes.length) worktrees!.accept(goalId, run.id, changes);
    return run;
  }

  /** Interrupts the ACP turn. The goal becomes paused when the turn ends, with its consumption recorded. */
  pause(goalId: string): GoalRunView {
    this.options.goals.get(goalId);
    if (!this.options.executor.pause(goalId)) this.#closeOrphan();
    return this.view(goalId);
  }

  /** Records the cancellation and then interrupts the ACP turn. It needs no revision: the host changes it while running. */
  cancel(goalId: string, input: unknown): GoalRunView {
    const request = read(cancelSchema, input);
    const { goals, executor } = this.options;
    const goal = goals.get(goalId);
    if (isTerminalGoalStatus(goal.status) && goal.status !== "cancelled") throw conflict("A meta já foi encerrada.");
    if (goal.status !== "cancelled") goals.cancel(goalId, goal.revision, request.reason);
    if (!executor.pause(goalId)) this.#closeOrphan();
    return this.view(goalId);
  }

  /** Drops the approval and returns the goal to planning. Writing or generating the new plan is another request. */
  replan(goalId: string, input: unknown): Goal {
    if (this.options.executor.hasActive(goalId)) throw conflict("Pause a meta e aguarde o turno terminar antes de replanejar.");
    return this.options.plans.move(goalId, "planning", input);
  }

  /** Records one decision. Going on takes a separate `resume`. */
  review(goalId: string, input: unknown): GoalRunView {
    const { requestId, ...request } = read(reviewSchema, input);
    const { goals, runs } = this.options;
    const goal = goals.get(goalId);
    const reviewId = requestId.toLowerCase();
    const known = runs.listGoalReviews(goalId).find((item) => item.id === reviewId);
    let scope: { planVersion: number; definitionVersion: number; hostIssue: string | null };
    if (known) scope = known;
    else {
      const progress = this.#progress(goal);
      const item = progress?.attemptId === request.attemptId
        ? progress.found.find(({ source, criterion }) => source === request.source && criterion.id === request.criterionId) : undefined;
      if (!progress || !item) throw conflict("Este critério não aguarda decisão. Recarregue antes de continuar.");
      if (item.check && item.check.kind !== "operator_review" && item.check.kind !== "operator_confirmation") throw conflict("O host verificou este critério, e a observação dele não pode ser substituída.");
      scope = { planVersion: progress.planVersion, definitionVersion: goal.definitionVersion, hostIssue: item.hostIssue };
    }
    const { planVersion, definitionVersion, hostIssue } = scope;
    runs.recordGoalReview({ ...request, id: reviewId, goalId, planVersion, definitionVersion, hostIssue, now: this.options.now?.() ?? new Date() });
    return this.view(goalId);
  }

  answer(goalId: string, attemptId: string): GoalAnswerView {
    this.options.goals.get(goalId);
    const attempt: GoalStepAttempt | undefined = this.options.runs.listGoalStepAttempts(goalId).find((item) => item.id === attemptId);
    if (!attempt) throw statusError("Tentativa não encontrada.", 404);
    return this.options.answers.answer(attemptId);
  }

  /** What the next start would find, only while the approval is valid and nothing is running. */
  #progress(goal: Goal): Progress | null {
    const { store, runs, verifier } = this.options;
    if (goal.status !== "ready" && goal.status !== "paused" && goal.status !== "blocked") return null;
    const plan = store.getGoalPlan(goal.id)?.plan;
    if (!plan || store.goalPlanApproval(goal.id)?.planVersion !== plan.version) return null;
    const attempts = runs.listGoalStepAttempts(goal.id, plan.version);
    const next = nextGoalAction(plan.steps, attempts);
    const base = { planVersion: plan.version, next, attemptId: null, stepId: null };
    if (next.action === "finish") return { ...base, found: verifier.inspect({ goal, planVersion: plan.version, step: null, attempt: null }) };
    if (next.action !== "verify") return { ...base, found: [] };
    const { attemptId, stepId } = next;
    const step = plan.steps.find((item) => item.id === stepId)!;
    return { ...base, attemptId, stepId, found: verifier.inspect({ goal, planVersion: plan.version, step, attempt: { id: attemptId } }) };
  }

  #launch(goal: Goal, asked: unknown): GoalRun {
    const { executor, memories } = this.options;
    const input = attended(goal, asked);
    if (!memories || typeof input !== "object" || input === null) return executor.start(goal.id, input);
    const { memories: chosen, ...request } = input as Record<string, unknown>;
    // A repeated request keeps the selection of the first one.
    if (this.#repeated(request)) return executor.start(goal.id, request);
    const selection = memories.check(goal, chosen);
    const run = executor.start(goal.id, request);
    // The executor only begins to work after this method returned.
    memories.use(run.id, selection);
    return run;
  }

  #repeated(input: unknown): boolean {
    return typeof input === "object" && input !== null && "requestId" in input && typeof input.requestId === "string"
      && this.options.runs.getGoalRun(input.requestId.toLowerCase()) !== null;
  }

  /** A run whose end could not be recorded. Nothing is running anymore, so closing it interrupts no turn. */
  #closeOrphan(): void {
    if (!this.options.executor.hasActive()) this.options.executor.recoverInterrupted();
  }
}
