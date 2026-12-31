import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { isValidAutonomyPath } from "./autonomy-rules.js";
import { isProviderName } from "./contracts.js";
import { taskPriorities } from "./control-room.js";
import { hasSecret } from "./coordination-review.js";
import { conflict, statusError } from "./errors.js";
import { analyzeGoalPlan, goalGraphIssues } from "./goal-plan-analysis.js";
import {
  goalPlanOrigins, goalPlanSchemaVersion, goalStepStatuses, maxGoalPlanSteps,
  type GoalPlan, type GoalPlanContext, type GoalPlanOrigin, type GoalPlanProposal, type GoalPlanResult, type GoalStep, type GoalStepDefinition
} from "./goal-plan-types.js";
import { goalLimitReached } from "./goal-state.js";
import type { Goal } from "./goal-types.js";
import { assertGoalReferences, goalFields, invalid } from "./goal.js";

/** Plans of a goal. Everything a planner writes is untrusted. Nothing here runs, stores or approves a step. */

const { line, text, id, key, version, instant, unique, criterion } = goalFields;
const target = z.strictObject({
  areaId: id.nullable(), directoryId: id.nullable(), path: z.string().refine((value) => value === "." || isValidAutonomyPath(value))
}).refine((value) => value.areaId === null || value.directoryId === null);
const minutes = z.number().int().min(1).max(43_200);
const tokens = z.number().int().min(1).max(1_000_000_000);

const stepShape = {
  id: key,
  title: line(160),
  description: text(2_000),
  instructions: text(8_000),
  projectId: id,
  areaIds: z.array(id).max(20).refine(unique),
  dependsOn: z.array(key).max(maxGoalPlanSteps).refine(unique),
  goalCriterionIds: z.array(key).max(30).refine(unique),
  criteria: z.array(criterion).max(10).refine((items) => unique(items.map((item) => item.id))),
  suggested: z.strictObject({ provider: z.string().refine((value) => isProviderName(value)), model: line(200).nullable().default(null) }).nullable().default(null),
  estimates: z.strictObject({ tokens: tokens.nullable().default(null), durationMinutes: minutes.nullable().default(null) })
    .default(() => ({ tokens: null, durationMinutes: null })),
  limits: z.strictObject({ maxTokens: tokens, maxDurationMinutes: minutes, maxAttempts: z.number().int().min(1).max(1_000) }),
  permissions: z.strictObject({ create: z.boolean(), edit: z.boolean(), targets: z.array(target).max(20) })
    .refine((value) => (value.create || value.edit) === value.targets.length > 0),
  priority: z.enum(taskPriorities)
};
const verifiable = (step: Pick<GoalStepDefinition, "goalCriterionIds" | "criteria">) => step.goalCriterionIds.length + step.criteria.length > 0;
const uniqueSteps = (steps: ReadonlyArray<{ id: string }>) => unique(steps.map((step) => step.id));

const proposalSchema = z.strictObject({
  summary: text(4_000),
  steps: z.array(z.strictObject(stepShape).refine(verifiable, { path: ["criteria"] })).min(1).max(maxGoalPlanSteps).refine(uniqueSteps)
});
const planSchema = z.strictObject({
  schemaVersion: z.literal(goalPlanSchemaVersion),
  goalId: id, goalDefinitionVersion: version, version,
  origin: z.enum(goalPlanOrigins),
  summary: text(4_000),
  steps: z.array(z.strictObject({ ...stepShape, status: z.enum(goalStepStatuses) }).refine(verifiable, { path: ["criteria"] }))
    .min(1).max(maxGoalPlanSteps).refine(uniqueSteps),
  createdAt: instant
});

/** Shape only. Unknown fields are refused, so a planner cannot set a state, an approval or an outbound action. */
export function parseGoalPlanProposal(input: unknown): GoalPlanProposal {
  const result = proposalSchema.safeParse(input);
  if (!result.success) throw invalid("Plano inválido", result.error.issues);
  if (hasSecret(result.data.summary)) throw statusError("O resumo do plano parece conter um segredo. Remova-o.", 400);
  return result.data;
}

const pending = (step: GoalStepDefinition): GoalStep => ({ ...step, status: "pending" });

function build(goal: Goal, summary: string, steps: GoalStep[], planVersion: number, origin: GoalPlanOrigin, context: GoalPlanContext): GoalPlanResult {
  if (goal.status !== "planning") throw conflict("Leve a meta para planejamento antes de alterar o plano.");
  const limit = goalLimitReached(goal, context.now);
  // Lack of progress is a reason to plan again. The other limits only change with the definition.
  if (limit && limit !== "no_progress") throw conflict(`Limite da meta atingido: ${limit}.`);
  assertGoalReferences(goal.definition, context.references);
  const analysis = analyzeGoalPlan(goal, steps, context);
  const errors = analysis.issues.filter(({ severity }) => severity === "error");
  if (errors.length) {
    const more = errors.length > 5 ? ` Há mais ${errors.length - 5}.` : "";
    throw statusError(`Plano recusado. ${errors.slice(0, 5).map(({ message }) => message).join(" ")}${more}`, 400);
  }
  return {
    plan: {
      schemaVersion: goalPlanSchemaVersion, goalId: goal.id, goalDefinitionVersion: goal.definitionVersion,
      version: planVersion, origin, summary, steps, createdAt: context.now.toISOString()
    },
    analysis
  };
}

/** First version of the plan. To show every problem without refusing, use `analyzeGoalPlan`. */
export function createGoalPlan(goal: Goal, input: unknown, origin: GoalPlanOrigin, context: GoalPlanContext): GoalPlanResult {
  const proposal = parseGoalPlanProposal(input);
  return build(goal, proposal.summary, proposal.steps.map(pending), 1, origin, context);
}

/**
 * Next version, from an edit or a new planning. Completed steps must come back unchanged and stay completed; all the
 * others start again. After a change in the goal definition nothing is kept, because its checks became stale.
 */
export function reviseGoalPlan(current: GoalPlan, goal: Goal, input: unknown, expectedVersion: number, origin: GoalPlanOrigin, context: GoalPlanContext): GoalPlanResult {
  if (current.goalId !== goal.id) throw conflict("O plano pertence a outra meta.");
  if (current.version !== expectedVersion) throw conflict("O plano mudou. Recarregue antes de salvar.");
  if (current.steps.some(({ status }) => status === "running")) throw conflict("Há uma etapa em andamento. Encerre-a antes de replanejar.");
  const proposal = parseGoalPlanProposal(input);
  const completed = new Map(current.goalDefinitionVersion === goal.definitionVersion
    ? current.steps.filter(({ status }) => status === "completed").map((step) => [step.id, step]) : []);
  const steps = proposal.steps.map((step): GoalStep => {
    const finished = completed.get(step.id);
    if (!finished) return pending(step);
    if (!isDeepStrictEqual({ ...step, status: "completed" }, finished)) throw conflict(`A etapa ${step.id} já foi concluída e não pode mudar.`);
    completed.delete(step.id);
    return finished;
  });
  if (completed.size) throw conflict(`O plano precisa manter as etapas concluídas: ${[...completed.keys()].join(", ")}.`);
  return build(goal, proposal.summary, steps, current.version + 1, origin, context);
}

/** Reads a stored version. Scope, policy and limits change over time: call `analyzeGoalPlan` again before approving or running. */
export function restoreGoalPlan(input: unknown): GoalPlan {
  const result = planSchema.safeParse(input);
  if (!result.success) throw new Error("Registro de plano inválido ou de outra versão.");
  const plan: GoalPlan = result.data;
  if (goalGraphIssues(plan.steps).length) throw new Error("Registro de plano inconsistente: dependências inválidas.");
  const completed = new Set(plan.steps.filter(({ status }) => status === "completed").map((step) => step.id));
  if (plan.steps.some(({ status, dependsOn }) => (status === "completed" || status === "running") && dependsOn.some((item) => !completed.has(item)))) {
    throw new Error("Registro de plano inconsistente: etapa iniciada antes das dependências.");
  }
  return plan;
}
