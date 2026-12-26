import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createCoordinationService } from "../src/control-room/coordinations.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import type { TaskExecution } from "../src/core/control-room.js";
import { newReview } from "../src/core/coordination-review.js";
import type { Coordination, CoordinationParticipant, CoordinationRun, CoordinationSubtask } from "../src/core/coordination.js";
import type { GroupAcp } from "../src/core/group-chat.js";
import { unreportedFilter, usageGroups } from "../src/core/usage-history-types.js";
import { usageHistory, type UsageHistoryFilter } from "../src/core/usage-history.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const alpha: CoordinationParticipant = { provider: "claude", model: "a" };
const beta: CoordinationParticipant = { provider: "claude", model: "b" };
const now = new Date("2026-12-26T12:00:00.000Z");
const ago = (hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString();

let temp: string;
let db: SqliteControlRoomStore;
let service: ReturnType<typeof createLocalControlRoomService>;
let first: { projectId: string; areaId: string; conversationId: string };
let second: typeof first;

const read = (filter: UsageHistoryFilter = {}) => usageHistory(db, { period: "all", ...filter }, now);
const ids = (filter?: UsageHistoryFilter) => read(filter).items.map((item) => item.id);

async function scope(name: string): Promise<typeof first> {
  const root = join(temp, name);
  await mkdir(join(root, "area"), { recursive: true });
  const project = service.registerProject({ name, path: root });
  const areaId = new ProjectAreas(service).create(project.id, project.directories[0]!.id, "area", `Área ${name}`).id;
  const conversationId = randomUUID();
  db.createConversation({ id: conversationId, title: name, space: "code", projectId: project.id, createdAt: ago(300), updatedAt: ago(300) });
  return { projectId: project.id, areaId, conversationId };
}
const task = (owner: typeof first, title: string, extra: { areaId?: string; coordinationRunId?: string } = {}) =>
  service.createTask({ projectId: owner.projectId, title, prompt: "PROMPT_PRIVADO", kind: "implementation", ...extra }).id;
function execution(taskId: string, id: string, facts: Partial<TaskExecution>): void {
  const base: TaskExecution = { id, taskId, leaseId: id, provider: "claude", status: "running", startedAt: null, finishedAt: null, summary: null };
  db.createExecution(base);
  if (facts.model) db.setExecutionMetadata(id, id, "acp", facts.model);
  db.updateExecution({ ...base, summary: "RESUMO_PRIVADO", output: "SAIDA_PRIVADA", ...facts });
}
const subtask = (id: string, extra: Partial<CoordinationSubtask> = {}): CoordinationSubtask => ({ id, title: `Título ${id}`, objective: "OBJETIVO_PRIVADO", scope: "Texto", criteria: ["Pronto"],
  dependsOn: [], participant: alpha, ...extra });
/** Stores a finished run without executing anything. */
function stored(owner: typeof first, subtasks: CoordinationSubtask[], run: Pick<CoordinationRun, "results"> & Partial<CoordinationRun>, extra: Partial<Coordination> = {}): Coordination {
  const item: Coordination = { id: randomUUID(), conversationId: owner.conversationId, request: "PEDIDO_PRIVADO", references: [], revision: 1, status: "draft", notice: null,
    plan: { coordinator: alpha, subtasks }, createdAt: ago(6), updatedAt: ago(6), ...extra };
  expect(db.createCoordination(item)).toBe(true);
  const running: Coordination = { ...item, status: "running" };
  expect(db.startCoordinationRun(running, { id: randomUUID(), coordinationId: item.id, revision: 1, plan: item.plan, references: [], status: "done",
    report: { source: "model", author: alpha, summary: "SINTESE_PRIVADA", divergences: [], criteria: [], gaps: [], error: null }, startedAt: ago(5), finishedAt: ago(1), ...run })).toBe(true);
  db.updateCoordination({ ...running, status: "finished" }, running);
  return item;
}
const answer = (subtaskId: string, extra: Partial<CoordinationRun["results"][number]> = {}): CoordinationRun["results"][number] =>
  ({ subtaskId, status: "done", content: "RESPOSTA_PRIVADA", error: null, startedAt: ago(5), finishedAt: ago(4), ...extra });

beforeEach(async () => {
  temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-usage-history-"));
  db = new SqliteControlRoomStore(join(temp, "control-room.sqlite"));
  service = createLocalControlRoomService(db);
  first = await scope("primeiro");
  second = await scope("segundo");
});
afterEach(async () => {
  db.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it("combines the filters, keeps scopes apart and tells zero from unavailable", () => {
  const retried = task(first, "Tarefa repetida");
  execution(retried, "e1", { status: "failed", model: "a", startedAt: ago(3), finishedAt: ago(2) });
  execution(retried, "e2", { status: "completed", model: "a", startedAt: ago(2), finishedAt: ago(1), usage: { input: 10, output: 5, total: 15 } });
  execution(task(first, "Tarefa da Área", { areaId: first.areaId }), "e3", { status: "completed", provider: "codex", model: "x", startedAt: ago(72), finishedAt: ago(71), usage: { total: 0 } });
  execution(task(second, "Outro projeto"), "e4", { status: "cancelled", finishedAt: ago(5) });
  execution(retried, "e5", { status: "completed", model: "a", startedAt: ago(240), finishedAt: ago(239), usage: { total: 100 } });

  const week = read({ period: "7d" });
  expect(week).toMatchObject({ since: ago(168), count: 4, options: { providers: ["claude", "codex"], models: ["a", "x", unreportedFilter] } });
  // The retry is another execution, and both are counted once.
  expect(week.items.map((item) => item.id)).toEqual(["e2", "e1", "e4", "e3"]);
  expect(week.totals).toMatchObject({ executions: 4, completed: 2, failed: 1, cancelled: 1, interrupted: 0, active: 0, reported: 2, unavailable: 1, notStarted: 1,
    duration: { ms: 3 * 3_600_000, measured: 3 } });
  expect(week.totals.tokens).toEqual([{ field: "total", total: 15, reported: 2 }, { field: "input", total: 10, reported: 1 }, { field: "output", total: 5, reported: 1 },
    { field: "thinking", total: null, reported: 0 }, { field: "cacheRead", total: null, reported: 0 }]);
  expect(week.items.map((item) => [item.id, item.coverage, item.usage])).toEqual([["e2", "reported", { total: 15, input: 10, output: 5 }], ["e1", "unavailable", null],
    ["e4", "not_started", null], ["e3", "reported", { total: 0 }]]);

  // Every total opens exactly the executions it counts.
  const { totals } = week;
  const sizes: Record<string, number> = { all: totals.executions, completed: totals.completed, failed: totals.failed, cancelled: totals.cancelled, interrupted: totals.interrupted, active: totals.active,
    reported: totals.reported, unavailable: totals.unavailable, not_started: totals.notStarted, duration: totals.duration.measured,
    ...Object.fromEntries(totals.tokens.map(({ field, reported }) => [`tokens:${field}`, reported])) };
  for (const group of usageGroups) expect(read({ period: "7d", group }).items, group).toHaveLength(sizes[group]!);

  expect(ids()).toHaveLength(5);
  expect(ids({ projectId: first.projectId })).toEqual(["e2", "e1", "e3", "e5"]);
  expect(ids({ projectId: first.projectId, areaId: first.areaId })).toEqual(["e3"]);
  expect(ids({ projectId: second.projectId })).toEqual(["e4"]);
  expect(ids({ projectId: second.projectId, areaId: second.areaId })).toEqual([]);
  expect(ids({ period: "7d", projectId: first.projectId, provider: "claude", model: "a", group: "failed" })).toEqual(["e1"]);
  expect(ids({ model: unreportedFilter })).toEqual(["e4"]);
  expect(read({ provider: "codex" }).options.models).toEqual(["x"]);
  expect(read({ limit: 2 })).toMatchObject({ count: 5, items: [{ id: "e2" }, { id: "e1" }], totals: { executions: 5 } });
  expect(JSON.stringify(read())).not.toMatch(/PRIVAD/);

  expect(() => read({ projectId: first.projectId, areaId: second.areaId })).toThrow(/Área/);
  expect(() => read({ areaId: first.areaId })).toThrow(/Área/);
  expect(() => read({ projectId: "outro" })).toThrow(/Projeto/);
  expect(() => read({ limit: 0 })).toThrow(/limite/);
});

it("counts each turn of a coordination once, with the write only through its execution", () => {
  const runId = randomUUID();
  execution(task(first, "Coordenação: Título s1", { areaId: first.areaId, coordinationRunId: runId }), "w1",
    { status: "completed", model: "a", startedAt: ago(5), finishedAt: ago(4), usage: { total: 7 } });
  const item = stored(first, [subtask("s1", { write: { areaId: first.areaId, paths: ["."], editPolicy: "scope" }, reviewer: beta }), subtask("s2"), subtask("s3", { dependsOn: ["s2"] })], {
    id: runId, consolidation: { participant: alpha, status: "done", startedAt: ago(2), finishedAt: ago(1), usage: { total: 5 } },
    results: [
      answer("s1", { write: { areaId: first.areaId, taskId: "t", executionId: "w1", steps: [], files: [{ path: "PRIVADO.txt", kind: "modified" }], conflicts: [] },
        review: { ...newReview(beta), status: "done", patch: "DIFF_PRIVADO", startedAt: ago(4), finishedAt: ago(3), usage: { total: 3 } } }),
      answer("s2", { usage: { total: 0 }, startedAt: ago(4.5) }),
      answer("s3", { status: "blocked", startedAt: null })
    ] }, { planning: { participant: alpha, status: "done", startedAt: ago(6), finishedAt: ago(5.5), usage: { total: 4 } } });

  const all = read();
  expect(all.items.map((entry) => entry.role)).toEqual(["consolidation", "review", "text", "write", "planning"]);
  expect(all.totals.tokens[0]).toEqual({ field: "total", total: 19, reported: 5 });
  expect(new Set(all.items.map((entry) => entry.id)).size).toBe(5);
  expect(all.items[1]).toMatchObject({ model: "b", title: "Título s1", areaId: first.areaId, areaName: "Área primeiro", source: { kind: "coordination", coordinationId: item.id } });
  expect(all.items[4]).toMatchObject({ title: null, durationMs: 1_800_000 });
  expect(JSON.stringify(all)).not.toMatch(/PRIVAD/);
  // The conversation has no Area, so only what touched the Area belongs to it.
  expect(read({ projectId: first.projectId, areaId: first.areaId }).items.map((entry) => entry.role)).toEqual(["review", "write"]);
  expect(ids({ projectId: second.projectId })).toEqual([]);

  db.close();
  db = new SqliteControlRoomStore(join(temp, "control-room.sqlite"));
  service = createLocalControlRoomService(db);
  createCoordinationService(db, service).recoverInterrupted();
  expect(read()).toEqual(all);
});

it("reads records without usage or turn data and never infers what they lack", () => {
  stored(first, [subtask("s1")], { results: [answer("s1")] });
  stored(first, [subtask("s1")], { results: [answer("s1", { status: "cancelled" })], status: "cancelled",
    report: { source: "local", author: null, summary: "", divergences: [], criteria: [], gaps: [], error: "Coordenação cancelada antes da consolidação." } });
  const { items, totals } = read();
  expect(items.map((item) => [item.role, item.state, item.coverage]).sort()).toEqual([
    ["consolidation", "completed", "unavailable"], ["text", "cancelled", "unavailable"], ["text", "completed", "unavailable"]]);
  expect(items.find((item) => item.role === "consolidation")).toMatchObject({ at: ago(1), startedAt: null, durationMs: null });
  expect(totals.tokens[0]).toEqual({ field: "total", total: null, reported: 0 });
});

it("marks what a restart stopped as interrupted, without duration or failure", () => {
  execution(task(first, "Em execução"), "e1", { startedAt: ago(2) });
  db.createCoordination({ id: "k1", conversationId: first.conversationId, request: "Pedido", references: [], revision: 1, status: "planning", notice: null,
    plan: { coordinator: alpha, subtasks: [subtask("s1")] }, planning: { participant: alpha, status: "running", startedAt: ago(1), finishedAt: null }, createdAt: ago(1), updatedAt: ago(1) });
  expect(read().totals).toMatchObject({ executions: 2, active: 2, unavailable: 0 });
  for (let restart = 0; restart < 2; restart += 1) {
    db.recoverInterruptedExecutions("reinício");
    createCoordinationService(db, service).recoverInterrupted();
  }
  const { items, totals } = read();
  expect(totals).toMatchObject({ executions: 2, interrupted: 2, failed: 0, active: 0, unavailable: 2, duration: { measured: 0 } });
  expect(items.map((item) => item.durationMs)).toEqual([null, null]);
});

it("records the usage of real text turns, also when they fail, and nothing for a repeated approval", async () => {
  const respond = vi.fn<GroupAcp["respond"]>(async ({ task: text, onText, onUsage }) => {
    onUsage?.({ input: 2, total: 3 });
    if (text.includes("Título s2")) throw new Error("falha");
    onText(text.includes("Decomponha") ? JSON.stringify({ subtasks: [subtask("s1"), subtask("s2")] }) : text.includes("Consolide") ? "sem consolidação válida" : "resposta");
  });
  const coordinations = createCoordinationService(db, service, { respond, options: async () => [{ id: "claude", label: "Claude", available: true, models: [{ id: "a", name: "Alpha" }] }] });
  const settled = () => vi.waitFor(() => expect(coordinations.hasActive()).toBe(false));
  const { id } = await coordinations.create(first.conversationId, { id: randomUUID(), text: "Pedido", references: [], coordinator: alpha, draft: "model", confirmExternal: true }, true);
  await settled();
  const approve = () => coordinations.approve(first.conversationId, id, { revision: 2, confirmExternal: true }, true);
  await approve();
  await settled();
  await approve();
  await settled();

  const { items, totals } = read();
  expect(respond).toHaveBeenCalledTimes(4);
  expect(items.map((item) => [item.role, item.title, item.state]).sort()).toEqual([
    ["consolidation", null, "failed"], ["planning", null, "completed"], ["text", "Título s1", "completed"], ["text", "Título s2", "failed"]]);
  expect(totals).toMatchObject({ executions: 4, reported: 4, unavailable: 0 });
  expect(totals.tokens[0]).toEqual({ field: "total", total: 12, reported: 4 });
  expect(coordinations.index({ state: "history" }).items[0]!.run!.steps[0]!.usage).toEqual({ input: 2, total: 3 });
});

it("serves the history read-only and validates every filter", async () => {
  execution(task(first, "Tarefa"), "e1", { status: "completed", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() });
  const server = createControlRoomServer(service);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/usage-history`;
  try {
    const response = await fetch(`${url}?projectId=${first.projectId}&provider=claude`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ period: "7d", group: "all", count: 1, items: [{ id: "e1" }] });
    const status = async (query: string) => (await fetch(url + query)).status;
    expect(await status(`?projectId=${first.projectId}&areaId=${second.areaId}`)).toBe(404);
    expect(await status("?projectId=outro")).toBe(404);
    for (const query of ["?period=1d", "?group=tudo", "?limit=0", "?limit=x", "?provider=", "?period=7d&period=30d", "?extra=1"]) expect(await status(query), query).toBe(400);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
