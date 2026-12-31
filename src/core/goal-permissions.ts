import type { AutonomyDecision } from "./autonomy-rules.js";
import type { GoalNightChoice } from "./goal-night.js";

/** What a goal may do, action by action. Pure and shared with the browser. No Node imports here. */

export const goalActions = ["read", "create", "edit", "delete", "tests", "dependencies", "sensitive_files", "commit", "push", "merge", "deploy"] as const;
export type GoalAction = (typeof goalActions)[number];
export type GoalPermissionMatrix = Readonly<Record<GoalAction, AutonomyDecision>>;

export const goalPresetIds = ["reading", "supervised", "development", "review", "night"] as const;
export type GoalPresetId = (typeof goalPresetIds)[number];
/** The choice stored in the definition of the goal. Only "custom" carries its own matrix, and only "night" its own limits. */
export type GoalPermissionChoice = { preset: Exclude<GoalPresetId, "night"> } | { preset: "night"; night?: GoalNightChoice | undefined } | { preset: "custom"; matrix: GoalPermissionMatrix };

/** No level can release these without a decision of the operator, not even a custom matrix. */
export const guardedGoalActions: ReadonlySet<GoalAction> = new Set<GoalAction>(["sensitive_files", "commit", "push", "merge", "deploy"]);
/** What the executor can do today. Everything else is refused, whatever the policies say. Writes only happen in the worktree of the goal. */
export const implementedGoalActions: ReadonlySet<GoalAction> = new Set<GoalAction>(["read", "create", "edit"]);
/** The host has the port of approvals. Off, what asks is refused. A host assembled without the port still refuses it. */
export const goalApprovalsAvailable: boolean = true;

const nothing: GoalPermissionMatrix = {
  read: "deny", create: "deny", edit: "deny", delete: "deny", tests: "deny", dependencies: "deny", sensitive_files: "deny",
  commit: "deny", push: "deny", merge: "deny", deploy: "deny"
};
export const goalPresets: Readonly<Record<GoalPresetId, { label: string; matrix: GoalPermissionMatrix }>> = {
  reading: { label: "Leitura", matrix: { ...nothing, read: "allow" } },
  supervised: { label: "Supervisionado", matrix: { ...nothing, read: "allow", create: "ask", edit: "ask", delete: "ask", tests: "ask", dependencies: "ask", commit: "ask", push: "ask" } },
  development: { label: "Desenvolvimento", matrix: { ...nothing, read: "allow", create: "allow", edit: "allow", delete: "ask", tests: "allow", dependencies: "ask", commit: "ask", push: "ask" } },
  review: { label: "Revisão", matrix: { ...nothing, read: "allow", tests: "allow" } },
  // Nobody is there to answer, so nothing asks.
  night: { label: "Madrugada", matrix: { ...nothing, read: "allow", create: "allow", edit: "allow", tests: "allow" } }
};

/** Goals saved before the presets have no choice, and are treated as reading. */
export function goalPermissionMatrix(choice: GoalPermissionChoice | undefined): GoalPermissionMatrix {
  if (!choice) return goalPresets.reading.matrix;
  return choice.preset === "custom" ? choice.matrix : goalPresets[choice.preset].matrix;
}

export const goalPermissionCatalog = {
  actions: goalActions.map((id) => ({ id, available: implementedGoalActions.has(id), requiresApproval: guardedGoalActions.has(id) })),
  presets: [...goalPresetIds.map((id) => ({ id, label: goalPresets[id].label, matrix: goalPresets[id].matrix })), { id: "custom" as const, label: "Personalizado", matrix: null }]
};

export type GoalPermissionLevel = "global" | "project" | "area" | "goal" | "step";
export interface GoalPermission {
  /** The strongest restriction among the levels. */
  configured: AutonomyDecision;
  /** The first level that imposed it, or the host. Null when nothing restricts. */
  limitedBy: GoalPermissionLevel | "host" | null;
  /** False while the executor cannot do it. */
  available: boolean;
  /** What is in force now: "deny" while the action is not available, or asks for an approval nobody can give yet. */
  decision: AutonomyDecision;
}
export type GoalPermissions = Record<GoalAction, GoalPermission>;

const rank: Readonly<Record<AutonomyDecision, number>> = { allow: 0, ask: 1, deny: 2 };
export const strongerDecision = (left: AutonomyDecision, right: AutonomyDecision): AutonomyDecision => rank[right] > rank[left] ? right : left;

/** A level only restricts: "allow" never undoes another one. An action no level mentions is denied. */
export function resolveGoalPermissions(levels: ReadonlyArray<{ level: GoalPermissionLevel; rules: Partial<GoalPermissionMatrix> }>): GoalPermissions {
  const resolve = (action: GoalAction): GoalPermission => {
    const guarded = guardedGoalActions.has(action);
    let configured: AutonomyDecision = guarded ? "ask" : "allow";
    let limitedBy: GoalPermission["limitedBy"] = guarded ? "host" : null;
    let mentioned = false;
    for (const { level, rules } of levels) {
      const decision = rules[action];
      if (!decision) continue;
      mentioned = true;
      if (rank[decision] > rank[configured]) { configured = decision; limitedBy = level; }
    }
    if (!mentioned) { configured = "deny"; limitedBy = "host"; }
    const available = implementedGoalActions.has(action);
    return { configured, limitedBy, available, decision: available && (configured !== "ask" || goalApprovalsAvailable) ? configured : "deny" };
  };
  return Object.fromEntries(goalActions.map((action) => [action, resolve(action)])) as GoalPermissions;
}
