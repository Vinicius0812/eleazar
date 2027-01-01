/**
 * JSON transport contracts of the local API, as the interface reads them. Types that are the same on both sides come
 * from src/core as types only, so no Node, database or provider code reaches the browser. The ones declared here are
 * deliberately looser (older hosts, offline fixtures, open lists of provider ids and kinds) or exist only in the
 * interface; contracts.compat.test.ts checks that what the core sends still fits them.
 */
import type { BudgetSettings, ConsumptionView } from "../../../../src/core/consumption-budget.js";
import type { EditPolicy, ProviderInstallation, ProviderPreferences, TokenUsage } from "../../../../src/core/contracts.js";
import type {
  AgentProfile, EditSuggestion, ExecutionEvent, ExecutionFileChange, ExecutionLimits, ExecutionLog as LogEntry, ExecutionStatus, LocalProject as Project, ProjectGitHistory,
  ProjectGitPreview as GitPreview, ProjectIsolation, ProviderPreferencesPatch, ProviderQuotaStatus, ProviderUsageSource, Skill, SkillSource, TaskOutboundAction, TaskPriority as Priority, TaskPullRequest, TaskStatus
} from "../../../../src/core/control-room.js";
import type { ConversationAttachment, ImageMime as ConversationImageType } from "../../../../src/core/conversation-attachments.js";
import type { Conversation, ConversationMode, ConversationSpace } from "../../../../src/core/conversations.js";
import type { ProjectArea, ProjectAreaStatus } from "../../../../src/core/project-area.js";
import type { PurposeDefaults } from "../../../../src/core/purpose-defaults.js";

export type {
  AgentProfile, Conversation, ConversationAttachment, ConversationImageType, ConversationMode, ConversationSpace, EditPolicy, EditSuggestion, ExecutionEvent, ExecutionFileChange,
  ExecutionLimits, ExecutionStatus, GitPreview, LogEntry, Priority, Project, ProjectArea, ProjectAreaStatus, ProjectGitHistory, ProjectIsolation, ProviderInstallation, ProviderPreferences,
  ProviderPreferencesPatch, ProviderQuotaStatus, ProviderUsageSource, PurposeDefaults, Skill, SkillSource, TaskOutboundAction, TaskPullRequest, TaskStatus, TokenUsage
};
export type { LocalProjectDirectory as ProjectDirectory, LogLevel, OutboundActionKind, OutboundActionTarget } from "../../../../src/core/control-room.js";
export type { Purpose, PurposeChoice } from "../../../../src/core/purpose-defaults.js";
export type { ExecutionCapability, ExecutionMode, ExecutionSettings, ExecutionSettingsView, ProviderExecutionCapabilities } from "../../../../src/core/execution-settings.js";
export interface ProjectBriefContent { objective: string; decisions: string; nextSteps: string; sourceTaskIds: string[]; }
export interface ProjectBrief extends ProjectBriefContent { projectId: string; revision: string; updatedAt: string; }
export interface ProjectBriefInput extends ProjectBriefContent { expectedRevision: string | null; }
export type TaskPurpose = "implementation" | "review" | "planning" | "research" | "testing" | "documentation";
export interface PurposeScopes { global: PurposeDefaults; project: PurposeDefaults; }
export interface OperationChoice { provider?: string; model?: string; }
export interface Task { profileGuidanceOnly?: true; areaId?: string; waitingForSlot?: true; id: string; projectId: string; targetDirectoryId: string | null; directoryIds: string[]; usesWorktree: boolean; title: string; prompt: string; priority: Priority; status: TaskStatus; kind: string; worktreePath: string | null; branch?: string | null; dispatchLease?: string | null; comparisonId?: string | null; pinnedAt?: string | null; agentProfileId?: string | null; skillIds?: string[]; createdAt: string; updatedAt: string; }
export interface SkillInput { name: string; description?: string; content: string; }
/** Files of a catalog import: a folder or loose files read as text, or a .zip in base64. */
export type CatalogImportSource = { files: Array<{ path: string; text: string }> } | { zipBase64: string };
export type CatalogImportStatus = "new" | "same" | "conflict";
export type CatalogConflictChoice = "skip" | "replace" | "duplicate";
export interface CatalogImportChange {
  field: "name" | "description" | "content" | "role" | "instructions" | "skills" | "provider" | "model";
  lines: Array<import("../../../../src/core/text-diff.js").DiffLine>;
  /** Part of the text looked like a secret and was left out. */
  redacted: boolean;
}
/**
 * `id`, `changes` and the names of the copy are absent in older hosts, which only take one choice for the whole import.
 * The copy gets the first of `duplicateNames` not used by an earlier duplicated item; `duplicateName` is the one when all are duplicated.
 */
export interface CatalogImportItem { id?: string; name: string; status: CatalogImportStatus; path: string; changes?: CatalogImportChange[]; duplicateName?: string; duplicateNames?: string[]; }
export interface CatalogImportPreview {
  revision?: string;
  skills: Array<CatalogImportItem & { origin: SkillSource }>;
  agents: Array<CatalogImportItem & { skills?: string[]; missingSkills: string[] }>;
  ignored: string[];
  warnings: string[];
}
/** Decisions by item, valid only for the preview with this revision. */
export interface CatalogImportReview { revision: string; decisions: Record<string, CatalogConflictChoice>; }
export interface CatalogImportResult {
  skills: { added: string[]; replaced: string[]; skipped: string[] };
  agents: { added: string[]; replaced: string[]; skipped: string[] };
  warnings: string[];
  skillsTotal: number;
  agentsTotal: number;
}
export interface CatalogUndoGroup {
  /** Added by the import. */
  removed: Array<{ id: string; name: string }>;
  /** Replaced by the import; `changes` go from the imported version back to the original. */
  restored: Array<{ id: string; name: string; changes: CatalogImportChange[] }>;
}
/** `blocked` lists why it cannot be undone now. The confirmation repeats `revision`. */
export type CatalogUndoPreview = { available: false } | {
  available: true; revision: string; importedAt: string; expiresAt: string; blocked: string[]; skills: CatalogUndoGroup; agents: CatalogUndoGroup;
};
export interface CatalogUndoResult { skills: { removed: number; restored: number }; agents: { removed: number; restored: number }; }
export interface AgentProfileInput { name: string; role?: string; instructions?: string; skillIds?: string[]; provider?: string | null; model?: string | null; }
export interface Run { id: string; taskId: string; provider: string | null; status: ExecutionStatus; startedAt: string | null; finishedAt: string | null; summary: string | null; prompt?: string | null; output?: string | null; usage?: TokenUsage | null; transport?: "acp" | "legacy" | null; model?: string | null; sessionId?: string | null; }
export interface ExecutionDetail { execution: Run; task: Task; project: Project; logs: LogEntry[]; files: ExecutionFileChange[]; history: Run[]; events?: ExecutionEvent[]; permissions?: ExecutionPermission[]; feedback?: import("../../../../src/core/routing-intelligence-types.js").ExecutionFeedback; }
export const terminalEventKinds: readonly string[] = ["completed", "failed", "cancelled", "interrupted"];
/**
 * A run is live while it is running and its task still holds a dispatch lease. The backend
 * parks such a task in `waiting_approval` while an ACP permission awaits a decision, so that
 * status alone does not mean scope approval. Legacy DTOs without `dispatchLease` fall back
 * to the running run itself, since a scope-approval task never has one.
 */
export function isLiveExecution(task: Task, run: Run): boolean {
  return run.taskId === task.id && run.status === "running" && task.dispatchLease !== null
    && (task.status === "planning" || task.status === "running" || task.status === "waiting_approval");
}
export interface ExecutionPermissionOption { id: string; name: string; kind: string; }
export interface ExecutionPermission { id: string; executionId: string; toolCallId: string; title: string; toolKind: string | null; toolName: string | null; locations: string[]; requiresElevation: boolean; options: ExecutionPermissionOption[]; status: "pending" | "selected" | "cancelled"; selectedOptionId: string | null; createdAt: string; resolvedAt: string | null; }
/** Provider id as registered in the host; the interface never lists providers on its own. */
export type AcpProvider = string;
/** Operational catalog of an ACP provider. `capabilities` is optional and only present when the backend announces it. */
export interface ProviderConfig { directoryId: string; runtime: { path: string; version: string; source: string }; protocolVersion: number; settings: Array<{ id: string; name: string; category: string | null; type: "select" | "boolean"; currentValue: string | boolean; options: Array<{ id: string; name: string }> }>; models: Array<{ id: string; name: string }>; defaultModel: string | null; capabilities?: { loadSession?: boolean }; }
/** Kept for compatibility with the original Codex-only catalog. */
export type CodexConfig = ProviderConfig;
export type AutonomyAction = "read" | "create" | "edit";
export type AutonomyDecision = "allow" | "ask" | "deny";
export interface AutonomyPath { path: string; access: "read-only" | "review" | "deny"; }
export interface AutonomyPolicy {
  profile: "supervised" | "automatic" | "advanced";
  rules: Partial<Record<AutonomyAction, AutonomyDecision>>;
  paths: AutonomyPath[];
}
export interface EffectiveAutonomy extends AutonomyPolicy { rules: Record<AutonomyAction, AutonomyDecision>; }
export interface AutonomyScopes { global: AutonomyPolicy | null; project: AutonomyPolicy | null; area?: AutonomyPolicy | null; effective: EffectiveAutonomy | null; }
export interface ExecuteOptions { model?: string; sessionId?: string; editPolicy?: EditPolicy; }
export interface EventStreamOptions { afterId?: string | undefined; signal: AbortSignal; onEvent(event: ExecutionEvent): void; }
export interface PullRequestRefresh { pullRequests: TaskPullRequest[]; warnings: string[]; }
/** `confirmed`: sent from the review screen, so the host records and runs it in one step. */
export type OutboundActionInput = import("../../../../src/core/outbound-actions.js").OutboundActionInput & { confirmed?: boolean };
export type { CommitFileGroup } from "../../../../src/core/control-room.js";
export type ExecutionHistoryPage = import("../../../../src/core/control-room.js").ExecutionHistoryPage;
export type DirectPublishingDirectory = import("../../../../src/core/control-room.js").DirectPublishingDirectory;
export interface Approval { id: string; taskId: string; title: string; description: string; action: string; }
export interface ProviderUsageStatus { source: ProviderUsageSource; usedPercent: number | null; resetAt: string | null; windowDurationMins: number | null; totalTokens: number | null; lifetimeTokens: number | null; todayTokens: number | null; quota?: ProviderQuotaStatus | null; local?: import("../../../../src/core/consumption-budget.js").ProviderLocalUsage; budgets?: import("../../../../src/core/consumption-budget.js").BudgetStatus[]; credits?: import("../../../../src/core/control-room.js").ProviderCredits | null; }
/** Result of opening and closing one session of the provider, without a prompt. */
export interface ProviderVerification { connected: boolean; authenticated: boolean | null; detail: string; models: Array<{ id: string; name: string }>; defaultModel: string | null; checkedAt: string; }
export type ProviderLoginState = "idle" | "waiting" | "cancelling" | "checking" | "confirmed" | "unconfirmed" | "cancelled" | "expired" | "failed";
export interface ProviderStatus { leanExecution?: true; supportsAutonomy?: true; areaExecution?: true; supportedTasks?: string[]; supportsToolDenial?: boolean; installations?: ProviderInstallation[]; editPolicies?: readonly EditPolicy[]; provider: string; label: string; available: boolean; authenticated: boolean | null; version: string | null; detail: string; executable: { path: string; source: string } | null; transport: "acp" | "legacy"; roles: { implementer: boolean; reviewer: boolean }; login: { command: string; hint: string }; preferences: ProviderPreferences; verification: ProviderVerification | null; fetchedAt: string; updateCommand?: string; updateAvailability?: { state: "available" | "current"; version: string } | { state: "unavailable" }; interactiveLogin?: boolean; usage: ProviderUsageStatus; }
export interface ControlRoomSnapshot { projects: Project[]; tasks: Task[]; runs: Run[]; logs: LogEntry[]; approvals: Approval[]; actions?: TaskOutboundAction[]; pullRequests?: TaskPullRequest[]; }
/** New state of a project: directories with an `id` are kept (path fixed), the others are added, missing ones removed. */
export interface UpdateProjectInput { name: string; isolation?: ProjectIsolation; directories: Array<{ id?: string; name?: string; path?: string }>; }
export interface RegisterProjectInput { name: string; directories: Array<{ name?: string; path: string }>; isolation?: ProjectIsolation; }
/** Attempts of one comparison; an attempt that could not start stays queued and is listed in `errors`. */
export interface ComparisonStart { comparisonId: string; tasks: Task[]; errors: Array<{ taskId: string; provider: string; error: string }>; }
/** A request the operator runs often, saved to start new tasks from it. */
export interface TaskTemplate { id: string; name: string; title: string; prompt: string; kind: string | null; priority: Priority; projectId: string | null; createdAt: string; }
export interface TaskTemplateInput { name: string; title?: string; prompt: string; kind?: string; priority?: Priority; projectId?: string; }
/** "Criar e executar": who runs the new task right away (`auto` or a provider id) and how edits are approved. */
export interface TaskExecuteRequest extends OperationChoice { editPolicy?: EditPolicy; }
/** A task just created; `executionError` says why it was created but not started. */
export type CreatedTask = Task & { executionError?: string };
/** `scopeConfirmed`: the operator picked the folders in the form, so several folders need no second approval. */
export interface CreateTaskInput { projectId: string; targetDirectoryId: string; directoryIds: string[]; title: string; prompt: string; priority: Priority; kind?: string; agentProfileId?: string; skillIds?: string[]; scopeConfirmed?: boolean; }
/** `auto` or a registered provider id. */
export type ExecutionProvider = string;
export type ExplorerChangeKind = "added" | "modified" | "deleted" | "renamed" | "untracked";
/** Folder a task works in: its worktree, or the project folder when it runs in place. */
export interface ExplorerRoot { directoryId: string; areaId?: string; name: string; path: string; mode: "worktree" | "direct"; branch: string | null; isGitRepository: boolean; base: string | null; }
export interface ExplorerEntry { name: string; path: string; type: "file" | "directory" | "symlink" | "other"; size: number | null; change: ExplorerChangeKind | null; changedBelow: number; }
export interface ExplorerListing { root: ExplorerRoot; path: string; entries: ExplorerEntry[]; truncated: boolean; }
export interface ExplorerChange { path: string; previousPath: string | null; kind: ExplorerChangeKind; additions: number | null; deletions: number | null; preexisting?: boolean; }
export interface ExplorerSearch { root: ExplorerRoot; query: string; paths: string[]; truncated: boolean; }
export type GitPreviewInput = { kind: "commit"; files: string[]; title: string; body: string } | { kind: "push" };
export interface ExplorerChanges { root: ExplorerRoot; changes: ExplorerChange[]; warnings: string[]; }
export interface ExplorerSaveInput { content: string; revision: string | null; reviewed?: true; }
export interface EditSuggestionInput {
  directoryId: string; path: string; revision: string; selection: string; instruction: string;
  provider?: string; model?: string; reviewed?: true;
}
export interface ExplorerFile { root: ExplorerRoot; path: string; exists: boolean; size: number | null; binary: boolean; content: string | null; tooLarge: boolean; change: ExplorerChange | null; diff: string | null; diffTruncated: boolean; revision: string | null; editUnavailable: string | null; }

/** A bash shell the host runs in one of the project's folders. */
export interface TerminalSession { id: string; projectId: string; directoryId: string; root: string; cwd: string; shell: string; startedAt: string; busy: boolean; exitCode: number | null; closed: boolean; }
export interface TerminalEvent { sessionId: string; sequence: number; id: string; kind: "input" | "stdout" | "stderr" | "done" | "exit"; text?: string; exitCode?: number | null; cwd?: string; createdAt: string; }
export interface TerminalStreamOptions { afterId?: string | undefined; signal: AbortSignal; onEvent(event: TerminalEvent): void; }

export type { CommitSuggestion } from "../../../../src/core/commit-message.js";

/** Main chat. The host adds the model in use and the ones it may offer to what the core stores. */
export interface ConversationSpaceSettings { space: ConversationSpace; model: string | null; defaultMode: ConversationMode; activeModel: string | null; models: Array<{ id: string; name: string }>; }
export interface AreaScope { projectId: string; areaId: string; }
export interface AreaFile { path: string; kind: "file" | "folder"; revision: string; }
export interface AreaTasks { tasks: Task[]; runs: Run[]; }
export interface AreaFileDiff { path: string; diff: string; truncated: boolean; base: "worktree" | "head"; }
export interface ConversationSendContext extends OperationChoice {
  images?: { name: string; mimeType: ConversationImageType; data: string }[];
  references?: import("./chat-reference-types.js").ChatReference[];
  projectBriefRevision?: string;
  areaId?: string;
  includeReferenceContents?: boolean;
}
export interface TaskProposal { areaId?: string; id: string; projectId: string; targetDirectoryId: string; directoryIds: string[]; title: string; prompt: string; agent: string; status: "proposed" | "executed" | "dismissed"; taskId: string | null; attachments?: ConversationAttachment[]; references?: import("./chat-reference-types.js").ChatReference[]; }
export interface ConversationMessage { id: string; conversationId: string; role: "user" | "assistant"; mode: ConversationMode; kind: "text" | "proposals" | "redirect"; content: string; proposals: TaskProposal[]; status: "streaming" | "done" | "failed" | "cancelled"; error: string | null; createdAt: string; updatedAt: string; attachments?: ConversationAttachment[]; references?: import("./chat-reference-types.js").ChatReference[]; briefSourceTaskIds?: string[]; model?: string; provider?: string; usage?: TokenUsage; }
export type GroupChatMode = "demo" | "live" | "cli";
export type GroupProvider = "claude" | "codex";
export type GroupCliProvider = "claude" | "codex" | "antigravity";
export interface GroupAssignment { provider: GroupProvider; task: string; }
export interface GroupCliAssignment { provider: GroupCliProvider; task: string; model: string; }
export interface GroupCliProviderOption { id: GroupCliProvider; label: string; reason?: string; available?: boolean; models?: Array<{ id: string; name: string }>; }
export interface GroupChatOptions {
  demo: boolean;
  live: boolean;
  providers: Array<{ id: GroupProvider; label: string }>;
  cli?: { state: "available" | "blocked"; providers: ReadonlyArray<GroupCliProviderOption> };
}
export type {
  ApproveCoordinationInput, CoordinationAreaReview, CoordinationDecisionKind, CoordinationIndex, CoordinationIndexFilter, CoordinationRunSummary, CoordinationStep, CoordinationSummary,
  CoordinationParticipant,CoordinationPlan, CoordinationReport, CoordinationResult, CoordinationReview,
  CoordinationRun, CoordinationSeverity, CoordinationSubtask, CoordinationView, CoordinationWrite, CoordinationWriteGrant, CoordinationWriteRecord, CreateCoordinationInput,
  DecideCoordinationInput, SaveCoordinationInput
} from "../../../../src/core/coordination-types.js";
export type {
  MemoryKind, MemoryRef, MemoryStatus, MemorySuggestionResult, ProjectMemoryView, SaveMemoryInput, UsedMemory
} from "../../../../src/core/project-memory-types.js";
export type { BudgetPeriod, BudgetRule, BudgetScope, BudgetSettings, BudgetStatus, ConsumptionView, ProviderLocalUsage } from "../../../../src/core/consumption-budget.js";
export type { TokenField, UsageGroup, UsageHistory, UsageHistoryFilter, UsageItem, UsagePeriod, UsageRole, UsageState } from "../../../../src/core/usage-history-types.js";
export type {
  ExecutionFeedback, FeedbackRating, RoutingCandidate, RoutingCriterion, RoutingDecision, RoutingEstimate, RoutingEstimateFigure, RoutingEstimateOption, RoutingFallback, RoutingIndicator, RoutingParticipant, RoutingRecord, RoutingSettings, RoutingSettingsView, RoutingSimulation, RoutingSimulationInput, RoutingSimulationPlace, RoutingStrategy
} from "../../../../src/core/routing-intelligence-types.js";
export type { AutomationSchedule } from "../../../../src/core/automation-schedule.js";
export type {
  AutomationDefinition, AutomationLimits, AutomationReasonCode, AutomationRun, AutomationRunStatus, AutomationStatus, AutomationView
} from "../../../../src/core/automations.js";
export interface RoutingFilter { projectId?: string; areaId?: string; kind?: string; limit?: number }
export interface ConversationDetail { conversation: Conversation; messages: ConversationMessage[]; active: boolean; lastEventId: string | null; }
export interface ConversationEvent { conversationId: string; sequence: number; id: string; kind: "message" | "chunk" | "updated"; payload: { message?: ConversationMessage; messageId?: string; text?: string }; createdAt: string; }
export interface ConversationStreamOptions { afterId?: string | undefined; signal: AbortSignal; onEvent(event: ConversationEvent): void; }
export interface ProposalExecution { message: ConversationMessage; task: CreatedTask; executionError?: string; }
export type HostConnection =
  | { state: "ready"; info: import("../../../../src/core/control-room-host.js").ControlRoomHostInfo }
  | { state: "legacy" | "incompatible" | "unreachable"; serverVersion?: number };

export interface BrainContextPreviewData { projectId: string; areaId: string; mode: "preview-only"; bytes: number; digest: string; context: string; items: Array<{ path: string; kind: "note" | "profile" | "skill"; revision: string; bytes: number; content: string }> }
export interface ControlRoomClient {
  /** Goals: registration, plans and supervised execution. Absent in an older client. */
  goals?: import("./goal-client.js").GoalClient;
  previewBrainContext?(scope: AreaScope, references: readonly import("./chat-reference-types.js").ChatReference[]): Promise<BrainContextPreviewData>;
  checkHost?(): Promise<HostConnection>;
  restartHost?(): Promise<void>;
  pickPath?(options: { mode: "file" | "folder"; title: string; initial: string; extensions?: string[] }): Promise<string | null>;
  backupHost?(): Promise<import("../../../../src/core/control-room-host.js").ControlRoomBackupResult>;
  listConversations(scope?: AreaScope): Promise<Conversation[]>;
  listProjectAreas?(projectId: string): Promise<ProjectArea[]>;
  createProjectArea?(projectId: string, input: { name: string; path: string; directoryId: string }): Promise<ProjectArea>;
  /** Every Area of the project with its state, archived ones included. */
  listProjectAreaStatus?(projectId: string): Promise<ProjectAreaStatus[]>;
  relinkProjectArea?(scope: AreaScope, input: { path?: string; directoryId?: string }): Promise<ProjectAreaStatus>;
  archiveProjectArea?(scope: AreaScope): Promise<ProjectAreaStatus>;
  listAreaFiles?(scope: AreaScope, path?: string, query?: string): Promise<{ entries: AreaFile[]; truncated: boolean }>;
  getAreaTasks?(scope: AreaScope): Promise<AreaTasks>;
  getAreaFileDiff?(taskId: string, executionId: string, fileId: string): Promise<AreaFileDiff>;
  createConversation(input?: { title?: string; projectId?: string; areaId?: string; space?: ConversationSpace }): Promise<Conversation>;
  getConversationSpaceSettings(space: ConversationSpace, discover: boolean): Promise<ConversationSpaceSettings>;
  saveConversationSpaceSettings(space: ConversationSpace, input: Partial<Pick<ConversationSpaceSettings, "model" | "defaultMode">>): Promise<ConversationSpaceSettings>;
  getConversation(conversationId: string): Promise<ConversationDetail>;
  sendConversationMessage(conversationId: string, text: string, mode: ConversationMode, context?: ConversationSendContext): Promise<{ user: ConversationMessage; assistant: ConversationMessage }>;
  conversationImageUrl?(conversationId: string, imageId: string): string;
  /** Resolves when the stream ends; rejects on network/HTTP failure or abort. */
  streamConversationEvents(conversationId: string, options: ConversationStreamOptions): Promise<void>;
  getGroupChatOptions?(): Promise<GroupChatOptions>;
  sendGroupMessage?(conversationId: string, text: string, assignments: GroupAssignment[], confirmation?: { mode: "live"; confirmExternal: true }): Promise<void>;
  sendGroupCliMessage?(conversationId: string, text: string, assignments: GroupCliAssignment[], confirmation: { confirmExternal: true }): Promise<void>;
  /** Coordinations of every conversation, without answers or diffs. Optional like the ones below. */
  listCoordinationIndex?(filter: import("../../../../src/core/coordination-types.js").CoordinationIndexFilter): Promise<import("../../../../src/core/coordination-types.js").CoordinationIndex>;
  /** Executions of tasks and coordinations with their reported usage: totals and the items behind one of them. */
  getUsageHistory?(filter: import("../../../../src/core/usage-history-types.js").UsageHistoryFilter): Promise<import("../../../../src/core/usage-history-types.js").UsageHistory>;
  /** Stage of the consumption readings, the local budgets and their current state. The stage only changes in the terminal. */
  getConsumption?(): Promise<ConsumptionView>;
  /** Totals, timeline, comparison and groupings of the consumption center. */
  getConsumptionCenter?(filter: import("../../../../src/core/consumption-center-types.js").CenterFilter): Promise<import("../../../../src/core/consumption-center-types.js").ConsumptionCenter>;
  /** The same reading in a file, with every group. */
  exportConsumption?(filter: import("../../../../src/core/consumption-center-types.js").CenterFilter, format: "csv" | "json"): Promise<Blob>;
  saveBudgets?(budget: BudgetSettings): Promise<ConsumptionView>;
  /** A new version of a price. Earlier versions are never changed. */
  saveConsumptionPrice?(price: import("../../../../src/core/consumption-insights-types.js").PriceInput): Promise<unknown>;
  /** An amount really paid, typed by the operator. */
  saveConsumptionCharge?(charge: import("../../../../src/core/consumption-insights-types.js").ChargeInput): Promise<unknown>;
  removeConsumptionCharge?(id: number): Promise<unknown>;
  /** Scheduled read-only analyses. Created disabled; an edit is refused when `revision` is no longer the current one. */
  listAutomations?(): Promise<import("../../../../src/core/automations.js").AutomationView[]>;
  createAutomation?(input: import("../../../../src/core/automations.js").AutomationDefinition): Promise<import("../../../../src/core/automations.js").AutomationView>;
  updateAutomation?(id: string, revision: number, changes: Omit<import("../../../../src/core/automations.js").AutomationDefinition, "projectId">): Promise<import("../../../../src/core/automations.js").AutomationView>;
  activateAutomation?(id: string): Promise<import("../../../../src/core/automations.js").AutomationView>;
  pauseAutomation?(id: string): Promise<import("../../../../src/core/automations.js").AutomationView>;
  runAutomation?(id: string): Promise<import("../../../../src/core/automations.js").AutomationRun>;
  /** Newest first; `before` is the id of the last run already read. */
  listAutomationRuns?(id: string, page?: { limit?: number; before?: string }): Promise<import("../../../../src/core/automations.js").AutomationRun[]>;
  /** Routing intelligence. The ranking is the choice Automático would make now; nothing is started. */
  getRoutingSettings?(projectId?: string, kind?: TaskPurpose): Promise<import("../../../../src/core/routing-intelligence-types.js").RoutingSettingsView>;
  /** Null removes the choice of the scope: the project inherits, the global returns to the initial values. */
  saveRoutingSettings?(settings: import("../../../../src/core/routing-intelligence-types.js").RoutingSettings | null, projectId?: string, kind?: TaskPurpose): Promise<import("../../../../src/core/routing-intelligence-types.js").RoutingSettingsView>;
  /** An older host answers without the estimate. */
  getRoutingRanking?(filter: RoutingFilter): Promise<import("../../../../src/core/routing-intelligence-types.js").RoutingRecord & { estimate?: import("../../../../src/core/routing-intelligence-types.js").RoutingEstimate }>;
  /** The choice for a hypothetical task, beside the current one. Nothing is saved and no provider is asked. */
  simulateRouting?(filter: RoutingFilter, input: import("../../../../src/core/routing-intelligence-types.js").RoutingSimulationInput): Promise<import("../../../../src/core/routing-intelligence-types.js").RoutingSimulation>;
  listRoutingDecisions?(filter: RoutingFilter): Promise<{ items: import("../../../../src/core/routing-intelligence-types.js").RoutingDecision[] }>;
  rateExecution?(executionId: string, rating: import("../../../../src/core/routing-intelligence-types.js").FeedbackRating | null): Promise<{ feedback: import("../../../../src/core/routing-intelligence-types.js").ExecutionFeedback | null }>;
  /** Multi-agent plans of a Code conversation. Optional for older hosts and offline fixtures. */
  listCoordinations?(conversationId: string): Promise<import("../../../../src/core/coordination-types.js").CoordinationView[]>;
  createCoordination?(conversationId: string, input: import("../../../../src/core/coordination-types.js").CreateCoordinationInput): Promise<import("../../../../src/core/coordination-types.js").CoordinationView>;
  saveCoordinationPlan?(conversationId: string, id: string, input: import("../../../../src/core/coordination-types.js").SaveCoordinationInput): Promise<import("../../../../src/core/coordination-types.js").CoordinationView>;
  /** Runs exactly the approved revision. Repeating the call never sends it twice. */
  approveCoordination?(conversationId: string, id: string, input: import("../../../../src/core/coordination-types.js").ApproveCoordinationInput): Promise<import("../../../../src/core/coordination-types.js").CoordinationView>;
  cancelCoordination?(conversationId: string, id: string, subtaskId?: string): Promise<import("../../../../src/core/coordination-types.js").CoordinationView>;
  /** Records the operator's decision about one reviewed diff. It never publishes. */
  decideCoordination?(conversationId: string, id: string, input: import("../../../../src/core/coordination-types.js").DecideCoordinationInput): Promise<import("../../../../src/core/coordination-types.js").CoordinationView>;
  listAreaReviews?(projectId: string, areaId: string): Promise<import("../../../../src/core/coordination-types.js").CoordinationAreaReview[]>;
  /** Records pending suggestions from a finished run. Repeating it never duplicates them. */
  suggestMemories?(conversationId: string, coordinationId: string, runId: string): Promise<import("../../../../src/core/project-memory-types.js").MemorySuggestionResult>;
  /** Every memory of the project, in any status and scope, for review. */
  listProjectMemories?(projectId: string): Promise<import("../../../../src/core/project-memory-types.js").ProjectMemoryView[]>;
  /** Approved memories of exactly one scope; null is the whole project. */
  listUsableMemories?(projectId: string, areaId: string | null): Promise<import("../../../../src/core/project-memory-types.js").ProjectMemoryView[]>;
  getProjectMemoryHistory?(projectId: string, memoryId: string): Promise<import("../../../../src/core/project-memory-types.js").ProjectMemoryView[]>;
  saveProjectMemory?(projectId: string, memoryId: string, input: import("../../../../src/core/project-memory-types.js").SaveMemoryInput): Promise<import("../../../../src/core/project-memory-types.js").ProjectMemoryView>;
  cancelConversation(conversationId: string, messageId?: string): Promise<void>;
  deleteConversation(conversationId: string): Promise<void>;
  /** Sends the request behind a redirect card to the coordinator, with the conversation as context. */
  redirectConversation(conversationId: string, messageId: string): Promise<{ user: ConversationMessage; assistant: ConversationMessage }>;
  /** Executar on a proposal card: creates and starts the task (the same action as Criar e executar). */
  executeProposal(conversationId: string, proposalId: string, options?: { provider?: string; imageIds?: string[] }): Promise<ProposalExecution>;
  dismissProposal(conversationId: string, proposalId: string): Promise<ConversationMessage>;
  /** Ajustar: ties the card to the task the operator created from the detailed form. */
  linkProposal(conversationId: string, proposalId: string, taskId: string): Promise<ConversationMessage>;
  suggestCommit(taskId: string, choice?: OperationChoice): Promise<import("../../../../src/core/commit-message.js").CommitSuggestion>;
  getAutonomy(projectId?: string, areaId?: string): Promise<AutonomyScopes>;
  saveAutonomy(policy: AutonomyPolicy | null, projectId?: string, areaId?: string): Promise<AutonomyScopes>;
  /** Restricted mode and reasoning level. Optional for older hosts and offline fixtures. */
  getExecutionSettings?(projectId?: string): Promise<import("../../../../src/core/execution-settings.js").ExecutionSettingsView>;
  /** Replaces the whole scope; null restores the inheritance. */
  saveExecutionSettings?(settings: import("../../../../src/core/execution-settings.js").ExecutionSettings | null, projectId?: string): Promise<import("../../../../src/core/execution-settings.js").ExecutionSettingsView>;
  getPurposeDefaults(projectId?: string): Promise<PurposeScopes>;
  savePurposeDefaults(defaults: PurposeDefaults, projectId?: string): Promise<PurposeScopes>;
  getWorktreeCommitFiles?(taskId: string): Promise<import("../../../../src/core/control-room.js").CommitFileGroup[]>;
  getSnapshot(): Promise<ControlRoomSnapshot>;
  /** Runs newest first, without their output. Optional for older hosts and offline fixtures. */
  listExecutionHistory?(query: { taskId?: string; before?: number; limit?: number }): Promise<ExecutionHistoryPage>;
  getExecutionDetail(executionId: string): Promise<ExecutionDetail>;
  antigravityLogin?(action?: "start" | "cancel"): Promise<{ state: ProviderLoginState }>;
  getProviderStatuses(refresh?: boolean, setup?: boolean): Promise<ProviderStatus[]>;
  updateProviderCli?(provider: string, expectedVersion: string, expectedRelease: string): Promise<{ statuses: ProviderStatus[]; before: string; after: string | null }>;
  /** Opens and closes one session, without a prompt, to confirm connection and login. */
  verifyProvider(provider: string): Promise<ProviderStatus[]>;
  getExecutionLimits(): Promise<ExecutionLimits>;
  saveExecutionLimits(limits: ExecutionLimits): Promise<ExecutionLimits>;
  updateProvider(provider: string, patch: ProviderPreferencesPatch): Promise<ProviderStatus[]>;
  registerProject(input: RegisterProjectInput): Promise<Project>;
  updateProjectIsolation(projectId: string, isolation: ProjectIsolation): Promise<Project>;
  /** Optional for clients connected to older local hosts or offline fixtures. */
  getProjectBrief?(projectId: string): Promise<ProjectBrief | null>;
  saveProjectBrief?(projectId: string, input: ProjectBriefInput): Promise<ProjectBrief>;
  /** "Delegar sem perguntar" for the coordinator's proposals in this project. */
  updateProjectAutoDelegate(projectId: string, autoDelegate: boolean): Promise<Project>;
  updateProject(projectId: string, input: UpdateProjectInput): Promise<Project>;
  /** With `execute`, the host also starts the task (Criar e executar) and answers once it is claimed. */
  createTask(input: CreateTaskInput, execute?: TaskExecuteRequest | null): Promise<CreatedTask>;
  getProviderConfig(provider: AcpProvider, directoryId: string): Promise<ProviderConfig>;
  getCodexConfig(directoryId: string): Promise<CodexConfig>;
  executeTask(taskId: string, provider?: ExecutionProvider, options?: ExecuteOptions): Promise<Task>;
  /** Resolves true when the stream ended after a terminal event, false on any other end. Rejects on network/HTTP failure or abort. */
  streamExecutionEvents(executionId: string, options: EventStreamOptions): Promise<boolean>;
  cancelExecution(executionId: string): Promise<void>;
  respondPermission(executionId: string, permissionId: string, optionId: string): Promise<void>;
  retryTask(taskId: string): Promise<void>;
  listTemplates(): Promise<TaskTemplate[]>;
  createTemplate(input: TaskTemplateInput): Promise<TaskTemplate>;
  /** Removes a saved template and returns the ones left. */
  deleteTemplate(templateId: string): Promise<TaskTemplate[]>;
  /** Runs the same request with several agents, each in its own task and worktree. */
  startComparison(input: CreateTaskInput, providers: string[]): Promise<ComparisonStart>;
  /** Keeps one attempt and sets the other finished ones aside. */
  chooseComparisonAttempt(comparisonId: string, taskId: string): Promise<Task[]>;
  /** Continues a failed or interrupted turn with the same agent, reloading its session when possible. */
  resumeTask(taskId: string, editPolicy?: EditPolicy): Promise<Task>;
  /** Starts another turn on a finished task, in the same folder or worktree. */
  sendTaskMessage(taskId: string, prompt: string, editPolicy?: EditPolicy): Promise<Task>;
  requestTaskAction(taskId: string, input: OutboundActionInput): Promise<TaskOutboundAction>;
  getDirectPublishing?(taskId: string): Promise<DirectPublishingDirectory[]>;
  decideTaskAction(actionId: string, decision: "approve" | "reject"): Promise<TaskOutboundAction>;
  removeTaskWorktrees(taskId: string): Promise<Task>;
  /** Re-reads pull requests from GitHub: one task, or every task with a pushed branch. */
  refreshPullRequests(taskId?: string): Promise<PullRequestRefresh>;
  decideApproval(taskId: string, decision: "approve" | "reject"): Promise<void>;
  /** Read-only file explorer of a task. */
  getTaskFileRoots(taskId: string): Promise<ExplorerRoot[]>;
  suggestFileEdit(scope: "projects" | "tasks", id: string, input: EditSuggestionInput, areaId?: string): Promise<EditSuggestion>;
  listTaskFiles(taskId: string, directoryId: string, path?: string): Promise<ExplorerListing>;
  getTaskChanges(taskId: string, directoryId: string): Promise<ExplorerChanges>;
  getTaskFile(taskId: string, directoryId: string, path: string): Promise<ExplorerFile>;
  saveTaskFile(taskId: string, directoryId: string, path: string, input: ExplorerSaveInput): Promise<ExplorerFile>;
  searchTaskFiles(taskId: string, directoryId: string, query: string): Promise<ExplorerSearch>;
  pinTask(taskId: string, pinned: boolean): Promise<Task>;
  listSkills(): Promise<Skill[]>;
  /** The whole catalog as a .zip: skills/<nome>/SKILL.md and agents/<nome>.json. */
  exportCatalog(): Promise<{ blob: Blob; fileName: string }>;
  previewCatalogImport(source: CatalogImportSource): Promise<CatalogImportPreview>;
  importCatalog(source: CatalogImportSource, conflicts: CatalogConflictChoice, review?: CatalogImportReview): Promise<CatalogImportResult>;
  /** What undoing the last import would do. Reading it changes nothing. */
  previewCatalogUndo(): Promise<CatalogUndoPreview>;
  undoCatalogImport(revision: string): Promise<CatalogUndoResult>;
  createSkill(input: SkillInput): Promise<Skill>;
  updateSkill(skillId: string, input: SkillInput): Promise<Skill>;
  deleteSkill(skillId: string): Promise<Skill[]>;
  listAgents(): Promise<AgentProfile[]>;
  createAgent(input: AgentProfileInput): Promise<AgentProfile>;
  updateAgent(agentId: string, input: AgentProfileInput): Promise<AgentProfile>;
  deleteAgent(agentId: string): Promise<AgentProfile[]>;
  /** Deletes the task and its history; the host refuses while it runs or still owns a worktree. */
  deleteTask(taskId: string): Promise<void>;
  /** Address of the project's favicon (404 when it has none); optional for clients without one. */
  projectIconUrl?(projectId: string): string;
  listTerminals(projectId: string): Promise<TerminalSession[]>;
  openTerminal(projectId: string, directoryId: string): Promise<TerminalSession>;
  /** Writes one command line to the shell; the output arrives through the stream. */
  sendTerminalInput(sessionId: string, command: string): Promise<TerminalSession>;
  closeTerminal(sessionId: string): Promise<TerminalSession>;
  /** Resolves true when the shell exited, false when the stream ended for another reason. */
  streamTerminalEvents(sessionId: string, options: TerminalStreamOptions): Promise<boolean>;
  /** The same explorer over the project's own folders, compared with their HEAD. */
  getProjectGitHistory(projectId: string, directoryId: string, areaId?: string): Promise<ProjectGitHistory>;
  suggestProjectCommit(projectId: string, input: OperationChoice & { directoryId: string; files: string[]; context?: string }, areaId?: string): Promise<import("../../../../src/core/commit-message.js").CommitSuggestion>;
  previewProjectGit(projectId: string, input: GitPreviewInput & { directoryId: string }, areaId?: string): Promise<GitPreview>;
  confirmProjectGit(projectId: string, input: { directoryId: string; id: string }, areaId?: string): Promise<{ result: string }>;
  getProjectAreaPullRequest?(projectId: string, directoryId: string, areaId: string): Promise<{ branch: string; pullRequest: { number: number; url: string; state: "open" | "merged" | "closed"; isDraft: boolean } | null }>;
  getProjectFileRoots(projectId: string, areaId?: string): Promise<ExplorerRoot[]>;
  listProjectFiles(projectId: string, directoryId: string, path?: string, areaId?: string): Promise<ExplorerListing>;
  getProjectChanges(projectId: string, directoryId: string, areaId?: string): Promise<ExplorerChanges>;
  getProjectFile(projectId: string, directoryId: string, path: string, areaId?: string, reviewed?: boolean): Promise<ExplorerFile>;
  saveProjectFile(projectId: string, directoryId: string, path: string, input: ExplorerSaveInput, areaId?: string): Promise<ExplorerFile>;
  searchProjectFiles(projectId: string, directoryId: string, query: string, areaId?: string): Promise<ExplorerSearch>;
}
export const priorityOrder: Record<Priority, number> = { critical: 0, high: 1, normal: 2, low: 3 };
