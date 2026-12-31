import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { seedControlRoom } from "../scripts/benchmark-data.js";
import { callsPerCoordination, seedConversations } from "../scripts/consumption-history-data.js";
import { validateConsumption } from "../scripts/consumption-validation.js";
import { runConsumptionCommand } from "../src/consumption-cli.js";
import { acquireHostLock } from "../src/control-room/host-lock.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import type { Automation, AutomationRun } from "../src/core/automations.js";
import { startedCallConsumption, type ConsumptionRecord } from "../src/core/consumption.js";
import { importedConsumption, restartedAnswerError } from "../src/core/consumption-history.js";
import type { TaskExecution } from "../src/core/control-room.js";
import type { ConversationMessage } from "../src/core/conversations.js";
import { newReview } from "../src/core/coordination-review.js";
import type { Coordination, CoordinationParticipant, CoordinationRun, CoordinationSubtask } from "../src/core/coordination.js";
import { importConsumptionHistory, planSnapshot, readConsumptionDatabase, reconcileSnapshot } from "../src/persistence/consumption-history.js";
import { currentSchemaVersion } from "../src/persistence/control-room-migrations.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const at = "2026-12-29T10:00:00.000Z";
const later = "2026-12-29T10:05:00.000Z";
const known = ["codex", "claude", "antigravity"];
const alpha: CoordinationParticipant = { provider: "claude", model: "MODELO_PRIVADO" };
const beta: CoordinationParticipant = { provider: "claude", model: "b" };
const backup = async () => "teste";

let temp: string;
let data: string;
let path: string;
let db: SqliteControlRoomStore;
let service: ReturnType<typeof createLocalControlRoomService>;
let project: ReturnType<typeof service.registerProject>;

beforeEach(async () => {
  temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-historico-"));
  data = join(temp, "dados");
  path = join(data, "control-room.sqlite");
  db = new SqliteControlRoomStore(path);
  service = createLocalControlRoomService(db);
  await mkdir(join(temp, "projeto"));
  project = service.registerProject({ name: "PROJETO_PRIVADO", path: join(temp, "projeto"), isolation: "direct" });
});
afterEach(async () => {
  db.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function raw<T>(work: (connection: Database.Database) => T, file = path): T {
  const connection = new Database(file);
  try { return work(connection); } finally { connection.close(); }
}
const newTask = (extra: { coordinationRunId?: string } = {}) =>
  service.createTask({ projectId: project.id, title: "TITULO_PRIVADO", prompt: "PROMPT_PRIVADO", kind: "research", ...extra }).id;
const execution = (id: string, taskId: string, extra: Partial<TaskExecution> = {}): TaskExecution =>
  ({ id, taskId, leaseId: id, provider: "codex", status: "completed", startedAt: at, finishedAt: later, summary: "RESUMO_PRIVADO", output: "SAIDA_PRIVADA", ...extra });
const answer = (id: string, conversationId: string, extra: Partial<ConversationMessage> = {}): ConversationMessage => ({ id, conversationId, role: "assistant", mode: "chat", kind: "text",
  content: "RESPOSTA_PRIVADA", proposals: [], status: "done", error: null, createdAt: at, updatedAt: later, provider: "claude", ...extra });
/** What a database from before the registry looks like: the same originals, and an empty table. */
const forget = () => raw((connection) => connection.exec("DELETE FROM consumption_records"));
/** Every table except the registry. */
const originals = () => raw((connection) => (connection.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'consumption_records' ORDER BY name").all() as Array<{ name: string }>)
  .map(({ name }) => [name, connection.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
const reconcile = () => reconcileSnapshot(readConsumptionDatabase(path), known);
const migrate = (options: Partial<Parameters<typeof importConsumptionHistory>[1]> = {}) => importConsumptionHistory(path, { backup, ...options });

/** One of each origin that has a history, recorded by the current release. Returns those records. */
function everyOrigin(): ConsumptionRecord[] {
  db.createExecution(execution("e1", newTask(), { usage: { input: 10, output: 5, cacheWrite: 4, total: 19 } }));
  db.createExecution(execution("e2", newTask(), { status: "failed" }));
  db.createExecution(execution("e3", newTask(), { status: "running", finishedAt: null }));
  db.recoverInterruptedExecutions("reinício");

  const automation = { id: "a1", projectId: project.id, directoryId: project.directories[0]!.id, name: "AUTOMACAO_PRIVADA", description: "", prompt: "PROMPT_PRIVADO", provider: "codex", model: null,
    lean: false, schedule: {}, limits: {}, status: "active", statusReason: null, nextRunAt: null, consecutiveFailures: 0, revision: 1, createdAt: at, updatedAt: at } as unknown as Automation;
  db.automations.create(automation);
  const run: AutomationRun = { id: "d1", automationId: "a1", trigger: "manual", scheduledAt: null, missedCount: 0, status: "running", reasonCode: null, reason: null, taskId: newTask(), executionId: null,
    provider: "codex", model: "m", usage: null, quota: null, createdAt: at, finishedAt: null };
  db.automations.claim("a1", null, [run], at);
  db.createExecution(execution("auto", run.taskId!, { usage: { total: 15 } }));
  db.automations.updateRun("d1", { status: "completed", executionId: "auto", usage: { total: 15 }, finishedAt: later });

  const conversationId = randomUUID();
  db.createConversation({ id: conversationId, title: "CONVERSA_PRIVADA", space: "code", projectId: project.id, createdAt: at, updatedAt: at });
  db.saveConversationMessage(answer("m0", conversationId, { role: "user" }));
  db.saveConversationMessage(answer("m1", conversationId, { usage: { total: 3 } }));
  db.saveConversationMessage(answer("m2", conversationId, { provider: "codex-api", usage: { total: 0 } }));
  db.saveConversationMessage(answer("m3", conversationId, { provider: "claude-demo" }));
  db.saveConversationMessage(answer("m4", conversationId, { status: "streaming" }));
  db.failStreamingConversationMessages(restartedAnswerError, later);

  const subtask = (id: string, extra: Partial<CoordinationSubtask> = {}): CoordinationSubtask => ({ id, title: "TITULO_PRIVADO", objective: "", scope: "", criteria: [], dependsOn: [], participant: alpha, ...extra });
  const taskId = newTask({ coordinationRunId: "r1" });
  db.createExecution(execution("w1", taskId, { provider: "claude", usage: { total: 7 } }));
  const turn = { status: "done" as const, startedAt: at, finishedAt: later };
  const item: Coordination = { id: "k1", conversationId, request: "PEDIDO_PRIVADO", references: [], revision: 1, status: "draft", notice: null, createdAt: at, updatedAt: at,
    plan: { coordinator: alpha, subtasks: [subtask("s1", { write: { areaId: "area", paths: ["."], editPolicy: "scope" }, reviewer: beta }), subtask("s2")] },
    planning: { participant: alpha, ...turn, usage: { total: 4 } } };
  const coordinationRun: CoordinationRun = { id: "r1", coordinationId: "k1", revision: 1, plan: item.plan, references: [], status: "done", report: null, startedAt: at, finishedAt: later,
    consolidation: { participant: alpha, ...turn, usage: { total: 5 } }, results: [
      { subtaskId: "s1", content: "RESPOSTA_PRIVADA", error: null, ...turn, write: { areaId: "area", taskId, executionId: "w1", steps: [], files: [], conflicts: [] },
        review: { ...newReview(beta), ...turn, patch: "DIFF_PRIVADO", usage: { total: 2 } } },
      { subtaskId: "s2", content: "RESPOSTA_PRIVADA", error: null, ...turn }] };
  db.createCoordination(item);
  db.startCoordinationRun({ ...item, status: "running" }, coordinationRun);
  return db.consumption.list();
}

describe("importação", () => {
  it("reconstrói do histórico exatamente o que seria gravado hoje, em todas as origens", async () => {
    const expected = everyOrigin();
    expect(expected).toHaveLength(12);
    forget();
    const before = originals();
    expect(await migrate({ batchSize: 5 })).toEqual({ status: "completed", inserted: 12, completed: 0, unchanged: 0, batches: 3, remaining: 0, backup: "teste" });
    expect(db.consumption.list()).toEqual(expected);
    // Not reported stays null, and zero stays zero.
    expect(db.consumption.get("execution:e2")).toMatchObject({ coverage: "unavailable", tokens: { total: null } });
    expect(db.consumption.get("message:m2")).toMatchObject({ channel: "api", tokens: { total: 0, input: null } });
    expect(db.consumption.get("message:m4")).toMatchObject({ state: "interrupted" });
    expect(db.consumption.get("execution:auto")).toMatchObject({ origin: "automation", source: "primary", tokens: { total: 15 }, links: { automationId: "a1", automationRunId: "d1" } });

    expect(await migrate()).toMatchObject({ status: "unchanged", inserted: 0, completed: 0, unchanged: 12, backup: null });
    expect(db.consumption.list()).toEqual(expected);
    expect(originals()).toEqual(before);
  });

  it("preserva o que foi gravado com a chamada e só completa o que falta", async () => {
    everyOrigin();
    const call = startedCallConsumption({ callId: "c1", origin: "cli_run", model: null, startedAt: at }, "codex");
    db.consumption.record([call]);
    db.addConsumptionUsage("execution:e2", { total: 8 });
    // The mirror fact was lost: the import has to bring it back without touching the figures.
    raw((connection) => connection.exec("UPDATE consumption_records SET automation_id = NULL, automation_run_id = NULL, origin = 'task' WHERE id = 'execution:auto'; DELETE FROM consumption_records WHERE id = 'message:m1'"));
    const kept = db.consumption.list().filter(({ id }) => id !== "execution:auto");
    expect(await migrate()).toMatchObject({ inserted: 1, completed: 1, remaining: 0 });
    expect(db.consumption.list()).toEqual(expect.arrayContaining(kept));
    expect(db.consumption.get("execution:auto")).toMatchObject({ origin: "automation", links: { automationId: "a1" }, tokens: { total: 15 } });
    expect(reconcile()).toMatchObject({ ok: true, differences: { usage_completed: { calls: 1, total: 8 }, cli: { calls: 1 } } });
  });

  it("um registro aberto cede ao histórico encerrado, e um encerrado nunca regride", () => {
    const [closed] = everyOrigin().filter(({ id }) => id === "execution:e1");
    const open: ConsumptionRecord = { ...closed!, state: "running", finishedAt: null, durationMs: null, coverage: "pending", tokens: { ...closed!.tokens, input: null, output: null, cacheWrite: null, total: null } };
    expect(importedConsumption(open, closed!)).toEqual(closed);
    expect(importedConsumption(closed!, open)).toEqual(closed);
    expect(importedConsumption({ ...closed!, source: "mirror" }, closed!)).toEqual(closed);
  });

  it("o espelho de uma automação guarda o consumo de uma tarefa já apagada", async () => {
    everyOrigin();
    db.deleteTask(raw((connection) => (connection.prepare("SELECT task_id AS id FROM executions WHERE id = 'auto'").get() as { id: string }).id));
    forget();
    await migrate();
    expect(db.consumption.get("execution:auto")).toMatchObject({ source: "mirror", tokens: { total: 15 } });
    expect(reconcile()).toMatchObject({ ok: true, differences: { source_removed: { calls: 1, total: 15 } } });
  });

  it("uma falha no meio desfaz só o lote em andamento, e a repetição termina o resto", async () => {
    const expected = everyOrigin();
    forget();
    raw((connection) => connection.exec("CREATE TRIGGER falha BEFORE INSERT ON consumption_records WHEN NEW.id = 'message:m2' BEGIN SELECT RAISE(ABORT, 'falha injetada'); END"));
    await expect(migrate({ batchSize: 3 })).rejects.toThrow("falha injetada");
    const partial = db.consumption.list().length;
    expect(partial % 3).toBe(0);
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(12);
    raw((connection) => connection.exec("DROP TRIGGER falha"));
    expect(await migrate({ batchSize: 3 })).toMatchObject({ status: "completed", inserted: 12 - partial });
    expect(db.consumption.list()).toEqual(expected);
  });

  it("para entre dois lotes quando pedido e continua de onde parou", async () => {
    const expected = everyOrigin();
    forget();
    const controller = new AbortController();
    expect(await migrate({ batchSize: 5, signal: controller.signal, onBatch: () => controller.abort() })).toMatchObject({ status: "interrupted", inserted: 5, remaining: 7 });
    expect(reconcile()).toMatchObject({ ok: false, pending: { insert: 7 } });
    expect(await migrate()).toMatchObject({ status: "completed", inserted: 7 });
    expect(db.consumption.list()).toEqual(expected);
  });

  it("duas importações e uma gravação simultâneas não duplicam nem perdem", async () => {
    const expected = everyOrigin();
    forget();
    const call = startedCallConsumption({ callId: "c1", origin: "cli_run", model: null, startedAt: at }, "codex");
    const results = await Promise.all([migrate({ batchSize: 1, onBatch: (count) => { if (count === 2) db.consumption.record([call]); } }), migrate({ batchSize: 1 })]);
    expect(results[0]!.inserted + results[1]!.inserted).toBe(12);
    expect(db.consumption.list().filter(({ id }) => id !== call.id)).toEqual(expected);
    expect(db.consumption.get(call.id)).toEqual(call);
  });

  it("não grava nada quando o backup falha ou o histórico é ilegível", async () => {
    everyOrigin();
    forget();
    await expect(migrate({ backup: async () => { throw new Error("sem espaço"); } })).rejects.toThrow("sem espaço");
    raw((connection) => connection.exec("UPDATE executions SET usage_json = '{quebrado' WHERE id = 'e1'"));
    expect(readConsumptionDatabase(path).unreadableUsage).toBe(1);
    raw((connection) => connection.exec("UPDATE coordination_runs SET data_json = '{quebrado'"));
    await expect(migrate()).rejects.toMatchObject({ code: "unreadable_source" });
    raw((connection) => connection.exec("DELETE FROM coordination_runs; UPDATE executions SET status = 'futuro' WHERE id = 'e2'"));
    await expect(migrate()).rejects.toMatchObject({ code: "unreadable_source" });
    expect(db.consumption.list()).toEqual([]);
  });

  it("importa e concilia um volume grande", async () => {
    raw((connection) => {
      seedControlRoom(connection, { projects: 3, tasks: 500, executionsPerTask: 4 });
      seedConversations(connection, { answers: 1_000, coordinations: 100 });
    });
    const calls = 2_000 + 1_000 + 100 * callsPerCoordination;
    expect(planSnapshot(readConsumptionDatabase(path))).toMatchObject({ insert: calls, complete: 0 });
    expect(await migrate()).toMatchObject({ status: "completed", inserted: calls, batches: Math.ceil(calls / 500) });
    expect(await migrate()).toMatchObject({ status: "unchanged", unchanged: calls });
    const report = reconcile();
    expect(report).toMatchObject({ ok: true, missing: 0, divergent: 0, totals: { new: { calls }, old: { calls: calls - 1_000 } } });
    expect(report.byProviderPeriod.reduce((sum, group) => sum + group.new.calls, 0)).toBe(calls);
  }, 60_000);
});

describe("reconciliação", () => {
  it("explica escopo, espelhos e datas, e mantém nulo separado de zero", async () => {
    everyOrigin();
    const report = reconcile();
    expect(report).toMatchObject({ ok: true, mirrors: 2, missing: 0, divergent: 0, differences: { chat: { calls: 2, total: 3 }, group_chat: { calls: 1, total: 0 }, facts_completed: { calls: 2 } },
      totals: { old: { calls: 9, tokens: { total: 52 } }, new: { calls: 12, withoutTotal: 4, tokens: { total: 55 } }, explained: { calls: 3, total: 3 }, unexplained: { calls: 0, total: 0 } } });
    // The budget only had executions: 19 + 15 in Codex and 7 in Claude.
    const budget = (provider: string) => report.budget.find((group) => group.provider === provider);
    expect(budget("codex")).toMatchObject({ period: "2026-12", old: 34, new: 34, unexplained: 0 });
    expect(budget("claude")).toMatchObject({ period: "2026-12", old: 7, new: 21, explained: 14, unexplained: 0 });
  });

  it("aponta o que falta e o que diverge mesmo quando as somas coincidem", () => {
    everyOrigin();
    // One loses what the other gains.
    raw((connection) => connection.exec("UPDATE consumption_records SET total_tokens = 20 WHERE id = 'execution:e1'; UPDATE consumption_records SET total_tokens = 14 WHERE id = 'execution:auto'"));
    expect(reconcile()).toMatchObject({ ok: false, divergent: 2, totals: { unexplained: { calls: 0, total: 0 } } });
    raw((connection) => connection.exec("DELETE FROM consumption_records WHERE id = 'planning:k1'"));
    expect(reconcile()).toMatchObject({ ok: false, missing: 1, pending: { insert: 1 } });
  });

  it("conta uma chamada que cruza o mês pelo início no histórico e pelo fim no orçamento", () => {
    db.createExecution(execution("virada", newTask(), { startedAt: "2026-11-30T23:59:00.000Z", finishedAt: "2026-12-01T00:01:00.000Z", usage: { total: 6 } }));
    const report = reconcile();
    expect(report).toMatchObject({ ok: true, dates: { differentDay: 1, differentMonth: 1 } });
    expect(report.byProviderPeriod.map(({ period }) => period)).toEqual(["2026-11"]);
    expect(report.budget.map(({ period }) => period)).toEqual(["2026-12"]);
  });
});

describe("CLI", () => {
  const command = (args: string[], extra: Partial<Parameters<typeof runConsumptionCommand>[0]> = {}) =>
    runConsumptionCommand({ args, json: true, dryRun: false, root: temp, env: { ELEAZAR_CONTROL_ROOM_DATA_DIR: "dados" }, ...extra });
  const parse = (output: { stdout: string }) => JSON.parse(output.stdout) as Record<string, unknown>;

  it("inspeciona, simula, importa com backup e concilia na pasta configurada, sem dados privados na saída", async () => {
    const expected = everyOrigin();
    forget();
    const outputs = [await command(["inspect"]), await command(["migrate"], { dryRun: true })];
    expect(outputs.map(parse)).toMatchObject([
      { formatVersion: 1, command: "inspect", ok: true, code: "import_pending", pending: { insert: 12, complete: 0 }, history: { calls: 12, mirrors: 2 }, registry: { calls: 0 } },
      { formatVersion: 1, command: "migrate", ok: true, code: "dry_run", dryRun: true, insert: 12 }]);
    expect(db.consumption.list()).toEqual([]);
    expect(existsSync(join(data, "backups"))).toBe(false);

    outputs.push(await command(["reconcile"]));
    expect(outputs.at(-1)).toMatchObject({ exitCode: 1 });
    outputs.push(await command(["migrate"]));
    expect(parse(outputs.at(-1)!)).toMatchObject({ ok: true, code: "completed", inserted: 12, remaining: 0 });
    const [folder] = readdirSync(join(data, "backups"));
    expect(parse(outputs.at(-1)!).backup).toBe(folder);
    // The backup is from before the import.
    expect(raw((connection) => connection.prepare("SELECT COUNT(*) AS total FROM consumption_records").get(), join(data, "backups", folder!, "control-room.sqlite"))).toEqual({ total: 0 });
    expect(db.consumption.list()).toEqual(expected);

    outputs.push(await command(["migrate"]), await command(["reconcile"]), await command(["inspect"], { json: false }), await command(["migrate"], { json: false }), await command(["reconcile"], { json: false }));
    expect(parse(outputs[4]!)).toMatchObject({ code: "unchanged", backup: null });
    expect(parse(outputs[5]!)).toMatchObject({ ok: true, code: "reconciled" });
    expect(readdirSync(join(data, "backups"))).toHaveLength(1);
    expect(outputs.slice(4).map(({ exitCode }) => exitCode)).toEqual([0, 0, 0, 0, 0]);
    const shown = JSON.stringify(outputs);
    expect(shown).not.toMatch(/PRIVAD|execution:|message:/);
    expect(shown).not.toContain(project.id);
    expect(shown).not.toContain("eleazar-historico-");
  });

  it("recusa sem alterar nada: uso errado, banco ausente, versão diferente, host aberto e backup impossível", async () => {
    everyOrigin();
    forget();
    expect(parse(await command(["apagar"]))).toMatchObject({ ok: false, code: "invalid_usage", command: null });
    expect(parse(await command(["inspect"], { dryRun: true }))).toMatchObject({ code: "invalid_usage" });
    expect(parse(await command(["migrate"], { env: { ELEAZAR_CONTROL_ROOM_DATA_DIR: "ausente" } }))).toMatchObject({ code: "database_missing" });
    expect(existsSync(join(temp, "ausente"))).toBe(false);
    for (const [version, code] of [[5, "schema_outdated"], [99, "schema_newer"]] as const) {
      raw((connection) => connection.pragma(`user_version = ${version}`));
      expect(parse(await command(["migrate"]))).toMatchObject({ ok: false, code });
    }
    raw((connection) => connection.pragma("user_version = 6"));
    const lock = acquireHostLock(data);
    try { expect(parse(await command(["migrate"]))).toMatchObject({ code: "data_in_use" }); } finally { lock.release(); }
    // An attachment on record without its file: the backup refuses it, so the import does not start.
    raw((connection) => connection.prepare("INSERT INTO conversation_images SELECT ?, id, 'x', 'image/png', 1, ? FROM conversations LIMIT 1").run(randomUUID(), "0".repeat(64)));
    expect(await command(["migrate"], { json: false })).toMatchObject({ exitCode: 1, stdout: "", stderr: expect.stringContaining("[backup_failed]") });
    expect(db.consumption.list()).toEqual([]);
  });

  it("responde pelo executável e não aceita --dry-run em outro comando", async () => {
    everyOrigin();
    const run = (...args: string[]) => promisify(execFile)(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], { env: { ...process.env, ELEAZAR_CONTROL_ROOM_DATA_DIR: data } });
    expect(JSON.parse((await run("consumption", "inspect", "--json")).stdout)).toMatchObject({ ok: true, code: "up_to_date" });
    await expect(run("plan", "tarefa", "--dry-run")).rejects.toMatchObject({ code: 1, stdout: "" });
  }, 60_000);
});

describe("validação em cópia", () => {
  it("lê a origem com WAL sem tocá-la, migra só a cópia e preserva o backup", async () => {
    const expected = everyOrigin();
    // A database of version 5, whose last changes are still in the WAL of an open connection.
    raw((connection) => { connection.exec("DROP TABLE consumption_records"); connection.pragma("user_version = 5"); });
    const files = () => readdirSync(data).filter((name) => /\.sqlite(-wal)?$/.test(name)).map((name) => [name, readFileSync(join(data, name)).toString("base64")]);
    const before = files();
    expect(before.map(([name]) => name)).toContain("control-room.sqlite-wal");
    const output = join(temp, "saida");
    const report = await validateConsumption({ source: data, output, keepCopy: true });
    expect(report.checks).toEqual(Object.fromEntries(Object.keys(report.checks).map((name) => [name, true])));
    // The new readings and the budgets were exercised in the copy, and it went back to the original ones.
    expect(Object.keys(report.checks)).toEqual(expect.arrayContaining(["activationWaitedForImport", "historyMatchesRegistry", "filtersPreserved", "cardsMatchRegistry", "budgetMatchesRegistry",
      "budgetBlocks", "rollbackRestoresLegacy", "readingsPreservedTables"]));
    expect(report.metrics).toMatchObject({ legacyHistoryCalls: 9, unifiedHistoryCalls: 12, budgetSimulated: 1 });
    expect(report).toMatchObject({ ok: true, metrics: { schemaBefore: 5, schemaAfter: currentSchemaVersion, historyCalls: 12, registryBefore: 0, registryAfter: 12, repeatedChanges: 0 } });
    expect(files()).toEqual(before);

    const folder = join(output, report.folder);
    expect(readdirSync(folder).sort()).toEqual(["copia", "original"]);
    const inspect = (name: string) => { const copy = new Database(join(folder, name, "control-room.sqlite"), { readonly: true }); try { return copy.pragma("user_version", { simple: true }); } finally { copy.close(); } };
    expect([inspect("original"), inspect("copia")]).toEqual([5, currentSchemaVersion]);
    const copy = new SqliteControlRoomStore(join(folder, "copia", "control-room.sqlite"));
    try { expect(copy.consumption.list()).toEqual(expected); } finally { copy.close(); }
    await chmod(join(folder, "original", "control-room.sqlite"), 0o600); // the cleanup of the test removes it
    const shown = JSON.stringify(report);
    expect(shown).not.toMatch(/PRIVAD/);
    expect(shown).not.toContain(project.id);
    expect(shown).not.toContain("eleazar-historico-");
  });

  it("não fecha tarefas em andamento, apaga a cópia e recusa uma saída dentro dos dados", async () => {
    db.createExecution(execution("aberta", newTask(), { status: "running", finishedAt: null }));
    const output = join(temp, "saida");
    const report = await validateConsumption({ source: data, output });
    expect(report).toMatchObject({ ok: true, checks: { originTablesPreserved: true, previousRecordsPreserved: true } });
    expect(readdirSync(join(output, report.folder))).toEqual(["original"]);
    await chmod(join(output, report.folder, "original", "control-room.sqlite"), 0o600);
    expect(db.getExecution("aberta")).toMatchObject({ status: "running" });
    await expect(validateConsumption({ source: data, output: data })).rejects.toMatchObject({ code: "output_inside_source" });
    await expect(validateConsumption({ source: join(temp, "projeto"), output })).rejects.toMatchObject({ code: "source_missing" });
  });
});
