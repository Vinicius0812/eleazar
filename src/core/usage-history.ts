import type { TokenUsage } from "./contracts.js";
import type { ControlRoomStore, ExecutionStatus } from "./control-room.js";
import type { CoordinationResultStatus, CoordinationReviewStatus, CoordinationTurn } from "./coordination-types.js";
import {
  cacheWriteGroup, maxUsageItems, unreportedFilter, usageGroups, usagePeriods, type TokenField, type UsageEntry, type UsageExecutionRow, type UsageGroup, type UsageHistory,
  type UsageHistoryFilter, type UsageHistoryStore, type UsagePeriod, type UsagePlanningRow, type UsageRunRow, type UsageState, type UsageTotals
} from "./usage-history-types.js";

export type * from "./usage-history-types.js";

type Entry = UsageEntry;

const hourMs = 3_600_000;
const periodMs: Record<Exclude<UsagePeriod, "all">, number> = { "24h": 24 * hourMs, "7d": 7 * 24 * hourMs, "30d": 30 * 24 * hourMs, "90d": 90 * 24 * hourMs };
const tokenFields: readonly TokenField[] = ["total", "input", "output", "thinking", "cacheRead"];
const unifiedTokenFields = [...tokenFields, "cacheWrite"] as const;
/** Start of a period of the history, or null for all of it. */
export const usagePeriodStart = (period: UsagePeriod, now: Date): string | null => period === "all" ? null : new Date(now.getTime() - periodMs[period]).toISOString();
export const executionState: Readonly<Record<ExecutionStatus, UsageState>> = { planned: "waiting", running: "running", completed: "completed", failed: "failed", cancelled: "cancelled" };
export const turnState: Readonly<Record<CoordinationResultStatus | CoordinationReviewStatus, UsageState>> = {
  pending: "waiting", running: "running", done: "completed", failed: "failed", conflict: "failed", blocked: "failed", cancelled: "cancelled", interrupted: "interrupted"
};

const failure = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });

/** Keeps the figures a provider can really have reported. Nothing is derived from the others. */
function reportedUsage(value: unknown): TokenUsage | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const entries = tokenFields.filter((field) => Number.isSafeInteger(raw[field]) && (raw[field] as number) >= 0).map((field) => [field, raw[field]]);
  return entries.length ? Object.fromEntries(entries) as TokenUsage : null;
}

function entry(facts: Omit<Entry, "at" | "durationMs" | "usage" | "coverage">, rawUsage: unknown, recordedAt: string): Entry {
  const { state, startedAt, finishedAt } = facts;
  const usage = reportedUsage(rawUsage);
  const elapsed = startedAt && finishedAt && state !== "interrupted" ? Date.parse(finishedAt) - Date.parse(startedAt) : Number.NaN;
  // Older records can miss the start of an execution that certainly reached the provider.
  const started = startedAt !== null || state === "completed" || facts.role === "consolidation";
  return { ...facts, usage, at: startedAt ?? finishedAt ?? recordedAt, durationMs: elapsed >= 0 ? elapsed : null,
    coverage: usage ? "reported" : state === "waiting" || state === "running" ? "pending" : started ? "unavailable" : "not_started" };
}

/** Every write subtask is here, through its task. The coordination record of a write is never counted again. */
function executionEntry(row: UsageExecutionRow): Entry {
  return entry({ id: row.id, role: row.coordinated ? "write" : "task", state: row.interrupted ? "interrupted" : executionState[row.status],
    startedAt: row.startedAt, finishedAt: row.finishedAt, provider: row.provider, model: row.model, projectId: row.projectId, areaId: row.areaId,
    title: row.title, source: { kind: "execution", executionId: row.id } }, row.usage, row.updatedAt);
}

function turnEntry(row: UsagePlanningRow | UsageRunRow, id: string, role: Entry["role"], turn: Pick<CoordinationTurn, "participant" | "startedAt" | "finishedAt" | "usage"> &
  { status: keyof typeof turnState }, title: string | null = null, areaId = row.areaId): Entry {
  return entry({ id, role, state: turnState[turn.status], startedAt: turn.startedAt, finishedAt: turn.finishedAt, provider: turn.participant.provider, model: turn.participant.model,
    projectId: row.projectId, areaId, title, source: { kind: "coordination", conversationId: row.conversationId, coordinationId: row.coordinationId } }, turn.usage, turn.finishedAt ?? "");
}

/** Runs recorded before the turn was stored only tell that it happened and how it ended, through their report. */
export function consolidationOf({consolidation, plan, report, finishedAt }: UsageRunRow["run"]): CoordinationTurn | null {
  if (consolidation) return consolidation;
  const error = report?.error ?? "";
  const status = report?.source === "model" ? "done" as const : error === "Consolidação cancelada." ? "cancelled" as const
    : error.startsWith("A consolidação falhou.") || error === "O coordenador não devolveu uma consolidação válida." ? "failed" as const : null;
  return status && { participant: plan.coordinator, status, startedAt: null, finishedAt };
}

/** Only turns that were sent: a blocked subtask or review has no start. */
function runEntries(row: UsageRunRow): Entry[] {
  const { run } = row;
  const turns = run.plan.subtasks.flatMap((subtask): Entry[] => {
    const result = run.results.find((item) => item.subtaskId === subtask.id);
    if (!result) return [];
    const { review } = result;
    return [
      ...(!subtask.write && result.startedAt ? [turnEntry(row, `${run.id}:${subtask.id}`, "text", { ...result, participant: subtask.participant }, subtask.title)] : []),
      ...(review?.startedAt ? [turnEntry(row, `${run.id}:${subtask.id}:review`, "review", { ...review, participant: review.reviewer }, subtask.title,
        result.write?.areaId ?? subtask.write?.areaId ?? row.areaId)] : [])
    ];
  });
  const consolidation = consolidationOf(run);
  return consolidation ? [...turns, turnEntry(row, `${run.id}:consolidation`, "consolidation", consolidation)] : turns;
}

/** Every execution behind the history, one entry each, before any filter by period, provider or model. */
export function usageEntries(rows: { executions: readonly UsageExecutionRow[]; plannings: readonly UsagePlanningRow[]; runs: readonly UsageRunRow[] }): Entry[] {
  return [...rows.executions.map(executionEntry), ...rows.plannings.map((row) => turnEntry(row, `${row.coordinationId}:planning`, "planning", row.turn)), ...rows.runs.flatMap(runEntries)];
}

const active = (item: Entry) => item.state === "waiting" || item.state === "running";
function inGroup(item: Entry, group: UsageGroup): boolean {
  switch (group) {
    case "all": return true;
    case "active": return active(item);
    case "duration": return item.durationMs !== null;
    case "reported": case "unavailable": case "not_started": return item.coverage === group;
    case "completed": case "failed": case "cancelled": case "interrupted": return item.state === group;
    default: return item.usage?.[group.slice("tokens:".length) as keyof TokenUsage] !== undefined;
  }
}

function totalsOf(items: readonly Entry[], fields: ReadonlyArray<UsageTotals["tokens"][number]["field"]>): UsageTotals {
  const count = (group: UsageGroup) => items.filter((item) => inGroup(item, group)).length;
  return {
    executions: items.length, completed: count("completed"), failed: count("failed"), cancelled: count("cancelled"), interrupted: count("interrupted"), active: count("active"),
    reported: count("reported"), unavailable: count("unavailable"), notStarted: count("not_started"),
    tokens: fields.map((field) => {
      const values = items.flatMap((item) => item.usage?.[field] ?? []);
      return { field, total: values.length ? values.reduce((sum, value) => sum + value, 0) : null, reported: values.length };
    }),
    duration: { ms: items.reduce((sum, item) => sum + (item.durationMs ?? 0), 0), measured: count("duration") }
  };
}

const optionsOf = (values: ReadonlyArray<string | null>) => [...new Set(values.map((value) => value ?? unreportedFilter))].sort();
const matches = (value: string | null, filter: string | undefined) => filter === undefined || (value ?? unreportedFilter) === filter;

/**
 * Reads the executions already recorded: the original records of tasks and coordinations or, once activated, the unified
 * registry, never both. Totals, options and details come from the same reading. Nothing is stored, so restarts, retries
 * and repeated reads cannot count an execution twice.
 */
export function usageHistory(store: UsageHistoryStore & Pick<ControlRoomStore, "getProject" | "getArea">, filter: UsageHistoryFilter, now = new Date()): UsageHistory {
  const { period = "7d", projectId, areaId, provider, model, group = "all", limit = 50 } = filter;
  if (!usagePeriods.includes(period)) throw failure("Escolha um período válido.");
  const known: readonly string[] = usageGroups;
  if (group !== cacheWriteGroup && !known.includes(group)) throw failure("Escolha um total válido.");
  if (!Number.isInteger(limit) || limit < 1 || limit > maxUsageItems) throw failure(`Informe um limite entre 1 e ${maxUsageItems}.`);
  if (projectId !== undefined && !store.getProject(projectId)) throw failure("Projeto não encontrado.", 404);
  if (areaId !== undefined && (projectId === undefined || store.getArea(areaId)?.projectId !== projectId)) throw failure("Área não encontrada neste projeto.", 404);

  const since = usagePeriodStart(period, now);
  const scope = { since, projectId: projectId ?? null };
  const unified = store.readUnifiedUsage?.({ ...scope, areaId: areaId ?? null }) ?? null;
  if (group === cacheWriteGroup && !unified) throw failure("Este total só existe na leitura unificada.");
  const scoped = (unified?.entries ?? usageEntries({
    executions: store.listUsageExecutions({ ...scope, areaId: areaId ?? null }), plannings: store.listUsagePlannings(scope), runs: store.listUsageRuns(scope)
  })).filter((item) => (since === null || item.at >= since) && (areaId === undefined || item.areaId === areaId));
  const ofProvider = scoped.filter((item) => matches(item.provider, provider));
  const selected = ofProvider.filter((item) => matches(item.model, model));
  const listed = selected.filter((item) => inGroup(item, group)).sort((a, b) => a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1);
  return {
    ...(unified ? { reading: "unified" as const } : {}), period, since, readAt: now.toISOString(), totals: totalsOf(selected, unified ? unifiedTokenFields : tokenFields),
    options: { providers: optionsOf(scoped.map((item) => item.provider)), models: optionsOf(ofProvider.map((item) => item.model)) },
    group, count: listed.length,
    items: listed.slice(0, limit).map((item) => ({ ...item, ...unified?.describe(item), areaName: item.areaId ? store.getArea(item.areaId)?.name ?? null : null }))
  };
}
