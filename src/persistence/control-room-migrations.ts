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
