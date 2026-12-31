import type { AutomationRun, AutomationRunStatus } from "./automations.js";
import type { BudgetCall } from "./consumption-budget.js";
import type { BudgetTurn, BudgetAdmission } from "./budget-admission.js";
import type { AgentRunResult, ProviderName, TokenUsage } from "./contracts.js";
import type { Conversation, ConversationMessage } from "./conversations.js";
import type { CoordinationTurn } from "./coordination-types.js";
import { consolidationOf, executionState, turnState } from "./usage-history.js";
import type { TokenField, UsageCoverage, UsageExecutionRow, UsagePlanningRow, UsageRunRow, UsageState } from "./usage-history-types.js";

/**
 * One record per call to a model, whatever started it. This module is pure: it reads no store, calls no provider and
 * decides nothing about budgets. See docs/contrato-consumo.md.
 */
export const consumptionOrigins = [
  "task", "automation", "coordination_write", "coordination_text", "coordination_planning", "coordination_review", "coordination_consolidation",
  "chat", "chat_coordinator", "group_chat", "editor_suggestion", "commit_suggestion", "cli_run", "cli_probe", "cross_review", "goal_planning", "goal_step"
] as const;
export type ConsumptionOrigin = (typeof consumptionOrigins)[number];

export type ConsumptionTokenField = TokenField | "cacheWrite";
export const consumptionTokenFields: readonly ConsumptionTokenField[] = ["total", "input", "output", "thinking", "cacheRead", "cacheWrite"];
/**
 * Null: not reported. Zero: reported as zero. The fields may overlap (`thinking` is inside `output` in Codex) and may
 * not cover the total, so they are never added to each other and a missing total is never calculated.
 */
export type ConsumptionTokens = Record<ConsumptionTokenField, number | null>;

export interface ConsumptionLinks {
  taskId?: string;
  executionId?: string;
  automationId?: string;
  automationRunId?: string;
  conversationId?: string;
  messageId?: string;
  coordinationId?: string;
  coordinationRunId?: string;
  subtaskId?: string;
}

export interface ConsumptionRecord {
  /** Stable for one call or attempt, built from the id of the original record. Reading it again gives the same id. */
  id: string;
  origin: ConsumptionOrigin;
  /** "mirror": a copy or reference kept elsewhere, only used for what the primary record lacks. */
  source: "primary" | "mirror";
  provider: ProviderName | null;
  /** "api": the group chat's HTTP mode, billed by key and outside the quota of the agent's account. */
  channel: "agent" | "api";
  model: string | null;
  projectId: string | null;
  areaId: string | null;
  links: ConsumptionLinks;
  state: UsageState;
  /** Start of the call or, without it, the best known time. Null when no time was recorded. */
  at: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  tokens: ConsumptionTokens;
  /** "reported" means at least one field; the total may still be unknown. */
  coverage: UsageCoverage;
}

type RecordFacts = Omit<ConsumptionRecord, "at" | "durationMs" | "tokens" | "coverage" | "channel" | "source"> &
  Partial<Pick<ConsumptionRecord, "channel" | "source">>;
interface RecordExtras { usage: unknown; recordedAt?: string | null; durationMs?: number; /** Overrides what the start time suggests. */ sent?: boolean }

const key = (...parts: string[]) => parts.map(encodeURIComponent).join(":");
/** Id of the record of one call, from the ids of the original record. */
export function consumptionId(kind: "execution" | "planning" | "text" | "review" | "consolidation" | "message" | "call", ...ids: string[]): string {
  return key(kind, ...ids);
}

/** Where the calls without a record of their own are written. Without a sink nothing is recorded. */
export interface ConsumptionSink {
  record(records: readonly ConsumptionRecord[]): void;
  /** Why a local budget refuses this call, or null. Asked right before sending. */
  refusal?(call: BudgetCall): string | null;
}
export interface LateConsumptionStore {
  previewBudget?(turns: readonly BudgetTurn[]): BudgetAdmission;
  reserveBudget?(turn: BudgetTurn): BudgetAdmission;
  /** Figures that arrive after the call was closed. They only complete a record that has none. */
  addConsumptionUsage(id: string, usage: TokenUsage): boolean;
  /** Why a local budget refuses this call, or null. Always null before the unified budgets are activated. */
  budgetRefusal(call: BudgetCall): string | null;
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * Input outside the cache, for providers that count the cache inside the input. Undefined when the counts are missing,
 * invalid or contradictory, never zero. An omitted cache write is not discounted, so the result may still include it.
 */
export function uncachedInput(input: unknown, cacheRead: unknown, cacheWrite: unknown): number | undefined {
  const written = cacheWrite ?? 0;
  if (!isCount(input) || !isCount(cacheRead) || !isCount(written)) return undefined;
  const rest = input - cacheRead - written;
  return rest >= 0 ? rest : undefined;
}

/** Keeps only valid counts. Anything else, including a negative or fractional number, is unknown. */
export function consumptionTokens(value: unknown): ConsumptionTokens {
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const read = (field: ConsumptionTokenField): number | null => {
    const count = raw[field];
    return isCount(count) ? count : null;
  };
  return { total: read("total"), input: read("input"), output: read("output"), thinking: read("thinking"), cacheRead: read("cacheRead"), cacheWrite: read("cacheWrite") };
}

export const hasTokens = (tokens: ConsumptionTokens) => consumptionTokenFields.some((field) => tokens[field] !== null);

function record(facts: RecordFacts, { usage, recordedAt = null, durationMs, sent }: RecordExtras): ConsumptionRecord {
  const { state, startedAt, finishedAt } = facts;
  const tokens = consumptionTokens(usage);
  const elapsed = durationMs ?? (startedAt && finishedAt ? Date.parse(finishedAt) - Date.parse(startedAt) : Number.NaN);
  const active = state === "waiting" || state === "running";
  const started = sent ?? (startedAt !== null || state === "completed");
  return {
    channel: "agent", source: "primary", ...facts, tokens,
    at: startedAt ?? finishedAt ?? recordedAt,
    // The end of an interrupted call is when the host noticed it, not when the provider stopped.
    durationMs: !active && state !== "interrupted" && elapsed >= 0 ? elapsed : null,
    coverage: hasTokens(tokens) ? "reported" : active ? "pending" : started ? "unavailable" : "not_started"
  };
}

/** One attempt of a task. Pass the automation in `links` when it is known; otherwise its run completes the record on merge. */
export function executionConsumption(row: UsageExecutionRow, links: ConsumptionLinks = {}): ConsumptionRecord {
  return record({
    id: key("execution", row.id), origin: row.coordinated ? "coordination_write" : links.automationId ? "automation" : "task",
    provider: row.provider, model: row.model, projectId: row.projectId, areaId: row.areaId, links: { ...links, executionId: row.id },
    state: row.interrupted ? "interrupted" : executionState[row.status], startedAt: row.startedAt, finishedAt: row.finishedAt
  }, { usage: row.usage, recordedAt: row.updatedAt });
}

const automationState: Record<AutomationRunStatus, UsageState> = {
  dispatching: "waiting", running: "running", completed: "completed", failed: "failed", cancelled: "cancelled", interrupted: "interrupted", skipped: "cancelled", missed: "cancelled"
};

/** Mirror of the execution an automation started. Null when it never had one: nothing was sent. */
export function automationConsumption(run: AutomationRun, projectId: string | null): ConsumptionRecord | null {
  if (!run.executionId) return null;
  return record({
    id: key("execution", run.executionId), origin: "automation", source: "mirror", provider: run.provider, model: run.model, projectId, areaId: null,
    links: { automationId: run.automationId, automationRunId: run.id, executionId: run.executionId, ...(run.taskId ? { taskId: run.taskId } : {}) },
    state: automationState[run.status], startedAt: null, finishedAt: run.finishedAt
  }, { usage: run.usage, recordedAt: run.createdAt, sent: run.status !== "skipped" });
}

function turnConsumption(row: UsagePlanningRow | UsageRunRow, id: string, origin: ConsumptionOrigin, turn: CoordinationTurn, links: ConsumptionLinks = {},
  areaId = row.areaId): ConsumptionRecord {
  return record({
    id, origin, provider: turn.participant.provider, model: turn.participant.model, projectId: row.projectId, areaId,
    links: { conversationId: row.conversationId, coordinationId: row.coordinationId, ...links },
    state: turnState[turn.status], startedAt: turn.startedAt, finishedAt: turn.finishedAt
  }, { usage: turn.usage, ...(turn.notStarted ? { sent: false } : origin === "coordination_consolidation" ? { sent: true } : {}) });
}

export function planningConsumption(row: UsagePlanningRow): ConsumptionRecord {
  return turnConsumption(row, key("planning", row.coordinationId), "coordination_planning", row.turn);
}

/** Text turns, reviews and consolidation of one run. A write is only a mirror: its figures belong to its execution. */
export function coordinationRunConsumption(row: UsageRunRow): ConsumptionRecord[] {
  const { run } = row;
  const records = run.results.flatMap((result): ConsumptionRecord[] => {
    const subtask = run.plan.subtasks.find(({ id }) => id === result.subtaskId);
    if (!subtask) return [];
    const links = { coordinationRunId: run.id, subtaskId: subtask.id };
    const { review, write } = result;
    const areaId = write?.areaId ?? subtask.write?.areaId ?? row.areaId;
    const { provider, model } = subtask.participant;
    const own = { provider, model, projectId: row.projectId, state: turnState[result.status], startedAt: result.startedAt, finishedAt: result.finishedAt };
    const base = { conversationId: row.conversationId, coordinationId: row.coordinationId, ...links };
    return [
      ...(!subtask.write && result.startedAt ? [record({ ...own, id: key("text", run.id, subtask.id), origin: "coordination_text", areaId: row.areaId, links: base }, { usage: result.usage, sent: !result.notStarted })] : []),
      ...(write?.executionId ? [record({ ...own, id: key("execution", write.executionId), origin: "coordination_write", source: "mirror", areaId,
        links: { ...base, executionId: write.executionId, ...(write.taskId ? { taskId: write.taskId } : {}) } }, { usage: null })] : []),
      ...(review?.startedAt ? [record({ id: key("review", run.id, subtask.id), origin: "coordination_review", provider: review.reviewer.provider, model: review.reviewer.model,
        projectId: row.projectId, areaId, links: base, state: turnState[review.status], startedAt: review.startedAt, finishedAt: review.finishedAt }, { usage: review.usage, sent: !review.notStarted })] : [])
    ];
  });
  const consolidation = consolidationOf(run);
  return consolidation ? [...records, turnConsumption(row, key("consolidation", run.id), "coordination_consolidation", consolidation, { coordinationRunId: run.id })] : records;
}

const messageState: Record<ConversationMessage["status"], UsageState> = { streaming: "running", done: "completed", failed: "failed", cancelled: "cancelled" };

/**
 * One answer of the chat or of a group participant. Null for what the operator wrote and for demonstration replies.
 * `interrupted`: closed by the host at startup, which the message itself only shows as a failure.
 */
export function messageConsumption(message: ConversationMessage, conversation: Pick<Conversation, "projectId" | "areaId">, interrupted = false): ConsumptionRecord | null {
  if (message.role !== "assistant") return null;
  const group = /^(codex|claude|antigravity)-(cli|api|demo)$/.exec(message.provider ?? "");
  if (group?.[2] === "demo") return null;
  // A card with proposals is saved again when the operator acts on it, so its last update is not the end of the call.
  const finishedAt = message.status === "streaming" || message.kind === "proposals" ? null : message.updatedAt;
  return record({
    id: key("message", message.id), origin: group ? "group_chat" : message.mode === "coordinator" ? "chat_coordinator" : "chat",
    provider: group?.[1] ?? message.provider ?? null, channel: group?.[2] === "api" ? "api" : "agent", model: message.model ?? null,
    projectId: conversation.projectId, areaId: conversation.areaId ?? null, links: { conversationId: message.conversationId, messageId: message.id },
    state: interrupted ? "interrupted" : messageState[message.status], startedAt: message.createdAt, finishedAt
  }, { usage: message.usage });
}

/** A call that has no record of its own today. The caller creates `callId` once per attempt, before sending. */
export interface ConsumptionCall {
  callId: string;
  origin: Extract<ConsumptionOrigin, "editor_suggestion" | "commit_suggestion" | "cli_run" | "cli_probe" | "cross_review" | "goal_planning" | "goal_step">;
  model: string | null;
  projectId?: string | null;
  areaId?: string | null;
  links?: ConsumptionLinks;
  startedAt: string;
  finishedAt: string;
  cancelled?: boolean;
  /** False when the call was refused before reaching the provider. */
  sent?: boolean;
}

/** The same call while it is in progress, written before sending so that a crash still leaves it on record. */
export function startedCallConsumption(call: Omit<ConsumptionCall, "finishedAt" | "cancelled" | "sent">, provider: ProviderName): ConsumptionRecord {
  return record({
    id: key("call", call.callId), origin: call.origin, provider, model: call.model, projectId: call.projectId ?? null, areaId: call.areaId ?? null,
    links: call.links ?? {}, state: "running", startedAt: call.startedAt, finishedAt: null
  }, { usage: null });
}

export function callConsumption(call: ConsumptionCall, result: Pick<AgentRunResult, "provider" | "status" | "durationMs" | "usage">): ConsumptionRecord {
  return record({
    id: key("call", call.callId), origin: call.origin, provider: result.provider, model: call.model, projectId: call.projectId ?? null, areaId: call.areaId ?? null,
    links: call.links ?? {}, state: call.cancelled ? "cancelled" : result.status === "success" ? "completed" : "failed", startedAt: call.startedAt, finishedAt: call.finishedAt
  }, { usage: result.usage, durationMs: result.durationMs, sent: call.sent ?? true });
}

const progress: Record<UsageState, number> = { waiting: 0, running: 1, interrupted: 2, cancelled: 3, failed: 3, completed: 3 };
const reportedFields = ({ tokens }: ConsumptionRecord) => consumptionTokenFields.filter((field) => tokens[field] !== null).length;

/** Best record first. The last comparison only makes the order independent of how the records arrived. */
function preference(a: ConsumptionRecord, b: ConsumptionRecord): number {
  if (a.source !== b.source) return a.source === "primary" ? -1 : 1;
  const difference = progress[b.state] - progress[a.state] || Number(b.tokens.total !== null) - Number(a.tokens.total !== null) || reportedFields(b) - reportedFields(a);
  if (difference) return difference;
  const [left, right] = [JSON.stringify(a), JSON.stringify(b)];
  return left === right ? 0 : left < right ? -1 : 1;
}

function complete(best: ConsumptionRecord, other: ConsumptionRecord): ConsumptionRecord {
  // The figures always come whole from one reading: mixing two could describe a call that never happened.
  const adopts = !hasTokens(best.tokens) && hasTokens(other.tokens);
  const refused = best.coverage === "unavailable" && other.coverage === "not_started";
  const provider = best.provider ?? other.provider;
  return {
    ...best, provider, model: best.model ?? (provider === other.provider ? other.model : null),
    projectId: best.projectId ?? other.projectId, areaId: best.areaId ?? other.areaId, links: { ...other.links, ...best.links },
    // Only the automation run knows that it started this execution.
    origin: best.origin === "task" && other.origin === "automation" ? "automation" : best.origin,
    ...(adopts ? { tokens: other.tokens, coverage: "reported" as const } : refused ? { coverage: "not_started" as const } : {})
  };
}

/** One record per id, in any order and with any repetition. Figures of copies are never added. */
export function mergeConsumption(records: readonly ConsumptionRecord[]): ConsumptionRecord[] {
  const byId = new Map<string, ConsumptionRecord[]>();
  for (const item of records) {
    const same = byId.get(item.id);
    if (same) same.push(item); else byId.set(item.id, [item]);
  }
  return [...byId.values()].map((same) => [...same].sort(preference).reduce(complete));
}

export interface ConsumptionTotals {
  calls: number;
  /** `total` is null when no call reported the field; `reported` says how many did. */
  tokens: Array<{ field: ConsumptionTokenField; total: number | null; reported: number }>;
  /** Calls that may have consumed without a known total. While there are any, the total is only a minimum. */
  withoutTotal: number;
}

/** Merges first, so repeated records and mirrors count once. Each field is added only to itself. */
export function consumptionTotals(records: readonly ConsumptionRecord[]): ConsumptionTotals {
  const calls = mergeConsumption(records);
  return {
    calls: calls.length,
    tokens: consumptionTokenFields.map((field) => {
      const values = calls.flatMap(({ tokens }) => tokens[field] ?? []);
      return { field, total: values.length ? values.reduce((sum, value) => sum + value, 0) : null, reported: values.length };
    }),
    withoutTotal: calls.filter(({ tokens, coverage }) => tokens.total === null && coverage !== "not_started").length
  };
}
