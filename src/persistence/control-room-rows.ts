import type { ProviderPreferences, TokenUsage } from "../core/contracts.js";
import type {
  AgentProfile, ControlRoomTask, DelegationDecision, ExecutionEvent, ExecutionFileChange, ExecutionLog, ExecutionPermission, ExecutionSummary,
  LocalProject, LocalProjectDirectory, Skill, TaskExecution, TaskOutboundAction, TaskTransition
} from "../core/control-room.js";
import type { Conversation, ConversationMessage, ConversationSpace, TaskProposal } from "../core/conversations.js";
import type { ExecutionFeedback } from "../core/routing-intelligence-types.js";

/** Rows of the Control Room database as domain objects. Nothing here reads or writes the database. */
export type Row = Record<string, unknown>;

export const isPresent = <T>(value: T | null): value is T => value !== null;
export const stringValue = (row: Row, key: string): string => String(row[key]);
export const nullableString = (row: Row, key: string): string | null => row[key] === null ? null : String(row[key]);

/** Rows by the value of one column, each group in the order of the query. */
export function groupRows(rows: readonly unknown[], key: string): Map<string, Row[]> {
  const groups = new Map<string, Row[]>();
  for (const row of rows as readonly Row[]) {
    const id = stringValue(row, key);
    const group = groups.get(id);
    if (group) group.push(row); else groups.set(id, [row]);
  }
  return groups;
}

export const mapFeedback = (row: Row): ExecutionFeedback | null => typeof row.rating === "string"
  ? { rating: row.rating as ExecutionFeedback["rating"], updatedAt: stringValue(row, "updated_at") } : null;

export function mapConversation(row: unknown): Conversation | null {
  if (!row) return null;
  const item = row as Row;
  return { id: stringValue(item, "id"), title: stringValue(item, "title"), projectId: nullableString(item, "project_id"),
    ...(typeof item.area_id === "string" ? { areaId: item.area_id } : {}),
    space: stringValue(item, "space") as ConversationSpace,
    createdAt: stringValue(item, "created_at"), updatedAt: stringValue(item, "updated_at") };
}
export function mapConversationMessage(row: unknown): ConversationMessage | null {
  if (!row) return null;
  const item = row as Row;
  let proposals: TaskProposal[] = [];
  let context: Pick<ConversationMessage, "attachments" | "references" | "contextRequiresReview" | "briefSourceTaskIds"> = {};
  try {
    const parsed = JSON.parse(stringValue(item, "context_json")) as typeof context;
    if (Array.isArray(parsed?.attachments) && parsed.attachments.length) context = { attachments: parsed.attachments };
    if (Array.isArray(parsed?.references) && parsed.references.length) context.references = parsed.references;
    if (parsed?.contextRequiresReview === true) context.contextRequiresReview = true;
    if (Array.isArray(parsed?.briefSourceTaskIds) && parsed.briefSourceTaskIds.length) context.briefSourceTaskIds = parsed.briefSourceTaskIds;
  } catch { /* older messages have no context */ }
  try { const parsed: unknown = JSON.parse(stringValue(item, "proposals_json")); if (Array.isArray(parsed)) proposals = parsed as TaskProposal[]; } catch { proposals = []; }
  const usage = parseUsage(nullableString(item, "usage_json"));
  return { id: stringValue(item, "id"), conversationId: stringValue(item, "conversation_id"), role: stringValue(item, "role") as ConversationMessage["role"],
    mode: stringValue(item, "mode") as ConversationMessage["mode"], kind: stringValue(item, "kind") as ConversationMessage["kind"], content: stringValue(item, "content"),
    proposals, status: stringValue(item, "status") as ConversationMessage["status"], error: nullableString(item, "error"),
    createdAt: stringValue(item, "created_at"), updatedAt: stringValue(item, "updated_at"), ...context,
    ...(typeof item.model === "string" ? { model: item.model } : {}),
    ...(typeof item.provider === "string" ? { provider: item.provider } : {}), ...(usage ? { usage } : {}) };
}
export function mapProject(row: unknown, directories: LocalProjectDirectory[]): LocalProject | null {
  if (!row) return null; const item = row as Row;
  return { id: stringValue(item, "id"), name: stringValue(item, "name"), path: stringValue(item, "path"), directories, isolation: item.isolation === "direct" ? "direct" : "worktree", autoDelegate: item.auto_delegate === 1, createdAt: stringValue(item, "created_at") };
}
export function mapDirectory(row: unknown): LocalProjectDirectory | null {
  if (!row) return null; const item = row as Row;
  return { id: stringValue(item, "id"), name: stringValue(item, "name"), path: stringValue(item, "path"), createdAt: stringValue(item, "created_at"), isGitRepository: Boolean(item.is_git_repository) };
}
export function mapTask(row: unknown, directoryIds: string[], branch: string | null): ControlRoomTask | null {
  if (!row) return null; const item = row as Row;
  return { id: stringValue(item, "id"), projectId: stringValue(item, "project_id"), targetDirectoryId: nullableString(item, "target_directory_id"), directoryIds, usesWorktree: Boolean(item.uses_worktree), title: stringValue(item, "title"), prompt: stringValue(item, "prompt"),
    priority: stringValue(item, "priority") as ControlRoomTask["priority"], status: stringValue(item, "status") as ControlRoomTask["status"],
    kind: stringValue(item, "kind") as ControlRoomTask["kind"], worktreePath: nullableString(item, "worktree_path"), branch, dispatchLease: nullableString(item, "dispatch_lease"),
    ...(item.status === "planning" && item.waiting_for_slot === 1 ? { waitingForSlot: true as const } : {}),
    ...(typeof item.area_id === "string" ? { areaId: item.area_id } : {}),
    ...(typeof item.coordination_run_id === "string" ? { coordinationRunId: item.coordination_run_id } : {}),
    ...(item.comparison_id ? { comparisonId: stringValue(item, "comparison_id") } : {}),
    ...(item.pinned_at ? { pinnedAt: stringValue(item, "pinned_at") } : {}),
    ...(item.agent_profile_id ? { agentProfileId: stringValue(item, "agent_profile_id") } : {}),
    ...(item.profile_guidance_only === 1 ? { profileGuidanceOnly: true as const } : {}),
    ...(item.skill_ids_json ? { skillIds: JSON.parse(stringValue(item, "skill_ids_json")) as string[] } : {}), createdAt: stringValue(item, "created_at"), updatedAt: stringValue(item, "updated_at") };
}
export function mapExecution(row: unknown): TaskExecution | null {
  if (!row) return null; const item = row as Row;
  return { ...mapExecutionSummary(item), output: nullableString(item, "output") };
}
export function mapExecutionSummary(item: Row): ExecutionSummary {
  return { id: stringValue(item, "id"), taskId: stringValue(item, "task_id"), leaseId: nullableString(item, "lease_id"), provider: nullableString(item, "provider") as TaskExecution["provider"],
    status: stringValue(item, "status") as TaskExecution["status"], startedAt: nullableString(item, "started_at"), finishedAt: nullableString(item, "finished_at"), summary: nullableString(item, "summary"), prompt: nullableString(item, "prompt"), usage: parseUsage(nullableString(item, "usage_json")),
    transport: nullableString(item, "transport") as "acp" | "legacy" | null, model: nullableString(item, "model"), sessionId: nullableString(item, "session_id") };
}
export function mapEvent(row: unknown): ExecutionEvent | null {
  if (!row) return null; const item = row as Row;
  return { executionId: stringValue(item, "execution_id"), sequence: Number(item.sequence), id: `${stringValue(item, "execution_id")}:${Number(item.sequence)}`,
    kind: stringValue(item, "kind"), payload: JSON.parse(stringValue(item, "payload_json")) as Record<string, unknown>, createdAt: stringValue(item, "created_at") };
}
export function mapPermission(row: unknown): ExecutionPermission | null {
  if (!row) return null; const item = row as Row;
  return { id: stringValue(item, "id"), executionId: stringValue(item, "execution_id"), leaseId: stringValue(item, "lease_id"),
    toolCallId: stringValue(item, "tool_call_id"), title: stringValue(item, "title"),
    toolKind: nullableString(item, "tool_kind"), toolName: nullableString(item, "tool_name"),
    locations: JSON.parse(stringValue(item, "locations_json")) as string[], requiresElevation: Boolean(item.requires_elevation),
    options: JSON.parse(stringValue(item, "options_json")) as ExecutionPermission["options"],
    status: stringValue(item, "status") as ExecutionPermission["status"], selectedOptionId: nullableString(item, "selected_option_id"),
    createdAt: stringValue(item, "created_at"), resolvedAt: nullableString(item, "resolved_at") };
}
export function parseUsage(value: string | null): TokenUsage | null {
  if (!value) return null;
  try { const parsed: unknown = JSON.parse(value); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as TokenUsage : null; }
  catch { return null; }
}
export function mapExecutionFileChange(row: unknown): ExecutionFileChange | null {
  if (!row) return null; const item = row as Row;
  return { id: stringValue(item, "id"), executionId: stringValue(item, "execution_id"), directoryId: stringValue(item, "directory_id"), path: stringValue(item, "path"),
    kind: stringValue(item, "kind") as ExecutionFileChange["kind"], additions: item.additions === null ? null : Number(item.additions), deletions: item.deletions === null ? null : Number(item.deletions) };
}
export function mapLog(row: unknown): ExecutionLog | null {
  if (!row) return null; const item = row as Row;
  return { id: stringValue(item, "id"), executionId: stringValue(item, "execution_id"), level: stringValue(item, "level") as ExecutionLog["level"], message: stringValue(item, "message"), createdAt: stringValue(item, "created_at") };
}
export function mapDelegation(row: unknown): DelegationDecision | null {
  if (!row) return null; const item = row as Row;
  return { id: stringValue(item, "id"), taskId: stringValue(item, "task_id"), selectedProvider: nullableString(item, "selected_provider") as DelegationDecision["selectedProvider"], reason: stringValue(item, "reason"), candidates: JSON.parse(stringValue(item, "candidates_json")) as DelegationDecision["candidates"], requestedActions: JSON.parse(stringValue(item, "actions_json")) as DelegationDecision["requestedActions"], createdAt: stringValue(item, "created_at"),
    ...(typeof item.routing_json === "string" ? { routing: JSON.parse(item.routing_json) as NonNullable<DelegationDecision["routing"]> } : {}) };
}
export function mapTransition(row: unknown): TaskTransition | null {
  if (!row) return null; const item = row as Row;
  return { id: stringValue(item, "id"), taskId: stringValue(item, "task_id"), fromStatus: stringValue(item, "from_status") as TaskTransition["fromStatus"], fromDispatchLease: nullableString(item, "from_lease"), toStatus: stringValue(item, "to_status") as TaskTransition["toStatus"], actor: stringValue(item, "actor"), reason: nullableString(item, "reason"), createdAt: stringValue(item, "created_at") };
}
export function mapPreferences(item: Row): ProviderPreferences {
  return { enabled: Boolean(item.enabled), automatic: Boolean(item.automatic),
    executablePath: nullableString(item, "executable_path"), defaultModel: nullableString(item, "default_model"),
    ...(item.daily_token_budget !== null && item.daily_token_budget !== undefined ? { dailyTokenBudget: Number(item.daily_token_budget) } : {}) };
}
export function mapSkill(row: unknown): Skill | null {
  if (!row) return null; const item = row as Row;
  return { id: stringValue(item, "id"), slug: stringValue(item, "slug"), name: stringValue(item, "name"), description: stringValue(item, "description"),
    content: stringValue(item, "content"), source: stringValue(item, "source") as Skill["source"], sourcePath: nullableString(item, "source_path"),
    supportFiles: JSON.parse(stringValue(item, "support_files_json")) as string[], importedHash: nullableString(item, "imported_hash"),
    createdAt: stringValue(item, "created_at"), updatedAt: stringValue(item, "updated_at") };
}
export function mapAgentProfile(row: unknown): AgentProfile | null {
  if (!row) return null; const item = row as Row;
  return { id: stringValue(item, "id"), name: stringValue(item, "name"), role: stringValue(item, "role"), instructions: stringValue(item, "instructions"),
    skillIds: JSON.parse(stringValue(item, "skill_ids_json")) as string[], provider: nullableString(item, "provider"), model: nullableString(item, "model"),
    createdAt: stringValue(item, "created_at"), updatedAt: stringValue(item, "updated_at") };
}
export function mapOutboundAction(row: unknown): TaskOutboundAction | null {
  if (!row) return null; const item = row as Row;
  return { id: stringValue(item, "id"), taskId: stringValue(item, "task_id"), kind: stringValue(item, "kind") as TaskOutboundAction["kind"],
    status: stringValue(item, "status") as TaskOutboundAction["status"], title: nullableString(item, "title"), body: nullableString(item, "body"),
    targets: JSON.parse(stringValue(item, "targets_json")) as TaskOutboundAction["targets"], result: nullableString(item, "result"),
    requestedBy: stringValue(item, "requested_by"), createdAt: stringValue(item, "created_at"),
    decidedAt: nullableString(item, "decided_at"), finishedAt: nullableString(item, "finished_at") };
}
