import { hasSecret } from "./coordination-review.js";
import { conflict } from "./errors.js";
import { goalPermissionMatrix } from "./goal-permissions.js";
import { orderGoalSteps } from "./goal-plan-analysis.js";
import type { GoalStep, GoalStepLimits, GoalStepStatus } from "./goal-plan-types.js";
import type { GoalAttemptState, GoalNextAction, GoalSendPhase, GoalSendState, GoalStepAttempt, GoalStepChecks } from "./goal-run-types.js";
import { evaluateGoalCriteria } from "./goal-state.js";
import type { Goal, GoalDefinition } from "./goal-types.js";

/** Pure rules of the supervised execution. */

/** Status shown in the plan for the last attempt that was sent. `active`: the goal has a run in progress. */
export function goalStepStatusOf(state: Exclude<GoalAttemptState, "not_sent">, active: boolean): GoalStepStatus {
  if (state === "completed" || state === "failed") return state;
  return active && state !== "interrupted" ? "running" : "blocked";
}

/** The first unfinished step. Dependencies come first in the order, so all of its own are completed. */
export function nextGoalStep(steps: readonly GoalStep[]): GoalStep | null {
  return orderGoalSteps(steps).order.find(({ status }) => status !== "completed") ?? null;
}

/** `attempts` of the same plan version. An uncertain turn is never offered again, not even with a confirmation. */
export function nextGoalAction(steps: readonly GoalStep[], attempts: readonly GoalStepAttempt[]): GoalNextAction {
  const answered = attempts.find(({ state }) => state === "verifying");
  if (answered) return { action: "verify", stepId: answered.stepId, attemptId: answered.id };
  const step = nextGoalStep(steps);
  if (!step) return { action: "finish" };
  const last = attempts.filter(({ stepId, state }) => stepId === step.id && state !== "not_sent").at(-1);
  if (!last) return { action: "send", stepId: step.id };
  const found = { stepId: step.id, attemptId: last.id };
  if (last.tokens === null || last.state === "sending") {
    return { ...found, action: "replan", reason: `O envio anterior da etapa ${step.id} não tem resultado conhecido e não será repetido. Peça um novo plano.` };
  }
  const left = remainingStepLimits(step, attempts);
  return left.maxAttempts < 1 || left.maxTokens < 1 || left.maxDurationMinutes <= 0
    ? { ...found, action: "replan", reason: `A etapa ${step.id} esgotou o próprio teto. Peça um novo plano.` } : { ...found, action: "retry" };
}

/** Without a phase, as in the attempts from before the checkpoints, a cut send is always uncertain. */
export function goalSendState({ state, tokens, answeredAt }: Pick<GoalStepAttempt, "state" | "tokens" | "answeredAt">, phase: GoalSendPhase | null): GoalSendState {
  if (state === "not_sent") return "not_started";
  if (phase === "confirmed" || tokens !== null || answeredAt !== null) return "confirmed";
  if (state !== "sending" || phase === null) return "uncertain";
  return phase === "reserved" ? "not_started" : "dispatching";
}

/** Why the next action is this one, for whoever resumes. */
export function goalNextReason(next: GoalNextAction): string {
  switch (next.action) {
    case "verify": return `A etapa ${next.stepId} já foi respondida. Falta só verificar, sem novo envio.`;
    case "finish": return "Todas as etapas foram concluídas. Falta só a verificação final.";
    case "send": return `A etapa ${next.stepId} ainda não foi enviada.`;
    case "retry": return `A etapa ${next.stepId} terminou sem ser concluída. Repetir exige confirmar a tentativa anterior.`;
    case "replan": return next.reason;
  }
}

/**
 * Refuses the whole plan, before anything is sent, when a step writes more than the permissions chosen for the goal. Goals
 * without a choice only read. The current policies and the isolation are checked by the dispatcher in each step.
 */
export function assertPermittedSteps({ permissions: choice }: Pick<GoalDefinition, "permissions">, steps: readonly GoalStep[]): void {
  const matrix = goalPermissionMatrix(choice);
  const refused = steps.filter(({ status, permissions: { create, edit, targets } }) => status !== "completed" &&
    ((create && matrix.create === "deny") || (edit && matrix.edit === "deny") || (!create && !edit && targets.length > 0)));
  if (refused.length) throw conflict(`Com as permissões escolhidas, esta meta só aceita etapas de leitura ou com as escritas liberadas. Recusadas: ${refused.map(({ id }) => id).join(", ")}.`);
}

/** What is left of the ceilings, which cover all the attempts. An unknown consumption counts as everything it could have used. */
export function remainingStepLimits({ id, limits }: GoalStep, attempts: readonly GoalStepAttempt[]): GoalStepLimits {
  const sent = attempts.filter(({ stepId, state }) => stepId === id && state !== "not_sent");
  const tokens = sent.reduce((sum, item) => sum + (item.tokens ?? item.estimatedTokens), 0);
  const minutes = sent.reduce((sum, item) => sum + (item.durationMs === null ? limits.maxDurationMinutes : item.durationMs / 60_000), 0);
  return { maxTokens: Math.max(0, limits.maxTokens - tokens), maxAttempts: Math.max(0, limits.maxAttempts - sent.length),
    maxDurationMinutes: Math.max(0, limits.maxDurationMinutes - minutes) };
}

/** For the analysis of the plan: what was already used is in the goal and must not be counted twice. */
export function remainingGoalSteps(steps: readonly GoalStep[], attempts: readonly GoalStepAttempt[]): GoalStep[] {
  return steps.map((step) => step.status === "completed" || !attempts.some(({ stepId, state }) => stepId === step.id && state !== "not_sent") ? step
    : { ...step, estimates: { tokens: null, durationMinutes: null }, limits: remainingStepLimits(step, attempts) });
}

/** Criteria of the goal that the step covers and its own. One refused is a failure; one not observed leaves it open. */
export function evaluateGoalStep(goal: Goal, step: GoalStep, checks: GoalStepChecks, window: { since: string; until: string }): "completed" | "failed" | "verifying" {
  const { definition, definitionVersion } = goal;
  const evaluate = (criteria: Goal["definition"]["criteria"], found: GoalStepChecks["goal"]) =>
    evaluateGoalCriteria({ definition: { ...definition, criteria }, definitionVersion }, found, window).map(({ state }) => state);
  const states = [...evaluate(definition.criteria.filter(({ id }) => step.goalCriterionIds.includes(id)), checks.goal), ...evaluate(step.criteria, checks.step)];
  if (states.includes("unmet")) return "failed";
  return states.length > 0 && states.every((state) => state === "met") ? "completed" : "verifying";
}

/** One line for the history, without control characters or anything that looks like a credential. */
export function goalRunReason(value: string): string {
  const line = value.replace(/[\p{Cc}\p{Cs}\u202A-\u202E\u2066-\u2069]+/gu, " ").trim();
  return !line || hasSecret(line) ? "Falha sem detalhes." : line.slice(0, 500).trim();
}
