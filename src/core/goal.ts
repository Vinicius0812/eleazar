import { z } from "zod";

import { isValidAutonomyPath } from "./autonomy-rules.js";
import { isProviderName } from "./contracts.js";
import { taskPriorities } from "./control-room.js";
import { conflict, statusError } from "./errors.js";
import { completeGoalNight, defaultGoalNight, goalNightSettings } from "./goal-night.js";
import { goalPresetIds } from "./goal-permissions.js";
import { evaluateGoalCriteria,operatorGoalTargets } from "./goal-state.js";
import {
  goalAutonomyProfiles, goalOutboundPolicy, goalSchemaVersion, goalStatuses,
  type Goal, type GoalChange, type GoalCriterionCheck, type GoalDefinition, type GoalReferences, type GoalTransitionRequest
} from "./goal-types.js";
import { routingStrategies } from "./routing-intelligence-types.js";

/** Validation of goals coming from the API, the disk or the host. Pure: ids and clock come from the caller. */

const unsafeText = /[\p{Cc}\p{Cs}\u202A-\u202E\u2066-\u2069]/u;
const line = (max: number) => z.string().trim().min(1).max(max).refine((value) => !unsafeText.test(value));
const text = (max: number) => z.string().trim().min(1).max(max).refine((value) => !unsafeText.test(value.replace(/[\r\n\t]/g, "")));
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/);
const criterionId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const version = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const instant = z.string().datetime().refine((value) => Number.isFinite(Date.parse(value)));
const unique = (values: readonly string[]) => new Set(values).size === values.length;

/**
 * Shells would hide a command inside an argument, and Git tools could publish outside the approval layer.
 * This only refuses obvious mistakes: the real barriers are the operator's approval and the executor.
 */
const refusedExecutable = /^(?:cmd|powershell|pwsh|bash|sh|zsh|dash|fish|wsl|git|gh)(?:\.(?:exe|cmd|bat|com))?$/i;
const criterionBase = { id: criterionId, description: line(300) };
const directoryId = id.nullable();
const criterion = z.discriminatedUnion("kind", [
  z.strictObject({
    ...criterionBase, kind: z.literal("command"), directoryId,
    executable: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).refine((value) => !refusedExecutable.test(value)),
    args: z.array(z.string().max(500).refine((value) => !unsafeText.test(value))).max(50),
    expectedExitCode: z.number().int().min(0).max(255)
  }),
  z.strictObject({
    ...criterionBase, kind: z.literal("file"), directoryId,
    path: z.string().refine(isValidAutonomyPath), expectation: z.enum(["exists", "absent"])
  }),
  z.strictObject({ ...criterionBase, kind: z.literal("operator_review") })
]);

/** Building blocks shared with the plans, so a step is never validated more loosely than its goal. */
export const goalFields = { line, text, id, key: criterionId, version, instant, unique, criterion };

const open = z.enum(["allow", "ask", "deny"]);
/** `guardedGoalActions`: a custom matrix cannot release them. */
const guarded = z.enum(["ask", "deny"]);
/** 06:00 at the latest: the cutoff may only come earlier. */
const nightTime = z.string().regex(/^(?:0[0-5]:[0-5]\d|06:00)$/);
const night = z.strictObject({
  prepareAt: nightTime.optional(), lastOperationAt: nightTime.optional(), cutoffAt: nightTime.optional(),
  minReservePercent: z.number().int().min(defaultGoalNight.minReservePercent).max(95).optional(),
  maxAttempts: z.number().int().min(1).max(defaultGoalNight.maxAttempts).optional(),
  preferredProvider: z.string().refine((value) => isProviderName(value)).nullable().optional()
}).refine((value) => {
  const { prepareAt, lastOperationAt, cutoffAt } = completeGoalNight(value);
  return prepareAt <= lastOperationAt && lastOperationAt < cutoffAt;
});
const permissions = z.discriminatedUnion("preset", [
  z.strictObject({ preset: z.enum(goalPresetIds).exclude(["night"]) }),
  z.strictObject({ preset: z.literal("night"), night: night.optional() }),
  z.strictObject({ preset: z.literal("custom"), matrix: z.strictObject({
    read: open, create: open, edit: open, delete: open, tests: open, dependencies: open,
    sensitive_files: guarded, commit: guarded, push: guarded, merge: guarded, deploy: guarded
  }) })
]);

const approvalRequired = z.literal("external_approval");
const definitionSchema = z.strictObject({
  title: line(160),
  objective: text(4_000),
  criteria: z.array(criterion).min(1).max(30).refine((items) => unique(items.map((item) => item.id))),
  projectId: id,
  areaIds: z.array(id).max(20).refine(unique),
  priority: z.enum(taskPriorities),
  limits: z.strictObject({
    deadline: z.string().datetime({ offset: true })
      .refine((value) => Date.parse(value) < Date.parse("9999-01-01T00:00:00Z"))
      .transform((value) => new Date(value).toISOString()),
    maxTokens: z.number().int().min(1).max(1_000_000_000),
    maxAttempts: z.number().int().min(1).max(1_000),
    maxStepsWithoutProgress: z.number().int().min(1).max(100)
  }),
  allowedProviders: z.array(z.string().refine((value) => isProviderName(value))).min(1).max(20).refine(unique),
  routingStrategy: z.enum(routingStrategies),
  autonomyProfile: z.enum(goalAutonomyProfiles),
  permissions: permissions.optional(),
  outbound: z.strictObject({ commit: approvalRequired, push: approvalRequired, pull_request: approvalRequired })
    .default(() => ({ ...goalOutboundPolicy }))
}).refine((value) => {
  const preferred = goalNightSettings(value)?.preferredProvider ?? null;
  return preferred === null || value.allowedProviders.includes(preferred);
}, { path: ["permissions", "night", "preferredProvider"] });

const checkBase = { criterionId, definitionVersion: version, checkedAt: instant };
const checksSchema = z.array(z.discriminatedUnion("kind", [
  z.strictObject({ ...checkBase, kind: z.literal("command"), exitCode: z.number().int().nullable() }),
  z.strictObject({ ...checkBase, kind: z.literal("file"), exists: z.boolean() }),
  z.strictObject({ ...checkBase, kind: z.literal("operator_review"), accepted: z.boolean() }),
  z.strictObject({ ...checkBase, kind: z.literal("operator_confirmation"), accepted: z.boolean() })
])).max(30);

const transitionSchema = z.strictObject({
  to: z.enum(operatorGoalTargets), expectedRevision: version, reason: line(500).nullable().default(null)
});

const goalSchema = z.strictObject({
  schemaVersion: z.literal(goalSchemaVersion),
  id, revision: version, definitionVersion: version,
  definition: definitionSchema,
  status: z.enum(goalStatuses),
  statusReason: z.string().min(1).max(500).nullable(),
  statusChangedAt: instant,
  approval: z.strictObject({ definitionVersion: version, approvedAt: instant, policy: z.string().regex(/^[a-f0-9]{64}$/).optional() }).nullable(),
  usage: z.strictObject({ tokens: count, tokensComplete: z.boolean(), attempts: count, stepsWithoutProgress: count }),
  completion: z.strictObject({ completedAt: instant, checks: checksSchema }).nullable(),
  createdAt: instant, updatedAt: instant
});

/** Names the field but never repeats the received value, which may be sensitive. */
export function invalid(subject: string, issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }>): Error {
  const fields = [...new Set(issues.map(({ path }) => path.map(String).join(".") || "formato"))].slice(0, 5);
  return statusError(`${subject}: revise ${fields.join(", ")}.`, 400);
}

/** A definition typed by the operator. The deadline must still be ahead. */
export function parseGoalDefinition(input: unknown, now: Date): GoalDefinition {
  const result = definitionSchema.safeParse(input);
  if (!result.success) throw invalid("Meta inválida", result.error.issues);
  if (Date.parse(result.data.limits.deadline) <= now.getTime()) throw statusError("O prazo da meta precisa estar no futuro.", 400);
  return result.data;
}

export function parseGoalTransition(input: unknown): GoalTransitionRequest {
  const result = transitionSchema.safeParse(input);
  if (!result.success) throw invalid("Mudança de estado inválida", result.error.issues);
  return result.data;
}

/** For observations that crossed a process or storage boundary, before `transitionGoal`. */
export function parseGoalChecks(input: unknown): GoalCriterionCheck[] {
  const result = checksSchema.safeParse(input);
  if (!result.success) throw invalid("Verificação inválida", result.error.issues);
  return result.data;
}

export function createGoal(input: unknown, context: { id: string; now: Date }): GoalChange {
  const definition = parseGoalDefinition(input, context.now);
  if (!id.safeParse(context.id).success) throw statusError("Identificador de meta inválido.", 400);
  const at = context.now.toISOString();
  const goal: Goal = {
    schemaVersion: goalSchemaVersion, id: context.id, revision: 1, definitionVersion: 1, definition,
    status: "draft", statusReason: null, statusChangedAt: at, approval: null,
    usage: { tokens: 0, tokensComplete: true, attempts: 0, stepsWithoutProgress: 0 },
    completion: null, createdAt: at, updatedAt: at
  };
  return { goal, event: { goalId: goal.id, revision: 1, from: null, to: "draft", actor: "operator", reason: null, at } };
}

/** Only drafts are editable. Other states must return to draft first, which drops the approval. */
export function updateGoalDefinition(goal: Goal, input: unknown, expectedRevision: number, now: Date): GoalChange {
  if (expectedRevision !== goal.revision) throw conflict("A meta mudou. Recarregue antes de salvar.");
  if (goal.status !== "draft") throw conflict("Volte a meta para rascunho antes de editar.");
  const definition = parseGoalDefinition(input, now);
  if (definition.projectId !== goal.definition.projectId) throw conflict("Uma meta não muda de projeto.");
  const at = now.toISOString();
  const next: Goal = { ...goal, definition, revision: goal.revision + 1, definitionVersion: goal.definitionVersion + 1, approval: null, updatedAt: at };
  return { goal: next, event: { goalId: goal.id, revision: next.revision, from: "draft", to: "draft", actor: "operator", reason: null, at } };
}

/** Reads a stored record. Refuses one whose state is not backed by its approval or by its checks. */
export function restoreGoal(input: unknown): Goal {
  const result = goalSchema.safeParse(input);
  if (!result.success) throw new Error("Registro de meta inválido ou de outra versão.");
  const goal: Goal = result.data;
  const { status, completion } = goal;
  const approved = goal.approval?.definitionVersion === goal.definitionVersion;
  if (!approved && (status === "ready" || status === "running" || status === "paused" || status === "completed")) {
    throw new Error("Registro de meta inconsistente: falta a aprovação.");
  }
  if (!goal.statusReason && (status === "blocked" || status === "failed")) throw new Error("Registro de meta inconsistente: falta o motivo.");
  if ((status === "completed") !== (completion !== null)) throw new Error("Registro de meta inconsistente: conclusão sem verificação.");
  if (completion) {
    const states = evaluateGoalCriteria(goal, completion.checks, { since: goal.createdAt, until: completion.completedAt });
    if (completion.checks.length !== states.length || states.some(({ state }) => state !== "met")) {
      throw new Error("Registro de meta inconsistente: critérios não atendidos.");
    }
  }
  return goal;
}

/** Call when saving and again before planning or running: registrations change over time. */
export function assertGoalReferences(definition: GoalDefinition, references: GoalReferences): void {
  const { project } = references;
  if (!project || project.id !== definition.projectId) throw statusError("Projeto não encontrado.", 404);
  for (const areaId of definition.areaIds) {
    const area = references.areas.find((item) => item.id === areaId);
    if (!area || area.projectId !== project.id) throw statusError("Área não encontrada neste projeto.", 400);
    if (area.state !== "active") throw conflict("Uma das Áreas da meta não está disponível.");
  }
  if (definition.criteria.some((item) => item.kind !== "operator_review" && item.directoryId !== null && !project.directoryIds.includes(item.directoryId))) {
    throw statusError("Um critério aponta para uma pasta fora do projeto.", 400);
  }
  if (definition.allowedProviders.some((provider) => !references.providers.includes(provider))) {
    throw statusError("Um dos provedores permitidos não está cadastrado.", 400);
  }
}
