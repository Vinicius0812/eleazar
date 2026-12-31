import type { AutonomyPolicy, EffectiveAutonomy } from "./autonomy-rules.js";
import type { ProviderName } from "./contracts.js";
import type { OutboundActionKind, TaskPriority } from "./control-room.js";
import type { GoalPermissionChoice, GoalPermissions } from "./goal-permissions.js";
import type { ProjectAreaStatus } from "./project-area.js";
import type { RoutingStrategy } from "./routing-intelligence-types.js";

/** JSON contracts of the goals, shared by the persistence, the local API and the browser. No Node imports here. */

/** Version of the stored record. Changing the shape of `Goal` requires a migration. */
export const goalSchemaVersion = 1;

export const goalStatuses = ["draft", "planning", "waiting_approval", "ready", "running", "paused", "blocked",
  "completed", "failed", "cancelled", "expired"] as const;
export type GoalStatus = (typeof goalStatuses)[number];

export type GoalAutonomyProfile = AutonomyPolicy["profile"];
export const goalAutonomyProfiles = ["supervised", "automatic", "advanced"] as const satisfies readonly GoalAutonomyProfile[];

/** Whoever moves a goal. Agents are not actors: what they say never changes a state. */
export const goalActors = ["operator", "host"] as const;
export type GoalActor = (typeof goalActors)[number];

interface CriterionBase { id: string; description: string }
/** `directoryId` null means the primary folder of the project. */
export type GoalCriterion =
  /** Run by the host without a shell, only after the operator approved the goal. */
  | CriterionBase & { kind: "command"; directoryId: string | null; executable: string; args: string[]; expectedExitCode: number }
  | CriterionBase & { kind: "file"; directoryId: string | null; path: string; expectation: "exists" | "absent" }
  /** Only the operator can confirm it. */
  | CriterionBase & { kind: "operator_review" };

/** What was observed, never a verdict. The core compares it with the criterion. */
export type GoalCriterionCheck = { criterionId: string; definitionVersion: number; checkedAt: string } & (
  | { kind: "command"; /** Null when the command did not finish. */ exitCode: number | null }
  | { kind: "file"; exists: boolean }
  | { kind: "operator_review"; accepted: boolean }
  /** The operator answered for a command or file that the host could not observe. The reason is in the recorded review. */
  | { kind: "operator_confirmation"; accepted: boolean }
);

export interface GoalLimits {
  /** UTC instant. */
  deadline: string;
  maxTokens: number;
  maxAttempts: number;
  /** Consecutive steps. */
  maxStepsWithoutProgress: number;
}

/** Nothing leaves the machine through a goal without a decision in `OutboundActionService`. */
export type GoalOutboundPolicy = Record<OutboundActionKind, "external_approval">;
export const goalOutboundPolicy: Readonly<GoalOutboundPolicy> = {
  commit: "external_approval", push: "external_approval", pull_request: "external_approval"
};

export interface GoalDefinition {
  title: string;
  objective: string;
  criteria: GoalCriterion[];
  projectId: string;
  /** Empty means the whole project. */
  areaIds: string[];
  priority: TaskPriority;
  limits: GoalLimits;
  allowedProviders: ProviderName[];
  routingStrategy: RoutingStrategy;
  /** May only restrict the effective policy of the project and Area, never widen it. */
  autonomyProfile: GoalAutonomyProfile;
  /** Absent in goals from before the presets, which only read. Also only restricts. */
  permissions?: GoalPermissionChoice | undefined;
  outbound: GoalOutboundPolicy;
}

export interface GoalUsage {
  /** Reported tokens. A floor while `tokensComplete` is false. */
  tokens: number;
  tokensComplete: boolean;
  attempts: number;
  stepsWithoutProgress: number;
}

export interface Goal {
  schemaVersion: typeof goalSchemaVersion;
  id: string;
  /** Grows with every write. Used for compare-and-swap. */
  revision: number;
  /** Grows only when the definition changes. Approvals and checks are bound to it. */
  definitionVersion: number;
  definition: GoalDefinition;
  status: GoalStatus;
  statusReason: string | null;
  statusChangedAt: string;
  /** `policy`: digest of the policies in force when it was approved. Absent in older approvals and in goals without a plan. */
  approval: { definitionVersion: number; approvedAt: string; policy?: string | undefined } | null;
  usage: GoalUsage;
  completion: { completedAt: string; checks: GoalCriterionCheck[] } | null;
  createdAt: string;
  updatedAt: string;
}

export interface GoalEvent {
  goalId: string;
  /** Revision produced by this event. */
  revision: number;
  /** Null on creation. Equal to `to` when only the definition changed. */
  from: GoalStatus | null;
  to: GoalStatus;
  actor: GoalActor;
  reason: string | null;
  at: string;
}
export interface GoalChange { goal: Goal; event: GoalEvent }

export interface GoalTransition {
  to: GoalStatus;
  actor: GoalActor;
  expectedRevision: number;
  reason: string | null;
  /** Required to complete, ignored otherwise. */
  checks?: readonly GoalCriterionCheck[];
  /** Set by the runs when only a verification is missing: spent tokens or attempts do not prevent it. The deadline does. */
  verifyOnly?: boolean;
}
/** What the local API accepts. The actor is always the operator, set by the server. */
export type GoalTransitionRequest = Pick<GoalTransition, "to" | "expectedRevision" | "reason">;

export type GoalLimitReached = "deadline" | "tokens" | "attempts" | "no_progress";
export type GoalCriterionState = "met" | "unmet" | "missing" | "stale";

/** Current registrations, resolved by the service, that a definition must match. */
export interface GoalReferences {
  project: { id: string; directoryIds: readonly string[] } | null;
  areas: readonly ProjectAreaStatus[];
  providers: readonly ProviderName[];
}

export interface GoalFilter { projectId?: string; statuses?: readonly GoalStatus[]; /** Archived goals only. Without it they are left out. */ archived?: boolean; limit: number }

export type GoalAuditAction = "created" | "defined" | "moved" | "usage" | "archived";
/** The stored event, with what the write did and the definition in force after it. */
export interface GoalAuditEvent extends GoalEvent { action: GoalAuditAction; definitionVersion: number }

/** Written before a prompt is sent, so an interrupted turn is never free. It stays open until the host closes it. */
export interface GoalReservation {
  id: string;
  goalId: string;
  definitionVersion: number;
  estimatedTokens: number;
  /** "released": proven not sent. */
  state: "open" | "settled" | "released";
  /** Null while open, when released, or when the provider did not report. The last one keeps the estimate committed. */
  reportedTokens: number | null;
  createdAt: string;
  closedAt: string | null;
}
export interface GoalReservationRequest {
  id: string;
  goalId: string;
  expectedRevision: number;
  /** For "planning" it is the ceiling the operator accepted. */
  estimatedTokens: number;
  /** Only valid while the goal is being planned. Absent: a turn of a running goal. */
  purpose?: "planning";
}
/** `progressed` null: the turn was not a step, as in a planning, so the consecutive count stays as it was. */
export type GoalReservationResult = { sent: false } | { sent: true; tokens: number | null; progressed: boolean | null };

/** Lot B. Goal and event are written in the same transaction; rows are read through `restoreGoal`. */
export interface GoalStore {
  createGoal(change: GoalChange): void;
  getGoal(id: string): Goal | null;
  listGoals(filter: GoalFilter): Goal[];
  /** False, with nothing written, when the stored revision is not `expectedRevision`. */
  replaceGoal(change: GoalChange, expectedRevision: number): boolean;
  listGoalEvents(goalId: string): GoalAuditEvent[];
  /** Every definition the goal had, oldest first. */
  listGoalDefinitions(goalId: string): Array<{ version: number; definition: GoalDefinition; createdAt: string }>;
  /** Only finished goals without an open reservation. Nothing is deleted. False when the revision is another one. */
  archiveGoal(id: string, expectedRevision: number, now: Date): boolean;
  /** Refuses with a conflict whatever could pass a limit of the goal. */
  reserveGoalTurn(request: GoalReservationRequest, now: Date): GoalReservation;
  /** Null when there is no such open reservation, so repeating it never counts twice. */
  closeGoalReservation(id: string, result: GoalReservationResult, now: Date): Goal | null;
  listGoalReservations(goalId: string): GoalReservation[];
}

/** One policy per Area; `areaId` null means the whole project. */
export type GoalAutonomy = Array<{ areaId: string | null; policy: EffectiveAutonomy }>;
/** The matrix of one Area, or of the whole project when `areaId` is null. */
export interface GoalPermissionScope { areaId: string | null; actions: GoalPermissions }
/** A definition that could be saved now. Nothing was written. */
export interface GoalValidation { definition: GoalDefinition; autonomy: GoalAutonomy; permissions: GoalPermissionScope[] }
/** A goal with what depends on the current registrations and clock. Reading it changes nothing. */
export interface GoalDetails {
  goal: Goal;
  archived: boolean;
  limitReached: GoalLimitReached | null;
  /** Why the project, an Area, a folder or a provider no longer matches the definition. */
  referenceIssue: string | null;
  /** Null while there is a `referenceIssue`. */
  autonomy: GoalAutonomy | null;
  /** Null while there is a `referenceIssue`. */
  permissions: GoalPermissionScope[] | null;
}
export interface GoalHistory {
  events: GoalAuditEvent[];
  definitions: Array<{ version: number; definition: GoalDefinition; createdAt: string }>;
}

/** Lot C. Inputs are untrusted JSON. Errors carry the HTTP status, as in `statusError`. */
export interface GoalService {
  create(input: unknown): Goal;
  get(id: string): Goal;
  list(filter: GoalFilter): Goal[];
  update(id: string, input: unknown, expectedRevision: number): Goal;
  /** Operator only. The host uses `transitionGoal` directly. */
  transition(id: string, input: unknown): Goal;
  events(id: string): GoalEvent[];
}
