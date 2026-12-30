import type Database from "better-sqlite3";

import type { ConsumptionRecord } from "../core/consumption.js";
import { consumptionEntry } from "../core/consumption-reading.js";
import type { UnifiedUsage, UsageEntry, UsageScope } from "../core/usage-history-types.js";
import { nullableString, stringValue, type Row } from "./control-room-rows.js";
import type { SqliteConsumptionStore } from "./sqlite-consumption-store.js";

/** The usage history from the registry. Titles and pages are looked up only for the entries shown; prompts and answers never. */
export function readUnifiedUsage(db: Database.Database, store: SqliteConsumptionStore, { since, projectId, areaId }: UsageScope): UnifiedUsage {
  const records = store.list({ ...(since !== null ? { since } : {}), ...(projectId !== null ? { projectId } : {}), ...(areaId !== null ? { areaId } : {}) });
  const links = new Map(records.map((item) => [item.id, item.links]));
  return { entries: records.map(consumptionEntry), describe: (entry) => describe(db, links.get(entry.id) ?? {}) };
}

function describe(db: Database.Database, links: ConsumptionRecord["links"]): Pick<UsageEntry, "title" | "source"> {
  const one = (sql: string, id: string | undefined) => id === undefined ? undefined : db.prepare(sql).get(id) as Row | undefined;
  const execution = one("SELECT t.title FROM executions e JOIN tasks t ON t.id = e.task_id WHERE e.id = ?", links.executionId);
  if (execution && links.executionId !== undefined) return { title: stringValue(execution, "title"), source: { kind: "execution", executionId: links.executionId } };

  const coordination = one("SELECT conversation_id FROM coordinations WHERE id = ?", links.coordinationId);
  if (coordination && links.coordinationId !== undefined) {
    const subtask = links.coordinationRunId === undefined || links.subtaskId === undefined ? undefined
      : db.prepare(`SELECT json_extract(s.value, '$.title') AS title FROM coordination_runs r, json_each(r.data_json, '$.plan.subtasks') s
          WHERE r.id = ? AND json_extract(s.value, '$.id') = ?`).get(links.coordinationRunId, links.subtaskId) as Row | undefined;
    return { title: subtask ? nullableString(subtask, "title") : null,
      source: { kind: "coordination", conversationId: stringValue(coordination, "conversation_id"), coordinationId: links.coordinationId } };
  }
  const conversation = one("SELECT id FROM conversations WHERE id = ?", links.conversationId);
  return { title: null, source: conversation ? { kind: "conversation", conversationId: stringValue(conversation, "id") } : { kind: "none" } };
}
