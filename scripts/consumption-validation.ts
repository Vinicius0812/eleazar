import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";

import Database from "better-sqlite3";

import { builtInProviderIds } from "../src/adapters/built-in-providers.js";
import type { ConsumptionRecord } from "../src/core/consumption.js";
import type { ConsumptionReconciliation } from "../src/core/consumption-history.js";
import { importConsumptionHistory, planSnapshot, readConsumptionDatabase, reconcileSnapshot } from "../src/persistence/consumption-history.js";
import { currentSchemaVersion, schemaVersion } from "../src/persistence/control-room-migrations.js";
import { SqliteConsumptionStore } from "../src/persistence/sqlite-consumption-store.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { activationRefused, validateReadings } from "./consumption-reading-validation.js";

const databaseName = "control-room.sqlite";

/** The message never carries a path or anything read from the database. */
export class ValidationError extends Error { constructor(readonly code: string, message: string) { super(message); } }

export interface ValidationOptions {
  /** Data folder with the real database. Its files are only read, as bytes: SQLite never opens them. */
  source: string;
  /** Private folder, outside `source`, that receives the backup. */
  output: string;
  /** Keeps the migrated copy for inspection. */
  keepCopy?: boolean;
}
export interface ValidationReport {
  formatVersion: 1;
  ok: boolean;
  /** Folder created inside the output, with the untouched backup. */
  folder: string;
  checks: Record<string, boolean>;
  metrics: Record<string, number>;
  timesMs: Record<string, number>;
  reconciliation: ConsumptionReconciliation;
}

/** Runs the whole import over a copy of a database and tells, only with numbers and codes, whether something was lost. */
export async function validateConsumption({ source, output, keepCopy = false }: ValidationOptions): Promise<ValidationReport> {
  const directory = resolve(source);
  const live = join(directory, databaseName);
  if (!(await lstat(live).catch(() => null))?.isFile()) throw new ValidationError("source_missing", "A pasta informada não tem um banco do Control Room.");
  const outside = (parent: string, child: string) => {
    if (isInside(parent, child)) throw new ValidationError("output_inside_source", "A pasta de saída não pode ficar dentro da pasta de dados.");
  };
  // Before creating it, and again with links resolved.
  outside(directory, resolve(output));
  await mkdir(resolve(output), { recursive: true, mode: 0o700 });
  const target = await realpath(resolve(output));
  outside(await realpath(directory), target);

  const folder = await mkdtemp(join(target, "consumo-"));
  const [staging, original, work] = ["preparo", "original", "copia"].map((name) => join(folder, name)) as [string, string, string];
  const timesMs: Record<string, number> = {};
  const timed = async <T>(name: string, run: () => T | Promise<T>): Promise<T> => {
    const begin = performance.now();
    try { return await run(); } finally { timesMs[name] = Math.round((performance.now() - begin) * 10) / 10; }
  };
  try {
    for (const path of [staging, original, work]) await mkdir(path, { mode: 0o700 });
    const before = await timed("copySource", () => copyStable(live, join(staging, databaseName)));
    const backup = join(original, databaseName);
    await timed("backup", () => consistentBackup(join(staging, databaseName), backup));
    await rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await chmod(backup, 0o444);
    const backupHash = await sha256(backup);

    const copy = join(work, databaseName);
    await copyFile(backup, copy);
    await chmod(copy, 0o600);
    const initial = open(copy, (db) => {
      const version = schemaVersion(db);
      if (version > currentSchemaVersion) throw new ValidationError("schema_newer", "O banco é de uma versão mais nova do Eleazar.");
      return { version, integrity: integrityOf(db), tables: tableDigests(db) };
    });
    if (!initial.integrity.ok) throw new ValidationError("source_corrupt", "O banco copiado falhou na verificação de integridade. O backup foi preservado.");
    // Only the constructor: it migrates the schema. The recovery that closes running tasks belongs to the host.
    if (initial.version < currentSchemaVersion) await timed("schemaMigration", () => new SqliteControlRoomStore(copy).close());
    const shape = new Map([...initial.tables].map(([name, { columns }]) => [name, columns]));
    const migrated = open(copy, (db) => ({ known: tableDigests(db, shape), tables: tableDigests(db), records: new SqliteConsumptionStore(db).list() }));

    const snapshot = await timed("read", () => readConsumptionDatabase(copy));
    const plan = await timed("dryRun", () => planSnapshot(snapshot));
    // Tried on purpose while there is something to import; a source already active or up to date has nothing to refuse.
    const refusable = snapshot.stage === "legacy" && plan.changes.length > 0;
    const activationWaited = !refusable || activationRefused(copy, "history", "not_reconciled", builtInProviderIds);
    const afterDryRun = open(copy, (db) => tableDigests(db));

    // The first import is stopped after one batch on purpose; the second one has to finish it.
    const batchSize = Math.max(1, Math.min(500, Math.ceil(plan.changes.length / 4)));
    const noBackup = async () => "copia";
    const controller = new AbortController();
    const first = await timed("importInterrupted", () => importConsumptionHistory(copy, { backup: noBackup, batchSize, signal: controller.signal, onBatch: () => controller.abort() }));
    const second = await timed("importResumed", () => importConsumptionHistory(copy, { backup: noBackup, batchSize }));
    const imported = open(copy, (db) => ({ tables: tableDigests(db), records: new SqliteConsumptionStore(db).list() }));
    const repeated = await timed("importRepeated", () => importConsumptionHistory(copy, { backup: noBackup, batchSize }));
    const reconciliation = await timed("reconcile", () => reconcileSnapshot(readConsumptionDatabase(copy), builtInProviderIds));
    const final = open(copy, (db) => ({ integrity: integrityOf(db), tables: tableDigests(db) }));
    // The settings of the stage are the only thing these steps may change, and only in this copy.
    const readings = reconciliation.ok ? await validateReadings(copy, builtInProviderIds, timed) : null;
    const afterReadings = open(copy, (db) => ({ integrity: integrityOf(db), tables: tableDigests(db) }));

    const checks = {
      sourceUnchanged: same(before, await timed("checkSource", () => sourceDigest(live))),
      backupIntact: await sha256(backup) === backupHash,
      // An unversioned database gets values for its new columns, so only the row counts can be compared.
      schemaMigrationPreserved: changedTables(initial.tables, migrated.known, initial.version === 0).length === 0,
      dryRunWroteNothing: changedTables(migrated.tables, afterDryRun).length === 0 && afterDryRun.size === migrated.tables.size,
      interruptionResumed: (first.status === "interrupted" || first.remaining === 0) && second.remaining === 0,
      everyCallImported: first.inserted + second.inserted === plan.insert,
      repeatChangedNothing: repeated.status === "unchanged" && changedTables(imported.tables, final.tables).length === 0,
      originTablesPreserved: changedTables(migrated.tables, final.tables).every((name) => name === "consumption_records"),
      previousRecordsPreserved: preserved(migrated.records, imported.records),
      integrity: final.integrity.ok && final.integrity.foreignKeys <= initial.integrity.foreignKeys,
      reconciled: reconciliation.ok,
      activationWaitedForImport: activationWaited,
      ...readings?.checks,
      readingsPreservedTables: afterReadings.integrity.ok && changedTables(final.tables, afterReadings.tables).every((name) => name === "consumption_settings" || name === "consumption_budget_events")
    };
    const rows = (tables: Digests) => [...tables.values()].reduce((sum, table) => sum + table.rows, 0);
    return {
      formatVersion: 1, ok: Object.values(checks).every(Boolean), folder: basename(folder), checks, timesMs, reconciliation,
      metrics: {
        databaseBytes: (await lstat(backup)).size, schemaBefore: initial.version, schemaAfter: currentSchemaVersion, tables: initial.tables.size, sourceRows: rows(initial.tables),
        foreignKeyIssues: initial.integrity.foreignKeys, executions: snapshot.sources.executions, automationRuns: snapshot.sources.automationRuns, answers: snapshot.sources.answers,
        plannings: snapshot.sources.plannings, coordinationRuns: snapshot.sources.coordinationRuns, historyCalls: snapshot.history.length, mirrors: snapshot.mirrors,
        unreadableUsage: snapshot.unreadableUsage, registryBefore: migrated.records.length, registryAfter: imported.records.length, dryRunInsert: plan.insert, dryRunComplete: plan.complete,
        conflicts: plan.conflicts.size, batchSize, insertedBeforeInterruption: first.inserted, insertedAfterResume: second.inserted, repeatedChanges: repeated.inserted + repeated.completed,
        ...readings?.metrics
      }
    };
  } finally {
    // Only folders created above. The backup stays, also after a failure.
    await rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (!keepCopy) await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export function isInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

export type SourceDigest = Record<"database" | "wal" | "journal", string | null>;
export async function sourceDigest(path: string): Promise<SourceDigest> {
  const digest = (file: string) => existsSync(file) ? sha256(file) : null;
  return { database: await digest(path), wal: await digest(`${path}-wal`), journal: await digest(`${path}-journal`) };
}
export const same = (a: SourceDigest, b: SourceDigest) => a.database === b.database && a.wal === b.wal && a.journal === b.journal;

/** Copies the database and its WAL as bytes. The copy is only good when nothing changed from before to after it. */
export async function copyStable(source: string, target: string): Promise<SourceDigest> {
  const before = await sourceDigest(source);
  await copyFile(source, target);
  if (before.wal !== null) await copyFile(`${source}-wal`, `${target}-wal`).catch(() => undefined);
  if (before.journal !== null) await copyFile(`${source}-journal`, `${target}-journal`).catch(() => undefined);
  if (!same(before, await sourceDigest(source)) || !same(before, await sourceDigest(target))) {
    throw new ValidationError("source_busy", "O banco mudou durante a cópia. Feche o Eleazar por completo e tente de novo.");
  }
  return before;
}

/** SQLite applies the WAL in the staged copy, then its own backup writes one complete file. */
async function consistentBackup(staged: string, target: string): Promise<void> {
  const db = new Database(staged, { fileMustExist: true });
  try { await db.backup(target); } finally { db.close(); }
  open(target, (backup) => backup.pragma("journal_mode = DELETE"));
}

export function open<T>(path: string, work: (db: Database.Database) => T): T {
  const db = new Database(path, { fileMustExist: true });
  try { return work(db); } finally { db.close(); }
}
export const integrityOf = (db: Database.Database) => ({ ok: db.pragma("integrity_check", { simple: true }) === "ok", foreignKeys: (db.pragma("foreign_key_check") as unknown[]).length });

export type Digests = Map<string, { columns: string[]; rows: number; hash: string }>;
/** Content of every table, in memory only. With `shape`, just those tables and columns. */
export function tableDigests(db: Database.Database, shape?: ReadonlyMap<string, readonly string[]>): Digests {
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name").all() as Array<{ name: string }>).map(({ name }) => name);
  return new Map(names.filter((name) => !shape || shape.has(name)).map((name) => {
    const columns = [...shape?.get(name) ?? (db.pragma(`table_info(${quote(name)})`) as Array<{ name: string }>).map((column) => column.name)];
    const hash = createHash("sha256");
    let rows = 0;
    for (const row of db.prepare(`SELECT ${columns.map(quote).join(", ")} FROM ${quote(name)} ORDER BY rowid`).raw().safeIntegers().iterate() as Iterable<unknown[]>) {
      rows += 1;
      for (const value of row) {
        const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
        hash.update(`${value === null ? "null" : typeof value}:${bytes.length}:`).update(bytes);
      }
    }
    return [name, { columns, rows, hash: hash.digest("hex") }];
  }));
}
export const changedTables = (before: Digests, after: Digests, onlyRows = false) => [...before].filter(([name, table]) => {
  const now = after.get(name);
  return !now || now.rows !== table.rows || (!onlyRows && now.hash !== table.hash);
}).map(([name]) => name);

/** Every record that already existed is still there, with the same figures, end and state. */
function preserved(before: readonly ConsumptionRecord[], after: readonly ConsumptionRecord[]): boolean {
  const now = new Map(after.map((item) => [item.id, item]));
  return before.every((item) => {
    const next = now.get(item.id);
    if (!next) return false;
    const open = item.state === "waiting" || item.state === "running";
    return Object.entries(item.tokens).every(([field, value]) => value === null || next.tokens[field as keyof typeof next.tokens] === value) && (open || next.state === item.state);
  });
}

async function sha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}
