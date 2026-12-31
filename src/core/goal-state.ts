import { conflict, statusError } from "./errors.js";
import type { Goal, GoalActor, GoalChange, GoalCriterion, GoalCriterionCheck, GoalCriterionState, GoalLimitReached, GoalStatus, GoalTransition } from "./goal-types.js";

/** Pure state rules. The caller provides the clock and persists the result. */

export const goalTransitions: Readonly<Record<GoalStatus, readonly GoalStatus[]>> = {
  draft: ["planning", "cancelled", "expired"],
  planning: ["draft", "waiting_approval", "blocked", "failed", "cancelled", "expired"],
  waiting_approval: ["draft", "planning", "ready", "cancelled", "expired"],
  ready: ["draft", "planning", "running", "paused", "blocked", "cancelled", "expired"],
  running: ["waiting_approval", "paused", "blocked", "completed", "failed", "cancelled", "expired"],
  // Resuming goes through "ready", so limits are checked again before anything is sent.
  paused: ["draft", "planning", "ready", "cancelled", "expired"],
  blocked: ["draft", "planning", "ready", "failed", "cancelled", "expired"],
  completed: [], failed: [], cancelled: [], expired: []
};

const allowedActors: Readonly<Record<GoalStatus, readonly GoalActor[]>> = {
  draft: ["operator"], planning: ["operator"], waiting_approval: ["host"], ready: ["operator"], running: ["host"],
  paused: ["operator", "host"], blocked: ["host"], completed: ["host"], failed: ["host"], cancelled: ["operator"], expired: ["host"]
};

/** The states the operator can ask for through the local API. */
export const operatorGoalTargets = ["draft", "planning", "ready", "paused", "cancelled"] as const satisfies readonly GoalStatus[];

export function isTerminalGoalStatus(status: GoalStatus): boolean { return goalTransitions[status].length === 0; }

export function goalLimitReached(goal: Pick<Goal, "definition" | "usage">, now: Date): GoalLimitReached | null {
  const { limits } = goal.definition;
  if (now.getTime() >= Date.parse(limits.deadline)) return "deadline";
  if (goal.usage.tokens >= limits.maxTokens) return "tokens";
  if (goal.usage.attempts >= limits.maxAttempts) return "attempts";
  if (goal.usage.stepsWithoutProgress >= limits.maxStepsWithoutProgress) return "no_progress";
  return null;
}

/**
 * Compares observations with the criteria. Anything absent, repeated, of another version or outside the window does not count.
 * `humanSince`: decisions of the operator are taken while the goal is paused, so they may be older than the current run.
 */
export function evaluateGoalCriteria(goal: Pick<Goal, "definition" | "definitionVersion">, checks: readonly GoalCriterionCheck[],
  window: { since: string; until: string; humanSince?: string }): Array<{ criterionId: string; state: GoalCriterionState }> {
  const until = Date.parse(window.until);
  return goal.definition.criteria.map((criterion) => {
    const found = checks.filter((check) => check.criterionId === criterion.id);
    const check = found[0];
    const state = (): GoalCriterionState => {
      if (!check || found.length !== 1) return "missing";
      const confirmed = check.kind === "operator_confirmation";
      if (confirmed ? criterion.kind === "operator_review" : check.kind !== criterion.kind) return "missing";
      const at = Date.parse(check.checkedAt);
      const since = Date.parse(confirmed || check.kind === "operator_review" ? window.humanSince ?? window.since : window.since);
      if (check.definitionVersion !== goal.definitionVersion || !(at >= since && at <= until)) return "stale";
      return isMet(criterion, check) ? "met" : "unmet";
    };
    return { criterionId: criterion.id, state: state() };
  });
}

function isMet(criterion: GoalCriterion, check: GoalCriterionCheck): boolean {
  if (check.kind === "operator_confirmation") return check.accepted === true;
  if (criterion.kind === "command") return check.kind === "command" && check.exitCode === criterion.expectedExitCode;
  if (criterion.kind === "file") return check.kind === "file" && check.exists === (criterion.expectation === "exists");
  return check.kind === "operator_review" && check.accepted === true;
}

export function transitionGoal(goal: Goal, request: GoalTransition, now: Date): GoalChange {
  const { to, actor } = request;
  const at = now.toISOString();
  if (request.expectedRevision !== goal.revision) throw conflict("A meta mudou. Recarregue antes de continuar.");
  if (!Object.hasOwn(goalTransitions, to) || !goalTransitions[goal.status].includes(to)) {
    throw conflict(`A meta não pode passar de ${goal.status} para ${to}.`);
  }
  // Also covers callers without types: "agent" is never in the list.
  if (!allowedActors[to].includes(actor)) throw statusError(`Quem fez o pedido não pode levar a meta para ${to}.`, 403);
  const reason = request.reason?.trim() || null;
  if (reason && reason.length > 500) throw statusError("O motivo passou de 500 caracteres.", 400);
  if (!reason && (to === "blocked" || to === "failed" || to === "paused" && actor === "host")) {
    throw statusError("Informe o motivo da parada.", 400);
  }

  const next: Goal = { ...goal, revision: goal.revision + 1, status: to, statusReason: reason, statusChangedAt: at, updatedAt: at };
  // A new plan, definition or question needs a new decision.
  if (to === "draft" || to === "planning" || to === "waiting_approval") next.approval = null;
  if (goal.status === "waiting_approval" && to === "ready") {
    next.approval = { definitionVersion: goal.definitionVersion, approvedAt: at };
    // The decision restarts the consecutive count. Tokens and attempts always accumulate.
    next.usage = { ...goal.usage, stepsWithoutProgress: 0 };
  }

  const limit = goalLimitReached(next, now);
  if (to === "expired" && limit !== "deadline") throw conflict("O prazo da meta ainda não terminou.");
  if (limit === "deadline" && (to === "planning" || to === "waiting_approval" || to === "completed")) throw conflict("O prazo da meta terminou.");
  if (to === "ready" || to === "running") {
    // Only verifying spends nothing. Any new turn is still refused by the reservation.
    if (limit === "deadline" || limit && !request.verifyOnly) throw conflict(`Limite da meta atingido: ${limit}.`);
    if (next.approval?.definitionVersion !== goal.definitionVersion) throw conflict("A definição atual da meta ainda não foi aprovada.");
  }
  if (to === "completed") {
    const checks = [...(request.checks ?? [])];
    // Only observations made during the current run count, and only decisions taken after the approval in force.
    const states = evaluateGoalCriteria(goal, checks, { since: goal.statusChangedAt, until: at, humanSince: goal.approval?.approvedAt ?? goal.statusChangedAt });
    const pending = states.filter(({ state }) => state !== "met");
    if (!states.length || pending.length || checks.length !== states.length) {
      throw conflict(`A meta só termina com todos os critérios verificados. Pendentes: ${pending.map(({ criterionId, state }) => `${criterionId} (${state})`).join(", ") || "verificações inválidas"}.`);
    }
    next.completion = { completedAt: at, checks };
  }
  return { goal: next, event: { goalId: goal.id, revision: next.revision, from: goal.status, to, actor, reason, at } };
}
