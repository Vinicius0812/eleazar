import type Database from "better-sqlite3";

import { conflict } from "../core/errors.js";
import type { GoalActionEntry, GoalActionPage, GoalActionQuery, GoalActionRecord, GoalActionStore } from "../core/goal-isolation-types.js";
import { stringValue, type Row } from "./control-room-rows.js";

const textOrNull = (row: Row, key: string) => row[key] === null ? null : stringValue(row, key);

/** What the agents asked, what the host answered and what was found on disk. The rows are never changed or deleted. */
export class SqliteGoalActionStore implements GoalActionStore {
  constructor(private readonly db: Database.Database) {}

  recordGoalAction(record: GoalActionRecord): void {
    this.db.transaction(() => {
      const attempt = this.db.prepare("SELECT state FROM goal_step_attempts WHERE id = @attemptId AND goal_id = @goalId AND run_id = @runId AND step_id = @stepId")
        .get({ attemptId: record.attemptId, goalId: record.goalId, runId: record.runId, stepId: record.stepId }) as Row | undefined;
      if (!attempt || (record.decision === "authorized" && attempt.state !== "sending")) throw conflict("A ação não pertence a um envio em andamento.");
      this.db.prepare(`INSERT INTO goal_actions (goal_id, sequence, run_id, attempt_id, step_id, tool_call_id, action, path, decision, code, reason, at)
        VALUES (@goalId, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM goal_actions WHERE goal_id = @goalId), @runId, @attemptId, @stepId, @toolCallId, @action, @path, @decision, @code, @reason, @at)`)
        .run(record);
    }).immediate();
  }

  listGoalActions(goalId: string, { after, limit, decision, attemptId }: GoalActionQuery): GoalActionPage {
    // One more than asked tells whether there is another page.
    const rows = this.db.prepare(`SELECT * FROM goal_actions WHERE goal_id = @goalId AND sequence > @after AND (@decision IS NULL OR decision = @decision)
      AND (@attemptId IS NULL OR attempt_id = @attemptId) ORDER BY sequence LIMIT @wanted`).all({ goalId, after, decision, attemptId, wanted: limit + 1 }) as Row[];
    const items = rows.slice(0, limit).map(fromRow);
    return { items, next: rows.length > limit ? items.at(-1)!.sequence : null };
  }
}

function fromRow(row: Row): GoalActionEntry {
  return { goalId: stringValue(row, "goal_id"), sequence: Number(row.sequence), runId: stringValue(row, "run_id"), attemptId: stringValue(row, "attempt_id"),
    stepId: stringValue(row, "step_id"), toolCallId: textOrNull(row, "tool_call_id"), action: stringValue(row, "action") as GoalActionEntry["action"], path: textOrNull(row, "path"),
    decision: stringValue(row, "decision") as GoalActionEntry["decision"], code: stringValue(row, "code") as GoalActionEntry["code"], reason: stringValue(row, "reason"),
    at: stringValue(row, "at") };
}
