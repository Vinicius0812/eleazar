import { isDeepStrictEqual } from "node:util";

import type Database from "better-sqlite3";

import {
  consumptionTokens, hasTokens, mergeConsumption, type ConsumptionLinks, type ConsumptionRecord, type ConsumptionSink, type ConsumptionTokenField
} from "../core/consumption.js";
import { importedConsumption } from "../core/consumption-history.js";
import type { TokenUsage } from "../core/contracts.js";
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
const upsert = `INSERT INTO consumption_records (${columns.join(", ")}) VALUES (${columns.map((column) => `@${column}`).join(", ")})
  ON CONFLICT(id) DO UPDATE SET ${columns.slice(1).map((column) => `${column} = excluded.${column}`).join(", ")}`;

/**
 * Consumption by call, over a connection that already has the schema. Every write joins the transaction of the caller,
 * so the record and the result it describes are stored together or not at all.
 */
export class SqliteConsumptionStore implements ConsumptionSink {
  readonly #db: Database.Database;
  constructor(db: Database.Database) { this.#db = db; }

  /** Merges with what is stored under the same id, so a repetition or a mirror never adds up. */
  record(records: readonly ConsumptionRecord[]): void {
    if (!records.length) return;
    this.#db.transaction(() => {
      for (const next of mergeConsumption(records)) {
        const stored = this.get(next.id);
        const merged = stored ? mergeConsumption([stored, next])[0]! : next;
        // The progress of a coordination is saved several times per second and rarely changes a call.
        if (!stored || !isDeepStrictEqual(stored, merged)) this.#db.prepare(upsert).run(toRow(merged));
      }
    }).immediate();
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

  /** Figures that arrived after the call was closed. False when there is no such call or it already has figures. */
  addUsage(id: string, usage: TokenUsage): boolean {
    const tokens = consumptionTokens(usage);
    if (!hasTokens(tokens)) return false;
    return this.#db.transaction(() => {
      const stored = this.get(id);
      if (!stored || hasTokens(stored.tokens)) return false;
      this.#db.prepare(upsert).run(toRow({ ...stored, tokens, coverage: "reported" }));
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
