import { existsSync } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";

import Database from "better-sqlite3";

import {
  automationConsumption, coordinationRunConsumption, executionConsumption, mergeConsumption, messageConsumption, planningConsumption, type ConsumptionRecord
} from "../core/consumption.js";
import { planImport, reconcileConsumption, restartedAnswerError, type BudgetReading, type ConsumptionReconciliation, type ImportPlan } from "../core/consumption-history.js";
import { consumptionStages, defaultConsumptionSettings, type ConsumptionSettings, type ConsumptionStage } from "../core/consumption-budget.js";
import { compareReadings, type ReadingComparison } from "../core/consumption-reading.js";
import type { ConversationMessage } from "../core/conversations.js";
import { usageEntries, type UsageEntry } from "../core/usage-history.js";
import { consumptionSchemaVersion, currentSchemaVersion, schemaVersion } from "./control-room-migrations.js";
import { nullableString, parseUsage, stringValue, type Row } from "./control-room-rows.js";
import { SqliteAutomationStore } from "./sqlite-automation-store.js";
import { SqliteConsumptionStore } from "./sqlite-consumption-store.js";
import { listUsagePlannings, listUsageRuns, mapUsageExecution, usageExecutionSql } from "./usage-rows.js";

export type ConsumptionHistoryCode = "database_missing" | "schema_outdated" | "schema_newer" | "unreadable_source" | "database_busy" | "not_reconciled" | "stage_order" | "settings_unreadable";

/** A refusal whose code and message can be shown anywhere: they never carry a path, an id or a recorded text. */
export class ConsumptionHistoryError extends Error {
  constructor(readonly code: ConsumptionHistoryCode, message: string) { super(message); this.name = "ConsumptionHistoryError"; }
}

/** What may be shown about a failure. The original message can have paths or contents, so only known codes pass. */
export function safeFailure(error: unknown): { code: string; message: string } {
  if (error instanceof ConsumptionHistoryError) return { code: error.code, message: error.message };
  const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";
  if (/^SQLITE_(BUSY|LOCKED)/.test(code)) return { code: "database_busy", message: "O banco está em uso. Tente de novo; o que já foi importado continua válido." };
  if (/^(SQLITE_)?[A-Z]+(_[A-Z]+)*$/.test(code)) return { code: code.toLowerCase(), message: `A operação falhou com o código ${code}.` };
  return { code: "unexpected_error", message: "A operação falhou por um erro inesperado." };
}

/** Opens a database that already has the consumption registry of this release. It never creates or migrates one. */
export function openCurrentDatabase(path: string, readonly: boolean): Database.Database {
  if (!existsSync(path)) throw new ConsumptionHistoryError("database_missing", "Não há banco do Control Room na pasta de dados configurada.");
  const db = new Database(path, { readonly, fileMustExist: true });
  try {
    const version = schemaVersion(db);
    if (version > currentSchemaVersion) throw new ConsumptionHistoryError("schema_newer", "O banco é de uma versão mais nova do Eleazar. Nada foi alterado.");
    if (version < consumptionSchemaVersion) throw new ConsumptionHistoryError("schema_outdated", "O banco é de uma versão anterior. Faça um backup e abra o Control Room uma vez para atualizá-lo.");
    return db;
  } catch (error) { db.close(); throw error; }
}

export interface ConsumptionSnapshot {
  /** Which readings use the registry now. */
  stage: ConsumptionStage;
  sources: { executions: number; automationRuns: number; answers: number; plannings: number; coordinationRuns: number };
  /** One per call, already with its mirrors. */
  history: ConsumptionRecord[];
  mirrors: number;
  /** Stored figures that are not valid JSON. They stay unknown. */
  unreadableUsage: number;
  entries: UsageEntry[];
  budget: BudgetReading[];
  stored: ConsumptionRecord[];
}

/** Everything the import and the comparison need, from one moment of the database. Prompts and answers are never selected. */
export function readConsumptionSnapshot(db: Database.Database): ConsumptionSnapshot {
  return db.transaction((): ConsumptionSnapshot => {
    const count = (sql: string) => (db.prepare(sql).get() as { total: number }).total;
    const documents = count("SELECT (SELECT COUNT(*) FROM coordinations WHERE NOT json_valid(data_json)) + (SELECT COUNT(*) FROM coordination_runs WHERE NOT json_valid(data_json)) AS total");
    if (documents) throw new ConsumptionHistoryError("unreadable_source", `Há ${documents} registro(s) de coordenação ilegível(is). Nada foi importado.`);
    const everything = { since: null, projectId: null };
    const executionRows = db.prepare(usageExecutionSql).all() as Row[];
    const executions = executionRows.map(mapUsageExecution);
    const automationRuns = new SqliteAutomationStore(db).listExecutedRuns();
    const answers = db.prepare(`SELECT m.id, m.conversation_id, m.mode, m.kind, m.status, m.provider, m.model, m.usage_json, m.created_at, m.updated_at,
        COALESCE(m.status = 'failed' AND m.error = ?, 0) AS interrupted, v.project_id, v.area_id
      FROM conversation_messages m LEFT JOIN conversations v ON v.id = m.conversation_id WHERE m.role = 'assistant'`).all(restartedAnswerError) as Row[];
    const plannings = listUsagePlannings(db, everything);
    const runs = listUsageRuns(db, everything);

    let readings: ConsumptionRecord[];
    let entries: UsageEntry[];
    try {
      entries = usageEntries({ executions, plannings, runs });
      readings = [
        ...executions.map((row, index) => {
          const coordinationRunId = nullableString(executionRows[index]!, "coordination_run_id");
          return executionConsumption(row, { taskId: stringValue(executionRows[index]!, "task_id"), ...(coordinationRunId ? { coordinationRunId } : {}) });
        }),
        ...automationRuns.flatMap(({ run, projectId }) => automationConsumption(run, projectId) ?? []),
        ...answers.flatMap((row) => answerConsumption(row) ?? []),
        ...plannings.map(planningConsumption),
        ...runs.flatMap(coordinationRunConsumption)
      ].map(checked);
    } catch (error) {
      if (error instanceof ConsumptionHistoryError) throw error;
      throw new ConsumptionHistoryError("unreadable_source", "Há registros do histórico em um formato desconhecido. Nada foi importado.");
    }
    const history = mergeConsumption(readings);
    return {
      stage: readSettings(db).stage,
      sources: { executions: executions.length, automationRuns: automationRuns.length, answers: answers.length, plannings: plannings.length, coordinationRuns: runs.length },
      history, mirrors: readings.length - history.length, entries,
      unreadableUsage: count(["executions", "automation_runs", "conversation_messages"].map((table) => `SELECT COUNT(*) AS found FROM ${table} WHERE usage_json IS NOT NULL AND NOT json_valid(usage_json)`)
        .reduce((sql, part, index) => `${sql}${index ? " UNION ALL " : ""}${part}`, "SELECT SUM(found) AS total FROM (") + ")"),
      // The same rows and the same total as the daily budget.
      budget: (db.prepare(`SELECT id, provider, finished_at, total FROM (SELECT id, provider, finished_at,
          CASE WHEN json_valid(usage_json) THEN json_extract(usage_json, '$.total') END AS total FROM executions)
        WHERE provider IS NOT NULL AND finished_at IS NOT NULL AND total IS NOT NULL`).all() as Row[])
        .map((row) => ({ executionId: stringValue(row, "id"), provider: stringValue(row, "provider"), finishedAt: stringValue(row, "finished_at"), total: row.total })),
      stored: new SqliteConsumptionStore(db).list()
    };
  })();
}

function readSettings(db: Database.Database): ConsumptionSettings {
  try { return new SqliteConsumptionStore(db).settings(); }
  catch { throw new ConsumptionHistoryError("settings_unreadable", "A configuração de consumo está ilegível. Execute: eleazar consumption deactivate"); }
}

export interface StageChange { changed: boolean; from: ConsumptionStage | null; stage: ConsumptionStage }

/**
 * Makes the readings of `target` use the registry. The comparison and the change share one transaction, so nothing
 * recorded meanwhile can pass between them. One step at a time: budgets only after the history was seen working.
 */
export function activateConsumption(path: string, target: Exclude<ConsumptionStage, "legacy">, knownProviders: readonly string[], now = new Date()): StageChange {
  const db = openCurrentDatabase(path, false);
  try {
    return db.transaction((): StageChange => {
      const current = readSettings(db);
      const [from, to] = [consumptionStages.indexOf(current.stage), consumptionStages.indexOf(target)];
      if (from >= to) return { changed: false, from: current.stage, stage: current.stage };
      if (to > from + 1) throw new ConsumptionHistoryError("stage_order", "Ative antes o histórico: eleazar consumption activate history. Nada foi alterado.");
      if (!reconcileSnapshot(readConsumptionSnapshot(db), knownProviders).ok) {
        throw new ConsumptionHistoryError("not_reconciled", "As leituras ainda não conciliam. Execute migrate e confira reconcile antes de ativar. Nada foi alterado.");
      }
      new SqliteConsumptionStore(db).saveSettings({ ...current, stage: target, changedAt: now.toISOString() });
      return { changed: true, from: current.stage, stage: target };
    }).immediate();
  } finally { db.close(); }
}

/** Goes back to an earlier stage. Records and budgets stay, and the original records were never changed. Unreadable settings are replaced by the defaults. */
export function deactivateConsumption(path: string, target: Exclude<ConsumptionStage, "budget"> = "legacy", now = new Date()): StageChange {
  const db = openCurrentDatabase(path, false);
  try {
    return db.transaction((): StageChange => {
      const store = new SqliteConsumptionStore(db);
      let current: ConsumptionSettings | null;
      try { current = store.settings(); } catch { current = null; }
      if (!current && target !== "legacy") throw new ConsumptionHistoryError("settings_unreadable", "A configuração de consumo está ilegível. Execute: eleazar consumption deactivate");
      if (current && consumptionStages.indexOf(current.stage) <= consumptionStages.indexOf(target)) return { changed: false, from: current.stage, stage: current.stage };
      store.saveSettings({ ...(current ?? defaultConsumptionSettings()), stage: target, changedAt: now.toISOString() });
      return { changed: true, from: current?.stage ?? null, stage: target };
    }).immediate();
  } finally { db.close(); }
}

function answerConsumption(row: Row): ConsumptionRecord | null {
  const text = (column: string) => nullableString(row, column);
  const [provider, model, areaId, usage] = [text("provider"), text("model"), text("area_id"), parseUsage(text("usage_json"))];
  const message: ConversationMessage = {
    id: stringValue(row, "id"), conversationId: stringValue(row, "conversation_id"), role: "assistant", mode: stringValue(row, "mode") as ConversationMessage["mode"],
    kind: stringValue(row, "kind") as ConversationMessage["kind"], content: "", proposals: [], status: stringValue(row, "status") as ConversationMessage["status"], error: null,
    createdAt: stringValue(row, "created_at"), updatedAt: stringValue(row, "updated_at"), ...(provider !== null ? { provider } : {}), ...(model !== null ? { model } : {}), ...(usage ? { usage } : {})
  };
  return messageConsumption(message, { projectId: text("project_id"), ...(areaId ? { areaId } : {}) }, row.interrupted === 1);
}

const states = new Set<unknown>(["waiting", "running", "completed", "failed", "cancelled", "interrupted"]);
/** Older documents can miss a field, which becomes null. A state this release does not know stops the import. */
function checked(item: ConsumptionRecord): ConsumptionRecord {
  if (!states.has(item.state)) throw new ConsumptionHistoryError("unreadable_source", "Há registros do histórico em um estado desconhecido. Nada foi importado.");
  return { ...item, provider: item.provider ?? null, model: item.model ?? null, projectId: item.projectId ?? null, areaId: item.areaId ?? null,
    at: item.at ?? null, startedAt: item.startedAt ?? null, finishedAt: item.finishedAt ?? null };
}

/** One consistent reading over a connection that cannot write. */
export function readConsumptionDatabase(path: string): ConsumptionSnapshot {
  const db = openCurrentDatabase(path, true);
  try { return readConsumptionSnapshot(db); } finally { db.close(); }
}

export const planSnapshot = (snapshot: ConsumptionSnapshot): ImportPlan => planImport(snapshot.stored, snapshot.history);
export const reconcileSnapshot = (snapshot: ConsumptionSnapshot, knownProviders: readonly string[]): ConsumptionReconciliation =>
  reconcileConsumption({ ...snapshot, knownProviders });
export const compareSnapshot = (snapshot: ConsumptionSnapshot, knownProviders: readonly string[], now = new Date()): ReadingComparison =>
  compareReadings(snapshot, knownProviders, now);

export interface ConsumptionImportOptions {
  /** Runs once, right before the first write, and only when there is something to write. A failure cancels the import. */
  backup: () => Promise<string>;
  batchSize?: number;
  /** Checked between batches: what was written stays, and the next import continues from there. */
  signal?: AbortSignal;
  onBatch?: (batches: number) => void;
}
export interface ConsumptionImportResult {
  status: "completed" | "unchanged" | "interrupted" | "incomplete";
  inserted: number;
  completed: number;
  /** Calls of the history that already were in the registry. */
  unchanged: number;
  batches: number;
  /** Calls still to import, read again from the database at the end. */
  remaining: number;
  /** What `backup` returned. Null when nothing had to be written. */
  backup: string | null;
}

/** Imports the history in short transactions. No progress is stored: the stable ids are enough to resume. */
export async function importConsumptionHistory(path: string, { backup, batchSize = 500, signal, onBatch }: ConsumptionImportOptions): Promise<ConsumptionImportResult> {
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error("O lote da importação deve ser um número inteiro positivo.");
  const plan = planSnapshot(readConsumptionDatabase(path));
  const result: ConsumptionImportResult = { status: "unchanged", inserted: 0, completed: 0, unchanged: plan.unchanged, batches: 0, remaining: plan.changes.length, backup: null };
  if (!plan.changes.length) return result;
  if (signal?.aborted) return { ...result, status: "interrupted" };
  result.backup = await backup();

  const db = openCurrentDatabase(path, false);
  try {
    const store = new SqliteConsumptionStore(db);
    for (let start = 0; start < plan.changes.length; start += batchSize) {
      // Lets a Ctrl+C arrive: the writes themselves never yield.
      await nextTurn();
      if (signal?.aborted) break;
      const batch = store.importHistory(plan.changes.slice(start, start + batchSize));
      result.inserted += batch.inserted;
      result.completed += batch.completed;
      result.unchanged += batch.unchanged;
      result.batches += 1;
      onBatch?.(result.batches);
    }
  } finally { db.close(); }
  result.remaining = planSnapshot(readConsumptionDatabase(path)).changes.length;
  result.status = !result.remaining ? "completed" : signal?.aborted ? "interrupted" : "incomplete";
  return result;
}
