import { isDeepStrictEqual } from "node:util";

import type Database from "better-sqlite3";

import { conflict, statusError } from "../core/errors.js";
import type { GoalApproval, GoalApprovalClose, GoalApprovalOutcome, GoalApprovalRequest } from "../core/goal-approval-types.js";
import type { GoalPlanRecord } from "../core/goal-plan-types.js";
import { assertPermittedSteps, evaluateGoalStep, goalNextReason, goalRunReason, goalSendState, nextGoalAction, remainingGoalSteps, remainingStepLimits } from "../core/goal-run.js";
import type {
  GoalAttemptState, GoalCheckpoint, GoalReview, GoalReviewRequest, GoalRun, GoalRunCheck, GoalRunEnd, GoalRunEvent, GoalRunStart, GoalRunStatus, GoalRunStore, GoalSendPhase, GoalSendState, GoalStepAnswer, GoalStepAttempt, GoalStepBegin,
  GoalStepChecks
} from "../core/goal-run-types.js";
import { goalLimitReached, isTerminalGoalStatus, transitionGoal } from "../core/goal-state.js";
import { parseGoalChecks } from "../core/goal.js";
import type { Goal, GoalTransition } from "../core/goal-types.js";
import { stringValue, type Row } from "./control-room-rows.js";
import type { SqliteGoalStore } from "./sqlite-goal-store.js";

const textOrNull = (row: Row, key: string) => row[key] === null ? null : stringValue(row, key);
const numberOrNull = (row: Row, key: string) => row[key] === null ? null : Number(row[key]);
const changed = () => conflict("A meta mudou. Recarregue antes de continuar.");
const approvalsSql = `SELECT a.*, d.outcome, d.request_id, d.reason, d.at AS decided_at FROM goal_approvals a LEFT JOIN goal_approval_decisions d ON d.approval_id = a.id`;
/** Texts of the events. The path and the content are left out on purpose. */
const outcomeTexts: Readonly<Record<GoalApprovalOutcome, string>> = {
  allow_once: "Ação permitida uma vez pelo operador.", deny: "Ação negada pelo operador.", pause: "Ação negada, com pausa pedida pelo operador.",
  expired: "O prazo da decisão terminou.", cancelled: "O pedido perdeu a validade antes da decisão.", unavailable: "Não há quem aprove neste perfil."
};

/** Runs, attempts and their events. The state of the goal and the reservations are always written by `SqliteGoalStore`. */
export class SqliteGoalRunStore implements GoalRunStore {
  constructor(private readonly db: Database.Database, private readonly goals: SqliteGoalStore) {}

  getGoalRun(id: string): GoalRun | null {
    const row = this.db.prepare("SELECT * FROM goal_runs WHERE id = ?").get(id) as Row | undefined;
    return row ? runFromRow(row) : null;
  }

  listGoalRuns(goalId: string): GoalRun[] {
    return (this.db.prepare("SELECT * FROM goal_runs WHERE goal_id = ? ORDER BY started_at, rowid").all(goalId) as Row[]).map(runFromRow);
  }

  listGoalStepAttempts(goalId: string, planVersion?: number): GoalStepAttempt[] {
    return (this.db.prepare(`SELECT * FROM goal_step_attempts WHERE goal_id = ? AND plan_version = COALESCE(?, plan_version) ORDER BY rowid`)
      .all(goalId, planVersion ?? null) as Row[]).map(attemptFromRow);
  }

  listGoalRunEvents(goalId: string, after = 0, limit = 500): GoalRunEvent[] {
    if (!Number.isSafeInteger(after) || after < 0) throw statusError("Posição do histórico inválida.", 400);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) throw statusError("O limite do histórico deve ficar entre 1 e 1000.", 400);
    return (this.db.prepare("SELECT * FROM goal_run_events WHERE goal_id = ? AND sequence > ? ORDER BY sequence LIMIT ?").all(goalId, after, limit) as Row[]).map((row) => ({
      goalId: stringValue(row, "goal_id"), sequence: Number(row.sequence), runId: stringValue(row, "run_id"), attemptId: textOrNull(row, "attempt_id"),
      stepId: textOrNull(row, "step_id"), type: stringValue(row, "type") as GoalRunEvent["type"], reason: textOrNull(row, "reason"), at: stringValue(row, "at")
    }));
  }

  startGoalRun(request: GoalRunStart, check: GoalRunCheck): { run: GoalRun; created: boolean } {
    const { id, goalId, expectedRevision, planVersion, definitionVersion, now } = request;
    return this.db.transaction(() => {
      const known = this.getGoalRun(id);
      if (known) {
        if (known.goalId !== goalId || known.planVersion !== planVersion || known.definitionVersion !== definitionVersion) {
          throw conflict("Este identificador já foi usado em outro início.");
        }
        return { run: known, created: false };
      }
      let goal = this.goals.getGoal(goalId);
      if (!goal) throw statusError("Meta não encontrada.", 404);
      if (goal.revision !== expectedRevision) throw changed();
      if (this.#openRun(goalId)) throw conflict("Esta meta já está em execução.");
      if (goal.status !== "ready" && goal.status !== "paused" && goal.status !== "blocked") throw conflict("Só uma meta aprovada pode ser iniciada.");
      const record = this.#approved(goal, planVersion, definitionVersion);
      this.#assertNothingOpen(goalId);
      assertPermittedSteps(goal.definition, record.plan.steps);
      const attempts = this.listGoalStepAttempts(goalId, planVersion);
      check(goal, record, remainingGoalSteps(record.plan.steps, attempts));
      // The last answer may have used the last attempt of the goal and still wait for the operator.
      const { action } = nextGoalAction(record.plan.steps, attempts);
      const verifyOnly = action === "verify" || action === "finish";
      // Resuming goes through "ready", where the limits and the approval are checked again.
      if (goal.status !== "ready") goal = this.#move(goal, { to: "ready", actor: "operator", reason: null, verifyOnly }, now);
      this.#move(goal, { to: "running", actor: "host", reason: null, verifyOnly }, now);
      const at = now.toISOString();
      this.db.prepare(`INSERT INTO goal_runs (id, goal_id, plan_version, definition_version, status, reason, started_at, ended_at)
        VALUES (?, ?, ?, ?, 'running', NULL, ?, NULL)`).run(id, goalId, planVersion, definitionVersion, at);
      const run = this.getGoalRun(id)!;
      this.#event(run, "run_started", null, null, at);
      return { run, created: true };
    }).immediate();
  }

  beginGoalStep(request: GoalStepBegin, check: GoalRunCheck): GoalStepAttempt {
    const { runId, stepId, provider, model, expectedRevision, now } = request;
    return this.db.transaction(() => {
      const run = this.#open(runId);
      const { goalId, planVersion, definitionVersion } = run;
      const goal = this.goals.getGoal(goalId)!;
      if (goal.revision !== expectedRevision || goal.status !== "running") throw changed();
      const record = this.#approved(goal, planVersion, definitionVersion);
      const { steps } = record.plan;
      const step = steps.find(({ id }) => id === stepId);
      if (!step) throw statusError("Etapa não encontrada no plano.", 404);
      const attempts = this.listGoalStepAttempts(goalId, planVersion);
      if (attempts.some(({ state }) => state === "sending" || state === "verifying")) throw conflict("Há uma etapa em andamento. As etapas rodam uma de cada vez.");
      this.#assertNothingOpen(goalId);
      if (step.status === "completed") throw conflict(`A etapa ${stepId} já foi concluída.`);
      assertPermittedSteps(goal.definition, steps);
      const missing = step.dependsOn.filter((id) => steps.find((item) => item.id === id)?.status !== "completed");
      if (missing.length) throw conflict(`A etapa ${stepId} ainda depende de: ${missing.join(", ")}.`);
      if (!goal.definition.allowedProviders.includes(provider)) throw conflict("O agente escolhido não é permitido por esta meta.");
      const left = remainingStepLimits(step, attempts);
      if (left.maxAttempts < 1 || left.maxTokens < 1 || left.maxDurationMinutes <= 0) {
        throw conflict(`A etapa ${stepId} esgotou o próprio teto de tentativas, tokens ou tempo. Salve e aprove uma nova versão do plano para continuar.`);
      }
      check(goal, record, remainingGoalSteps(steps, attempts));
      const ordinal = Number(this.db.prepare("SELECT COUNT(*) FROM goal_step_attempts WHERE run_id = ?").pluck().get(runId)) + 1;
      const id = `goal-step-${runId}-${ordinal}`;
      this.goals.reserveGoalTurn({ id, goalId, expectedRevision, estimatedTokens: left.maxTokens }, now);
      const at = now.toISOString();
      this.db.prepare(`INSERT INTO goal_step_attempts (id, run_id, goal_id, plan_version, definition_version, step_id, attempt, state, provider, model, estimated_tokens, started_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'sending', ?, ?, ?, ?)`)
        .run(id, runId, goalId, planVersion, definitionVersion, stepId, attempts.filter((item) => item.stepId === stepId).length + 1, provider, model, left.maxTokens, at);
      if (request.tracked) this.#mark(id, "reserved", at);
      const attempt = this.#attempt(id);
      this.#event(run, "step_sending", attempt, null, at);
      return attempt;
    }).immediate();
  }

  markGoalDispatch(attemptId: string, phase: "dispatching" | "confirmed", now: Date): void {
    this.db.transaction(() => {
      const attempt = this.#attempt(attemptId);
      const run = this.#open(attempt.runId);
      if (attempt.state !== "sending") throw conflict("O resultado desta tentativa já foi registrado.");
      if (phase === "dispatching" && this.goals.getGoal(attempt.goalId)!.status !== "running") throw conflict("A meta saiu da execução. Nada foi enviado.");
      const at = now.toISOString();
      if (this.#mark(attemptId, phase, at)) this.#checkpoint(run, phase === "dispatching" ? "step_dispatching" : "step_confirmed", attempt, null, at);
    }).immediate();
  }

  listGoalCheckpoints(goalId: string, after = 0, limit = 100): GoalCheckpoint[] {
    if (!Number.isSafeInteger(after) || after < 0) throw statusError("Posição do histórico inválida.", 400);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw statusError("O limite do histórico deve ficar entre 1 e 500.", 400);
    return (this.db.prepare("SELECT * FROM goal_checkpoints WHERE goal_id = ? AND sequence > ? ORDER BY sequence LIMIT ?").all(goalId, after, limit) as Row[]).map(checkpointFromRow);
  }

  latestGoalCheckpoint(goalId: string): GoalCheckpoint | null {
    const row = this.db.prepare("SELECT * FROM goal_checkpoints WHERE goal_id = ? ORDER BY sequence DESC LIMIT 1").get(goalId) as Row | undefined;
    return row ? checkpointFromRow(row) : null;
  }

  answerGoalStep(attemptId: string, answer: GoalStepAnswer, now: Date): GoalStepAttempt {
    if (answer.sent && answer.durationMs !== null && !(Number.isFinite(answer.durationMs) && answer.durationMs >= 0)) throw statusError("Duração inválida.", 400);
    return this.db.transaction(() => {
      const attempt = this.#attempt(attemptId);
      if (attempt.state !== "sending") throw conflict("O resultado desta tentativa já foi registrado.");
      return this.#settle(attempt, answer, now);
    }).immediate();
  }

  verifyGoalStep(attemptId: string, input: GoalStepChecks, now: Date): GoalStepAttempt {
    const checks: GoalStepChecks = { goal: parseGoalChecks(input.goal), step: parseGoalChecks(input.step) };
    return this.db.transaction(() => {
      const attempt = this.#attempt(attemptId);
      if (attempt.state !== "verifying" || attempt.answeredAt === null) throw conflict("Esta tentativa não aguarda verificação.");
      const run = this.#openRun(attempt.goalId);
      const goal = this.goals.getGoal(attempt.goalId)!;
      if (!run || goal.status !== "running" || run.planVersion !== attempt.planVersion) throw changed();
      const step = this.#approved(goal, attempt.planVersion, attempt.definitionVersion).plan.steps.find(({ id }) => id === attempt.stepId)!;
      const at = now.toISOString();
      const state = evaluateGoalStep(goal, step, checks, { since: attempt.answeredAt, until: at });
      const failure = state === "failed" ? "Um critério da etapa não foi atendido." : null;
      this.db.prepare("UPDATE goal_step_attempts SET state = ?, checks_json = ?, failure = ?, finished_at = ? WHERE id = ?")
        .run(state, JSON.stringify(checks), failure, state === "verifying" ? null : at, attemptId);
      if (state !== "verifying") this.goals.recordGoalProgress(goal.id, state === "completed", now);
      this.#event(run, state === "completed" ? "step_completed" : state === "failed" ? "step_failed" : "verification_pending", attempt, failure, at);
      return this.#attempt(attemptId);
    }).immediate();
  }

  listGoalReviews(goalId: string): GoalReview[] {
    return (this.db.prepare("SELECT * FROM goal_reviews WHERE goal_id = ? ORDER BY rowid").all(goalId) as Row[]).map(reviewFromRow);
  }

  recordGoalReview({ expectedRevision, now, ...request }: GoalReviewRequest): GoalReview {
    const { id, goalId, planVersion, definitionVersion, attemptId, source, criterionId, accepted, hostIssue, reason } = request;
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT * FROM goal_reviews WHERE id = ?").get(id) as Row | undefined;
      if (row) {
        const known = reviewFromRow(row);
        if (!isDeepStrictEqual({ ...known, ...request }, known)) throw conflict("Este identificador já foi usado em outra decisão.");
        return known;
      }
      const goal = this.goals.getGoal(goalId);
      if (!goal) throw statusError("Meta não encontrada.", 404);
      if (goal.revision !== expectedRevision) throw changed();
      const run = this.listGoalRuns(goalId).at(-1);
      if (goal.status !== "paused" || !run || run.status === "running") throw conflict("Só uma meta pausada recebe decisões de verificação.");
      const { steps } = this.#approved(goal, planVersion, definitionVersion).plan;
      const { criteria } = goal.definition;
      let wanted = criteria;
      let attempt: GoalStepAttempt | null = null;
      if (attemptId === null) {
        if (source !== "goal" || steps.some(({ status }) => status !== "completed")) throw conflict("A meta ainda não chegou à verificação final.");
      } else {
        attempt = this.#attempt(attemptId);
        if (attempt.goalId !== goalId || attempt.planVersion !== planVersion || attempt.state !== "verifying") throw conflict("Esta tentativa não aguarda verificação.");
        const step = steps.find((item) => item.id === attempt!.stepId)!;
        wanted = source === "step" ? step.criteria : criteria.filter((item) => step.goalCriterionIds.includes(item.id));
      }
      const criterion = wanted.find((item) => item.id === criterionId);
      if (!criterion) throw statusError("Critério não encontrado nesta verificação.", 404);
      if ((criterion.kind === "operator_review") !== (hostIssue === null)) throw conflict("A decisão não corresponde ao tipo do critério.");
      if (!reason && (!accepted || hostIssue !== null)) throw statusError("Informe o motivo da decisão.", 400);
      const review: GoalReview = { ...request, runId: run.id, at: now.toISOString() };
      this.db.prepare(`INSERT INTO goal_reviews (id, goal_id, run_id, plan_version, definition_version, attempt_id, source, criterion_id, accepted, host_issue, reason, at)
        VALUES (@id, @goalId, @runId, @planVersion, @definitionVersion, @attemptId, @source, @criterionId, @accepted, @hostIssue, @reason, @at)`)
        .run({ ...review, accepted: accepted ? 1 : 0 });
      this.#event(run, "review_recorded", attempt, `Critério ${criterionId} ${accepted ? "aceito" : "recusado"} pelo operador.`, review.at);
      return review;
    }).immediate();
  }

  listGoalApprovals(goalId: string): GoalApproval[] {
    return (this.db.prepare(`${approvalsSql} WHERE a.goal_id = ? ORDER BY a.rowid`).all(goalId) as Row[]).map(approvalFromRow);
  }

  requestGoalApproval(request: GoalApprovalRequest): GoalApproval {
    return this.db.transaction(() => {
      const run = this.#open(request.runId);
      const attempt = this.#attempt(request.attemptId);
      if (attempt.runId !== run.id || attempt.goalId !== request.goalId || attempt.stepId !== request.stepId || !this.#current(request)) throw changed();
      this.db.prepare(`INSERT INTO goal_approvals (id, goal_id, run_id, attempt_id, step_id, tool_call_id, action, path, plan_version, definition_version, goal_revision,
        content_digest, fingerprint, requested_at, expires_at) VALUES (@id, @goalId, @runId, @attemptId, @stepId, @toolCallId, @action, @path, @planVersion, @definitionVersion,
        @goalRevision, @contentDigest, @fingerprint, @requestedAt, @expiresAt)`).run(request);
      this.#event(run, "approval_requested", attempt, request.action === "create" ? "A criação de um arquivo aguarda decisão." : "A edição de um arquivo aguarda decisão.", request.requestedAt);
      return this.#approval(request.id);
    }).immediate();
  }

  closeGoalApproval(id: string, { outcome, requestId, reason }: GoalApprovalClose, now: Date): { approval: GoalApproval; closed: boolean } {
    return this.db.transaction(() => {
      const approval = this.#approval(id);
      if (approval.outcome !== null) return { approval, closed: false };
      if (requestId !== null) {
        if (this.db.prepare("SELECT 1 FROM goal_approval_decisions WHERE request_id = ?").get(requestId)) throw conflict("Este identificador já foi usado em outra decisão.");
        const late = now.getTime() >= Date.parse(approval.expiresAt);
        if (late || !this.#current(approval)) return { approval: this.#close(approval, { outcome: late ? "expired" : "cancelled", requestId: null, reason: null }, now), closed: true };
      }
      return { approval: this.#close(approval, { outcome, requestId, reason }, now), closed: true };
    }).immediate();
  }

  endGoalRun(runId: string, end: GoalRunEnd, now: Date): GoalRun {
    return this.db.transaction(() => {
      const run = this.getGoalRun(runId);
      if (!run) throw statusError("Execução não encontrada.", 404);
      if (run.status !== "running") return run;
      for (const attempt of this.listGoalStepAttempts(run.goalId)) {
        if (attempt.state !== "sending") continue;
        const send = goalSendState(attempt, this.#phase(attempt.id));
        // Unless the host never got to hand it over, the agent may have the prompt and may have answered: the ceiling stays committed.
        this.#settle(attempt, send === "not_started" ? { sent: false, failure: "O Eleazar parou antes de entregar a etapa ao agente. Nada foi enviado." }
          : { sent: true, outcome: "interrupted", tokens: null, durationMs: null, model: null, executionId: null,
            failure: send === "confirmed" ? "O agente recebeu a etapa, mas o resultado se perdeu." : "O envio foi interrompido sem resultado conhecido." }, now);
      }
      let goal = this.goals.getGoal(run.goalId)!;
      let status: GoalRunStatus = "stopped";
      let reason: string | null = "A meta saiu da execução por outra decisão.";
      if (goal.status === "running") {
        if (end.to === "completed") {
          const { plan } = this.#approved(goal, run.planVersion, run.definitionVersion);
          if (plan.steps.some((step) => step.status !== "completed")) throw conflict("A meta ainda tem etapas sem conclusão verificada.");
          goal = this.#move(goal, { to: "completed", actor: "host", reason: null, checks: parseGoalChecks(end.checks) }, now);
          status = "completed";
          reason = null;
        } else {
          status = goalLimitReached(goal, now) === "deadline" ? "expired" : "paused";
          reason = status === "expired" ? "O prazo da meta terminou." : goalRunReason(end.reason);
          goal = this.#move(goal, { to: status, actor: "host", reason }, now);
        }
      }
      const at = now.toISOString();
      this.db.prepare("UPDATE goal_runs SET status = ?, reason = ?, ended_at = ? WHERE id = ?").run(status, reason, at, runId);
      this.#event(run, "run_ended", null, reason, at);
      return this.getGoalRun(runId)!;
    }).immediate();
  }

  recoverGoalRuns(now: Date): number {
    return this.db.transaction(() => {
      const ids = this.db.prepare("SELECT id FROM goal_runs WHERE status = 'running'").pluck().all() as string[];
      for (const id of ids) this.endGoalRun(id, { to: "paused", reason: "O Eleazar foi encerrado durante a execução. Nada foi reenviado." }, now);
      return ids.length;
    }).immediate();
  }

  /** Charges the goal as soon as the consumption is known. The progress is only counted after the verification. */
  #settle(attempt: GoalStepAttempt, answer: GoalStepAnswer, now: Date): GoalStepAttempt {
    const run = this.getGoalRun(attempt.runId)!;
    const at = now.toISOString();
    // The turn is over, also after a restart: no decision can reach it anymore.
    for (const approval of this.listGoalApprovals(attempt.goalId)) {
      if (approval.attemptId === attempt.id && approval.outcome === null) this.#close(approval, { outcome: "cancelled", requestId: null, reason: null }, now);
    }
    const failure = answer.failure === null ? null : goalRunReason(answer.failure);
    const state: GoalAttemptState = !answer.sent ? "not_sent" : answer.outcome === "answered" ? "verifying" : answer.outcome;
    const closed = this.goals.closeGoalReservation(attempt.id, answer.sent
      ? { sent: true, tokens: answer.tokens, progressed: answer.outcome === "failed" ? false : null } : { sent: false }, now);
    if (!closed) throw conflict("A reserva desta tentativa já foi encerrada.");
    this.db.prepare(`UPDATE goal_step_attempts SET state = @state, model = COALESCE(@model, model), tokens = @tokens, duration_ms = @durationMs, execution_id = @executionId,
      failure = @failure, answered_at = @answeredAt, finished_at = @finishedAt WHERE id = @id`).run({
      id: attempt.id, state, failure, model: answer.sent ? answer.model : null, tokens: answer.sent ? answer.tokens : null,
      durationMs: answer.sent && answer.durationMs !== null ? Math.round(answer.durationMs) : null, executionId: answer.sent ? answer.executionId : null,
      answeredAt: state === "verifying" ? at : null, finishedAt: state === "verifying" ? null : at
    });
    const type = state === "verifying" ? "step_answered" : state === "failed" ? "step_failed" : state === "not_sent" ? "step_not_sent" : "step_interrupted";
    this.#event(run, type, attempt, failure, at);
    return this.#attempt(attempt.id);
  }

  /** The current plan, only while the decision of the operator is valid for these exact versions. */
  #approved(goal: Goal, planVersion: number, definitionVersion: number): GoalPlanRecord {
    const approval = this.goals.goalPlanApproval(goal.id);
    const record = this.goals.getGoalPlan(goal.id);
    if (!record || approval?.planVersion !== planVersion || approval.definitionVersion !== definitionVersion
      || record.plan.version !== planVersion || goal.definitionVersion !== definitionVersion) {
      throw conflict("Esta versão do plano não está aprovada. Revise a versão atual antes de continuar.");
    }
    return record;
  }

  /** The turn that asked is still the one being sent, in the same revision and with the same approval. */
  #current({ goalId, attemptId, goalRevision, planVersion, definitionVersion }: GoalApprovalRequest): boolean {
    const goal = this.goals.getGoal(goalId);
    const attempt = this.#attempt(attemptId);
    const approval = this.goals.goalPlanApproval(goalId);
    return goal?.status === "running" && goal.revision === goalRevision && goal.definitionVersion === definitionVersion && attempt.state === "sending"
      && attempt.planVersion === planVersion && attempt.definitionVersion === definitionVersion
      && approval?.planVersion === planVersion && approval.definitionVersion === definitionVersion;
  }
  #approval(id: string): GoalApproval {
    const row = this.db.prepare(`${approvalsSql} WHERE a.id = ?`).get(id) as Row | undefined;
    if (!row) throw statusError("Pedido de aprovação não encontrado.", 404);
    return approvalFromRow(row);
  }
  #close({ id, runId, attemptId }: GoalApproval, { outcome, requestId, reason }: GoalApprovalClose, now: Date): GoalApproval {
    const at = now.toISOString();
    this.db.prepare("INSERT INTO goal_approval_decisions (approval_id, outcome, request_id, reason, at) VALUES (?, ?, ?, ?, ?)").run(id, outcome, requestId, reason, at);
    this.#event(this.getGoalRun(runId)!, "approval_closed", this.#attempt(attemptId), outcomeTexts[outcome], at);
    return this.#approval(id);
  }

  #assertNothingOpen(goalId: string): void {
    if (this.goals.listGoalReservations(goalId).some(({ state }) => state === "open")) throw conflict("A meta ainda tem um envio sem resultado registrado.");
  }

  #move(goal: Goal, request: Omit<GoalTransition, "expectedRevision">, now: Date): Goal {
    const change = transitionGoal(goal, { ...request, expectedRevision: goal.revision }, now);
    if (!this.goals.replaceGoal(change, goal.revision, request.verifyOnly)) throw changed();
    return change.goal;
  }

  #openRun(goalId: string): GoalRun | null {
    const row = this.db.prepare("SELECT * FROM goal_runs WHERE goal_id = ? AND status = 'running'").get(goalId) as Row | undefined;
    return row ? runFromRow(row) : null;
  }
  #open(runId: string): GoalRun {
    const run = this.getGoalRun(runId);
    if (run?.status !== "running") throw conflict("Esta execução já terminou.");
    return run;
  }
  #attempt(id: string): GoalStepAttempt {
    const row = this.db.prepare("SELECT * FROM goal_step_attempts WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw statusError("Tentativa não encontrada.", 404);
    return attemptFromRow(row);
  }

  #event({ id, goalId }: GoalRun, type: GoalRunEvent["type"], attempt: GoalStepAttempt | null, reason: string | null, at: string): void {
    this.db.prepare(`INSERT INTO goal_run_events (goal_id, sequence, run_id, attempt_id, step_id, type, reason, at)
      VALUES (@goalId, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM goal_run_events WHERE goal_id = @goalId), @runId, @attemptId, @stepId, @type, @reason, @at)`)
      .run({ goalId, runId: id, attemptId: attempt?.id ?? null, stepId: attempt?.stepId ?? null, type, reason, at });
    this.#checkpoint({ id, goalId }, type, attempt, reason, at);
  }

  /** False when the phase was already recorded. */
  #mark(attemptId: string, phase: GoalSendPhase, at: string): boolean {
    return this.db.prepare("INSERT INTO goal_send_phases (attempt_id, phase, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(attemptId, phase, at).changes === 1;
  }
  #phase(attemptId: string): GoalSendPhase | null {
    const found = this.db.prepare("SELECT phase FROM goal_send_phases WHERE attempt_id = ?").pluck().all(attemptId) as GoalSendPhase[];
    return (["confirmed", "dispatching", "reserved"] as const).find((phase) => found.includes(phase)) ?? null;
  }

  /** Always inside the transaction of the operation: either both are on record or none is. */
  #checkpoint({ id: runId, goalId }: Pick<GoalRun, "id" | "goalId">, moment: GoalCheckpoint["moment"], about: GoalStepAttempt | null, reason: string | null, at: string): void {
    const run = this.getGoalRun(runId)!;
    const goal = this.goals.getGoal(goalId)!;
    const attempt = about && this.#attempt(about.id);
    const steps = this.goals.getGoalPlan(goalId, run.planVersion)?.plan.steps ?? [];
    // A restart now would find this one as not sent.
    const attempts = this.listGoalStepAttempts(goalId, run.planVersion).map((item) =>
      item.state === "sending" && goalSendState(item, this.#phase(item.id)) === "not_started" ? { ...item, state: "not_sent" as const } : item);
    const next = isTerminalGoalStatus(goal.status) ? null : nextGoalAction(steps, attempts);
    const { limits } = goal.definition;
    const reservations = this.goals.listGoalReservations(goalId);
    const committed = reservations.reduce((sum, item) => sum + (item.state === "released" ? 0 : item.reportedTokens ?? item.estimatedTokens), 0);
    const open = reservations.filter(({ state }) => state === "open").length;
    const approvals = this.listGoalApprovals(goalId);
    const pending = approvals.filter(({ outcome }) => outcome === null).length;
    const state: CheckpointState = {
      status: goal.status, revision: goal.revision, planVersion: run.planVersion, definitionVersion: run.definitionVersion, attempt: attempt?.attempt ?? null,
      progress: { completed: steps.filter(({ status }) => status === "completed").length, total: steps.length }, usage: goal.usage,
      limits: { deadline: limits.deadline, tokens: Math.max(0, limits.maxTokens - committed), attempts: Math.max(0, limits.maxAttempts - goal.usage.attempts - open),
        stepsWithoutProgress: Math.max(0, limits.maxStepsWithoutProgress - goal.usage.stepsWithoutProgress) },
      approvals: { pending, decided: approvals.length - pending },
      worktrees: (this.db.prepare(`SELECT w.directory_id, w.branch, (SELECT s.digest FROM goal_worktree_states s WHERE s.goal_id = w.goal_id AND s.directory_id = w.directory_id
        ORDER BY s.sequence DESC LIMIT 1) AS digest FROM goal_worktrees w WHERE w.goal_id = ? ORDER BY w.rowid`).all(goalId) as Row[])
        .map((row) => ({ directoryId: stringValue(row, "directory_id"), branch: stringValue(row, "branch"), digest: textOrNull(row, "digest") })),
      next, nextReason: next ? goalNextReason(next) : "A meta foi encerrada."
    };
    this.db.prepare(`INSERT INTO goal_checkpoints (goal_id, sequence, run_id, attempt_id, step_id, moment, phase, send, state_json, reason, at)
      VALUES (@goalId, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM goal_checkpoints WHERE goal_id = @goalId), @runId, @attemptId, @stepId, @moment, @phase, @send, @state, @reason, @at)`)
      .run({ goalId, runId, attemptId: attempt?.id ?? null, stepId: attempt?.stepId ?? null, moment, phase: announced.has(moment) ? "before" : "after",
        send: attempt && goalSendState(attempt, this.#phase(attempt.id)), state: JSON.stringify(state), reason, at });
  }
}

type CheckpointState = Omit<GoalCheckpoint, "goalId" | "sequence" | "runId" | "attemptId" | "stepId" | "moment" | "phase" | "send" | "reason" | "at">;
/** Moments written before the operation itself. */
const announced: ReadonlySet<GoalCheckpoint["moment"]> = new Set<GoalCheckpoint["moment"]>(["step_sending", "step_dispatching", "approval_requested"]);

function checkpointFromRow(row: Row): GoalCheckpoint {
  let state: CheckpointState;
  try { state = JSON.parse(stringValue(row, "state_json")) as CheckpointState; } catch { throw new Error("Checkpoint da meta ilegível."); }
  return { goalId: stringValue(row, "goal_id"), sequence: Number(row.sequence), runId: stringValue(row, "run_id"), attemptId: textOrNull(row, "attempt_id"), stepId: textOrNull(row, "step_id"),
    moment: stringValue(row, "moment") as GoalCheckpoint["moment"], phase: stringValue(row, "phase") as GoalCheckpoint["phase"], send: textOrNull(row, "send") as GoalSendState | null,
    reason: textOrNull(row, "reason"), at: stringValue(row, "at"), ...state };
}

function runFromRow(row: Row): GoalRun {
  return { id: stringValue(row, "id"), goalId: stringValue(row, "goal_id"), planVersion: Number(row.plan_version), definitionVersion: Number(row.definition_version),
    status: stringValue(row, "status") as GoalRunStatus, reason: textOrNull(row, "reason"), startedAt: stringValue(row, "started_at"), endedAt: textOrNull(row, "ended_at") };
}

function approvalFromRow(row: Row): GoalApproval {
  return { id: stringValue(row, "id"), goalId: stringValue(row, "goal_id"), runId: stringValue(row, "run_id"), attemptId: stringValue(row, "attempt_id"),
    stepId: stringValue(row, "step_id"), toolCallId: stringValue(row, "tool_call_id"), action: stringValue(row, "action") as GoalApproval["action"], path: stringValue(row, "path"),
    planVersion: Number(row.plan_version), definitionVersion: Number(row.definition_version), goalRevision: Number(row.goal_revision), contentDigest: textOrNull(row, "content_digest"),
    fingerprint: stringValue(row, "fingerprint"), requestedAt: stringValue(row, "requested_at"), expiresAt: stringValue(row, "expires_at"),
    outcome: textOrNull(row, "outcome") as GoalApprovalOutcome | null, decisionRequestId: textOrNull(row, "request_id"), reason: textOrNull(row, "reason"),
    decidedAt: textOrNull(row, "decided_at") };
}

function reviewFromRow(row: Row): GoalReview {
  return { id: stringValue(row, "id"), goalId: stringValue(row, "goal_id"), runId: stringValue(row, "run_id"), planVersion: Number(row.plan_version),
    definitionVersion: Number(row.definition_version), attemptId: textOrNull(row, "attempt_id"), source: stringValue(row, "source") as GoalReview["source"],
    criterionId: stringValue(row, "criterion_id"), accepted: Number(row.accepted) === 1, hostIssue: textOrNull(row, "host_issue"), reason: textOrNull(row, "reason"),
    at: stringValue(row, "at") };
}

function attemptFromRow(row: Row): GoalStepAttempt {
  return {
    id: stringValue(row, "id"), runId: stringValue(row, "run_id"), goalId: stringValue(row, "goal_id"), planVersion: Number(row.plan_version),
    definitionVersion: Number(row.definition_version), stepId: stringValue(row, "step_id"), attempt: Number(row.attempt), state: stringValue(row, "state") as GoalAttemptState,
    provider: stringValue(row, "provider"), model: textOrNull(row, "model"), estimatedTokens: Number(row.estimated_tokens), tokens: numberOrNull(row, "tokens"),
    durationMs: numberOrNull(row, "duration_ms"), executionId: textOrNull(row, "execution_id"), failure: textOrNull(row, "failure"), checks: checksFromRow(row),
    startedAt: stringValue(row, "started_at"), answeredAt: textOrNull(row, "answered_at"), finishedAt: textOrNull(row, "finished_at")
  };
}

function checksFromRow(row: Row): GoalStepChecks | null {
  const text = textOrNull(row, "checks_json");
  if (text === null) return null;
  try {
    const { goal, step } = JSON.parse(text) as Record<keyof GoalStepChecks, unknown>;
    return { goal: parseGoalChecks(goal), step: parseGoalChecks(step) };
  } catch { throw new Error("Registro de verificação ilegível."); }
}
