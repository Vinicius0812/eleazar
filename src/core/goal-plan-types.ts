import type { ProviderName } from "./contracts.js";
import type { TaskPriority } from "./control-room.js";
import type { Goal, GoalAutonomy, GoalCriterion, GoalPermissionScope, GoalReferences } from "./goal-types.js";
import type { RoutingEstimateFigure } from "./routing-intelligence-types.js";
import type { WriteScope } from "./write-scope.js";

/** JSON contracts of the plan of a goal. No Node imports here. */

/** Version of the stored record. Changing the shape of `GoalPlan` requires a migration. */
export const goalPlanSchemaVersion = 1;
export const maxGoalPlanSteps = 30;

/** "Ready" is not stored: it is a pending step whose dependencies are all completed. */
export const goalStepStatuses = ["pending", "running", "completed", "failed", "blocked", "cancelled"] as const;
export type GoalStepStatus = (typeof goalStepStatuses)[number];

export const goalPlanOrigins = ["planner", "operator"] as const;
export type GoalPlanOrigin = (typeof goalPlanOrigins)[number];

/** With an Area, `path` is relative to it and `directoryId` is null. Without one, null means the primary folder. "." is the whole root. */
export interface GoalWriteTarget { areaId: string | null; directoryId: string | null; path: string }

/** Reading follows the policy. Nothing here can commit, push or widen the policy. */
export interface GoalStepPermissions {
  create: boolean;
  edit: boolean;
  /** Required when `create` or `edit` is true, empty otherwise. */
  targets: GoalWriteTarget[];
}

/** Ceilings of the step, adding up all its attempts. */
export interface GoalStepLimits { maxTokens: number; maxDurationMinutes: number; maxAttempts: number }

/** What a planner or the operator may propose. State is never part of a proposal. */
export interface GoalStepDefinition {
  id: string;
  title: string;
  description: string;
  instructions: string;
  projectId: string;
  /** Empty means the whole project, allowed only when the goal is not restricted to Areas. */
  areaIds: string[];
  dependsOn: string[];
  /** Criteria of the goal this step must satisfy. By reference, so a planner cannot restate them in a weaker form. */
  goalCriterionIds: string[];
  /** Additional criteria of the step itself. */
  criteria: GoalCriterion[];
  /** A hint for the router, not an assignment. `model` null leaves the model to it. */
  suggested: { provider: ProviderName; model: string | null } | null;
  /** Null when unknown. Never replaced by a guess. */
  estimates: { tokens: number | null; durationMinutes: number | null };
  limits: GoalStepLimits;
  permissions: GoalStepPermissions;
  priority: TaskPriority;
}
export interface GoalStep extends GoalStepDefinition { status: GoalStepStatus }

export interface GoalPlanProposal { summary: string; steps: GoalStepDefinition[] }

/** One version of a plan. A revision creates the next version and leaves this one as history. */
export interface GoalPlan {
  schemaVersion: typeof goalPlanSchemaVersion;
  goalId: string;
  /** Definition the plan was made for. Another one makes the plan obsolete. */
  goalDefinitionVersion: number;
  version: number;
  origin: GoalPlanOrigin;
  summary: string;
  steps: GoalStep[];
  createdAt: string;
}

export type GoalPlanIssueCode =
  | "unknown_dependency" | "cycle" | "redundant_dependency"
  | "uncovered_criterion" | "unknown_criterion" | "criterion_scope" | "repeated_criterion"
  | "duplicate_step" | "repeated_title" | "redundant_target"
  | "project_scope" | "area_scope" | "write_scope" | "write_conflict"
  | "policy_denied" | "policy_partial" | "sensitive_path" | "secret"
  | "provider" | "model"
  | "estimate" | "token_limit" | "attempt_limit" | "time_limit" | "serial_time";

/** Errors prevent the plan from being saved. Warnings are shown to whoever reviews it. */
export interface GoalPlanIssue { code: GoalPlanIssueCode; severity: "error" | "warning"; stepIds: string[]; message: string }

export interface GoalPlanAnalysis {
  issues: GoalPlanIssue[];
  /** Dependencies first, then priority, then the order of the plan. Empty when there is a cycle. */
  order: string[];
  /**
   * Steps of one group do not depend on each other. Only a potential: whoever runs them still decides, and must
   * consider that a step may read what another one of the group is writing.
   */
  parallelGroups: string[][];
  /** Time ceilings of the unfinished steps: with full parallelism and one at a time. Null when there is a cycle. */
  longestPathMinutes: number | null;
  serialMinutes: number;
}

/** Current registrations and policies, resolved by the host. */
export interface GoalPlanContext {
  now: Date;
  /** `project.directoryIds` in the registered order: the first one is the primary folder. */
  references: GoalReferences;
  /** From `goalPlanAutonomy`. A missing entry refuses the step. */
  autonomy: GoalAutonomy;
  /** Models announced by provider. A provider that is not listed has its suggested model left unchecked, with a warning. */
  models?: Readonly<Record<ProviderName, readonly string[]>>;
  /** Physical location, to find aliases and nested folders. Without it only the registered paths are compared. */
  resolveScope?: (target: GoalWriteTarget) => WriteScope | null;
}

export interface GoalPlanResult { plan: GoalPlan; analysis: GoalPlanAnalysis }

export interface GoalReadWriteRisk { writer: string; reader: string; message: string }
export interface GoalSchedule {
  /** Steps of one group neither depend on each other nor read what another one writes. Groups run one after the other. */
  safeParallelGroups: string[][];
  /** Independent steps that must not run together. They are the difference from `GoalPlanAnalysis.parallelGroups`. */
  readWriteRisks: GoalReadWriteRisk[];
  /** Time ceilings of the unfinished steps when the pairs above run one at a time. */
  safeMinutes: number;
}
export interface GoalStepForecast { tokens: RoutingEstimateFigure; /** Milliseconds. */ duration: RoutingEstimateFigure }
export interface GoalAvailable { tokens: number; attempts: number; minutes: number }

export interface GoalStepRecommendation {
  stepId: string;
  provider: ProviderName | null;
  model: string | null;
  manual: boolean;
  /** Why this agent, and where the ceiling came from. */
  reasons: string[];
  /** Without enough comparable executions `range` is null, never a guess. */
  forecast: GoalStepForecast;
}
export interface GoalPlannerRun {
  provider: ProviderName;
  model: string;
  reason: string;
  history: RoutingEstimateFigure;
  ceilingTokens: number;
  /** Null when it was not reported: the ceiling stays committed. */
  tokens: number | null;
  durationMs: number;
}

/** What was known when the version was saved. It is history: `GoalPlanView.analysis` has the current one. */
export interface GoalPlanReview {
  analysis: GoalPlanAnalysis;
  /** Folders of the project in order. The first one is what `directoryId` null meant. */
  directoryIds: string[];
  /** What may really run together. `analysis.parallelGroups` ignores reads. */
  schedule: GoalSchedule;
  /** Left in the goal, before and after the ceilings of the steps. */
  balance: { available: GoalAvailable; unallocatedTokens: number; unallocatedAttempts: number };
  recommendations: GoalStepRecommendation[];
  warnings: string[];
  /** Both null in a version written by the operator. */
  requestId: string | null;
  planner: GoalPlannerRun | null;
}
export interface GoalPlanRecord {
  plan: GoalPlan;
  review: GoalPlanReview;
  /** Revision of the goal produced when this version was saved. */
  goalRevision: number;
  reason: string | null;
}
export interface GoalPlanSummary {
  version: number;
  goalDefinitionVersion: number;
  goalRevision: number;
  origin: GoalPlanOrigin;
  requestId: string | null;
  reason: string | null;
  stepCount: number;
  createdAt: string;
}

export const goalPlanDecisions = ["approved", "rejected"] as const;
/** Always made by the operator, for one version of the plan and of the definition. */
export interface GoalPlanDecision {
  goalId: string;
  planVersion: number;
  definitionVersion: number;
  goalRevision: number;
  decision: (typeof goalPlanDecisions)[number];
  /** Required to reject. */
  reason: string | null;
  at: string;
}
export interface GoalPlanHistory { versions: GoalPlanSummary[]; decisions: GoalPlanDecision[] }
export interface GoalPlanView {
  goal: Goal;
  record: GoalPlanRecord | null;
  /** The definition of the goal changed after this version. */
  obsolete: boolean;
  /** Only while it is valid for this exact version and for the current policies. Approving starts nothing. */
  approval: GoalPlanDecision | null;
  /** With the current policies, folders and clock. Null without a plan, or when it no longer applies. */
  analysis: GoalPlanAnalysis | null;
  /** The matrix down to each step. Null together with `analysis`. */
  permissions: Array<{ stepId: string; scopes: GoalPermissionScope[] }> | null;
  /** A planner is answering now. */
  planning: boolean;
}

export interface GoalPlanSave { goalId: string; expectedRevision: number; /** Null for the first version. */ previousVersion: number | null; reason: string | null; now: Date }
export interface GoalPlanDecide extends Pick<GoalPlanDecision, "goalId" | "planVersion" | "definitionVersion" | "decision" | "reason"> { expectedRevision: number; now: Date }

/** Plan, event and state of the goal are written in one transaction, in which the callbacks also run. */
export interface GoalPlanStore {
  /** The latest version, or the one asked for. */
  getGoalPlan(goalId: string, version?: number): GoalPlanRecord | null;
  /** Oldest first. */
  listGoalPlans(goalId: string): GoalPlanSummary[];
  listGoalPlanDecisions(goalId: string): GoalPlanDecision[];
  /** The decision in force, or null. Whoever runs a goal must read it again before each step. */
  goalPlanApproval(goalId: string): GoalPlanDecision | null;
  /** Saves the next version and leaves the goal waiting for the operator. */
  saveGoalPlan(request: GoalPlanSave, build: (goal: Goal, current: GoalPlanRecord | null) => { plan: GoalPlan; review: GoalPlanReview }): Goal;
  /** `check` throws to refuse an approval. A rejection returns the goal to planning, or to draft after the deadline.
   * `policyOf` gives the digest recorded in the approval, read in the same transaction. */
  decideGoalPlan(request: GoalPlanDecide, check: (goal: Goal, record: GoalPlanRecord) => void, policyOf?: (goal: Goal) => string): Goal;
}
