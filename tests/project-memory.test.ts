import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createCoordinationService } from "../src/control-room/coordinations.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import type { CoordinationService } from "../src/core/coordination-service.js";
import type { CoordinationPlan, CoordinationRun, CoordinationView } from "../src/core/coordination.js";
import type { GroupAcp, GroupCliOption } from "../src/core/group-chat.js";
import { getProjectBrief, saveProjectBrief } from "../src/core/project-brief.js";
import {
  listProjectMemories, memoryHistory, saveProjectMemory, suggestProjectMemories, usableMemories, type ProjectMemoryView, type SaveMemoryInput
} from "../src/core/project-memory.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const options: GroupCliOption[] = [
  { id: "claude", label: "Claude", available: true, models: [{ id: "a", name: "Alpha" }] },
  { id: "codex", label: "Codex", available: false, reason: "Sem isolamento" },
  { id: "antigravity", label: "Antigravity", available: false, reason: "Sem isolamento" }
];
const alpha = { provider: "claude", model: "a" } as const;
const plan: CoordinationPlan = { coordinator: alpha, subtasks: [
  { id: "s1", title: "Analisar", objective: "Analisar", scope: "Texto", criteria: ["Responde"], dependsOn: [], participant: alpha }] };
const decision = "Persistir em SQLite local";
const report = JSON.stringify({ summary: "Síntese", divergences: [], criteria: [], memories: [
  { kind: "decision", text: decision, subtaskId: "s1" },
  { kind: "convention", text: "API_KEY=abcdefgh12345678", subtaskId: "s1" },
  { kind: "convention", text: "Sem origem", subtaskId: "fantasma" },
  { kind: "outro", text: "Tipo inválido", subtaskId: "s1" }] });

let temp: string;
let db: SqliteControlRoomStore;
let service: ReturnType<typeof createLocalControlRoomService>;
let coordinations: CoordinationService;
let projectId: string;
let directoryId: string;
let conversationId: string;
const respond = vi.fn<GroupAcp["respond"]>();
const groupAcp: GroupAcp = { options: async () => options, respond };

function open() {
  db = new SqliteControlRoomStore(join(temp, "control-room.sqlite"));
  service = createLocalControlRoomService(db);
  coordinations = createCoordinationService(db, service, groupAcp);
}
function addConversation(areaId?: string): string {
  const id = randomUUID();
  const at = new Date().toISOString();
  db.createConversation({ id, title: "Conversa", space: "code", projectId, createdAt: at, updatedAt: at, ...(areaId ? { areaId } : {}) });
  return id;
}
const settled = () => vi.waitFor(() => expect(coordinations.hasActive()).toBe(false));
const create = (memories?: unknown, draft: "manual" | "model" = "manual", conversation = conversationId) => coordinations.create(conversation,
  { id: randomUUID(), text: "Analise", references: [], coordinator: alpha, draft, ...(memories ? { memories } : {}), ...(draft === "model" ? { confirmExternal: true } : {}) }, true);
async function run(item: CoordinationView): Promise<CoordinationView> {
  await coordinations.approve(item.conversationId, item.id, { revision: item.revision, confirmExternal: true }, true);
  await settled();
  return coordinations.list(item.conversationId).find((entry) => entry.id === item.id)!;
}
const suggest = (item: CoordinationView) => coordinations.suggestMemories(item.conversationId, item.id, { runId: item.runs[0]!.id }, true);
const all = () => listProjectMemories(db, projectId);
const byText = (text: string) => all().find((item) => item.text === text)!;
const change = (item: ProjectMemoryView, patch: Partial<SaveMemoryInput>) => saveProjectMemory(db, projectId, item.id,
  { expectedVersion: item.version, kind: item.kind, text: item.text, areaId: item.areaId, status: item.status, ...patch });
const refOf = ({ id, version }: ProjectMemoryView) => ({ id, version });
const area = async (name: string) => {
  await mkdir(join(temp, "project", name));
  return new ProjectAreas(service).create(projectId, directoryId, name, name);
};

beforeEach(async () => {
  temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-memory-"));
  await mkdir(join(temp, "project"));
  open();
  const project = service.registerProject({ name: "Projeto", path: join(temp, "project") });
  projectId = project.id;
  directoryId = project.directories[0]!.id;
  conversationId = addConversation();
  respond.mockReset();
  respond.mockImplementation(async ({ task, onText }) => onText(task.includes("Decomponha") ? JSON.stringify({ subtasks: plan.subtasks })
    : task.includes("Consolide") ? report : "Rode `npm run check` antes de concluir. Evite `rm -rf dist`."));
});
afterEach(async () => {
  await settled();
  db.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it("suggests pending texts with local sources, once, also after a restart", async () => {
  const brief = saveProjectBrief(db, projectId, { objective: "Objetivo", decisions: "", nextSteps: "", sourceTaskIds: [], expectedRevision: null });
  const finished = await run(await create());
  expect(all()).toEqual([]);
  const calls = respond.mock.calls.length;
  expect(suggest(finished)).toEqual({ created: 2, existing: 0 });
  expect(respond).toHaveBeenCalledTimes(calls);
  expect(all().map((item) => [item.kind, item.text]).sort()).toEqual([["decision", decision], ["validation", "npm run check"]]);
  expect(byText(decision)).toMatchObject({ status: "pending", version: 1, areaId: null,
    sources: [{ conversationId, coordinationId: finished.id, runId: finished.runs[0]!.id, title: "Responder ao pedido", available: true }] });
  change(byText(decision), { status: "discarded" });
  db.close();
  open();
  expect(suggest(finished)).toEqual({ created: 0, existing: 2 });
  expect(byText(decision).status).toBe("discarded");
  expect(getProjectBrief(db, projectId)).toEqual(brief);
  expect(() => coordinations.suggestMemories(conversationId, finished.id, { runId: finished.runs[0]!.id }, false)).toThrow(/interface local/);
});

it("versions every edit, refuses stale and duplicated saves, and validates scope and secrets", async () => {
  const finished = await run(await create());
  suggest(finished);
  const first = byText(decision);
  const approved = change(first, { text: "Persistir em SQLite, com backup", kind: "convention", status: "approved" });
  expect(suggest(finished)).toEqual({ created: 0, existing: 2 });
  expect(approved).toMatchObject({ version: 2, status: "approved", kind: "convention" });
  expect(memoryHistory(db, projectId, first.id).map((item) => [item.version, item.status, item.text])).toEqual([
    [2, "approved", "Persistir em SQLite, com backup"], [1, "pending", decision]]);
  expect(() => change(first, { status: "discarded" })).toThrow(/outra janela/);
  const command = byText("npm run check");
  expect(() => change(command, { text: "  persistir em sqlite,  com backup. " })).toThrow(/Já existe/);
  expect(() => change(command, { areaId: "inexistente" })).toThrow(/Área deste projeto/);
  expect(() => change(command, { text: "TOKEN=abcdefgh12345678" })).toThrow(/credencial/);
  expect(change(command, {}).version).toBe(1);

  await mkdir(join(temp, "outro"));
  const other = service.registerProject({ name: "Outro", path: join(temp, "outro") });
  expect(listProjectMemories(db, other.id)).toEqual([]);
  expect(() => saveProjectMemory(db, other.id, approved.id, { expectedVersion: 2, kind: "decision", text: "x", areaId: null, status: "approved" })).toThrow(/não encontrada/);
  await mkdir(join(temp, "outro", "sub"));
  const foreign = new ProjectAreas(service).create(other.id, other.directories[0]!.id, "sub", "Sub");
  expect(() => change(command, { areaId: foreign.id })).toThrow(/Área deste projeto/);
});

it("uses only the selected approved versions, records them and requires consent", async () => {
  suggest(await run(await create()));
  const pending = byText(decision);
  respond.mockClear();
  await expect(create([refOf(pending)])).rejects.toThrow(/não está aprovada/);
  const approved = change(pending, { status: "approved" });
  await expect(create([{ id: approved.id, version: 1 }])).rejects.toThrow(/Revise a seleção/);
  await expect(coordinations.create(conversationId, { id: randomUUID(), text: "Analise", references: [], coordinator: alpha, draft: "model", memories: [refOf(approved)] }, true)).rejects.toThrow(/Confirme o envio/);
  expect(respond).not.toHaveBeenCalled();

  await run(await create());
  expect(respond.mock.calls.every(([input]) => !input.text.includes("Memórias aprovadas"))).toBe(true);
  respond.mockClear();
  const planned = await create([refOf(approved)], "model");
  await settled();
  expect(respond.mock.calls[0]![0].text).toContain(decision);
  const draft = coordinations.list(conversationId).find((item) => item.id === planned.id)!;
  await expect(coordinations.approve(conversationId, draft.id, { revision: draft.revision }, true)).rejects.toThrow(/Confirme o envio/);
  const finished = await run(draft);
  const used = [{ ...refOf(approved), kind: "decision", areaId: null, text: decision }];
  expect(finished).toMatchObject({ planningMemories: used, memories: used, runs: [{ memories: used }] });
  const sent = respond.mock.calls[1]![0].text;
  expect(sent).toContain(decision);
  expect(sent).not.toContain("npm run check");
  expect(sent).not.toContain(approved.id);

  // Later changes never rewrite the record.
  change(approved, { text: "Outra decisão" });
  expect(coordinations.list(conversationId).find((item) => item.id === planned.id)!.runs[0]!.memories).toEqual(used);
});

it("stops an approval when a selected memory changed or was discarded, until the selection is reviewed", async () => {
  suggest(await run(await create()));
  const approved = change(byText(decision), { status: "approved" });
  const draft = await create([refOf(approved)]);
  const discarded = change(approved, { status: "discarded" });
  respond.mockClear();
  await expect(run(draft)).rejects.toThrow(/Revise a seleção/);
  expect(respond).not.toHaveBeenCalled();
  const kept = await coordinations.save(conversationId, draft.id, { expectedRevision: draft.revision, plan }, true);
  await expect(run(kept)).rejects.toThrow(/Revise a seleção/);
  await expect(coordinations.save(conversationId, draft.id, { expectedRevision: kept.revision, plan, memories: [refOf(discarded)] }, true)).rejects.toThrow(/não está aprovada/);
  const cleared = await coordinations.save(conversationId, draft.id, { expectedRevision: kept.revision, plan, memories: [] }, true);
  expect(cleared.memories).toBeUndefined();
  expect((await run(cleared)).runs[0]!.memories).toBeUndefined();
});

it("keeps Area memories out of other Areas and of the whole project", async () => {
  const [left, right] = [await area("esquerda"), await area("direita")];
  suggest(await run(await create(undefined, "manual", addConversation(left.id))));
  expect(all().every((item) => item.areaId === left.id)).toBe(true);
  const approved = change(byText(decision), { status: "approved" });
  expect(usableMemories(db, projectId, left.id).map((item) => item.id)).toEqual([approved.id]);
  expect(usableMemories(db, projectId, right.id)).toEqual([]);
  expect(usableMemories(db, projectId, null)).toEqual([]);
  await expect(create([refOf(approved)], "manual", addConversation(right.id))).rejects.toThrow(/neste escopo/);
  await expect(create([refOf(approved)])).rejects.toThrow(/neste escopo/);
  expect((await create([refOf(approved)], "manual", addConversation(left.id))).memories).toHaveLength(1);
  const moved = change(approved, { areaId: right.id });
  expect(usableMemories(db, projectId, left.id)).toEqual([]);
  expect(usableMemories(db, projectId, right.id).map((item) => item.version)).toEqual([moved.version]);
});

it("scopes what a write subtask produced to its Area, with the changed files as source", async () => {
  const target = await area("interface");
  const at = new Date().toISOString();
  const finished: CoordinationRun = { id: "r1", coordinationId: "k1", revision: 2, plan, references: [], status: "done", report: null, startedAt: at, finishedAt: at, results: [
    { subtaskId: "s1", status: "done", content: "Validado com `npm test`", error: null, startedAt: at, finishedAt: at,
      write: { areaId: target.id, taskId: null, executionId: null, steps: [], conflicts: [], files: [{ path: "src/a.ts", kind: "modified" }] } }] };
  expect(suggestProjectMemories(db, { projectId, areaId: null, conversationId }, finished)).toEqual({ created: 1, existing: 0 });
  expect(all()[0]).toMatchObject({ kind: "validation", text: "npm test", areaId: target.id, status: "pending", sources: [{ files: ["src/a.ts"], available: false }] });
});

it("keeps an approved memory after its source conversation is deleted, marking the source", async () => {
  suggest(await run(await create()));
  const approved = change(byText(decision), { status: "approved" });
  db.deleteConversation(conversationId);
  conversationId = addConversation();
  expect(usableMemories(db, projectId, null)[0]).toMatchObject({ id: approved.id, version: approved.version, sources: [{ title: "Responder ao pedido", available: false }] });
  expect((await create([refOf(approved)])).memories).toHaveLength(1);
});

it("serves reviews over HTTP only to the direct local interface", async () => {
  suggest(await run(await create()));
  const item = byText(decision);
  const target = await area("interface");
  const server = createControlRoomServer(service);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/projects/${projectId}/memories`;
  const post = (body: object, headers: Record<string, string> = {}) => fetch(`${base}/${item.id}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const browser = { origin: "http://127.0.0.1:5173", "sec-fetch-mode": "cors", "sec-fetch-site": "same-site" };
  const input = { expectedVersion: 1, kind: "decision", text: decision, areaId: null, status: "approved" };
  const list = async (query = "") => (await (await fetch(base + query)).json() as ProjectMemoryView[]).map((entry) => entry.id);
  try {
    expect(await list()).toHaveLength(2);
    expect(await list("?usable=true")).toEqual([]);
    expect((await post(input)).status).toBe(403);
    expect((await post(input, browser)).status).toBe(200);
    expect((await post(input, browser)).status).toBe(409);
    expect(await list("?usable=true")).toEqual([item.id]);
    expect(await list(`?usable=true&areaId=${target.id}`)).toEqual([]);
    expect(await list(`/${item.id}`)).toEqual([item.id, item.id]);
    expect((await fetch(`${base}?usable=true&areaId=outra`)).status).toBe(404);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
