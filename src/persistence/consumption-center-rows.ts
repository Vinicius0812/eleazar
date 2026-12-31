import type Database from "better-sqlite3";

import type { ConsumptionCenterStore, ConsumptionFact, NamedDimension } from "../core/consumption-center-types.js";
import { consumptionRoles } from "../core/consumption-reading.js";
import { consumptionTokens, type ConsumptionOrigin } from "../core/consumption.js";
import { usageEntries } from "../core/usage-history.js";
import { nullableString, stringValue, type Row } from "./control-room-rows.js";
import { listUsagePlannings, listUsageRuns, mapUsageExecution, usageExecutionSql } from "./usage-rows.js";

type Range = Parameters<ConsumptionCenterStore["readConsumptionFacts"]>[0];

/** The purpose is a fact of these origins. The others only have the one of their task, if any. */
const purposes: Partial<Record<ConsumptionOrigin, string>> = {
  coordination_planning: "planning", coordination_review: "review", cross_review: "review", chat: "conversation", chat_coordinator: "conversation", group_chat: "conversation",
  editor_suggestion: "editor", commit_suggestion: "commit", goal_planning: "planning"
};

/** Facts from the unified registry. Only ids and counts leave the database. */
export function unifiedFacts(db: Database.Database, { since, until }: Range): ConsumptionFact[] {
  // Only the conditions in use, so that SQLite can pick the index by time.
  const conditions = [...(since !== null ? ["c.at >= @since"] : []), ...(until !== null ? ["c.at < @until"] : [])];
  const rows = db.prepare(`SELECT c.at, c.origin, c.provider, c.model, c.project_id, c.area_id, COALESCE(c.task_id, t.id) AS task_id, c.execution_id, c.automation_id,
      COALESCE(c.coordination_id, (SELECT r.coordination_id FROM coordination_runs r WHERE r.id = c.coordination_run_id)) AS coordination_id,
      t.kind, t.agent_profile_id, t.status AS task_status, c.channel, c.state, c.duration_ms, c.coverage, c.total_tokens, c.input_tokens, c.output_tokens, c.thinking_tokens, c.cache_read_tokens, c.cache_write_tokens
    FROM consumption_records c LEFT JOIN tasks t ON t.id = COALESCE(c.task_id, (SELECT e.task_id FROM executions e WHERE e.id = c.execution_id))
    ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}`).all({ ...(since !== null ? { since } : {}), ...(until !== null ? { until } : {}) }) as Row[];
  return rows.map((row): ConsumptionFact => {
    const origin = stringValue(row, "origin") as ConsumptionOrigin;
    return {
      at: nullableString(row, "at"), origin: consumptionRoles[origin], purpose: purposes[origin] ?? nullableString(row, "kind"), provider: nullableString(row, "provider"),
      model: nullableString(row, "model"), projectId: nullableString(row, "project_id"), areaId: nullableString(row, "area_id"), agentId: nullableString(row, "agent_profile_id"),
      taskId: nullableString(row, "task_id"), executionId: nullableString(row, "execution_id"), automationId: nullableString(row, "automation_id"),
      coordinationId: nullableString(row, "coordination_id"), coverage: stringValue(row, "coverage") as ConsumptionFact["coverage"],
      state: stringValue(row, "state") as ConsumptionFact["state"], durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      channel: stringValue(row, "channel") as ConsumptionFact["channel"], taskCompleted: row.task_status === null ? null : row.task_status === "completed",
      tokens: consumptionTokens({ total: row.total_tokens, input: row.input_tokens, output: row.output_tokens, thinking: row.thinking_tokens, cacheRead: row.cache_read_tokens,
        cacheWrite: row.cache_write_tokens })
    };
  });
}

/** Facts from the original records, the same ones of the usage history before the activation. */
export function legacyFacts(db: Database.Database, { since, until }: Range): ConsumptionFact[] {
  const recent = "WHERE (@since IS NULL OR COALESCE(e.started_at, e.finished_at, t.updated_at) >= @since)";
  const scope = { since, projectId: null };
  const entries = usageEntries({ executions: (db.prepare(`${usageExecutionSql} ${recent}`).all({ since }) as Row[]).map(mapUsageExecution),
    plannings: listUsagePlannings(db, scope), runs: listUsageRuns(db, scope) });
  const origins = new Map((db.prepare(`SELECT e.id, t.id AS task_id, t.kind, t.agent_profile_id, t.status AS task_status,
      (SELECT r.coordination_id FROM coordination_runs r WHERE r.id = t.coordination_run_id) AS coordination_id,
      (SELECT u.automation_id FROM automation_runs u WHERE u.task_id = t.id AND u.execution_id = e.id LIMIT 1) AS automation_id
    FROM executions e JOIN tasks t ON t.id = e.task_id ${recent}`).all({ since }) as Row[]).map((row) => [stringValue(row, "id"), row]));
  return entries.flatMap((item): ConsumptionFact[] => {
    if ((since !== null && item.at < since) || (until !== null && item.at >= until)) return [];
    const row = item.source.kind === "execution" ? origins.get(item.source.executionId) : undefined;
    const own = (column: string) => row ? nullableString(row, column) : null;
    return [{
      at: item.at || null, origin: own("automation_id") ? "automation" : item.role, purpose: row ? own("kind") : item.role === "planning" || item.role === "review" ? item.role : null,
      provider: item.provider, model: item.model, projectId: item.projectId, areaId: item.areaId, agentId: own("agent_profile_id"), taskId: own("task_id"),
      executionId: item.source.kind === "execution" ? item.source.executionId : null, automationId: own("automation_id"),
      coordinationId: item.source.kind === "coordination" ? item.source.coordinationId : own("coordination_id"), coverage: item.coverage, tokens: consumptionTokens(item.usage),
      // The original records never list the calls made by API key.
      state: item.state, durationMs: item.durationMs, channel: "agent", taskCompleted: row ? own("task_status") === "completed" : null
    }];
  });
}

const nameSql: Record<NamedDimension, string> = {
  taskId: "SELECT id, title AS name FROM tasks WHERE id",
  executionId: "SELECT e.id, t.title AS name FROM executions e JOIN tasks t ON t.id = e.task_id WHERE e.id",
  automationId: "SELECT id, name FROM automations WHERE id",
  // The request of a coordination is a prompt; the title of its conversation is what the menu already shows.
  coordinationId: "SELECT c.id, v.title AS name FROM coordinations c JOIN conversations v ON v.id = c.conversation_id WHERE c.id"
};
export function consumptionNames(db: Database.Database, dimension: NamedDimension, ids: readonly string[]): Map<string, string> {
  const rows = db.prepare(`${nameSql[dimension]} IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as Row[];
  return new Map(rows.map((row) => [stringValue(row, "id"), stringValue(row, "name")]));
}
