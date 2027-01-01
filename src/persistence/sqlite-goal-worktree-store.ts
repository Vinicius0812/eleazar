import type Database from "better-sqlite3";

import { conflict } from "../core/errors.js";
import type { GoalWorktree, GoalWorktreeState, GoalWorktreeStore } from "../core/goal-isolation-types.js";
import { stringValue, type Row } from "./control-room-rows.js";

/** Which checkout belongs to each goal. The rows are never changed or deleted, so a lost checkout stays known as lost. */
export class SqliteGoalWorktreeStore implements GoalWorktreeStore {
  constructor(private readonly db: Database.Database) {}

  getGoalWorktree(goalId: string, directoryId: string): GoalWorktree | null {
    const row = this.db.prepare("SELECT * FROM goal_worktrees WHERE goal_id = ? AND directory_id = ?").get(goalId, directoryId) as Row | undefined;
    return row ? fromRow(row) : null;
  }

  listGoalWorktrees(goalId: string): GoalWorktree[] {
    return (this.db.prepare("SELECT * FROM goal_worktrees WHERE goal_id = ? ORDER BY rowid").all(goalId) as Row[]).map(fromRow);
  }

  recordGoalWorktree(worktree: GoalWorktree): void {
    this.db.prepare(`INSERT INTO goal_worktrees (goal_id, directory_id, path, branch, base_commit, repository, identity, source_dirty, created_at)
      VALUES (@goalId, @directoryId, @path, @branch, @baseCommit, @repository, @identity, @sourceDirty, @createdAt)`)
      .run({ ...worktree, sourceDirty: worktree.sourceDirty ? 1 : 0 });
  }

  recordGoalWorktreeState(state: GoalWorktreeState): void {
    this.db.transaction(() => {
      if (state.attemptId !== null && !this.db.prepare("SELECT 1 FROM goal_step_attempts WHERE id = ? AND state = 'sending'").get(state.attemptId)) {
        throw conflict("Esta tentativa não está mais em envio.");
      }
      this.db.prepare(`INSERT INTO goal_worktree_states (goal_id, directory_id, sequence, run_id, attempt_id, kind, digest, at)
        VALUES (@goalId, @directoryId, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM goal_worktree_states WHERE goal_id = @goalId AND directory_id = @directoryId),
        @runId, @attemptId, @kind, @digest, @at)`).run(state);
    }).immediate();
  }

  latestGoalWorktreeState(goalId: string, directoryId: string, trusted: boolean): GoalWorktreeState | null {
    const row = this.db.prepare(`SELECT * FROM goal_worktree_states WHERE goal_id = ? AND directory_id = ? ${trusted ? "AND kind <> 'changed'" : ""} ORDER BY sequence DESC LIMIT 1`)
      .get(goalId, directoryId) as Row | undefined;
    return row ? { goalId, directoryId, runId: stringValue(row, "run_id"), attemptId: row.attempt_id === null ? null : stringValue(row, "attempt_id"),
      kind: stringValue(row, "kind") as GoalWorktreeState["kind"], digest: stringValue(row, "digest"), at: stringValue(row, "at") } : null;
  }
}

function fromRow(row: Row): GoalWorktree {
  return { goalId: stringValue(row, "goal_id"), directoryId: stringValue(row, "directory_id"), path: stringValue(row, "path"), branch: stringValue(row, "branch"),
    baseCommit: stringValue(row, "base_commit"), repository: stringValue(row, "repository"), identity: stringValue(row, "identity"),
    sourceDirty: Number(row.source_dirty) === 1, createdAt: stringValue(row, "created_at") };
}
