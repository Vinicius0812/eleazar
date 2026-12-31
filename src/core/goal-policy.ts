import { autonomySettings } from "./autonomy.js";
import type { AutonomyDecision, EffectiveAutonomy } from "./autonomy-rules.js";
import type { GoalAutonomyProfile, GoalDefinition } from "./goal-types.js";

const rank: Readonly<Record<AutonomyDecision, number>> = { allow: 0, ask: 1, deny: 2 };
const atLeastAsk = (decision: AutonomyDecision): AutonomyDecision => rank[decision] < rank.ask ? "ask" : decision;

/**
 * The profile of a goal only restricts. "supervised" asks before every write; the others add nothing to what the
 * project and the Area already decide. Without any configured policy a goal still asks before writing.
 */
export function restrictGoalAutonomy(base: EffectiveAutonomy | null, profile: GoalAutonomyProfile): EffectiveAutonomy {
  if (!base) return { profile: "supervised", rules: { read: "allow", create: "ask", edit: "ask" }, paths: [] };
  const paths = base.paths.map((item) => ({ ...item }));
  if (profile !== "supervised") return { profile: base.profile, rules: { ...base.rules }, paths };
  return {
    // An advanced policy keeps its name because it may carry denials that "supervised" does not have.
    profile: base.profile === "advanced" ? "advanced" : "supervised",
    rules: { read: base.rules.read, create: atLeastAsk(base.rules.create), edit: atLeastAsk(base.rules.edit) }, paths
  };
}

/** Every policy a plan may need: a step can name an Area even when the goal covers the whole project. */
export function goalPlanAutonomy(store: Parameters<typeof autonomySettings>[0],
  definition: Pick<GoalDefinition, "projectId" | "areaIds" | "autonomyProfile">, projectAreaIds: readonly string[]): ReturnType<typeof goalAutonomy> {
  const base = goalAutonomy(store, definition);
  return definition.areaIds.length || !projectAreaIds.length ? base : [...base, ...goalAutonomy(store, { ...definition, areaIds: [...projectAreaIds] })];
}

/** One policy per Area, or a single one for the whole project. Read it again before each step: it follows the current settings. */
export function goalAutonomy(store: Parameters<typeof autonomySettings>[0],
  definition: Pick<GoalDefinition, "projectId" | "areaIds" | "autonomyProfile">): Array<{ areaId: string | null; policy: EffectiveAutonomy }> {
  const { projectId, areaIds, autonomyProfile } = definition;
  if (!areaIds.length) return [{ areaId: null, policy: restrictGoalAutonomy(autonomySettings(store, projectId).effective, autonomyProfile) }];
  return areaIds.map((areaId) => ({ areaId, policy: restrictGoalAutonomy(autonomySettings(store, projectId, areaId).effective, autonomyProfile) }));
}
