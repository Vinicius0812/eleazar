import type Database from "better-sqlite3";

import type { GoalWorktree, GoalWorktreeStore } from "../core/goal-isolation-types.js";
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
}

function fromRow(row: Row): GoalWorktree {
  return { goalId: stringValue(row, "goal_id"), directoryId: stringValue(row, "directory_id"), path: stringValue(row, "path"), branch: stringValue(row, "branch"),
    baseCommit: stringValue(row, "base_commit"), repository: stringValue(row, "repository"), identity: stringValue(row, "identity"),
    sourceDirty: Number(row.source_dirty) === 1, createdAt: stringValue(row, "created_at") };
}
