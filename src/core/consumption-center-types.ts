import type { ConsumptionTokenField, ConsumptionTokens } from "./consumption.js";
import type { ConsumptionInsights, PriceChannel } from "./consumption-insights-types.js";
import type { UsageCoverage, UsageState } from "./usage-history-types.js";

/** JSON contracts of the consumption center, shared with the browser. No Node imports here. */
export const centerPeriods = ["today", "week", "month", "7d", "30d", "90d", "all", "custom"] as const;
export type CenterPeriod = (typeof centerPeriods)[number];

/** Every dimension filters and groups. "~" (`unreportedFilter`) selects the calls that do not have it. */
export const centerDimensions = [
  "projectId", "areaId", "provider", "model", "agentId", "purpose", "origin", "taskId", "executionId", "automationId", "coordinationId"
] as const;
export type CenterDimension = (typeof centerDimensions)[number];
/** Dimensions whose names are only in the database. */
export type NamedDimension = Extract<CenterDimension, "taskId" | "executionId" | "automationId" | "coordinationId">;

/** The rows of a grouping and the options of a filter that are sent. What is beyond is counted, never dropped in silence. */
export const maxCenterGroups = 50;
export const maxCenterOptions = 200;

export type CenterFilter = Partial<Record<CenterDimension, string>> & {
  period?: CenterPeriod;
  /** Local days (YYYY-MM-DD), both included. Only with "custom". */
  from?: string;
  to?: string;
  groupBy?: CenterDimension;
};

/**
 * One call, reduced to what the center needs: no title, prompt, answer or path. Every view is computed from these
 * facts, including costs and efficiency, without another reading.
 */
export interface ConsumptionFact extends Record<CenterDimension, string | null> {
  /** Start of the call, like the usage history. Null when no time was recorded. */
  at: string | null;
  tokens: ConsumptionTokens;
  coverage: UsageCoverage;
  state: UsageState;
  /** Null while it runs, when a time is missing or after an interruption. */
  durationMs: number | null;
  /** "api": billed by key. "agent" says nothing about how the account of the agent is billed. */
  channel: PriceChannel;
  /** State of the task today. Null outside tasks or when it was removed. */
  taskCompleted: boolean | null;
}

/** `total` is null when no call reported the field; `reported` says how many did. Fields may overlap and are never added together. */
export interface CenterFigures {
  calls: number;
  notStarted: number;
  pending: number;
  /** Calls that may have consumed without a known total. While there are any, the total is only a minimum. */
  withoutTotal: number;
  tokens: Record<ConsumptionTokenField, { total: number | null; reported: number }>;
}

export interface CenterRange { since: string; /** Not included. */ until: string }
export type CenterUnit = "hour" | "day" | "week" | "month";
export interface CenterBucket extends CenterRange {
  figures: CenterFigures;
  /** Same position in the previous period. Null when it has no such position. */
  previous: CenterFigures | null;
}
export interface CenterGroup {
  key: string;
  /** Null when the name is the key itself, or when what it named was removed. */
  label: string | null;
  figures: CenterFigures;
  previous: CenterFigures | null;
}
export interface CenterGrouping {
  by: CenterDimension;
  /** Largest known total first; the unknown ones at the end. */
  items: CenterGroup[];
  count: number;
  /** Everything beyond `items`, so the rows always add up to the period. */
  rest: CenterFigures | null;
}

export interface ConsumptionCenter {
  /** "legacy": the original records, without chat, groups, suggestions, terminal and cache writes. */
  reading: "unified" | "legacy";
  readAt: string;
  period: CenterPeriod;
  /** Null for the whole history, which has nothing before it. */
  range: CenterRange | null;
  /** Same length, cut at the same point while the current period is still open. */
  previousRange: CenterRange | null;
  totals: CenterFigures;
  previous: CenterFigures | null;
  /** Current day, week and month of the computer. They follow the filters, not the period. */
  calendar: Record<"daily" | "weekly" | "monthly", { since: string; figures: CenterFigures }>;
  timeline: { unit: CenterUnit; buckets: CenterBucket[]; /** Calls in the totals that no bucket can show. */ undated: number };
  providers: CenterGrouping;
  models: CenterGrouping;
  group: CenterGrouping;
  /** What each filter can choose given the other ones. */
  options: Record<CenterDimension, { items: Array<{ value: string; label: string | null }>; more: boolean }>;
  /** Costs, efficiency and budgets. Absent on a host or store without them. */
  insights?: ConsumptionInsights;
}

export interface ConsumptionCenterStore {
  /** Facts from `since` until just before `until`. Undated ones only come without limits. */
  readConsumptionFacts(range: { since: string | null; until: string | null }): Pick<ConsumptionCenter, "reading"> & { facts: ConsumptionFact[] };
  /** Titles already visible elsewhere in the product. What was removed is absent. */
  consumptionNames(dimension: NamedDimension, ids: readonly string[]): Map<string, string>;
}
