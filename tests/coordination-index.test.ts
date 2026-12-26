import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createCoordinationService } from "../src/control-room/coordinations.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import type { ExecutionPermission, TaskExecution } from "../src/core/control-room.js";
import { newReview } from "../src/core/coordination-review.js";
import type { CoordinationService } from "../src/core/coordination-service.js";
import type { Coordination, CoordinationParticipant, CoordinationResult, CoordinationRun, CoordinationStatus, CoordinationSubtask } from "../src/core/coordination.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const alpha: CoordinationParticipant = { provider: "claude", model: "a" };
const beta: CoordinationParticipant = { provider: "claude", model: "b" };

let temp: string;
let db: SqliteControlRoomStore;
let service: ReturnType<typeof createLocalControlRoomService>;
let coordinations: CoordinationService;
let first: { projectId: string; areaId: string; conversationId: string };
let second: typeof first;
let clock: number;

const next = () => new Date(Date.UTC(2026, 11, 26, 12, 0, clock++)).toISOString();
async function scope(name: string): Promise<typeof first> {
  const root = join(temp, name);
  await mkdir(join(root, "area"), { recursive: true });
  const project = service.registerProject({ name, path: root });
  const areaId = new ProjectAreas(service).create(project.id, project.directories[0]!.id, "area", `Área ${name}`).id;
  const conversationId = randomUUID();
  const at = next();
  db.createConversation({ id: conversationId, title: name, space: "code", projectId: project.id, createdAt: at, updatedAt: at });
  return { projectId: project.id, areaId, conversationId };
}
const subtask = (id: string, extra: Partial<CoordinationSubtask> = {}): CoordinationSubtask => ({ id, title: `Título ${id}`, objective: "OBJETIVO_PRIVADO", scope: "Texto", criteria: ["Pronto"],
  dependsOn: [], participant: alpha, ...extra });
const writing = (areaId: string) => ({ write: { areaId, paths: ["."], editPolicy: "review" as const }, reviewer: beta });
function add(owner: typeof first, status: CoordinationStatus, subtasks: CoordinationSubtask[]): Coordination {
  const at = next();
  const item: Coordination = { id: randomUUID(), conversationId: owner.conversationId, request: "Título do pedido\nCORPO_PRIVADO", references: [], revision: 1, status, notice: null,
    plan: { coordinator: alpha, subtasks }, createdAt: at, updatedAt: at };
  expect(db.createCoordination(item)).toBe(true);
  return item;
}
/** Stores a run without executing anything. */
function run(item: Coordination, status: CoordinationRun["status"], results: Array<Partial<CoordinationResult>>): void {
  const at = next();
  const running: Coordination = { ...item, status: "running", updatedAt: at };
  expect(db.startCoordinationRun(running, { id: randomUUID(), coordinationId: item.id, revision: item.revision, plan: item.plan, references: [], status,
    grants: item.plan.subtasks.flatMap(({ id, write }) => write ? [{ subtaskId: id, areaId: write.areaId, areaName: "x", directoryId: "d", folder: "area", paths: write.paths, editPolicy: write.editPolicy,
      policy: null, fileCount: 0, identity: "i", state: "s" }] : []),
    report: status === "running" ? null : { source: "local", author: null, summary: "RELATORIO_PRIVADO", divergences: [], criteria: [], gaps: [], error: null },
    startedAt: at, finishedAt: status === "running" ? null : at,
    results: item.plan.subtasks.map((entry, index) => ({ subtaskId: entry.id, status: "done", content: "RESPOSTA_PRIVADA", error: null, startedAt: at, finishedAt: at, ...results[index] })) })).toBe(true);
  if (status !== "running") db.updateCoordination({ ...running, status: "finished", updatedAt: next() }, running);
}
const record = (areaId: string, executionId: string | null) => ({ areaId, taskId: null, executionId, steps: [{ at: "x", text: "PASSO_PRIVADO" }],
  files: [{ path: "arquivo-privado.txt", kind: "modified" as const }], conflicts: [] });

beforeEach(async () => {
  clock = 0;
  temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-coordination-index-"));
  db = new SqliteControlRoomStore(join(temp, "control-room.sqlite"));
  service = createLocalControlRoomService(db);
  coordinations = createCoordinationService(db, service);
  first = await scope("primeiro");
  second = await scope("segundo");
});
afterEach(async () => {
  vi.restoreAllMocks();
  db.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it("filters active and finished coordinations by project and Area", () => {
  const draft = add(first, "draft", [subtask("s1", writing(first.areaId)), subtask("s2", { dependsOn: ["s1"] })]);
  const running = add(first, "draft", [subtask("s1")]);
  run(running, "running", [{ status: "running" }]);
  add(first, "draft", [subtask("s1")]);
  const finished = add(second, "draft", [subtask("s1", writing(second.areaId))]);
  run(finished, "partial", [{ write: record(second.areaId, null) }]);

  const ids = (filter: Parameters<CoordinationService["index"]>[0]) => coordinations.index(filter).items.map((item) => item.id);
  // What is running comes first, although a draft is newer.
  expect(ids({ state: "active" })[0]).toBe(running.id);
  expect(ids({ state: "active" })).toHaveLength(3);
  expect(ids({ state: "active", projectId: second.projectId })).toEqual([]);
  expect(ids({ state: "active", projectId: first.projectId, areaId: first.areaId })).toEqual([draft.id]);
  expect(ids({ state: "history" })).toEqual([finished.id]);
  expect(ids({ state: "history", projectId: second.projectId, areaId: second.areaId })).toEqual([finished.id]);
  expect(ids({ state: "history", projectId: first.projectId })).toEqual([]);
  expect(ids({ state: "active", limit: 2 })).toHaveLength(2);
  expect(coordinations.index({ state: "active", limit: 2 }).more).toBe(true);
  expect(coordinations.index({ state: "active", limit: 3 }).more).toBe(false);

  expect(coordinations.index({ state: "active", projectId: first.projectId, areaId: first.areaId }).items[0]).toMatchObject({ title: "Título do pedido", projectId: first.projectId, run: null, runs: 0,
    areas: [{ id: first.areaId, name: "Área primeiro" }], plan: [{ status: "planned", areaId: first.areaId, review: { reviewer: beta, status: "pending" } }, { dependsOn: ["s1"], areaId: null, review: null }] });
});

it("keeps showing the latest run while a new revision waits for approval, also by its Area", () => {
  const item = add(first, "draft", [subtask("s1", writing(first.areaId))]);
  run(item, "done", [{ write: record(first.areaId, null) }]);
  const stored = db.getCoordination(item.id)!;
  db.updateCoordination({ ...stored, status: "draft", revision: 2, plan: { coordinator: alpha, subtasks: [subtask("s1")] } }, stored);
  const [shown] = coordinations.index({ state: "active", projectId: first.projectId, areaId: first.areaId }).items;
  expect(shown).toMatchObject({ id: item.id, status: "draft", revision: 2, runs: 1, run: { revision: 1, status: "done" }, plan: [{ areaId: null }] });
});

it("reports permissions, measured usage and reviews without answers, paths or diffs", () => {
  const permission: ExecutionPermission = { id: "p1", executionId: "e1", toolCallId: "t", title: "Editar", toolKind: "edit", toolName: "Edit", locations: [], requiresElevation: false,
    options: [{ id: "once", name: "Permitir uma vez", kind: "allow_once" }], status: "pending", selectedOptionId: null, createdAt: "x", resolvedAt: null, leaseId: "LEASE_PRIVADO" } as ExecutionPermission;
  vi.spyOn(db, "listExecutionPermissions").mockImplementation((id) => id === "e1" ? [permission, { ...permission, id: "p0", status: "selected" }] : []);
  vi.spyOn(db, "getExecution").mockImplementation((id) => id === "e2" ? { usage: { input: 10, output: 5 } } as TaskExecution : null);
  const review = { ...newReview(beta), status: "done" as const, files: [{ path: "arquivo-privado.txt", kind: "modified" as const, before: "a", after: "b" }], patch: "DIFF_PRIVADO", diffHash: "h",
    opinion: { verdict: "approved" as const, summary: "PARECER_PRIVADO", findings: [], divergences: [], tests: { status: "unverified" as const, note: "" } },
    decisions: [{ decision: "accepted" as const, note: "NOTA_PRIVADA", diffHash: "h", at: "2026-12-26T12:00:00.000Z" }] };
  const item = add(first, "draft", [subtask("s1", writing(first.areaId)), subtask("s2", writing(first.areaId)), subtask("s3"), subtask("s4", { dependsOn: ["s3"] })]);
  run(item, "running", [{ status: "running", write: record(first.areaId, "e1") }, { write: record(first.areaId, "e2"), review },
    { status: "failed", error: "ERRO_DO_PROVEDOR" }, { status: "blocked", error: "Não iniciada: sem a resposta de s3." }]);

  const index = coordinations.index({ state: "active" });
  const steps = index.items[0]!.run!.steps;
  expect(steps[0]).toMatchObject({ status: "running", files: 1, usage: null, permissions: [{ id: "p1" }] });
  // Without a writer the files cannot be checked, so the opinion is not presented as current.
  expect(steps[1]).toMatchObject({ status: "done", permissions: [], usage: { input: 10, output: 5 }, review: { status: "done", verdict: "approved", state: "stale", decision: { decision: "accepted" } } });
  expect(steps[2]).toMatchObject({ status: "failed", reason: null, usage: null });
  expect(steps[3]).toMatchObject({ status: "blocked", reason: expect.stringContaining("s3") });
  expect(JSON.stringify(index)).not.toMatch(/PRIVAD|ERRO_DO_PROVEDOR|arquivo-privado/);
  expect(JSON.stringify(db.listCoordinationIndex({ state: "active", projectId: null, areaId: null, limit: 5 })[0]!.run)).not.toMatch(/RESPOSTA_PRIVADA|DIFF_PRIVADO|RELATORIO_PRIVADO/);
});

it("serves the index read-only and refuses Areas of another project", async () => {
  add(first, "draft", [subtask("s1")]);
  const open = async (configured?: CoordinationService) => {
    const server = createControlRoomServer(service, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, configured);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/coordinations`,
      close: () => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); } };
  };
  const host = await open(coordinations);
  try {
    const response = await fetch(`${host.url}?projectId=${first.projectId}`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ items: [{ status: "draft" }], more: false });
    const status = async (query: string) => (await fetch(host.url + query)).status;
    expect(await status(`?projectId=${first.projectId}&areaId=${second.areaId}`)).toBe(404);
    expect(await status(`?areaId=${first.areaId}`)).toBe(404);
    for (const query of ["?state=tudo", "?limit=0", "?limit=101", "?limit=x", "?projectId=", "?state=active&state=history"]) expect(await status(query), query).toBe(400);
  } finally { await host.close(); }
  const bare = await open();
  try { expect((await fetch(bare.url)).status).toBe(404); } finally { await bare.close(); }
});
