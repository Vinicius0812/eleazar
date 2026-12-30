import { isDeepStrictEqual } from "node:util";

import type Database from "better-sqlite3";
import { BudgetReservations, type BudgetTurn } from "../core/budget-admission.js";
import { estimateFigure, minEstimateSamples } from "../core/routing-estimate.js";

import {
  consumptionTokens, hasTokens, mergeConsumption, type ConsumptionLinks, type ConsumptionRecord, type ConsumptionSink, type ConsumptionTokenField
} from "../core/consumption.js";
import {
  budgetPeriodBounds, budgetPeriods, budgetRefusal, consumptionStages, defaultConsumptionSettings, evaluateBudgets, localUsageByProvider, parseBudgetSettings, type BudgetCall,
  type BudgetPeriod, type BudgetSettings, type BudgetStatus, type BudgetUsageRow, type ConsumptionSettings, type ConsumptionView, type ProviderLocalUsage
} from "../core/consumption-budget.js";
import { importedConsumption } from "../core/consumption-history.js";
import type { Charge, ChargeInput, ConsumptionPlan, PriceInput, PriceVersion } from "../core/consumption-insights-types.js";
import type { TokenUsage } from "../core/contracts.js";
import { budgetActivity, listBudgetEvents, listCharges, listPrices, recordBudgetEvents, removeCharge, saveCharge, savePrice } from "./consumption-plan-rows.js";
import { nullableString, stringValue, type Row } from "./control-room-rows.js";

export interface ConsumptionFilter {
  /** From this time on (ISO, UTC). Records without a known time only appear without a period. */
  since?: string;
  /** Until just before this time. */
  until?: string;
  provider?: string;
  projectId?: string;
  areaId?: string;
  automationId?: string;
}

const linkColumns: Readonly<Record<keyof ConsumptionLinks, string>> = {
  taskId: "task_id", executionId: "execution_id", automationId: "automation_id", automationRunId: "automation_run_id", conversationId: "conversation_id",
  messageId: "message_id", coordinationId: "coordination_id", coordinationRunId: "coordination_run_id", subtaskId: "subtask_id"
};
const linkEntries = Object.entries(linkColumns) as Array<[keyof ConsumptionLinks, string]>;
const tokenColumns: Readonly<Record<ConsumptionTokenField, string>> = {
  total: "total_tokens", input: "input_tokens", output: "output_tokens", thinking: "thinking_tokens", cacheRead: "cache_read_tokens", cacheWrite: "cache_write_tokens"
};
const tokenEntries = Object.entries(tokenColumns) as Array<[ConsumptionTokenField, string]>;
const columns = ["id", "origin", "source", "provider", "channel", "model", "project_id", "area_id", ...linkEntries.map(([, column]) => column),
  "state", "at", "started_at", "finished_at", "duration_ms", ...tokenEntries.map(([, column]) => column), "coverage"];

interface BudgetReading {
  revision: string;
  rows?: BudgetUsageRow[];
  estimates: Map<string, number | null>;
}
const upsert = `INSERT INTO consumption_records (${columns.join(", ")}) VALUES (${columns.map((column) => `@${column}`).join(", ")})
  ON CONFLICT(id) DO UPDATE SET ${columns.slice(1).map((column) => `${column} = excluded.${column}`).join(", ")}`;

/**
 * Consumption by call, over a connection that already has the schema. Every write joins the transaction of the caller,
 * so the record and the result it describes are stored together or not at all.
 */
export class SqliteConsumptionStore implements ConsumptionSink {
  #reading?: BudgetReading;
  readonly #reservations = new BudgetReservations();
  readonly #db: Database.Database;
  constructor(db: Database.Database) { this.#db = db; }

  /** Merges with what is stored under the same id, so a repetition or a mirror never adds up. */
  record(records: readonly ConsumptionRecord[]): void {
    if (!records.length) return;
    this.#db.transaction(() => {
      let consumed = false;
      for (const next of mergeConsumption(records)) {
        const stored = this.get(next.id);
        const merged = stored ? mergeConsumption([stored, next])[0]! : next;
        // The progress of a coordination is saved several times per second and rarely changes a call.
        if (!stored || !isDeepStrictEqual(stored, merged)) this.#db.prepare(upsert).run(toRow(merged));
        if (merged.tokens.total && merged.tokens.total !== stored?.tokens.total) consumed = true;
      }
      if (consumed) this.#noteBudgets();
    }).immediate();
  }

  /** Alerts reached by what was just recorded. Settings that cannot be read are reported by who uses them, not here. */
  #noteBudgets(now = new Date()): void {
    let settings: ConsumptionSettings;
    try { settings = this.settings(); } catch { return; }
    if (settings.stage !== "legacy") recordBudgetEvents(this.#db, settings, this.budgetStatuses(now, settings), now);
  }

  /**
   * One batch of the history, whole or not at all. What was recorded with the call is only completed, so repeating a
   * batch, or running it while another process records, changes nothing else.
   */
  importHistory(records: readonly ConsumptionRecord[]): { inserted: number; completed: number; unchanged: number } {
    return this.#db.transaction(() => {
      const write = this.#db.prepare(upsert);
      const result = { inserted: 0, completed: 0, unchanged: 0 };
      for (const item of mergeConsumption(records)) {
        const stored = this.get(item.id);
        const next = importedConsumption(stored, item);
        if (stored && isDeepStrictEqual(stored, next)) { result.unchanged += 1; continue; }
        write.run(toRow(next));
        result[stored ? "completed" : "inserted"] += 1;
      }
      return result;
    }).immediate();
  }

  /** Drops the record of a call that changed provider before being sent. One with any figure stays. */
  forgetUnused(id: string): void {
    this.#db.prepare(`DELETE FROM consumption_records WHERE id = ? AND ${tokenEntries.map(([, column]) => `${column} IS NULL`).join(" AND ")}`).run(id);
  }

  /** Figures that arrived after the call was closed. False when there is no such call or it already has figures. */
  addUsage(id: string, usage: TokenUsage): boolean {
    const tokens = consumptionTokens(usage);
    if (!hasTokens(tokens)) return false;
    return this.#db.transaction(() => {
      const stored = this.get(id);
      if (!stored || hasTokens(stored.tokens)) return false;
      this.#db.prepare(upsert).run(toRow({ ...stored, tokens, coverage: "reported" }));
      if (tokens.total) this.#noteBudgets();
      return true;
    }).immediate();
  }

  /**
   * Closes the suggestions and CLI calls a previous process left open. One that is still running in a terminal closes
   * its own record later, because a finished state replaces an interrupted one.
   */
  interruptOpenCalls(at: string): number {
    return this.#db.transaction(() => {
      const open = (this.#db.prepare("SELECT * FROM consumption_records WHERE id >= 'call:' AND id < 'call;' AND state = 'running'").all() as Row[]).map(fromRow);
      this.record(open.map((item): ConsumptionRecord => ({ ...item, state: "interrupted", finishedAt: at, coverage: item.coverage === "pending" ? "unavailable" : item.coverage })));
      return open.length;
    }).immediate();
  }

  get(id: string): ConsumptionRecord | null {
    const row = this.#db.prepare("SELECT * FROM consumption_records WHERE id = ?").get(id) as Row | undefined;
    return row ? fromRow(row) : null;
  }

  /** Oldest first. */
  list(filter: ConsumptionFilter = {}): ConsumptionRecord[] {
    // Only the conditions in use, so that SQLite can pick the index of the scope.
    const conditions = [
      ...(filter.provider !== undefined ? ["provider = @provider"] : []), ...(filter.projectId !== undefined ? ["project_id = @projectId"] : []),
      ...(filter.areaId !== undefined ? ["area_id = @areaId"] : []), ...(filter.automationId !== undefined ? ["automation_id = @automationId"] : []),
      ...(filter.since !== undefined ? ["at >= @since"] : []), ...(filter.until !== undefined ? ["at < @until"] : [])
    ];
    return (this.#db.prepare(`SELECT * FROM consumption_records ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""} ORDER BY at, id`)
      .all({ ...filter }) as Row[]).map(fromRow);
  }

  /**
   * What the operator activated. Without the table everything is legacy. Settings that cannot be read are an error: a
   * budget must not stop applying in silence.
   */
  settings(): ConsumptionSettings {
    if (!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'consumption_settings'").get()) return defaultConsumptionSettings();
    const row = this.#db.prepare("SELECT settings_json FROM consumption_settings WHERE id = 1").get() as { settings_json: string } | undefined;
    if (!row) return defaultConsumptionSettings();
    try {
      const { stage, changedAt, budget } = JSON.parse(row.settings_json) as ConsumptionSettings;
      if (!consumptionStages.includes(stage)) throw new Error("stage");
      return { stage, changedAt: typeof changedAt === "string" ? changedAt : null, budget: parseBudgetSettings(budget) };
    } catch { throw new Error("A configuração de consumo está ilegível. Feche o Eleazar e execute: eleazar consumption deactivate"); }
  }

  /** The table is only created here, by an explicit choice: a database that never used it stays as it was. */
  saveSettings(settings: ConsumptionSettings): void {
    this.#db.transaction(() => {
      this.#db.exec("CREATE TABLE IF NOT EXISTS consumption_settings (id INTEGER PRIMARY KEY CHECK (id = 1), settings_json TEXT NOT NULL)");
      this.#db.prepare("INSERT INTO consumption_settings (id, settings_json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET settings_json = excluded.settings_json").run(JSON.stringify(settings));
    }).immediate();
  }
  saveBudgetSettings(budget: BudgetSettings): void {
    this.#db.transaction(() => {
      this.saveSettings({ ...this.settings(), budget: parseBudgetSettings(budget) });
      this.#noteBudgets();
    }).immediate();
  }

  /** What the consumption center needs besides the facts. The projection only exists where the budgets do. */
  plan(now = new Date()): ConsumptionPlan {
    const view = this.view(now);
    const since = view.budgets.reduce<string | null>((first, item) => first === null || item.since < first ? item.since : first, null);
    return { view, prices: listPrices(this.#db), charges: listCharges(this.#db), events: listBudgetEvents(this.#db), activity: since === null ? [] : budgetActivity(this.#db, since) };
  }
  savePrice(price: PriceInput, now = new Date()): PriceVersion { return savePrice(this.#db, price, now); }
  saveCharge(charge: ChargeInput, now = new Date()): Charge { return saveCharge(this.#db, charge, now); }
  removeCharge(id: number): boolean { return removeCharge(this.#db, id); }

  /** A call counts when it ended, like the original budget; one without an end counts when it was made. */
  usageRows(now: Date, currentOnly = false): BudgetUsageRow[] {
    const since = Object.fromEntries(budgetPeriods.map((period) => [period, budgetPeriodBounds(period, now).since])) as Record<BudgetPeriod, string>;
    const periods = [...budgetPeriods.map((period) => ({ name: period, inside: `day >= @${period}` })), { name: "total" as const, inside: "1" }];
    const rows = this.#db.prepare(`SELECT provider, project_id, automation_id, channel = 'api' AS api, ${periods.map(({ name, inside }) =>
      `SUM(CASE WHEN ${inside} THEN total_tokens END) AS ${name}_tokens,
        SUM(CASE WHEN ${inside} AND coverage <> 'not_started' THEN 1 ELSE 0 END) AS ${name}_calls,
        SUM(CASE WHEN ${inside} AND coverage <> 'not_started' AND total_tokens IS NULL THEN 1 ELSE 0 END) AS ${name}_unknown`).join(", ")}
      FROM (SELECT provider, project_id, automation_id, channel, coverage, total_tokens, COALESCE(finished_at, at) AS day FROM consumption_records)
      ${currentOnly ? "WHERE day >= MIN(@weekly, @monthly)" : ""} GROUP BY provider, project_id, automation_id, api`).all(since) as Row[];
    return rows.map((row) => ({
      provider: nullableString(row, "provider"), projectId: nullableString(row, "project_id"), automationId: nullableString(row, "automation_id"), api: row.api === 1,
      figures: Object.fromEntries(periods.map(({ name }) => [name, {
        tokens: row[`${name}_tokens`] === null ? null : Number(row[`${name}_tokens`]), calls: Number(row[`${name}_calls`]), withoutTotal: Number(row[`${name}_unknown`])
      }])) as BudgetUsageRow["figures"]
    }));
  }

  // Never reuse an uncommitted snapshot (including one that may roll back). total_changes tracks this
  // connection, data_version tracks other connections such as the CLI. Leases and decisions are always live.
  #budgetReading(now: Date): BudgetReading {
    if (this.#db.inTransaction) return { revision: "", estimates: new Map() };
    const stamp = this.#db.prepare("SELECT total_changes(), data_version FROM pragma_data_version").raw().get();
    const revision = JSON.stringify([stamp, ...budgetPeriods.map((period) => budgetPeriodBounds(period, now).since)]);
    if (this.#reading?.revision !== revision) this.#reading = { revision, estimates: new Map() };
    return this.#reading;
  }

  /** Current state of every budget, whatever the stage. */
  budgetStatuses(now = new Date(), { budget } = this.settings()): BudgetStatus[] {
    // The daily budget of the provider card keeps its place and its value.
    const cards = (this.#db.prepare("SELECT provider_id, daily_token_budget FROM provider_settings WHERE daily_token_budget > 0 ORDER BY provider_id").all() as Row[])
      .map((row) => ({ provider: stringValue(row, "provider_id"), limit: Number(row.daily_token_budget) }));
    if (!budget.rules.length && !cards.length) return [];
    const reading = this.#budgetReading(now);
    reading.rows ??= this.usageRows(now, true);
    return evaluateBudgets(budget, cards, reading.rows, now);
  }

  view(now = new Date()): ConsumptionView {
    const settings = this.settings();
    return this.#reservations.describe({ ...settings, budgets: settings.stage === "legacy" ? [] : this.budgetStatuses(now, settings) });
  }

  admit(turns: readonly BudgetTurn[], reserve: boolean) {
    if (reserve && turns.length !== 1) throw new Error("Reserve um turno por vez.");
    const now = new Date();
    let cache: BudgetReading["estimates"] | undefined;
    return this.#reservations.admit(this.view(now), turns, (turn) => {
      if (!turn.model) return null;
      cache ??= this.#budgetReading(now).estimates;
      const args = [turn.origin, turn.provider, turn.model, turn.projectId, turn.automationId ?? null];
      const key = JSON.stringify(args);
      if (!cache.has(key)) {
        const totals = this.#db.prepare(`SELECT total_tokens FROM consumption_records
          WHERE origin = ? AND provider = ? AND model = ? AND project_id IS ? AND automation_id IS ?
            AND state = 'completed' AND total_tokens IS NOT NULL AND source = 'primary'
          ORDER BY COALESCE(finished_at, at) DESC, id DESC LIMIT 100`).pluck().all(...args) as number[];
        if (cache.size >= 128) cache.clear();
        cache.set(key, estimateFigure(totals, minEstimateSamples).range?.high ?? null);
      }
      return cache.get(key) ?? null;
    }, reserve);
  }

  /** Why a local budget refuses the call, or null. Only the "budget" stage blocks. */
  refusal(call: BudgetCall, now = new Date()): string | null {
    const settings = this.settings();
    if (settings.stage !== "budget") return null;
    const statuses = this.budgetStatuses(now, settings);
    const refused = budgetRefusal(statuses, call, settings.budget.blockPercent);
    if (refused !== null) recordBudgetEvents(this.#db, settings, statuses, now, call);
    return refused;
  }

  /** Null in the "legacy" stage. */
  localUsage(now = new Date()): Map<string, ProviderLocalUsage> | null {
    return this.settings().stage === "legacy" ? null : localUsageByProvider(this.usageRows(now));
  }
}

function toRow(item: ConsumptionRecord): Record<string, string | number | null> {
  return {
    id: item.id, origin: item.origin, source: item.source, provider: item.provider, channel: item.channel, model: item.model, project_id: item.projectId, area_id: item.areaId,
    ...Object.fromEntries(linkEntries.map(([link, column]) => [column, item.links[link] ?? null])),
    state: item.state, at: item.at, started_at: item.startedAt, finished_at: item.finishedAt, duration_ms: item.durationMs,
    ...Object.fromEntries(tokenEntries.map(([field, column]) => [column, item.tokens[field]])), coverage: item.coverage
  };
}

function fromRow(row: Row): ConsumptionRecord {
  const count = (column: string) => row[column] === null ? null : Number(row[column]);
  const links: ConsumptionLinks = Object.fromEntries(linkEntries.flatMap(([link, column]) => row[column] === null ? [] : [[link, stringValue(row, column)]]));
  return {
    id: stringValue(row, "id"), origin: stringValue(row, "origin") as ConsumptionRecord["origin"], source: stringValue(row, "source") as ConsumptionRecord["source"],
    provider: nullableString(row, "provider"), channel: stringValue(row, "channel") as ConsumptionRecord["channel"], model: nullableString(row, "model"),
    projectId: nullableString(row, "project_id"), areaId: nullableString(row, "area_id"), links,
    state: stringValue(row, "state") as ConsumptionRecord["state"], at: nullableString(row, "at"), startedAt: nullableString(row, "started_at"),
    finishedAt: nullableString(row, "finished_at"), durationMs: count("duration_ms"),
    tokens: { total: count("total_tokens"), input: count("input_tokens"), output: count("output_tokens"), thinking: count("thinking_tokens"),
      cacheRead: count("cache_read_tokens"), cacheWrite: count("cache_write_tokens") },
    coverage: stringValue(row, "coverage") as ConsumptionRecord["coverage"]
  };
}
