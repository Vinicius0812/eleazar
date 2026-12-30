import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { currentSchemaVersion, migrateSchema, NewerDatabaseError, type Migration } from "../src/persistence/control-room-migrations.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { downgradeToUnversioned } from "./helpers.js";

const at = "2026-01-01T00:00:00.000Z";
let directory: string;
let path: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "eleazar-migracoes-"));
  path = join(directory, "control-room.sqlite");
});
afterEach(async () => { await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

/** Runs `work` on a plain connection and always closes it. */
function withDatabase<T>(work: (db: Database.Database) => T): T {
  const db = new Database(path);
  try { return work(db); } finally { db.close(); }
}
const schema = (db: Database.Database) => db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
const version = (db: Database.Database) => db.pragma("user_version", { simple: true });

/** The oldest layout still supported: one path per project, no directories, leases or transports. */
function oldestDatabase(): void {
  withDatabase((db) => db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, prompt TEXT NOT NULL, priority TEXT NOT NULL,
      status TEXT NOT NULL, kind TEXT NOT NULL, worktree_path TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE executions (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, provider TEXT, status TEXT NOT NULL, started_at TEXT, finished_at TEXT, summary TEXT);
    INSERT INTO projects VALUES ('p', 'Legado', '/legado', '${at}');
    INSERT INTO tasks VALUES ('t', 'p', 'Tarefa', 'Prompt', 'normal', 'completed', 'planning', NULL, '${at}', '${at}');
    INSERT INTO executions VALUES ('com-provedor', 't', 'codex', 'completed', '${at}', '${at}', 'ok');
    INSERT INTO executions VALUES ('sem-provedor', 't', NULL, 'failed', NULL, '${at}', 'não começou');`));
}

describe("migrações versionadas", () => {
  const first: Migration = { version: 1, up: (db) => { db.exec("CREATE TABLE a (id INTEGER); INSERT INTO a VALUES (1)"); } };
  const second: Migration = { version: 2, up: (db) => { db.exec("CREATE TABLE b (id INTEGER)"); } };

  it("aplica só o que falta, na ordem, uma única vez", () => withDatabase((db) => {
    expect(migrateSchema(db, [first])).toEqual([1]);
    expect(migrateSchema(db, [first, second])).toEqual([2]);
    expect(migrateSchema(db, [first, second])).toEqual([]);
    expect(version(db)).toBe(2);
    expect(db.prepare("SELECT COUNT(*) AS total FROM a").get()).toEqual({ total: 1 });
  }));

  it("uma falha no meio desfaz também os passos anteriores e o número da versão", () => withDatabase((db) => {
    const broken: Migration = { version: 2, up: (target) => { target.exec("CREATE TABLE b (id INTEGER)"); throw new Error("falha injetada"); } };
    expect(() => migrateSchema(db, [first, broken])).toThrow("falha injetada");
    expect(schema(db)).toEqual([]);
    expect(version(db)).toBe(0);
    expect(migrateSchema(db, [first, second])).toEqual([1, 2]);
  }));

  it("recusa uma versão futura e uma lista fora de sequência", () => withDatabase((db) => {
    db.pragma("user_version = 3");
    expect(() => migrateSchema(db, [first, second])).toThrow(NewerDatabaseError);
    db.pragma("user_version = 0");
    expect(() => migrateSchema(db, [second])).toThrow("em sequência");
    expect(schema(db)).toEqual([]);
  }));
});

describe("banco do Control Room", () => {
  it("leva o banco mais antigo ao esquema atual sem perder registros", () => {
    oldestDatabase();
    const store = new SqliteControlRoomStore(path);
    try {
      expect(store.getProject("p")).toMatchObject({ directories: [{ id: "legacy-p", path: "/legado" }] });
      expect(store.getTask("t")).toMatchObject({ targetDirectoryId: "legacy-p", directoryIds: ["legacy-p"], status: "completed" });
      expect(store.getExecution("com-provedor")).toMatchObject({ transport: "legacy", summary: "ok" });
      expect(store.getExecution("sem-provedor")).toMatchObject({ transport: null });
    } finally { store.close(); }
    const migrated = withDatabase((db) => ({ schema: schema(db), version: version(db) }));
    expect(migrated.version).toBe(currentSchemaVersion);
    new SqliteControlRoomStore(path).close();
    expect(withDatabase((db) => ({ schema: schema(db), version: version(db) }))).toEqual(migrated);
  });

  it("acrescenta as configurações de execução a um banco da versão 2 e preserva o resto", () => {
    oldestDatabase();
    const previous = new SqliteControlRoomStore(path);
    previous.saveAutonomy("p", { profile: "supervised", rules: {}, paths: [] });
    previous.close();
    withDatabase((db) => { db.exec("DROP TABLE execution_preferences"); db.pragma("user_version = 2"); });
    const store = new SqliteControlRoomStore(path);
    try {
      expect(store.getExecutionSettings(null)).toEqual({});
      expect(store.getExecutionSettings("p")).toEqual({});
      expect(store.getAutonomy("p")).toMatchObject({ profile: "supervised" });
      expect(store.getExecution("com-provedor")).toMatchObject({ summary: "ok" });
      store.saveExecutionSettings("p", { mode: "restricted" });
    } finally { store.close(); }
    withDatabase((db) => {
      expect(version(db)).toBe(currentSchemaVersion);
      // An unreadable record must stop the task, never run it without the restriction.
      db.prepare("UPDATE execution_preferences SET settings_json = ?").run('{"mode":"futuro"}');
    });
    const reopened = new SqliteControlRoomStore(path);
    try { expect(() => reopened.getExecutionSettings("p")).toThrow("Modo de execução inválido"); } finally { reopened.close(); }
  });

  it("acrescenta as automações a um banco da versão 3; uma falha no passo não deixa nada pela metade", () => {
    oldestDatabase();
    new SqliteControlRoomStore(path).close();
    // A view with the name of the second table makes the step fail after the first one was created.
    withDatabase((db) => { db.exec("DROP TABLE automation_runs; DROP TABLE automations; CREATE VIEW automation_runs AS SELECT 1 AS id"); db.pragma("user_version = 3"); });
    const before = withDatabase(schema);
    expect(() => new SqliteControlRoomStore(path)).toThrow();
    withDatabase((db) => {
      expect(schema(db)).toEqual(before);
      expect(version(db)).toBe(3);
      db.exec("DROP VIEW automation_runs");
    });
    const store = new SqliteControlRoomStore(path);
    try {
      expect(store.automations.list()).toEqual([]);
      expect(store.isAutomationTask("t")).toBe(false);
      expect(store.getExecution("com-provedor")).toMatchObject({ summary: "ok" });
    } finally { store.close(); }
    expect(withDatabase(version)).toBe(currentSchemaVersion);
  });

  it("mantém com contexto completo as automações de um banco da versão 4", () => {
    oldestDatabase();
    new SqliteControlRoomStore(path).close();
    withDatabase((db) => {
      db.exec("ALTER TABLE automations DROP COLUMN lean");
      db.prepare(`INSERT INTO automations VALUES ('a', 'p', 'legacy-p', 'Antiga', '', 'Analise', 'codex', NULL, ?, '{}', 'disabled', NULL, NULL, 0, 1, ?, ?)`)
        .run('{"type":"daily","time":"09:00","timeZone":"UTC"}', at, at);
      db.pragma("user_version = 4");
    });
    const store = new SqliteControlRoomStore(path);
    try { expect(store.automations.get("a")).toMatchObject({ name: "Antiga", lean: false }); } finally { store.close(); }
    expect(withDatabase(version)).toBe(currentSchemaVersion);
  });

  it("cria o registro de consumo vazio em um banco da versão 5, sem importar nem alterar o que existia", () => {
    oldestDatabase();
    new SqliteControlRoomStore(path).close();
    const legacy = (db: Database.Database) => db.prepare("SELECT * FROM executions ORDER BY id").all();
    const before = withDatabase((db) => {
      db.prepare("UPDATE executions SET usage_json = ? WHERE id = 'com-provedor'").run('{"total":42}');
      // The index of the last scope is taken by a table, so the step fails after it already created the records.
      db.exec("DROP TABLE consumption_records; CREATE TABLE consumption_by_automation (id TEXT)");
      db.pragma("user_version = 5");
      return { schema: schema(db), rows: legacy(db) };
    });
    expect(() => new SqliteControlRoomStore(path)).toThrow("consumption_by_automation");
    withDatabase((db) => {
      expect({ schema: schema(db), rows: legacy(db) }).toEqual(before);
      expect(version(db)).toBe(5);
      db.exec("DROP TABLE consumption_by_automation");
    });
    for (let opening = 0; opening < 2; opening += 1) {
      const store = new SqliteControlRoomStore(path);
      try {
        expect(store.consumption.list()).toEqual([]);
        expect(store.getExecution("com-provedor")).toMatchObject({ usage: { total: 42 } });
      } finally { store.close(); }
    }
    withDatabase((db) => {
      expect(version(db)).toBe(currentSchemaVersion);
      expect(legacy(db)).toEqual(before.rows);
      expect(db.pragma("foreign_key_list(consumption_records)")).toEqual([]);
      expect((db.pragma("index_list(consumption_records)") as Array<{ name: string }>).map(({ name }) => name)).toEqual(expect.arrayContaining([
        "consumption_by_time", "consumption_by_provider", "consumption_by_project", "consumption_by_area", "consumption_by_automation"]));
    });
  });

  it("não rotula de novo execuções interrompidas antes de ter transporte", () => {
    oldestDatabase();
    const store = new SqliteControlRoomStore(path);
    store.createExecution({ id: "interrompida", taskId: "t", leaseId: null, provider: "codex", status: "failed", startedAt: at, finishedAt: at, summary: null });
    store.close();
    const reopened = new SqliteControlRoomStore(path);
    try { expect(reopened.getExecution("interrompida")).toMatchObject({ transport: null }); } finally { reopened.close(); }

    // Also for a database of the last release without a version, which already had the column.
    withDatabase(downgradeToUnversioned);
    const migrated = new SqliteControlRoomStore(path);
    try { expect(migrated.getExecution("interrompida")).toMatchObject({ transport: null }); } finally { migrated.close(); }
  });

  it("uma falha real no segundo passo devolve o banco antigo intacto e libera o arquivo", async () => {
    oldestDatabase();
    // The name of an index of version 2 is taken, so that step fails after version 1 ran.
    withDatabase((db) => db.exec("CREATE TABLE tasks_by_project (id TEXT)"));
    const before = withDatabase(schema);
    expect(() => new SqliteControlRoomStore(path)).toThrow("tasks_by_project");
    withDatabase((db) => {
      expect(schema(db)).toEqual(before);
      expect(version(db)).toBe(0);
      db.exec("DROP TABLE tasks_by_project");
    });
    const store = new SqliteControlRoomStore(path);
    try { expect(store.getExecution("com-provedor")).toMatchObject({ transport: "legacy" }); } finally { store.close(); }
    // Windows only removes the file when no handle was left open.
    await rm(path);
  });

  it("recusa um banco de versão futura sem alterar nada", () => {
    withDatabase((db) => {
      db.exec("CREATE TABLE futuro (id INTEGER); INSERT INTO futuro VALUES (7)");
      db.pragma("user_version = 99");
    });
    const before = withDatabase(schema);
    expect(() => new SqliteControlRoomStore(path)).toThrow("versão mais nova do Eleazar (esquema 99");
    withDatabase((db) => {
      expect(schema(db)).toEqual(before);
      expect(version(db)).toBe(99);
      expect(db.pragma("journal_mode", { simple: true })).toBe("delete");
      expect(db.prepare("SELECT id FROM futuro").all()).toEqual([{ id: 7 }]);
    });
  });
});
