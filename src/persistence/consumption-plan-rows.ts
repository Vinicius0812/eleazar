import type Database from "better-sqlite3";

import { tightestBudget, budgetApplies, type BudgetCall, type BudgetSettings, type BudgetStatus, type ConsumptionSettings } from "../core/consumption-budget.js";
import {
  maxBudgetEvents, type BudgetActivity, type BudgetEvent, type BudgetEventKind, type Charge, type ChargeInput, type PriceInput, type PriceRates, type PriceVersion
} from "../core/consumption-insights-types.js";
import { priceStart } from "../core/consumption-insights.js";
import { conflict } from "../core/errors.js";
import { nullableString, stringValue, type Row } from "./control-room-rows.js";

/**
 * Prices, real charges and history of the budgets. Like `consumption_settings`, each table is only created on its first
 * write, without a new schema version: a database that never used them stays as it was, and an earlier build opens it.
 */
const tables = {
  consumption_prices: `CREATE TABLE IF NOT EXISTS consumption_prices (id INTEGER PRIMARY KEY, provider TEXT NOT NULL, model TEXT NOT NULL,
    channel TEXT NOT NULL CHECK (channel IN ('agent', 'api')), billing TEXT NOT NULL CHECK (billing IN ('api', 'subscription', 'credits')), currency TEXT NOT NULL,
    rates_json TEXT, effective_from TEXT NOT NULL, recorded_at TEXT NOT NULL)`,
  consumption_charges: `CREATE TABLE IF NOT EXISTS consumption_charges (id INTEGER PRIMARY KEY, provider TEXT NOT NULL,
    billing TEXT NOT NULL CHECK (billing IN ('api', 'subscription', 'credits')), amount REAL NOT NULL, currency TEXT NOT NULL, charged_on TEXT NOT NULL, recorded_at TEXT NOT NULL)`,
  consumption_budget_events: `CREATE TABLE IF NOT EXISTS consumption_budget_events (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL, target TEXT NOT NULL,
    period TEXT NOT NULL, source TEXT NOT NULL, token_limit INTEGER NOT NULL, threshold INTEGER NOT NULL, used INTEGER NOT NULL, without_total INTEGER NOT NULL,
    enforced INTEGER NOT NULL, since TEXT NOT NULL, at TEXT NOT NULL, UNIQUE (kind, scope, target, period, source, token_limit, threshold, enforced, since))`
} as const;
type Table = keyof typeof tables;
const maxRows = 2_000;

const exists = (db: Database.Database, table: Table) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
const rowsOf = (db: Database.Database, table: Table, order: string) => exists(db, table) ? db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all() as Row[] : [];
function assertRoom(db: Database.Database, table: Table): void {
  if ((db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total: number }).total >= maxRows) throw conflict(`O limite de ${maxRows} registros foi atingido.`);
}

export function listPrices(db: Database.Database): PriceVersion[] {
  return rowsOf(db, "consumption_prices", "provider, model, channel, effective_from, id").map((row) => {
    const rates = nullableString(row, "rates_json");
    return { id: Number(row.id), provider: stringValue(row, "provider"), model: stringValue(row, "model"), channel: stringValue(row, "channel") as PriceVersion["channel"],
      billing: stringValue(row, "billing") as PriceVersion["billing"], currency: stringValue(row, "currency"), rates: rates === null ? null : JSON.parse(rates) as PriceRates,
      effectiveFrom: stringValue(row, "effective_from"), recordedAt: stringValue(row, "recorded_at") };
  });
}

/** Only adds. The check and the write share the lock, so two windows cannot both change the same past. */
export function savePrice(db: Database.Database, price: PriceInput, now: Date): PriceVersion {
  return db.transaction((): PriceVersion => {
    db.exec(tables.consumption_prices);
    assertRoom(db, "consumption_prices");
    const version = { ...price, effectiveFrom: priceStart(listPrices(db), price, now), recordedAt: now.toISOString() };
    const { lastInsertRowid } = db.prepare(`INSERT INTO consumption_prices (provider, model, channel, billing, currency, rates_json, effective_from, recorded_at)
      VALUES (@provider, @model, @channel, @billing, @currency, @rates, @effectiveFrom, @recordedAt)`).run({ ...version, rates: price.rates && JSON.stringify(price.rates) });
    return { ...version, id: Number(lastInsertRowid) };
  }).immediate();
}

export function listCharges(db: Database.Database): Charge[] {
  return rowsOf(db, "consumption_charges", "charged_on DESC, id DESC").map((row) => ({ id: Number(row.id), provider: stringValue(row, "provider"),
    billing: stringValue(row, "billing") as Charge["billing"], amount: Number(row.amount), currency: stringValue(row, "currency"), chargedOn: stringValue(row, "charged_on"),
    recordedAt: stringValue(row, "recorded_at") }));
}
export function saveCharge(db: Database.Database, charge: ChargeInput, now: Date): Charge {
  return db.transaction((): Charge => {
    db.exec(tables.consumption_charges);
    assertRoom(db, "consumption_charges");
    const item = { ...charge, recordedAt: now.toISOString() };
    const { lastInsertRowid } = db.prepare(`INSERT INTO consumption_charges (provider, billing, amount, currency, charged_on, recorded_at)
      VALUES (@provider, @billing, @amount, @currency, @chargedOn, @recordedAt)`).run(item);
    return { ...item, id: Number(lastInsertRowid) };
  }).immediate();
}
export const removeCharge = (db: Database.Database, id: number): boolean =>
  exists(db, "consumption_charges") && db.prepare("DELETE FROM consumption_charges WHERE id = ?").run(id).changes > 0;

/** Newest first. */
export function listBudgetEvents(db: Database.Database): BudgetEvent[] {
  if (!exists(db, "consumption_budget_events")) return [];
  return (db.prepare("SELECT * FROM consumption_budget_events ORDER BY at DESC, id DESC LIMIT ?").all(maxBudgetEvents) as Row[]).map((row) => ({
    id: Number(row.id), kind: stringValue(row, "kind") as BudgetEventKind, scope: stringValue(row, "scope") as BudgetEvent["scope"], target: stringValue(row, "target") || null,
    period: stringValue(row, "period") as BudgetEvent["period"], source: stringValue(row, "source") as BudgetEvent["source"], limit: Number(row.token_limit),
    threshold: Number(row.threshold), used: Number(row.used), withoutTotal: Number(row.without_total), enforced: row.enforced === 1, since: stringValue(row, "since"), at: stringValue(row, "at")
  }));
}

/** Measured calls since a time, dated like the budgets: by their end or, without it, by when they were made. */
export function budgetActivity(db: Database.Database, since: string): BudgetActivity[] {
  return (db.prepare(`SELECT provider, project_id, automation_id, COALESCE(finished_at, at) AS day FROM consumption_records
    WHERE COALESCE(finished_at, at) >= ? AND total_tokens > 0`).all(since) as Row[]).map((row) => ({ provider: nullableString(row, "provider"),
    projectId: nullableString(row, "project_id"), automationId: nullableString(row, "automation_id"), at: stringValue(row, "day") }));
}

const thresholdOf = ({ alerts, blockPercent }: BudgetSettings, kind: BudgetEventKind) => kind === "warning" ? alerts[0] : kind === "critical" ? alerts[1] : blockPercent;

/**
 * Keeps the first time each budget reached a state in its period. It is only a record: when it cannot be written, the
 * result of the call and the decision of the budget stay exactly the same.
 */
export function recordBudgetEvents(db: Database.Database, { stage, budget }: ConsumptionSettings, statuses: readonly BudgetStatus[], now: Date, refused?: BudgetCall): void {
  if (db.readonly || stage === "legacy") return;
  const reached = statuses.flatMap((item) => item.state === "ok" ? [] : [{ item, kind: item.state as BudgetEventKind }]);
  const worst = refused && tightestBudget(statuses.filter((item) => item.state === "blocked" && budgetApplies(item, refused)));
  if (worst) reached.push({ item: worst, kind: "refused" });
  if (!reached.length) return;
  const rows = reached.map(({ item, kind }) => ({ kind, scope: item.scope, target: item.target ?? "", period: item.period, source: item.source, limit: item.limit,
    threshold: thresholdOf(budget, kind), used: item.used, withoutTotal: item.withoutTotal, enforced: stage === "budget" ? 1 : 0, since: item.since, at: now.toISOString() }));
  const nested = db.inTransaction;
  try {
    // Usually everything is already there, and then no write lock is taken.
    const same = exists(db, "consumption_budget_events") ? db.prepare(`SELECT 1 FROM consumption_budget_events WHERE kind = @kind AND scope = @scope AND target = @target AND period = @period
      AND source = @source AND token_limit = @limit AND threshold = @threshold AND enforced = @enforced AND since = @since`) : null;
    const added = same ? rows.filter(({ used: _used, withoutTotal: _withoutTotal, at: _at, ...key }) => same.get(key) === undefined) : rows;
    if (!added.length) return;
    db.transaction(() => {
      db.exec(tables.consumption_budget_events);
      const insert = db.prepare(`INSERT OR IGNORE INTO consumption_budget_events (kind, scope, target, period, source, token_limit, threshold, used, without_total, enforced, since, at)
        VALUES (@kind, @scope, @target, @period, @source, @limit, @threshold, @used, @withoutTotal, @enforced, @since, @at)`);
      for (const row of added) insert.run(row);
    }).immediate();
  } catch (error) {
    // SQLite may undo the whole transaction of the caller, for example with a full disk. That must not pass in silence.
    if (nested && !db.inTransaction) throw error;
  }
}
