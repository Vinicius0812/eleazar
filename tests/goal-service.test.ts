import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { validateGoals } from "../scripts/goal-validation.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import { createControlRoomApi } from "../src/control-room/local-api.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { startedCallConsumption } from "../src/core/consumption.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { LocalProject } from "../src/core/control-room.js";
import type { Goal, GoalDetails, GoalHistory, GoalValidation } from "../src/core/goal-types.js";
import { currentSchemaVersion } from "../src/persistence/control-room-migrations.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const start = new Date("2026-01-10T12:00:00.000Z");
const status = (statusCode: number) => expect.objectContaining({ statusCode });

let home: string;
let data: string;
let store: SqliteControlRoomStore;
let service: ControlRoomService;
let goals: LocalGoalService;
let project: LocalProject;
let areaId: string;
let now: Date;
const servers: Server[] = [];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "eleazar-metas-api-"));
  data = join(home, "dados");
  for (const path of ["um/src", "extra", "dois/src"]) await mkdir(join(home, path), { recursive: true });
  store = new SqliteControlRoomStore(join(data, "control-room.sqlite"));
  service = new ControlRoomService(store);
  project = service.registerProject({ name: "Um", directories: [{ path: join(home, "um") }, { path: join(home, "extra") }] });
  areaId = new ProjectAreas(service).create(project.id, project.directories[0]!.id, "src", "Código").id;
  now = start;
  goals = new LocalGoalService({ store: store.goals, service, providers: () => ["sample-agent"], now: () => now });
});
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  store.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const input = (fields: Record<string, unknown> = {}) => ({
  title: "Meta", objective: "Objetivo", projectId: project.id, areaIds: [areaId], priority: "normal",
  criteria: [{ id: "guia", description: "Guia criado", kind: "file", directoryId: project.directories[1]!.id, path: "guia.md", expectation: "exists" }],
  limits: { deadline: "2026-01-11T12:00:00.000Z", maxTokens: 1_000, maxAttempts: 3, maxStepsWithoutProgress: 2 },
  allowedProviders: ["sample-agent"], routingStrategy: "balanced", autonomyProfile: "supervised", ...fields
});
async function listen(configured = true): Promise<string> {
  const server = createControlRoomApi({ service, ...(configured ? { goals } : {}) });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/goals`;
}
async function call<T = { error: string }>(url: string, body?: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(url, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as T };
}

describe("serviço de metas", () => {
  it("valida sem gravar e devolve a política que só restringe", () => {
    store.saveAutonomy(project.id, { profile: "automatic", rules: {}, paths: [] });
    expect(goals.validate(input()).autonomy).toMatchObject([{ areaId, policy: { rules: { create: "ask", edit: "ask" } } }]);
    expect(goals.validate(input({ areaIds: [], autonomyProfile: "automatic" })).autonomy).toMatchObject([{ areaId: null, policy: { rules: { edit: "allow" } } }]);
    expect(goals.list({ limit: 10 })).toEqual([]);
  });

  it("recusa projeto, Área, pasta e provedor inválidos sem gravar", async () => {
    const other = service.registerProject({ name: "Dois", path: join(home, "dois") });
    const foreign = new ProjectAreas(service).create(other.id, other.directories[0]!.id, "src", "Outra").id;
    const refusals: Array<[Record<string, unknown>, number]> = [
      [{ projectId: "ausente" }, 404], [{ areaIds: [foreign] }, 400], [{ allowedProviders: ["sample-agent", "ausente"] }, 400],
      [{ criteria: [{ ...input().criteria[0], directoryId: other.directories[0]!.id }] }, 400], [{ limits: { ...input().limits, deadline: start.toISOString() } }, 400]
    ];
    for (const [fields, code] of refusals) {
      expect(() => goals.validate(input(fields)), JSON.stringify(fields)).toThrow(status(code));
      expect(() => goals.create(input(fields)), JSON.stringify(fields)).toThrow(status(code));
    }
    await rm(join(home, "extra"), { recursive: true });
    expect(() => goals.create(input())).toThrow("pastas da meta");
    await rm(join(home, "um", "src"), { recursive: true });
    expect(() => goals.create(input({ criteria: [{ id: "ok", description: "Conferir", kind: "operator_review" }] }))).toThrow(status(409));
    expect(goals.list({ limit: 10 })).toEqual([]);
  });

  it("explica uma referência que deixou de valer e ainda permite cancelar", async () => {
    const goal = goals.create(input());
    expect(goals.details(goal.id)).toMatchObject({ archived: false, limitReached: null, referenceIssue: null, autonomy: [{ areaId }] });
    await rm(join(home, "um", "src"), { recursive: true });
    now = new Date("2026-01-12T12:00:00.000Z");
    expect(goals.details(goal.id)).toMatchObject({ goal: { status: "draft", revision: 1 }, limitReached: "deadline", referenceIssue: expect.stringContaining("Áreas"), autonomy: null });
    expect(goals.cancel(goal.id, 1)).toMatchObject({ status: "cancelled", revision: 2 });
  });

  it("outra conexão que grava primeiro vence", () => {
    const goal = goals.create(input());
    const other = new SqliteControlRoomStore(join(data, "control-room.sqlite"));
    try {
      new LocalGoalService({ store: other.goals, service: new ControlRoomService(other), providers: () => ["sample-agent"], now: () => now }).update(goal.id, input({ title: "Primeira" }), 1);
    } finally { other.close(); }
    expect(() => goals.update(goal.id, input({ title: "Segunda" }), 1)).toThrow(status(409));
    expect(goals.get(goal.id)).toMatchObject({ revision: 2, definition: { title: "Primeira" } });
  });
});

describe("API de metas", () => {
  it("cria, consulta, edita, cancela e arquiva com histórico e revisão", async () => {
    const base = await listen();
    expect((await call<GoalValidation>(`${base}/validate`, input())).status).toBe(200);
    const created = await call<Goal>(base, input());
    expect(created).toMatchObject({ status: 201, body: { status: "draft", revision: 1, approval: null } });
    const url = `${base}/${created.body.id}`;
    expect(await call<Goal>(url, { expectedRevision: 1, ...input({ title: "Editada" }) })).toMatchObject({ status: 200, body: { revision: 2, definitionVersion: 2 } });
    expect((await call(url, { expectedRevision: 1, ...input() })).status).toBe(409);
    expect((await call(url, input())).status).toBe(400);
    expect((await call(`${url}/archive`, { expectedRevision: 2 })).status).toBe(409);
    expect((await call(`${url}/cancel`, { expectedRevision: 1 })).status).toBe(409);
    expect(await call<Goal>(`${url}/cancel`, { expectedRevision: 2, reason: "Mudou" })).toMatchObject({ status: 200, body: { status: "cancelled", statusReason: "Mudou" } });
    expect(await call<Goal>(`${url}/archive`, { expectedRevision: 3 })).toMatchObject({ status: 200, body: { revision: 4 } });
    expect(await call<GoalDetails>(url)).toMatchObject({ status: 200, body: { archived: true, goal: { revision: 4 } } });
    const history = await call<GoalHistory>(`${url}/history`);
    expect(history.body.events.map(({ action }) => action)).toEqual(["created", "defined", "moved", "archived"]);
    expect(history.body.definitions.map(({ definition }) => definition.title)).toEqual(["Meta", "Editada"]);
    expect((await call<Goal[]>(base)).body).toEqual([]);
    expect((await call<Goal[]>(`${base}?archived=true&projectId=${project.id}&status=cancelled&status=draft`)).body).toHaveLength(1);
  });

  it("não oferece execução, aprovação, conclusão nem reserva e não cria tarefas ou consumo", async () => {
    const base = await listen();
    const { body: goal } = await call<Goal>(base, input());
    for (const action of ["run", "start", "plan", "approve", "ready", "transition", "complete", "reserve", "reservations"]) {
      expect((await call(`${base}/${goal.id}/${action}`, { expectedRevision: 1 })).status, action).toBe(404);
    }
    expect((await call(`${base}/${goal.id}/cancel`, { expectedRevision: 1, to: "ready" })).status).toBe(400);
    expect((await call(`${base}/${goal.id}`, { expectedRevision: 1, ...input(), status: "ready" })).status).toBe(400);
    expect((await call(base, input({ approval: { definitionVersion: 1 } }))).status).toBe(400);
    expect(goals.get(goal.id)).toEqual(goal);
    expect(store.goals.listGoalReservations(goal.id)).toEqual([]);
    expect(service.listTasks()).toEqual([]);
    expect(store.consumption.list()).toEqual([]);
  });

  it("recusa filtros, endereços e corpos inválidos", async () => {
    const base = await listen();
    for (const query of ["limit=0", "limit=501", "status=feita", "archived=sim", "projectId=", "outro=1", "areaId=x"]) expect((await call(`${base}?${query}`)).status, query).toBe(400);
    expect((await call(`${base}?projectId=ausente`)).status).toBe(404);
    for (const path of ["ausente", "ausente/history"]) expect((await call(`${base}/${path}`)).status, path).toBe(404);
    expect((await call(`${base}/ausente/cancel`, { expectedRevision: 1 })).status).toBe(404);
    expect((await call(base, input({ objective: "x".repeat(131_072) }))).status).toBe(413);
    // The refusal names the field and never repeats what was typed.
    const invalid = await call(base, input({ title: "SEGREDO\u0000" }));
    expect(invalid).toMatchObject({ status: 400, body: { error: expect.stringContaining("title") } });
    expect(invalid.body.error).not.toContain("SEGREDO");
    expect((await call(await listen(false))).status).toBe(400);
  });
});

describe("ensaio das versões 6 a 14 em cópia", () => {
  const older = (version: number) => {
    const connection = new Database(join(data, "control-room.sqlite"));
    try {
      connection.pragma("foreign_keys = OFF");
      connection.exec("DROP TABLE goal_worktree_states; DROP TABLE goal_send_phases; DROP TABLE goal_checkpoints");
      if (version < 14) connection.exec("DROP TABLE goal_actions");
      if (version < 13) connection.exec("DROP TABLE goal_approval_decisions; DROP TABLE goal_approvals");
      if (version < 12) connection.exec("DROP TABLE goal_worktrees");
      if (version < 10) connection.exec("DROP TABLE goal_reviews");
      if (version < 9) connection.exec("DROP TABLE goal_run_events; DROP TABLE goal_step_attempts; DROP TABLE goal_runs");
      if (version < 8) connection.exec("DROP TABLE goal_plan_decisions; DROP TABLE goal_plans");
      if (version < 7) connection.exec("DROP TABLE goal_reservations; DROP TABLE goal_events; DROP TABLE goal_areas; DROP TABLE goal_versions; DROP TABLE goals");
      connection.pragma(`user_version = ${version}`);
    } finally { connection.close(); }
  };
  const files = () => readdirSync(data).filter((name) => /\.sqlite(-wal)?$/.test(name)).sort().map((name) => [name, readFileSync(join(data, name)).toString("base64")]);
  let temporary: string;
  beforeEach(async () => { temporary = join(home, "temporaria"); await mkdir(temporary); });

  it("lê a origem com WAL sem tocá-la, aprova todas as verificações e remove a cópia", async () => {
    service.createTask({ projectId: project.id, title: "PRIVADA", prompt: "PRIVADO" });
    store.consumption.record([startedCallConsumption({ callId: "c1", origin: "cli_run", model: null, startedAt: start.toISOString() }, "codex")]);
    older(6);
    const before = files();
    expect(before.map(([name]) => name)).toContain("control-room.sqlite-wal");
    const report = await validateGoals({ source: data, temporary });
    expect(report.checks).toEqual(Object.fromEntries(Object.keys(report.checks).map((name) => [name, true])));
    expect(report).toMatchObject({ ok: true, metrics: { walCopied: 1, schemaBefore: 6, schemaAfter: currentSchemaVersion } });
    expect(files()).toEqual(before);
    expect(readdirSync(temporary)).toEqual([]);
    const shown = JSON.stringify(report);
    for (const secret of ["PRIVAD", project.id, "eleazar-metas-api-"]) expect(shown).not.toContain(secret);
  }, 20_000);

  it.each([7, 8, 9, 10, 11, 12, 13, 14])("aceita um banco da versão %i com metas e as preserva", async (version) => {
    goals.create(input());
    older(version);
    const report = await validateGoals({ source: data, temporary });
    expect(report.checks).toEqual(Object.fromEntries(Object.keys(report.checks).map((name) => [name, true])));
    expect(report).toMatchObject({ ok: true, metrics: { schemaBefore: version, schemaAfter: currentSchemaVersion } });
  }, 20_000);

  it("recusa outra versão, origem ausente, temporário nos dados e interrupção, sem deixar cópia", async () => {
    await expect(validateGoals({ source: data, temporary })).rejects.toMatchObject({ code: "schema_unexpected" });
    await expect(validateGoals({ source: data, temporary, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "cancelled" });
    await expect(validateGoals({ source: join(home, "um"), temporary })).rejects.toMatchObject({ code: "source_missing" });
    await expect(validateGoals({ source: data, temporary: data })).rejects.toMatchObject({ code: "temporary_inside_source" });
    expect(readdirSync(temporary)).toEqual([]);
    expect(existsSync(join(data, "control-room.sqlite"))).toBe(true);
  });
});
