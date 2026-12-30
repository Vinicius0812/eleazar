import type { TokenUsage } from "./contracts.js";
import type { ExecutionStatus } from "./control-room.js";
import type { CoordinationReport, CoordinationResult, CoordinationReview, CoordinationRun, CoordinationTurn } from "./coordination-types.js";

/** JSON contracts of the execution and usage history, shared with the browser. No Node imports here. */
export const usagePeriods = ["24h", "7d", "30d", "90d", "all"] as const;
export type UsagePeriod = (typeof usagePeriods)[number];

/** Filter value for executions whose provider or model was never recorded. No provider or model id can be this. */
export const unreportedFilter = "~";
export const maxUsageItems = 1_000;

/**
 * "task" is a turn of a regular task; the next five belong to a coordination. The others only exist in the unified
 * reading; the original records list an automation as a task and do not have the rest.
 */
export type UsageRole = "task" | "write" | "text" | "planning" | "review" | "consolidation" | "automation" | "chat" | "group_chat" | "suggestion" | "cli";
/** "interrupted": the host stopped before the end. It is never counted as a failure. */
export type UsageState = "waiting" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
/** "unavailable": started and ended without figures. It is not zero, which only a provider can report. */
export type UsageCoverage = "reported" | "unavailable" | "pending" | "not_started";
export type TokenField = Exclude<keyof TokenUsage, "cacheWrite">;

export const usageGroups = ["all", "completed", "failed", "cancelled", "interrupted", "active", "reported", "unavailable", "not_started", "duration",
  "tokens:total", "tokens:input", "tokens:output", "tokens:thinking", "tokens:cacheRead"] as const;
/** Only in the unified reading: the original one never showed what was written to the cache. */
export const cacheWriteGroup = "tokens:cacheWrite";
/** Names one total. Asking for it lists exactly the executions behind that number. */
export type UsageGroup = (typeof usageGroups)[number] | typeof cacheWriteGroup;

export interface UsageHistoryFilter {
  period?: UsagePeriod;
  projectId?: string;
  /** Needs the project of the same Area. */
  areaId?: string;
  provider?: string;
  model?: string;
  group?: UsageGroup;
  limit?: number;
}

/** One provider execution. It never carries prompts, answers, failure texts, paths or diffs. */
export interface UsageItem {
  id: string;
  role: UsageRole;
  state: UsageState;
  /** Start of the execution, or its end when it never started. The period filter uses it. Empty when no time was recorded. */
  at: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** Null while it runs, when a time is missing or after an interruption, whose real end is unknown. */
  durationMs: number | null;
  provider: string | null;
  model: string | null;
  projectId: string | null;
  areaId: string | null;
  areaName: string | null;
  /** Title of the task or subtask. Null for planning and consolidation, which only have the request. */
  title: string | null;
  /** Exactly what the provider reported. */
  usage: TokenUsage | null;
  coverage: UsageCoverage;
  /** "none": it never had a page, or what it belonged to was removed. */
  source: { kind: "execution"; executionId: string } | { kind: "coordination"; conversationId: string; coordinationId: string } |
    { kind: "conversation"; conversationId: string } | { kind: "none" };
}
export type UsageEntry = Omit<UsageItem, "areaName">;

export interface UsageTotals {
  /** Every execution of the filter: the sum of the five states below, and also of the four coverage counts. */
  executions: number;
  completed: number;
  failed: number;
  cancelled: number;
  interrupted: number;
  /** Waiting or running, so without a final measurement yet. */
  active: number;
  /** Coverage is reported / (reported + unavailable). */
  reported: number;
  unavailable: number;
  notStarted: number;
  /** `total` is null when no execution reported the field; `reported` says how many did. */
  tokens: Array<{ field: TokenField | "cacheWrite"; total: number | null; reported: number }>;
  duration: { ms: number; measured: number };
}

export interface UsageHistory {
  /** Present when it comes from the unified registry, which also has the chat, the groups, the suggestions and the CLI. */
  reading?: "unified";
  period: UsagePeriod;
  /** Null for the whole history. */
  since: string | null;
  readAt: string;
  totals: UsageTotals;
  /** What exists in the period, project and Area. Models follow the chosen provider. */
  options: { providers: string[]; models: string[] };
  group: UsageGroup;
  /** Newest first. */
  items: UsageItem[];
  /** Size of the group, including what is beyond the limit. */
  count: number;
}

export interface UsageScope { since: string | null; projectId: string | null; areaId: string | null }

/** One row of `executions`: a turn of a task, including each retry and each write subtask. */
export interface UsageExecutionRow {
  id: string;
  title: string;
  projectId: string;
  areaId: string | null;
  coordinated: boolean;
  provider: string | null;
  model: string | null;
  status: ExecutionStatus;
  /** Closed by the host at startup, not by the provider. */
  interrupted: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  usage: unknown;
}

interface CoordinationOrigin { coordinationId: string; conversationId: string; projectId: string | null; areaId: string | null }
export interface UsagePlanningRow extends CoordinationOrigin { turn: CoordinationTurn }
export interface UsageRunRow extends CoordinationOrigin {
  run: Pick<CoordinationRun, "id" | "plan" | "finishedAt" | "consolidation"> & {
    report: Pick<CoordinationReport, "source" | "error"> | null;
    results: Array<Pick<CoordinationResult, "subtaskId" | "status" | "startedAt" | "finishedAt" | "usage" | "write" | "notStarted"> &
      { review?: Pick<CoordinationReview, "reviewer" | "status" | "startedAt" | "finishedAt" | "usage" | "notStarted"> }>;
  };
}

export interface UnifiedUsage {
  entries: UsageEntry[];
  /** Title and page of one entry, read only for the ones that will be shown. */
  describe(entry: UsageEntry): Pick<UsageEntry, "title" | "source">;
}

export interface UsageHistoryStore {
  /** Entries from the unified registry. Null, or absent, while the original records are the ones in use. */
  readUnifiedUsage?(scope: UsageScope): UnifiedUsage | null;
  listUsageExecutions(scope: UsageScope): UsageExecutionRow[];
  /** Conversation scope only: a review belongs to the Area it read, which may be another one of the same project. */
  listUsagePlannings(scope: Omit<UsageScope, "areaId">): UsagePlanningRow[];
  listUsageRuns(scope: Omit<UsageScope, "areaId">): UsageRunRow[];
}
