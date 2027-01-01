import type Database from "better-sqlite3";

/** One schema step. It runs inside the migration transaction, so it must not open or commit another one. */
export interface Migration {
  version: number;
  up(db: Database.Database): void;
}

/** The database was written by a newer Eleazar: opening it could lose what that version recorded. */
export class NewerDatabaseError extends Error {
  constructor(readonly found: number, readonly supported: number) {
    super(`O banco do Control Room foi aberto por uma versão mais nova do Eleazar (esquema ${found}; esta versão entende até o ${supported}). ` +
      "Nenhum registro foi alterado. Atualize o Eleazar ou restaure um backup feito por esta versão.");
    this.name = "NewerDatabaseError";
  }
}

/** Databases from before the versioned migrations report 0. */
export function schemaVersion(db: Database.Database): number {
  return Number(db.pragma("user_version", { simple: true }));
}

/** Refuses a newer database. Called before any pragma or statement that writes. */
export function assertSupportedSchema(db: Database.Database, migrations: readonly Migration[]): void {
  const found = schemaVersion(db);
  const supported = latestVersion(migrations);
  if (found > supported) throw new NewerDatabaseError(found, supported);
}

/**
 * Runs the pending steps in one transaction together with the new version number: either the
 * database reaches the latest schema or it stays exactly as it was. Returns the versions applied.
 */
export function migrateSchema(db: Database.Database, migrations: readonly Migration[]): number[] {
  const latest = latestVersion(migrations);
  assertSupportedSchema(db, migrations);
  if (schemaVersion(db) === latest) return [];
  return db.transaction(() => {
    // Read again under the write lock: another connection may have migrated while this one waited.
    assertSupportedSchema(db, migrations);
    const current = schemaVersion(db);
    const pending = migrations.filter((migration) => migration.version > current);
    for (const migration of pending) migration.up(db);
    if (pending.length) db.pragma(`user_version = ${latest}`);
    return pending.map((migration) => migration.version);
  }).immediate();
}

function latestVersion(migrations: readonly Migration[]): number {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) throw new Error("As migrações do banco devem ser numeradas em sequência a partir de 1.");
  });
  return migrations.length;
}

/** Scheduled automations and their history. One record per automation and time is what keeps a time from running twice. */
export const automationTables: Migration = {
  version: 4,
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS automations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        directory_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, prompt TEXT NOT NULL, provider TEXT NOT NULL, model TEXT,
        schedule_json TEXT NOT NULL, limits_json TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('disabled', 'active', 'paused')),
        status_reason TEXT, next_run_at TEXT, consecutive_failures INTEGER NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS automation_runs (id TEXT PRIMARY KEY, automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
        trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual')), scheduled_at TEXT, missed_count INTEGER NOT NULL, status TEXT NOT NULL,
        reason_code TEXT, reason TEXT, task_id TEXT, execution_id TEXT, provider TEXT, model TEXT, usage_json TEXT, quota_json TEXT,
        created_at TEXT NOT NULL, finished_at TEXT, UNIQUE (automation_id, scheduled_at));
      CREATE INDEX IF NOT EXISTS automation_runs_by_task ON automation_runs(task_id);
      CREATE INDEX IF NOT EXISTS automation_runs_by_status ON automation_runs(status);
    `);
  }
};

/** Smaller context by automation. The ones that already exist keep the full context. */
export const automationLeanContext: Migration = {
  version: 5,
  up: (db) => {
    const columns = db.pragma("table_info(automations)") as Array<{ name: string }>;
    if (!columns.some(({ name }) => name === "lean")) db.exec("ALTER TABLE automations ADD COLUMN lean INTEGER NOT NULL DEFAULT 0");
  }
};

/**
 * One row per call to a model (docs/contrato-consumo.md). No foreign keys on purpose: removing a task, a conversation,
 * an automation or a project never removes what was consumed. It starts empty and has no column for texts or paths.
 */
export const consumptionRecords: Migration = {
  version: 6,
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS consumption_records (id TEXT PRIMARY KEY, origin TEXT NOT NULL, source TEXT NOT NULL CHECK (source IN ('primary', 'mirror')),
        provider TEXT, channel TEXT NOT NULL CHECK (channel IN ('agent', 'api')), model TEXT, project_id TEXT, area_id TEXT,
        task_id TEXT, execution_id TEXT, automation_id TEXT, automation_run_id TEXT, conversation_id TEXT, message_id TEXT,
        coordination_id TEXT, coordination_run_id TEXT, subtask_id TEXT,
        state TEXT NOT NULL, at TEXT, started_at TEXT, finished_at TEXT, duration_ms INTEGER,
        total_tokens INTEGER, input_tokens INTEGER, output_tokens INTEGER, thinking_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
        coverage TEXT NOT NULL CHECK (coverage IN ('reported', 'unavailable', 'pending', 'not_started')));
      CREATE INDEX IF NOT EXISTS consumption_by_time ON consumption_records(at);
      CREATE INDEX IF NOT EXISTS consumption_by_provider ON consumption_records(provider, at);
      CREATE INDEX IF NOT EXISTS consumption_by_project ON consumption_records(project_id, at);
      CREATE INDEX IF NOT EXISTS consumption_by_area ON consumption_records(area_id, at);
      CREATE INDEX IF NOT EXISTS consumption_by_automation ON consumption_records(automation_id, at);
    `);
  }
};

/**
 * Goals, their definitions by version, their audit and the turns they reserved. Additive: no existing table changes.
 * Definitions and events are append-only. The triggers name no other table, so they never get in the way of a later step.
 */
export const goalTables: Migration = {
  version: 7,
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS goals (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), schema_version INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1), definition_version INTEGER NOT NULL CHECK (definition_version BETWEEN 1 AND revision),
        status TEXT NOT NULL CHECK (status IN ('draft', 'planning', 'waiting_approval', 'ready', 'running', 'paused', 'blocked', 'completed', 'failed', 'cancelled', 'expired')),
        state_json TEXT NOT NULL, archived_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        CHECK (archived_at IS NULL OR status IN ('completed', 'failed', 'cancelled', 'expired')),
        FOREIGN KEY (id, definition_version) REFERENCES goal_versions(goal_id, version) DEFERRABLE INITIALLY DEFERRED);
      CREATE TABLE IF NOT EXISTS goal_versions (goal_id TEXT NOT NULL REFERENCES goals(id), version INTEGER NOT NULL,
        definition_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (goal_id, version));
      CREATE TABLE IF NOT EXISTS goal_areas (goal_id TEXT NOT NULL, version INTEGER NOT NULL, area_id TEXT NOT NULL REFERENCES project_areas(id),
        PRIMARY KEY (goal_id, version, area_id), FOREIGN KEY (goal_id, version) REFERENCES goal_versions(goal_id, version));
      CREATE TABLE IF NOT EXISTS goal_events (goal_id TEXT NOT NULL REFERENCES goals(id), revision INTEGER NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('created', 'defined', 'moved', 'usage', 'archived')), definition_version INTEGER NOT NULL,
        from_status TEXT, to_status TEXT NOT NULL, actor TEXT NOT NULL CHECK (actor IN ('operator', 'host')), reason TEXT, at TEXT NOT NULL,
        PRIMARY KEY (goal_id, revision), FOREIGN KEY (goal_id, definition_version) REFERENCES goal_versions(goal_id, version));
      CREATE TABLE IF NOT EXISTS goal_reservations (id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id), definition_version INTEGER NOT NULL,
        estimated_tokens INTEGER NOT NULL CHECK (estimated_tokens > 0), state TEXT NOT NULL CHECK (state IN ('open', 'settled', 'released')),
        reported_tokens INTEGER CHECK (reported_tokens >= 0), created_at TEXT NOT NULL, closed_at TEXT,
        CHECK ((state = 'open') = (closed_at IS NULL)), CHECK (state = 'settled' OR reported_tokens IS NULL),
        FOREIGN KEY (goal_id, definition_version) REFERENCES goal_versions(goal_id, version));
      CREATE INDEX IF NOT EXISTS goals_by_project ON goals(project_id, updated_at);
      CREATE INDEX IF NOT EXISTS goal_areas_by_area ON goal_areas(area_id);
      CREATE INDEX IF NOT EXISTS goal_reservations_by_goal ON goal_reservations(goal_id);
      CREATE TRIGGER IF NOT EXISTS goal_versions_no_update BEFORE UPDATE ON goal_versions BEGIN SELECT RAISE(ABORT, 'goal_versions is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_versions_no_delete BEFORE DELETE ON goal_versions BEGIN SELECT RAISE(ABORT, 'goal_versions is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_events_no_update BEFORE UPDATE ON goal_events BEGIN SELECT RAISE(ABORT, 'goal_events is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_events_no_delete BEFORE DELETE ON goal_events BEGIN SELECT RAISE(ABORT, 'goal_events is append-only'); END;
    `);
  }
};

/**
 * Plans of the goals by version and the decisions of the operator. Additive, and both tables are append-only: a decision
 * points at the exact version of the plan and of the definition it was made for.
 */
export const goalPlanTables: Migration = {
  version: 8,
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS goal_plans (goal_id TEXT NOT NULL REFERENCES goals(id), version INTEGER NOT NULL CHECK (version >= 1),
        definition_version INTEGER NOT NULL, goal_revision INTEGER NOT NULL, schema_version INTEGER NOT NULL,
        origin TEXT NOT NULL CHECK (origin IN ('planner', 'operator')), request_id TEXT, plan_json TEXT NOT NULL, review_json TEXT NOT NULL,
        reason TEXT, created_at TEXT NOT NULL, PRIMARY KEY (goal_id, version), UNIQUE (goal_id, version, definition_version),
        FOREIGN KEY (goal_id, definition_version) REFERENCES goal_versions(goal_id, version),
        FOREIGN KEY (goal_id, goal_revision) REFERENCES goal_events(goal_id, revision));
      CREATE TABLE IF NOT EXISTS goal_plan_decisions (goal_id TEXT NOT NULL, goal_revision INTEGER NOT NULL, plan_version INTEGER NOT NULL,
        definition_version INTEGER NOT NULL, decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')), reason TEXT, at TEXT NOT NULL,
        PRIMARY KEY (goal_id, goal_revision), CHECK (decision = 'approved' OR reason IS NOT NULL),
        FOREIGN KEY (goal_id, plan_version, definition_version) REFERENCES goal_plans(goal_id, version, definition_version),
        FOREIGN KEY (goal_id, goal_revision) REFERENCES goal_events(goal_id, revision));
      CREATE UNIQUE INDEX IF NOT EXISTS goal_plans_by_request ON goal_plans(request_id) WHERE request_id IS NOT NULL;
      CREATE TRIGGER IF NOT EXISTS goal_plans_no_update BEFORE UPDATE ON goal_plans BEGIN SELECT RAISE(ABORT, 'goal_plans is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_plans_no_delete BEFORE DELETE ON goal_plans BEGIN SELECT RAISE(ABORT, 'goal_plans is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_plan_decisions_no_update BEFORE UPDATE ON goal_plan_decisions BEGIN SELECT RAISE(ABORT, 'goal_plan_decisions is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_plan_decisions_no_delete BEFORE DELETE ON goal_plan_decisions BEGIN SELECT RAISE(ABORT, 'goal_plan_decisions is append-only'); END;
    `);
  }
};

/**
 * Supervised runs of the goals, the attempts of each step and their ordered events. Additive. The partial indexes allow a
 * single open run and a single turn being sent in each goal, whatever the process.
 */
export const goalRunTables: Migration = {
  version: 9,
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS goal_runs (id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id), plan_version INTEGER NOT NULL, definition_version INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'paused', 'expired', 'stopped')), reason TEXT, started_at TEXT NOT NULL, ended_at TEXT,
        CHECK ((status = 'running') = (ended_at IS NULL)),
        FOREIGN KEY (goal_id, plan_version, definition_version) REFERENCES goal_plans(goal_id, version, definition_version));
      CREATE TABLE IF NOT EXISTS goal_step_attempts (id TEXT PRIMARY KEY REFERENCES goal_reservations(id), run_id TEXT NOT NULL REFERENCES goal_runs(id),
        goal_id TEXT NOT NULL REFERENCES goals(id), plan_version INTEGER NOT NULL, definition_version INTEGER NOT NULL, step_id TEXT NOT NULL,
        attempt INTEGER NOT NULL CHECK (attempt >= 1), state TEXT NOT NULL CHECK (state IN ('sending', 'verifying', 'completed', 'failed', 'interrupted', 'not_sent')),
        provider TEXT NOT NULL, model TEXT, estimated_tokens INTEGER NOT NULL CHECK (estimated_tokens > 0), tokens INTEGER CHECK (tokens >= 0),
        duration_ms INTEGER CHECK (duration_ms >= 0), execution_id TEXT, failure TEXT, checks_json TEXT, started_at TEXT NOT NULL, answered_at TEXT, finished_at TEXT,
        UNIQUE (goal_id, plan_version, step_id, attempt), CHECK ((state IN ('sending', 'verifying')) = (finished_at IS NULL)),
        FOREIGN KEY (goal_id, plan_version, definition_version) REFERENCES goal_plans(goal_id, version, definition_version));
      CREATE TABLE IF NOT EXISTS goal_run_events (goal_id TEXT NOT NULL REFERENCES goals(id), sequence INTEGER NOT NULL CHECK (sequence >= 1),
        run_id TEXT NOT NULL REFERENCES goal_runs(id), attempt_id TEXT REFERENCES goal_step_attempts(id), step_id TEXT, type TEXT NOT NULL, reason TEXT, at TEXT NOT NULL,
        PRIMARY KEY (goal_id, sequence));
      CREATE UNIQUE INDEX IF NOT EXISTS goal_runs_open ON goal_runs(goal_id) WHERE status = 'running';
      CREATE UNIQUE INDEX IF NOT EXISTS goal_step_attempts_sending ON goal_step_attempts(goal_id) WHERE state = 'sending';
      CREATE INDEX IF NOT EXISTS goal_runs_by_goal ON goal_runs(goal_id);
      CREATE INDEX IF NOT EXISTS goal_step_attempts_by_run ON goal_step_attempts(run_id);
      CREATE TRIGGER IF NOT EXISTS goal_runs_no_delete BEFORE DELETE ON goal_runs BEGIN SELECT RAISE(ABORT, 'goal_runs keeps its history'); END;
      CREATE TRIGGER IF NOT EXISTS goal_step_attempts_no_delete BEFORE DELETE ON goal_step_attempts BEGIN SELECT RAISE(ABORT, 'goal_step_attempts keeps its history'); END;
      CREATE TRIGGER IF NOT EXISTS goal_run_events_no_update BEFORE UPDATE ON goal_run_events BEGIN SELECT RAISE(ABORT, 'goal_run_events is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_run_events_no_delete BEFORE DELETE ON goal_run_events BEGIN SELECT RAISE(ABORT, 'goal_run_events is append-only'); END;
    `);
  }
};

/** Decisions of the operator about what the host could not verify in a goal. Additive. */
export const goalReviewTables: Migration = {
  version: 10,
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS goal_reviews (id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id), run_id TEXT NOT NULL REFERENCES goal_runs(id),
        plan_version INTEGER NOT NULL, definition_version INTEGER NOT NULL, attempt_id TEXT REFERENCES goal_step_attempts(id),
        source TEXT NOT NULL CHECK (source IN ('goal', 'step')), criterion_id TEXT NOT NULL, accepted INTEGER NOT NULL CHECK (accepted IN (0, 1)),
        host_issue TEXT, reason TEXT, at TEXT NOT NULL,
        CHECK (source = 'goal' OR attempt_id IS NOT NULL), CHECK (reason IS NOT NULL OR (accepted = 1 AND host_issue IS NULL)),
        FOREIGN KEY (goal_id, plan_version, definition_version) REFERENCES goal_plans(goal_id, version, definition_version));
      CREATE INDEX IF NOT EXISTS goal_reviews_by_goal ON goal_reviews(goal_id);
      CREATE TRIGGER IF NOT EXISTS goal_reviews_no_update BEFORE UPDATE ON goal_reviews BEGIN SELECT RAISE(ABORT, 'goal_reviews is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_reviews_no_delete BEFORE DELETE ON goal_reviews BEGIN SELECT RAISE(ABORT, 'goal_reviews is append-only'); END;
    `);
  }
};

/**
 * Goals may carry `permissions` in the definition and `policy` in the approval. Both are optional, so nothing stored
 * changes. The number only keeps an older Eleazar, which refuses fields it does not know, from opening the database.
 */
export const goalPermissionRecords: Migration = { version: 11, up: () => undefined };

/** The isolated checkout of each goal and folder. Additive and append-only. */
export const goalWorktreeTables: Migration = {
  version: 12,
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS goal_worktrees (goal_id TEXT NOT NULL REFERENCES goals(id), directory_id TEXT NOT NULL, path TEXT NOT NULL UNIQUE, branch TEXT NOT NULL,
        base_commit TEXT NOT NULL, repository TEXT NOT NULL, identity TEXT NOT NULL, source_dirty INTEGER NOT NULL CHECK (source_dirty IN (0, 1)), created_at TEXT NOT NULL,
        PRIMARY KEY (goal_id, directory_id));
      CREATE TRIGGER IF NOT EXISTS goal_worktrees_no_update BEFORE UPDATE ON goal_worktrees BEGIN SELECT RAISE(ABORT, 'goal_worktrees is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_worktrees_no_delete BEFORE DELETE ON goal_worktrees BEGIN SELECT RAISE(ABORT, 'goal_worktrees is append-only'); END;
    `);
  }
};

/**
 * Actions that waited for the operator and their single outcome. Additive and append-only. The proposed content is never
 * stored, only its digest. The number also protects the limits of the night profile, unknown to an older Eleazar.
 */
export const goalApprovalTables: Migration = {
  version: 13,
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS goal_approvals (id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id), run_id TEXT NOT NULL REFERENCES goal_runs(id),
        attempt_id TEXT NOT NULL REFERENCES goal_step_attempts(id), step_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, action TEXT NOT NULL CHECK (action IN ('create', 'edit')),
        path TEXT NOT NULL, plan_version INTEGER NOT NULL, definition_version INTEGER NOT NULL, goal_revision INTEGER NOT NULL, content_digest TEXT, fingerprint TEXT NOT NULL,
        requested_at TEXT NOT NULL, expires_at TEXT NOT NULL, UNIQUE (attempt_id, tool_call_id));
      CREATE TABLE IF NOT EXISTS goal_approval_decisions (approval_id TEXT PRIMARY KEY REFERENCES goal_approvals(id),
        outcome TEXT NOT NULL CHECK (outcome IN ('allow_once', 'deny', 'pause', 'expired', 'cancelled', 'unavailable')), request_id TEXT UNIQUE, reason TEXT, at TEXT NOT NULL,
        CHECK ((outcome IN ('allow_once', 'deny', 'pause')) = (request_id IS NOT NULL)));
      CREATE INDEX IF NOT EXISTS goal_approvals_by_goal ON goal_approvals(goal_id);
      CREATE TRIGGER IF NOT EXISTS goal_approvals_no_update BEFORE UPDATE ON goal_approvals BEGIN SELECT RAISE(ABORT, 'goal_approvals is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_approvals_no_delete BEFORE DELETE ON goal_approvals BEGIN SELECT RAISE(ABORT, 'goal_approvals is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_approval_decisions_no_update BEFORE UPDATE ON goal_approval_decisions BEGIN SELECT RAISE(ABORT, 'goal_approval_decisions is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_approval_decisions_no_delete BEFORE DELETE ON goal_approval_decisions BEGIN SELECT RAISE(ABORT, 'goal_approval_decisions is append-only'); END;
    `);
  }
};

/** Audit of the actions of the agents and of what changed in the worktrees. Additive and append-only, without any content. */
export const goalActionTables: Migration = {
  version: 14,
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS goal_actions (goal_id TEXT NOT NULL REFERENCES goals(id), sequence INTEGER NOT NULL CHECK (sequence >= 1),
        run_id TEXT NOT NULL REFERENCES goal_runs(id), attempt_id TEXT NOT NULL REFERENCES goal_step_attempts(id), step_id TEXT NOT NULL, tool_call_id TEXT,
        action TEXT NOT NULL CHECK (action IN ('read', 'create', 'edit', 'delete', 'unknown')), path TEXT,
        decision TEXT NOT NULL CHECK (decision IN ('authorized', 'refused', 'applied', 'unexpected')), code TEXT NOT NULL, reason TEXT NOT NULL, at TEXT NOT NULL,
        PRIMARY KEY (goal_id, sequence));
      CREATE INDEX IF NOT EXISTS goal_actions_by_attempt ON goal_actions(attempt_id);
      CREATE TRIGGER IF NOT EXISTS goal_actions_no_update BEFORE UPDATE ON goal_actions BEGIN SELECT RAISE(ABORT, 'goal_actions is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_actions_no_delete BEFORE DELETE ON goal_actions BEGIN SELECT RAISE(ABORT, 'goal_actions is append-only'); END;
    `);
  }
};

/**
 * What a restart needs to go on without guessing: the state around each critical operation, how far each send got and the
 * state of the worktrees around it. Additive and append-only. Attempts from before it have no phase, so they stay uncertain.
 */
export const goalCheckpointTables: Migration = {
  version: 15,
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS goal_checkpoints (goal_id TEXT NOT NULL REFERENCES goals(id), sequence INTEGER NOT NULL CHECK (sequence >= 1),
        run_id TEXT NOT NULL REFERENCES goal_runs(id), attempt_id TEXT REFERENCES goal_step_attempts(id), step_id TEXT, moment TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('before', 'after')), send TEXT CHECK (send IN ('not_started', 'dispatching', 'confirmed', 'uncertain')),
        state_json TEXT NOT NULL, reason TEXT, at TEXT NOT NULL, PRIMARY KEY (goal_id, sequence));
      CREATE TABLE IF NOT EXISTS goal_send_phases (attempt_id TEXT NOT NULL REFERENCES goal_step_attempts(id),
        phase TEXT NOT NULL CHECK (phase IN ('reserved', 'dispatching', 'confirmed')), at TEXT NOT NULL, PRIMARY KEY (attempt_id, phase));
      CREATE TABLE IF NOT EXISTS goal_worktree_states (goal_id TEXT NOT NULL, directory_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK (sequence >= 1),
        run_id TEXT NOT NULL REFERENCES goal_runs(id), attempt_id TEXT REFERENCES goal_step_attempts(id),
        kind TEXT NOT NULL CHECK (kind IN ('before_send', 'after_send', 'changed', 'accepted')), digest TEXT NOT NULL, at TEXT NOT NULL,
        PRIMARY KEY (goal_id, directory_id, sequence), FOREIGN KEY (goal_id, directory_id) REFERENCES goal_worktrees(goal_id, directory_id));
      CREATE TRIGGER IF NOT EXISTS goal_checkpoints_no_update BEFORE UPDATE ON goal_checkpoints BEGIN SELECT RAISE(ABORT, 'goal_checkpoints is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_checkpoints_no_delete BEFORE DELETE ON goal_checkpoints BEGIN SELECT RAISE(ABORT, 'goal_checkpoints is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_send_phases_no_update BEFORE UPDATE ON goal_send_phases BEGIN SELECT RAISE(ABORT, 'goal_send_phases is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_send_phases_no_delete BEFORE DELETE ON goal_send_phases BEGIN SELECT RAISE(ABORT, 'goal_send_phases is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_worktree_states_no_update BEFORE UPDATE ON goal_worktree_states BEGIN SELECT RAISE(ABORT, 'goal_worktree_states is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS goal_worktree_states_no_delete BEFORE DELETE ON goal_worktree_states BEGIN SELECT RAISE(ABORT, 'goal_worktree_states is append-only'); END;
    `);
  }
};

/** Version of the schema this release writes. */
export const currentSchemaVersion = 15;
/**
 * First version with the consumption registry as it is today. The terminal, which never migrates, keeps recording and
 * applying budgets from here on. Raise it only when a step changes what `SqliteConsumptionStore` reads or writes.
 */
export const consumptionSchemaVersion = 6;

/** Restricted mode and reasoning levels by scope. `execution_settings` already holds the execution limits. */
export const executionPreferences: Migration = {
  version: 3,
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS execution_preferences (scope TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        settings_json TEXT NOT NULL, CHECK (scope = COALESCE(project_id, '')));
    `);
  }
};

/**
 * Lookups by task and by execution used by the panel and by the removal of a task. Tables whose
 * primary key already starts with that column need no index of their own.
 */
export const lookupIndexes: Migration = {
  version: 2,
  up: (db) => {
    db.exec(`
      CREATE INDEX executions_by_task ON executions(task_id);
      CREATE INDEX execution_logs_by_execution ON execution_logs(execution_id);
      CREATE INDEX execution_permissions_by_execution ON execution_permissions(execution_id);
      CREATE INDEX task_transitions_by_task ON task_transitions(task_id);
      CREATE INDEX delegation_decisions_by_task ON delegation_decisions(task_id);
      CREATE INDEX task_outbound_actions_by_task ON task_outbound_actions(task_id);
      CREATE INDEX task_outbound_actions_by_status ON task_outbound_actions(status);
      CREATE INDEX task_directory_scopes_by_directory ON task_directory_scopes(directory_id);
      CREATE INDEX tasks_by_project ON tasks(project_id);
    `);
  }
};
