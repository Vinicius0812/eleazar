import { isDeepStrictEqual } from "node:util";

import {
  consumptionId, consumptionTokenFields, consumptionTokens, hasTokens, mergeConsumption, type ConsumptionOrigin, type ConsumptionRecord, type ConsumptionTokenField, type ConsumptionTokens
} from "./consumption.js";
import type { UsageEntry } from "./usage-history.js";
import type { UsageCoverage, UsageState } from "./usage-history-types.js";

/**
 * Import of the consumption recorded before `consumption_records` existed, and its comparison with the old readings.
 * Pure: it reads and writes no store. The summaries carry only numbers and codes, never a name, an id or a text.
 */

/** Written by the host in the answers a restart cut. It is the only sign that the provider did not end them. */
export const restartedAnswerError = "O Eleazar foi reiniciado antes de a resposta terminar. Envie a mensagem de novo.";

const active = (state: UsageState) => state === "waiting" || state === "running";

/**
 * What the registry should hold for a call of the history. A record written with the call knows more than the history
 * (a late usage, an interruption, the project at that moment), so it wins and is only completed. The history prevails
 * over a record left open and over one that only came from a mirror.
 */
export function importedConsumption(stored: ConsumptionRecord | null, history: ConsumptionRecord): ConsumptionRecord {
  if (!stored) return history;
  if ((active(stored.state) && !active(history.state)) || (stored.source === "mirror" && history.source === "primary")) return mergeConsumption([stored, history])[0]!;
  return { ...mergeConsumption([{ ...stored, source: "primary" }, { ...history, source: "mirror" }])[0]!, source: stored.source };
}

export interface ImportPlan {
  /** History records that would create or complete something, in a stable order. */
  changes: ConsumptionRecord[];
  insert: number;
  complete: number;
  unchanged: number;
  insertByOrigin: Partial<Record<ConsumptionOrigin, number>>;
  /** Calls whose figures are known on both sides and differ. The import never replaces them. */
  conflicts: Set<string>;
}

export function planImport(stored: readonly ConsumptionRecord[], history: readonly ConsumptionRecord[]): ImportPlan {
  const known = new Map(stored.map((item) => [item.id, item]));
  const plan: ImportPlan = { changes: [], insert: 0, complete: 0, unchanged: 0, insertByOrigin: {}, conflicts: new Set() };
  for (const item of history) {
    const current = known.get(item.id) ?? null;
    if (current && hasTokens(current.tokens) && hasTokens(item.tokens) && !isDeepStrictEqual(current.tokens, item.tokens)) plan.conflicts.add(item.id);
    if (current && isDeepStrictEqual(current, importedConsumption(current, item))) { plan.unchanged += 1; continue; }
    plan.changes.push(item);
    if (current) plan.complete += 1;
    else { plan.insert += 1; plan.insertByOrigin[item.origin] = (plan.insertByOrigin[item.origin] ?? 0) + 1; }
  }
  plan.changes.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return plan;
}

/** An execution as the daily budget reads it: by its end, and only with a provider and a total. */
export interface BudgetReading { executionId: string; provider: string; finishedAt: string; total: unknown }

/** Why the two readings may differ without any loss. */
export const differenceCodes = ["chat", "group_chat", "suggestions", "cli", "source_removed", "usage_completed", "facts_completed", "project_moved", "undated", "invalid_total"] as const;
export type DifferenceCode = (typeof differenceCodes)[number];
type Outcome = "equal" | "missing" | "divergent" | DifferenceCode;

export interface ConsumptionFigures { calls: number; withoutTotal: number; tokens: Record<ConsumptionTokenField, number | null> }
export interface Difference { calls: number; total: number }
export interface ReconciledGroup {
  provider?: string;
  period?: string;
  model?: string;
  project?: string;
  old: ConsumptionFigures;
  new: ConsumptionFigures;
  missing: number;
  divergent: number;
  explained: Difference;
  unexplained: Difference;
}
export interface BudgetGroup { provider: string; period: string; old: number; new: number; explained: number; unexplained: number }

export interface ConsumptionReconciliation {
  ok: boolean;
  pending: { insert: number; complete: number };
  missing: number;
  divergent: number;
  totals: ReconciledGroup;
  /** Months in UTC, by the start of the call, like the usage history. */
  byProviderPeriod: ReconciledGroup[];
  byModel: ReconciledGroup[];
  byProject: ReconciledGroup[];
  /** Months in UTC, by the end of the call, like the daily budget. */
  budget: BudgetGroup[];
  differences: Record<DifferenceCode, Difference>;
  /** Copies in the history that joined their call instead of counting again. */
  mirrors: number;
  /** Calls that the history (start) and the budget (end) place in different periods. */
  dates: { differentDay: number; differentMonth: number; withoutDate: number };
}

export interface ReconciliationInput {
  entries: readonly UsageEntry[];
  budget: readonly BudgetReading[];
  history: readonly ConsumptionRecord[];
  mirrors: number;
  stored: readonly ConsumptionRecord[];
  /** Providers that may be named. Any other becomes a numbered code. */
  knownProviders: readonly string[];
}

interface Reading { provider: string | null; model: string | null; projectId: string | null; at: string | null; tokens: ConsumptionTokens; coverage: UsageCoverage }

/** The old reading has no cache write, so its absence there is not a difference. */
const comparedFields = consumptionTokenFields.filter((field) => field !== "cacheWrite");
const dated = (at: string | null) => at !== null && /^\d{4}-(0[1-9]|1[0-2])-\d{2}T/.test(at);
const month = (at: string | null) => dated(at) ? at!.slice(0, 7) : "unknown";

/** Id in the registry of an entry of the old history. */
export function entryConsumptionId(entry: Pick<UsageEntry, "id" | "role">): string {
  const [first = "", ...rest] = entry.id.split(":");
  switch (entry.role) {
    case "task": case "write": return consumptionId("execution", entry.id);
    case "planning": return consumptionId("planning", entry.id.slice(0, -":planning".length));
    case "consolidation": return consumptionId("consolidation", entry.id.slice(0, -":consolidation".length));
    case "text": return consumptionId("text", first, rest.join(":"));
    case "review": return consumptionId("review", first, rest.slice(0, -1).join(":"));
    default: throw new Error("Esta origem não existe no histórico anterior.");
  }
}

function compare(entry: UsageEntry, item: ConsumptionRecord): Outcome {
  const before = consumptionTokens(entry.usage);
  const measured = hasTokens(before);
  const execution = entry.role === "task" || entry.role === "write";
  const conflicts = (left: string | null, right: string | null) => left !== null && left !== right;
  if (entry.state !== item.state || (measured && comparedFields.some((field) => before[field] !== item.tokens[field])) ||
    conflicts(entry.provider, item.provider) || conflicts(entry.model, item.model) || (execution && conflicts(entry.projectId, item.projectId))) return "divergent";
  const undated = !item.startedAt && !item.finishedAt;
  if ((entry.at || null) !== item.at && !undated) return "divergent";
  if (!measured && comparedFields.some((field) => item.tokens[field] !== null)) return "usage_completed";
  if (conflicts(entry.projectId, item.projectId)) return "project_moved";
  if (entry.provider !== item.provider || entry.model !== item.model || entry.projectId !== item.projectId) return "facts_completed";
  return (entry.at || null) === item.at ? "equal" : "undated";
}

/** A call the old reading never had. */
function outOfScope(origin: ConsumptionOrigin): DifferenceCode {
  switch (origin) {
    case "chat": case "chat_coordinator": return "chat";
    case "group_chat": return "group_chat";
    case "editor_suggestion": case "commit_suggestion": case "goal_planning": case "goal_step": return "suggestions";
    case "cli_run": case "cli_probe": case "cross_review": return "cli";
    // The old reading lists every task and coordination that still exists.
    default: return "source_removed";
  }
}

/** Codes such as `project-1`, numbered in a stable order. */
export function labels(values: Iterable<string | null>, prefix: string, known: readonly string[] = []): (value: string | null) => string {
  const codes = new Map([...new Set(values)].filter((value): value is string => value !== null && !known.includes(value)).sort().map((value, index) => [value, `${prefix}-${index + 1}`]));
  return (value) => value === null ? "unknown" : codes.get(value) ?? value;
}

const noFigures = (): ConsumptionFigures => ({ calls: 0, withoutTotal: 0, tokens: { total: null, input: null, output: null, thinking: null, cacheRead: null, cacheWrite: null } });
function addFigures(figures: ConsumptionFigures, { tokens, coverage }: Reading): void {
  figures.calls += 1;
  if (tokens.total === null && coverage !== "not_started") figures.withoutTotal += 1;
  for (const field of consumptionTokenFields) if (tokens[field] !== null) figures.tokens[field] = (figures.tokens[field] ?? 0) + tokens[field];
}

type GroupKeys = Pick<ReconciledGroup, "provider" | "period" | "model" | "project">;
class Groups {
  readonly #groups = new Map<string, ReconciledGroup>();
  constructor(private readonly keys: (reading: Reading) => GroupKeys) {}

  add(before: Reading | null, after: Reading | null, outcome: Outcome): void {
    for (const [reading, side, sign] of [[before, "old", -1], [after, "new", 1]] as const) {
      if (!reading) continue;
      const group = this.#of(reading);
      addFigures(group[side], reading);
      const difference = outcome === "missing" || outcome === "divergent" ? group.unexplained : group.explained;
      difference.calls += sign;
      difference.total += sign * (reading.tokens.total ?? 0);
    }
    const affected = after ?? before;
    if (affected && (outcome === "missing" || outcome === "divergent")) this.#of(affected)[outcome] += 1;
  }
  list(): ReconciledGroup[] { return [...this.#groups.entries()].sort(([a], [b]) => a < b ? -1 : 1).map(([, group]) => group); }

  #of(reading: Reading): ReconciledGroup {
    const keys = this.keys(reading);
    const id = JSON.stringify(keys);
    let group = this.#groups.get(id);
    if (!group) {
      group = { ...keys, old: noFigures(), new: noFigures(), missing: 0, divergent: 0, explained: { calls: 0, total: 0 }, unexplained: { calls: 0, total: 0 } };
      this.#groups.set(id, group);
    }
    return group;
  }
}

const isTotal = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Compares call by call, so a loss is never hidden by a gain of the same size. */
export function reconcileConsumption({ entries: recorded, budget, history, mirrors, stored, knownProviders }: ReconciliationInput): ConsumptionReconciliation {
  // Older documents can miss a field, which is the same as not reported.
  const entries = recorded.map((entry): UsageEntry => ({ ...entry, provider: entry.provider ?? null, model: entry.model ?? null, projectId: entry.projectId ?? null }));
  const plan = planImport(stored, history);
  const records = new Map(stored.map((item) => [item.id, item]));
  const old = new Map(entries.map((entry) => [entryConsumptionId(entry), entry]));
  const provider = labels([...stored, ...entries].map((item) => item.provider), "custom", knownProviders);
  const model = labels([...stored, ...entries].map((item) => item.model), "model");
  const project = labels([...stored, ...entries].map((item) => item.projectId), "project");
  const total = new Groups(() => ({}));
  const byProviderPeriod = new Groups((item) => ({ provider: provider(item.provider), period: month(item.at) }));
  const byModel = new Groups((item) => ({ provider: provider(item.provider), model: model(item.model) }));
  const byProject = new Groups((item) => ({ project: project(item.projectId) }));
  const differences = Object.fromEntries(differenceCodes.map((code) => [code, { calls: 0, total: 0 }])) as Record<DifferenceCode, Difference>;
  let missing = 0;
  let divergent = 0;

  for (const id of new Set([...old.keys(), ...records.keys()])) {
    const entry = old.get(id);
    const item = records.get(id) ?? null;
    const before: Reading | null = entry ? { ...entry, at: entry.at || null, tokens: consumptionTokens(entry.usage) } : null;
    const outcome: Outcome = !item ? "missing" : plan.conflicts.has(id) ? "divergent" : entry ? compare(entry, item) : outOfScope(item.origin);
    for (const groups of [total, byProviderPeriod, byModel, byProject]) groups.add(before, item, outcome);
    if (outcome === "missing") missing += 1;
    else if (outcome === "divergent") divergent += 1;
    else if (outcome !== "equal") {
      differences[outcome].calls += 1;
      differences[outcome].total += (item?.tokens.total ?? 0) - (before?.tokens.total ?? 0);
    }
  }

  const budgetGroups = reconcileBudget(budget, records, old, provider, differences);
  const finished = stored.filter(({ at, finishedAt }) => dated(at) && dated(finishedAt));
  return {
    ok: !plan.changes.length && !missing && !divergent && budgetGroups.every(({ unexplained }) => unexplained === 0),
    pending: { insert: plan.insert, complete: plan.complete }, missing, divergent,
    totals: total.list()[0] ?? { old: noFigures(), new: noFigures(), missing: 0, divergent: 0, explained: { calls: 0, total: 0 }, unexplained: { calls: 0, total: 0 } },
    byProviderPeriod: byProviderPeriod.list(), byModel: byModel.list(), byProject: byProject.list(), budget: budgetGroups, differences, mirrors,
    dates: { differentDay: finished.filter(({ at, finishedAt }) => at!.slice(0, 10) !== finishedAt!.slice(0, 10)).length,
      differentMonth: finished.filter(({ at, finishedAt }) => month(at) !== month(finishedAt)).length, withoutDate: stored.filter(({ at }) => !dated(at)).length }
  };
}

function reconcileBudget(budget: readonly BudgetReading[], records: ReadonlyMap<string, ConsumptionRecord>, old: ReadonlyMap<string, UsageEntry>,
  provider: (value: string | null) => string, differences: Record<DifferenceCode, Difference>): BudgetGroup[] {
  const groups = new Map<string, BudgetGroup>();
  const add = (name: string, finishedAt: string, side: "old" | "new", value: number, explained: boolean) => {
    const keys = { provider: provider(name), period: month(finishedAt) };
    const id = JSON.stringify(keys);
    const group = groups.get(id) ?? { ...keys, old: 0, new: 0, explained: 0, unexplained: 0 };
    groups.set(id, group);
    group[side] += value;
    group[explained ? "explained" : "unexplained"] += side === "old" ? -value : value;
  };
  const paired = new Set<string>();
  for (const item of budget) {
    const id = consumptionId("execution", item.executionId);
    const record = records.get(id);
    paired.add(id);
    // The contract refuses negative, fractional and textual totals; the budget still adds them.
    const invalid = !isTotal(item.total);
    const value = typeof item.total === "number" ? item.total : 0;
    const next = record?.finishedAt && record.provider !== null && record.tokens.total !== null ? { provider: record.provider, finishedAt: record.finishedAt, total: record.tokens.total } : null;
    const equal = next !== null && next.provider === item.provider && next.total === value && next.finishedAt === item.finishedAt;
    if (invalid) { differences.invalid_total.calls += 1; differences.invalid_total.total -= value; }
    add(item.provider, item.finishedAt, "old", value, invalid || equal);
    if (next) add(next.provider, next.finishedAt, "new", next.total, invalid || equal);
  }
  for (const [id, item] of records) {
    if (paired.has(id) || !item.finishedAt || item.provider === null || item.tokens.total === null) continue;
    // Chat, coordination turns and removed tasks never entered the budget. An execution only may be missing there for not having had a total.
    const entry = old.get(id);
    const execution = entry?.role === "task" || entry?.role === "write";
    add(item.provider, item.finishedAt, "new", item.tokens.total, !execution || entry?.usage?.total === undefined || entry.provider === null || entry.finishedAt === null);
  }
  return [...groups.entries()].sort(([a], [b]) => a < b ? -1 : 1).map(([, group]) => group);
}
