import { autonomySettings } from "./autonomy.js";
import { previewAreaPolicy, previewPolicy, type AutonomyDecision, type AutonomyPath, type EffectiveAutonomy } from "./autonomy-rules.js";
import { goalPermissionMatrix, resolveGoalPermissions, strongerDecision, type GoalPermissionChoice } from "./goal-permissions.js";
import type { GoalStepDefinition } from "./goal-plan-types.js";
import type { GoalAutonomy, GoalAutonomyProfile, GoalDefinition, GoalPermissionScope } from "./goal-types.js";

type PolicyStore = Parameters<typeof autonomySettings>[0];
type Scope = Pick<GoalDefinition, "projectId" | "areaIds" | "autonomyProfile" | "permissions">;

const atLeastAsk = (decision: AutonomyDecision): AutonomyDecision => strongerDecision(decision, "ask");

/**
 * The profile and the permissions of a goal only restrict. "supervised" asks before every write; the other profiles add
 * nothing to what the project and the Area already decide. Without any configured policy a goal still asks before writing.
 */
export function restrictGoalAutonomy(base: EffectiveAutonomy | null, profile: GoalAutonomyProfile, permissions?: GoalPermissionChoice): EffectiveAutonomy {
  const restricted = restrictByProfile(base, profile);
  // Goals from before the presets keep the policy they were planned with. Their execution only reads.
  if (!permissions) return restricted;
  const { read, create, edit } = goalPermissionMatrix(permissions);
  return strictest(restricted, { profile: restricted.profile, rules: { read, create, edit }, paths: [] });
}

function restrictByProfile(base: EffectiveAutonomy | null, profile: GoalAutonomyProfile): EffectiveAutonomy {
  if (!base) return { profile: "supervised", rules: { read: "allow", create: "ask", edit: "ask" }, paths: [] };
  const paths = base.paths.map((item) => ({ ...item }));
  if (profile !== "supervised") return { profile: base.profile, rules: { ...base.rules }, paths };
  return {
    // An advanced policy keeps its name because it may carry denials that "supervised" does not have.
    profile: base.profile === "advanced" ? "advanced" : "supervised",
    rules: { read: base.rules.read, create: atLeastAsk(base.rules.create), edit: atLeastAsk(base.rules.edit) }, paths
  };
}

function strictest(left: EffectiveAutonomy, right: EffectiveAutonomy): EffectiveAutonomy {
  const pathRank = { review: 0, "read-only": 1, deny: 2 };
  const paths = new Map<string, AutonomyPath>();
  for (const item of [...left.paths, ...right.paths]) {
    const previous = paths.get(item.path);
    if (!previous || pathRank[item.access] > pathRank[previous.access]) paths.set(item.path, { ...item });
  }
  const rules = {
    read: strongerDecision(left.rules.read, right.rules.read), create: strongerDecision(left.rules.create, right.rules.create),
    edit: strongerDecision(left.rules.edit, right.rules.edit)
  };
  const same = rules.read === left.rules.read && rules.create === left.rules.create && rules.edit === left.rules.edit;
  return { profile: same ? left.profile : "advanced", rules, paths: [...paths.values()] };
}

/** A project may replace the global policy for the chat. With chosen permissions, a goal is also held by the global one. */
function basePolicy(store: PolicyStore, { projectId, permissions }: Scope, areaId: string | null): EffectiveAutonomy | null {
  const { global, effective } = areaId === null ? autonomySettings(store, projectId) : autonomySettings(store, projectId, areaId);
  const parent = permissions ? previewPolicy(global) : null;
  if (!parent || !effective) return effective;
  const area = areaId === null ? null : store.getArea(areaId);
  return strictest(effective, (area ? previewAreaPolicy(null, parent, area.path) : null) ?? parent);
}

/** Every policy a plan may need: a step can name an Area even when the goal covers the whole project. */
export function goalPlanAutonomy(store: PolicyStore, definition: Scope, projectAreaIds: readonly string[]): GoalAutonomy {
  const base = goalAutonomy(store, definition);
  return definition.areaIds.length || !projectAreaIds.length ? base : [...base, ...goalAutonomy(store, { ...definition, areaIds: [...projectAreaIds] })];
}

/** One policy per Area, or a single one for the whole project. Read it again before each step: it follows the current settings. */
export function goalAutonomy(store: PolicyStore, definition: Scope): GoalAutonomy {
  const { areaIds, autonomyProfile, permissions } = definition;
  const scopes: Array<string | null> = areaIds.length ? areaIds : [null];
  return scopes.map((areaId) =>
    ({ areaId, policy: restrictGoalAutonomy(basePolicy(store, definition, areaId), autonomyProfile, permissions) }));
}

/** The whole matrix, from the global policy down to the goal and, when given, to one step of its plan. */
export function goalPermissions(store: PolicyStore, definition: Scope, step?: Pick<GoalStepDefinition, "areaIds" | "permissions">): GoalPermissionScope[] {
  const { projectId } = definition;
  const scope = step ? { ...definition, areaIds: step.areaIds } : definition;
  return goalAutonomy(store, scope).map(({ areaId, policy }) => {
    const { global, project } = autonomySettings(store, projectId);
    const area = areaId === null ? null : autonomySettings(store, projectId, areaId).effective;
    return { areaId, actions: resolveGoalPermissions([
      { level: "global", rules: previewPolicy(global)?.rules ?? {} },
      { level: "project", rules: project ? previewPolicy(project, global)!.rules : {} },
      { level: "area", rules: area?.rules ?? {} },
      { level: "goal", rules: goalPermissionMatrix(definition.permissions) },
      { level: "goal", rules: policy.rules },
      ...(step ? [{ level: "step" as const, rules: { create: step.permissions.create ? "allow" as const : "deny" as const, edit: step.permissions.edit ? "allow" as const : "deny" as const } }] : [])
    ]) };
  });
}
