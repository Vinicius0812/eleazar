import type Database from "better-sqlite3";

import { maxCoordinationSubtasks } from "../core/coordination.js";
import type { UsageExecutionRow, UsagePlanningRow, UsageRunRow, UsageScope } from "../core/usage-history-types.js";
import { nullableString, parseUsage, stringValue, type Row } from "./control-room-rows.js";

/** Original records of the consumption, over any connection. Shared by the usage history and by the import of the history. */

/** A restart closes an execution as failed; only its event tells that the provider did not end it. */
export const usageExecutionSql = `SELECT e.id, e.task_id, e.provider, e.model, e.status, e.started_at, e.finished_at, e.usage_json,
    t.title, t.project_id, t.area_id, t.updated_at, t.coordination_run_id, t.coordination_run_id IS NOT NULL AS coordinated,
    EXISTS (SELECT 1 FROM execution_events v WHERE v.execution_id = e.id AND v.kind = 'interrupted') AS interrupted
  FROM executions e JOIN tasks t ON t.id = e.task_id`;
export const mapUsageExecution = (row: Row): UsageExecutionRow => ({ id: stringValue(row, "id"), title: stringValue(row, "title"), projectId: stringValue(row, "project_id"),
  areaId: nullableString(row, "area_id"), coordinated: row.coordinated === 1, provider: nullableString(row, "provider"), model: nullableString(row, "model"),
  status: stringValue(row, "status") as UsageExecutionRow["status"], interrupted: row.interrupted === 1, startedAt: nullableString(row, "started_at"),
  finishedAt: nullableString(row, "finished_at"), updatedAt: stringValue(row, "updated_at"), usage: parseUsage(nullableString(row, "usage_json")) });

/** Texts of a coordination run that no listing needs. */
export const largeRunFields = ["$.references", "$.memories", ...Array.from({ length: maxCoordinationSubtasks }, (_, index) => [`$.results[${index}].content`, `$.results[${index}].review.patch`]).flat()];
export const jsonPaths = (paths: readonly string[]) => paths.map((path) => `'${path}'`).join(", ");
const coordinationOrigin = (row: Row) => ({ coordinationId: stringValue(row, "id"), conversationId: stringValue(row, "conversation_id"),
  projectId: nullableString(row, "project_id"), areaId: nullableString(row, "area_id") });

export function listUsagePlannings(db: Database.Database, { since, projectId }: Omit<UsageScope, "areaId">): UsagePlanningRow[] {
  const rows = db.prepare(`SELECT c.id, c.conversation_id, v.project_id, v.area_id, json_extract(c.data_json, '$.planning') AS turn_json
    FROM coordinations c JOIN conversations v ON v.id = c.conversation_id
    WHERE turn_json IS NOT NULL AND (@projectId IS NULL OR v.project_id = @projectId)
      AND (@since IS NULL OR json_extract(turn_json, '$.startedAt') >= @since)`).all({ since, projectId }) as Row[];
  return rows.map((row) => ({ ...coordinationOrigin(row), turn: JSON.parse(stringValue(row, "turn_json")) as UsagePlanningRow["turn"] }));
}

export function listUsageRuns(db: Database.Database, { since, projectId }: Omit<UsageScope, "areaId">): UsageRunRow[] {
  // No turn of a run ends after the run, so older ones are skipped whole. The answers never leave the database.
  const omitted = jsonPaths([...largeRunFields, "$.grants", "$.report.summary", "$.report.divergences", "$.report.criteria", "$.report.gaps", "$.report.memories"]);
  const rows = db.prepare(`SELECT c.id, c.conversation_id, v.project_id, v.area_id, json_remove(r.data_json, ${omitted}) AS run_json
    FROM coordination_runs r JOIN coordinations c ON c.id = r.coordination_id JOIN conversations v ON v.id = c.conversation_id
    WHERE (@projectId IS NULL OR v.project_id = @projectId)
      AND (@since IS NULL OR COALESCE(json_extract(r.data_json, '$.finishedAt'), @since) >= @since)`).all({ since, projectId }) as Row[];
  return rows.map((row) => ({ ...coordinationOrigin(row), run: JSON.parse(stringValue(row, "run_json")) as UsageRunRow["run"] }));
}
