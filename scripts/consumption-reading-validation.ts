import { isDeepStrictEqual } from "node:util";

import { budgetPeriodBounds, type BudgetSettings } from "../src/core/consumption-budget.js";
import { consumptionTokenFields, type ConsumptionRecord } from "../src/core/consumption.js";
import { usageHistory } from "../src/core/usage-history.js";
import { unreportedFilter, type UsageHistory, type UsageHistoryFilter } from "../src/core/usage-history-types.js";
import { activateConsumption, deactivateConsumption } from "../src/persistence/consumption-history.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

export interface ReadingValidation { checks: Record<string, boolean>; metrics: Record<string, number> }
type Timed = <T>(name: string, run: () => T) => Promise<T>;

/** Whether an activation is refused with this code. Any other outcome is a failure of the check. */
export function activationRefused(path: string, target: "history" | "budget", code: string, knownProviders: readonly string[]): boolean {
  try { activateConsumption(path, target, knownProviders); return false; }
  catch (error) { return error instanceof Error && "code" in error && error.code === code; }
}

/** The history of a filter against the same calls summed here, one by one, straight from the registry. */
function sameTotals({ totals }: UsageHistory, records: readonly ConsumptionRecord[]): boolean {
  return totals.executions === records.length && consumptionTokenFields.every((field) => {
    const values = records.flatMap(({ tokens }) => tokens[field] ?? []);
    const shown = totals.tokens.find((item) => item.field === field);
    return shown?.reported === values.length && shown.total === (values.length ? values.reduce((sum, value) => sum + value, 0) : null);
  });
}

/**
 * Every stage of the unified readings over a copy that was already imported and reconciled, and the way back. It changes
 * the settings of that copy only. The result has numbers and codes, never a name or an id.
 */
export async function validateReadings(copy: string, knownProviders: readonly string[], timed: Timed, now = new Date()): Promise<ReadingValidation> {
  const checks: Record<string, boolean> = {};
  const metrics: Record<string, number> = {};
  // A source that already uses the registry is compared from the beginning too.
  deactivateConsumption(copy, "legacy", now);
  const store = new SqliteControlRoomStore(copy);
  try {
    const history = (filter: UsageHistoryFilter = {}) => usageHistory(store, { period: "all", limit: 200, ...filter }, now);
    const records = store.consumption.list();
    const legacy = await timed("legacyHistory", () => history());
    const legacyBudget = await timed("legacyBudget", () => store.tokensFinishedSince(""));
    checks.legacyByDefault = legacy.reading === undefined && store.localUsage(now) === null && store.budgetRefusal({ provider: null, projectId: null }) === null;
    checks.budgetNeedsHistory = activationRefused(copy, "budget", "stage_order", knownProviders);

    await timed("activateHistory", () => activateConsumption(copy, "history", knownProviders, now));
    const unified = await timed("unifiedHistory", () => history());
    checks.historyMatchesRegistry = unified.reading === "unified" && sameTotals(unified, records);
    // Every call of the old reading is one call of the new one, so it can only grow.
    checks.historyLostNothing = unified.totals.executions >= legacy.totals.executions;
    const of = (value: string | null) => value ?? unreportedFilter;
    const providers = [...new Set(records.map(({ provider }) => of(provider)))];
    const models = [...new Set(records.map(({ model }) => of(model)))];
    const projects = store.listProjects().map(({ id }) => id);
    const areas = projects.flatMap((projectId) => store.listAreas(projectId).map(({ id }) => ({ projectId, areaId: id })));
    checks.filtersPreserved = providers.every((provider) => sameTotals(history({ provider }), records.filter((item) => of(item.provider) === provider))) &&
      models.every((model) => sameTotals(history({ model }), records.filter((item) => of(item.model) === model))) &&
      projects.every((projectId) => sameTotals(history({ projectId }), records.filter((item) => item.projectId === projectId))) &&
      areas.every((area) => sameTotals(history(area), records.filter((item) => item.projectId === area.projectId && item.areaId === area.areaId))) &&
      (["24h", "7d", "30d", "90d"] as const).every((period) => {
        const shown = history({ period });
        return sameTotals(shown, records.filter(({ at }) => at !== null && at >= shown.since!));
      });
    const local = await timed("localUsage", () => store.localUsage(now));
    checks.cardsMatchRegistry = local !== null && providers.filter((provider) => provider !== unreportedFilter).every((provider) => {
      const own = records.filter((item) => item.provider === provider);
      const totals = own.flatMap(({ tokens }) => tokens.total ?? []);
      const shown = local.get(provider)?.total;
      return shown?.tokens === (totals.length ? totals.reduce((sum, value) => sum + value, 0) : null) &&
        shown.withoutTotal === own.filter(({ tokens, coverage }) => tokens.total === null && coverage !== "not_started").length;
    });
    checks.historyDoesNotBlock = store.budgetRefusal({ provider: null, projectId: null }) === null && isDeepStrictEqual(store.tokensFinishedSince(""), legacyBudget);

    await timed("activateBudget", () => activateConsumption(copy, "budget", knownProviders, now));
    const moment = (item: ConsumptionRecord) => item.finishedAt ?? item.at;
    // The day of the last call that consumed, so old databases are exercised too.
    const last = records.filter((item) => moment(item) !== null && (item.tokens.total ?? 0) > 0).map((item) => moment(item)!).sort().at(-1);
    const day = last === undefined ? now : new Date(last);
    const { since } = budgetPeriodBounds("daily", day);
    const used = records.reduce((sum, item) => (moment(item) ?? "") >= since ? sum + (item.tokens.total ?? 0) : sum, 0);
    const saved: BudgetSettings = store.consumptionView(day).budget;
    const withLimit = (limit: number) => {
      store.saveBudgetSettings({ alerts: [70, 85], blockPercent: 90, rules: [{ scope: "global", target: null, period: "daily", limit }] });
      return store.consumptionView(day).budgets.find(({ source, scope }) => source === "rule" && scope === "global")!;
    };
    const wide = withLimit(Math.max(1, used) * 10);
    checks.budgetMatchesRegistry = wide.used === used && wide.state === "ok" &&
      [...store.tokensFinishedSince(since).values()].reduce((sum, value) => sum + value, 0) === records.reduce((sum, item) =>
        item.provider !== null && (moment(item) ?? "") >= since ? sum + (item.tokens.total ?? 0) : sum, 0);
    // Zero tokens cannot reach a limit, so an empty registry has nothing to simulate.
    metrics.budgetSimulated = used > 0 ? 1 : 0;
    checks.budgetBlocks = used === 0 || (withLimit(used).state === "blocked" && store.consumption.refusal({ provider: null, projectId: null }, day) !== null);
    await timed("budgetCheck", () => store.consumption.refusal({ provider: null, projectId: null }, day));
    store.saveBudgetSettings(saved);

    await timed("rollback", () => deactivateConsumption(copy, "legacy", now));
    checks.rollbackRestoresLegacy = isDeepStrictEqual(history(), legacy) && isDeepStrictEqual(store.tokensFinishedSince(""), legacyBudget) &&
      store.localUsage(now) === null && isDeepStrictEqual(store.consumption.list(), records);
    Object.assign(metrics, { legacyHistoryCalls: legacy.totals.executions, unifiedHistoryCalls: unified.totals.executions, filtersCompared: providers.length + models.length + projects.length + areas.length + 4 });
    return { checks, metrics };
  } finally { store.close(); }
}
