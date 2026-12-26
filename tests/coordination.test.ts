import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createCoordinationService } from "../src/control-room/coordinations.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { ConversationService } from "../src/core/conversation-service.js";
import type { CoordinationService } from "../src/core/coordination-service.js";
import { parseCoordinationPlan, type CoordinationPlan, type CoordinationView } from "../src/core/coordination.js";
import type { GroupAcp, GroupCliOption } from "../src/core/group-chat.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const options: GroupCliOption[] = [
  { id: "claude", label: "Claude", available: true, models: [{ id: "a", name: "Alpha" }, { id: "b", name: "Beta" }] },
  { id: "codex", label: "Codex", available: false, reason: "Sem isolamento" },
  { id: "antigravity", label: "Antigravity", available: false, reason: "Sem isolamento" }
];
const alpha = { provider: "claude", model: "a" } as const;
const beta = { provider: "claude", model: "b" } as const;
const subtask = (id: string, participant: typeof alpha | typeof beta = alpha, dependsOn: string[] = []) => ({
  id, title: `Título ${id}`, objective: `Objetivo ${id}`, scope: "Somente texto", criteria: [`Critério ${id}`], dependsOn, participant
});
const plan: CoordinationPlan = { coordinator: alpha, subtasks: [subtask("s1"), subtask("s2", beta, ["s1"])] };
const report = JSON.stringify({ summary: "Síntese final",
  divergences: [{ topic: "Cache", positions: [{ subtaskId: "s1", position: "usar" }, { subtaskId: "s2", position: "evitar" }] },
    { topic: "Inventada", positions: [{ subtaskId: "s1", position: "x" }, { subtaskId: "fantasma", position: "y" }] }],
  criteria: [{ subtaskId: "s1", index: 0, status: "met", note: "ok" }, { subtaskId: "s2", index: 0, status: "met", note: "ok" }] });
const kindOf = (task: string) => task.includes("Decomponha") ? "plan" : task.includes("Consolide") ? "report" : /Título (\w+)/.exec(task)![1]!;

let temp: string;
let root: string;
let db: SqliteControlRoomStore;
let service: ReturnType<typeof createLocalControlRoomService>;
let coordinations: CoordinationService;
let conversationId: string;
let projectId: string;
let directoryId: string;
const respond = vi.fn<GroupAcp["respond"]>();
const groupAcp: GroupAcp = { options: async () => options, respond };
const kinds = () => respond.mock.calls.map(([input]) => kindOf(input.task));
const current = () => coordinations.list(conversationId)[0]!;
const settled = () => vi.waitFor(() => expect(coordinations.hasActive()).toBe(false));

function addConversation(areaId?: string): string {
  const id = randomUUID();
  const at = new Date().toISOString();
  db.createConversation({ id, title: "Nova conversa", space: "code", projectId, createdAt: at, updatedAt: at, ...(areaId ? { areaId } : {}) });
  return id;
}
/** Creates a manual draft (no model involved) and saves `next` as its second revision. */
async function drafted(next: CoordinationPlan, references: unknown[] = []): Promise<CoordinationView> {
  const created = await coordinations.create(conversationId, { id: randomUUID(), text: "Analise o projeto", references, coordinator: alpha, draft: "manual" }, true);
  return coordinations.save(conversationId, created.id, { expectedRevision: created.revision, plan: next }, true);
}
const approve = (item: CoordinationView, revision = item.revision) => coordinations.approve(conversationId, item.id, { revision, confirmExternal: true }, true);

beforeEach(async () => {
  temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-coordination-"));
  root = join(temp, "project");
  await mkdir(join(root, "area"), { recursive: true });
  await writeFile(join(root, "note.txt"), "CONTEUDO_AUTORIZADO");
  await writeFile(join(root, "other.txt"), "NAO_SELECIONADO");
  await writeFile(join(root, ".env"), "OCULTO");
  await writeFile(join(root, "area", "inside.txt"), "CONTEUDO_DA_AREA");
  db = new SqliteControlRoomStore(join(temp, "control-room.sqlite"));
  service = createLocalControlRoomService(db);
  const project = service.registerProject({ name: "Projeto", path: root });
  projectId = project.id;
  directoryId = project.directories[0]!.id;
  coordinations = createCoordinationService(db, service, groupAcp);
  conversationId = addConversation();
  respond.mockReset();
  respond.mockImplementation(async ({ task, onText }) => {
    const kind = kindOf(task);
    onText(kind === "plan" ? "```json\n" + JSON.stringify({ subtasks: plan.subtasks }) + "\n```" : kind === "report" ? report : `Resposta de ${kind}`);
  });
});
afterEach(async () => {
  for (const item of coordinations.list(conversationId)) coordinations.cancel(conversationId, item.id);
  await settled();
  db.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it("plans over HTTP, sends no subtask before approval, and binds the approval to one revision", async () => {
  const conversations = new ConversationService(db, { respond: vi.fn() }, { catalog: () => ({ projects: [], agents: [] }), workspace: () => null });
  const server = createControlRoomServer(service, undefined, undefined, undefined, undefined, undefined, undefined, undefined, conversations, undefined, coordinations);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/conversations/${conversationId}`;
  const browser = { origin: "http://127.0.0.1:5173", "sec-fetch-mode": "cors", "sec-fetch-site": "same-site" };
  const post = (path: string, body: object, headers: Record<string, string> = browser) => fetch(base + path, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const reference = { kind: "file", projectId, directoryId, path: "note.txt" };
  const id = randomUUID();
  const input = { id, text: "Analise o projeto", references: [reference], coordinator: alpha, draft: "model", confirmExternal: true };
  try {
    expect((await post("/coordinations", input, {})).status).toBe(403);
    expect((await post("/coordinations", { ...input, confirmExternal: false })).status).toBe(400);
    expect((await post("/coordinations", { ...input, coordinator: { provider: "codex", model: "x" } })).status).toBe(409);
    expect((await post("/coordinations", { ...input, references: [{ ...reference, path: ".env" }] })).status).toBe(409);
    expect((await post("/coordinations", { ...input, references: [{ ...reference, projectId: "outro" }] })).status).toBe(400);
    expect(respond).not.toHaveBeenCalled();

    const [first, repeated] = await Promise.all([post("/coordinations", input), post("/coordinations", input)]);
    expect([first.status, repeated.status]).toEqual([202, 202]);
    await settled();
    expect(kinds()).toEqual(["plan"]);
    expect(respond.mock.calls[0]![0].text).toContain("CONTEUDO_AUTORIZADO");
    expect(respond.mock.calls[0]![0].text).not.toContain("NAO_SELECIONADO");
    const draft = (await (await fetch(base + "/coordinations")).json() as CoordinationView[])[0]!;
    expect(draft).toMatchObject({ id, status: "draft", revision: 2, plan, runs: [] });
    expect(JSON.stringify(draft)).not.toContain("CONTEUDO_AUTORIZADO");

    const edited = { ...plan, subtasks: [{ ...plan.subtasks[0]!, objective: "Objetivo revisado" }, plan.subtasks[1]!] };
    expect((await post(`/coordinations/${id}/plan`, { expectedRevision: 1, plan: edited })).status).toBe(409);
    expect((await post(`/coordinations/${id}/plan`, { expectedRevision: 2, plan: edited })).status).toBe(200);
    expect((await post(`/coordinations/${id}/approve`, { revision: 2, confirmExternal: true })).status).toBe(409);
    expect((await post(`/coordinations/${id}/approve`, { revision: 3 })).status).toBe(400);
    expect((await post(`/coordinations/${id}/approve`, { revision: 3, confirmExternal: true }, {})).status).toBe(403);
    expect(kinds()).toEqual(["plan"]);

    const approvals = await Promise.all([1, 2].map(() => post(`/coordinations/${id}/approve`, { revision: 3, confirmExternal: true })));
    expect(approvals.map((item) => item.status)).toEqual([202, 202]);
    await settled();
    expect((await post(`/coordinations/${id}/approve`, { revision: 3, confirmExternal: true })).status).toBe(202);
    await settled();
    expect(kinds()).toEqual(["plan", "s1", "s2", "report"]);
    const [, one, two] = respond.mock.calls.map(([call]) => call);
    expect(one).toMatchObject({ ...alpha, task: expect.stringContaining("Objetivo revisado") });
    expect(two).toMatchObject({ ...beta, text: expect.stringContaining("Resposta de s1") });

    expect(current()).toMatchObject({ status: "finished", runs: [{ revision: 3, status: "done", results: [
      { subtaskId: "s1", status: "done", content: "Resposta de s1" }, { subtaskId: "s2", status: "done", content: "Resposta de s2" }
    ], report: { source: "model", author: alpha, summary: "Síntese final", gaps: [], error: null } }] });
    const finalReport = current().runs[0]!.report!;
    expect(finalReport.divergences.map((item) => item.topic)).toEqual(["Cache"]);
    expect(finalReport.criteria.map((item) => [item.criterion, item.status])).toEqual([["Critério s1", "met"], ["Critério s2", "met"]]);
    expect(db.getConversation(conversationId)?.title).toBe("Analise o projeto");
    expect((await post("/delete", {})).status).toBe(200);
    expect(db.getCoordination(id)).toBeNull();
    conversationId = addConversation();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("rejects ineligible participants, cycles and unknown dependencies", () => {
  const invalid = (subtasks: unknown[]) => () => parseCoordinationPlan({ coordinator: alpha, subtasks }, options);
  expect(invalid([{ ...subtask("s1"), participant: { provider: "codex", model: "x" } }])).toThrow(/indisponível/);
  expect(invalid([{ ...subtask("s1"), participant: { provider: "claude", model: "c" } }])).toThrow(/indisponível/);
  expect(invalid([subtask("s1", alpha, ["s2"]), subtask("s2", alpha, ["s1"])])).toThrow(/ciclo/);
  expect(invalid([subtask("s1", alpha, ["s9"])])).toThrow(/não existe/);
  expect(invalid([subtask("s1"), subtask("s1")])).toThrow(/repetido/);
  expect(invalid([{ ...subtask("s1"), criteria: [] }])).toThrow(/critérios/);
  expect(invalid([])).toThrow(/1 a 6/);
});

it("checks eligibility again at approval and keeps an editable plan when planning fails", async () => {
  respond.mockImplementationOnce(async ({ onText }) => onText("não é um plano"));
  await coordinations.create(conversationId, { id: randomUUID(), text: "Pedido", references: [], coordinator: alpha, draft: "model", confirmExternal: true }, true);
  await settled();
  expect(current()).toMatchObject({ status: "draft", revision: 1, notice: expect.stringContaining("plano básico"), plan: { subtasks: [{ id: "s1" }] } });
  vi.spyOn(groupAcp, "options").mockResolvedValueOnce(options.map((item) => ({ ...item, available: false })));
  await expect(approve(current())).rejects.toThrow(/indisponível/);
  expect(current().status).toBe("draft");
  expect(kinds()).toEqual(["plan"]);
});

it("streams progress, cancels one subtask, records failures and never starts their dependents", async () => {
  respond.mockImplementation(async ({ task, onText, signal }) => {
    const kind = kindOf(task);
    if (kind === "s1") { onText("parcial"); await delay(10_000, undefined, { signal }); }
    if (kind === "s2") throw new Error("detalhe privado do CLI");
    onText(kind === "report" ? "consolidação inválida" : `Resposta de ${kind}`);
  });
  const draft = await drafted({ coordinator: alpha, subtasks: [subtask("s1"), subtask("s2", beta), subtask("s3", beta), subtask("s4", alpha, ["s2"])] });
  expect(respond).not.toHaveBeenCalled();
  await approve(draft);
  await vi.waitFor(() => expect(current().runs[0]!.results[0]).toMatchObject({ status: "running", content: "parcial" }));
  expect(() => coordinations.assertIdle(conversationId)).toThrow(/em andamento/);
  await expect(coordinations.save(conversationId, draft.id, { expectedRevision: draft.revision, plan }, true)).rejects.toThrow(/Aguarde/);
  coordinations.cancel(conversationId, draft.id, "s1");
  await settled();
  const run = current().runs[0]!;
  expect(run.status).toBe("partial");
  expect(run.results.map((item) => item.status)).toEqual(["cancelled", "failed", "done", "blocked"]);
  expect(run.results[0]!.content).toBe("parcial");
  expect(run.report).toMatchObject({ source: "local", author: null, divergences: [], error: expect.stringContaining("consolidação válida") });
  expect(run.report!.gaps.map((item) => item.subtaskId)).toEqual(["s1", "s2", "s4"]);
  expect(run.report!.criteria.every((item) => item.status === "unverified")).toBe(true);
  expect(JSON.stringify(run)).not.toContain("detalhe privado");
  expect(kinds()).not.toContain("s4");
});

it("cancels the whole run without consolidating, then requires a new approved revision", async () => {
  respond.mockImplementation(async ({ signal }) => { await delay(10_000, undefined, { signal }); });
  const draft = await drafted(plan);
  await approve(draft);
  coordinations.cancel(conversationId, draft.id);
  await settled();
  expect(current()).toMatchObject({ status: "finished", runs: [{ status: "cancelled", results: [{ status: "cancelled" }, { status: "cancelled" }], report: { source: "local" } }] });
  expect(kinds()).not.toContain("report");
  const calls = respond.mock.calls.length;
  await approve(draft);
  expect(respond).toHaveBeenCalledTimes(calls);
  const next = await coordinations.save(conversationId, draft.id, { expectedRevision: draft.revision, plan }, true);
  expect(next).toMatchObject({ status: "draft", revision: draft.revision + 1, runs: [{ revision: draft.revision }] });
  expect(respond).toHaveBeenCalledTimes(calls);
});

it("refuses an approval when an authorized file changed until the context is refreshed", async () => {
  const draft = await drafted(plan, [{ kind: "file", projectId, directoryId, path: "note.txt" }]);
  await writeFile(join(root, "note.txt"), "CONTEUDO_ALTERADO_DEPOIS");
  await expect(approve(draft)).rejects.toThrow(/mudou depois da revisão/);
  expect(respond).not.toHaveBeenCalled();
  const refreshed = await coordinations.save(conversationId, draft.id, { expectedRevision: draft.revision, plan, refreshContext: true }, true);
  await approve(refreshed);
  await settled();
  expect(respond.mock.calls[0]![0].text).toContain("CONTEUDO_ALTERADO_DEPOIS");
});

it("keeps an Area coordination inside its Area", async () => {
  const areas = new ProjectAreas(service);
  const area = areas.create(projectId, directoryId, "area", "Área");
  conversationId = addConversation(area.id);
  const file = (await areas.files(projectId, area.id, "")).entries[0]!;
  await expect(drafted(plan, [{ kind: "file", projectId, directoryId, path: "note.txt" }])).rejects.toThrow(/fora da Área/);
  const draft = await drafted(plan, [{ ...file, projectId, directoryId, areaId: area.id }]);
  await approve(draft);
  await settled();
  expect(respond.mock.calls[0]![0].text).toContain("CONTEUDO_DA_AREA");
  expect(respond.mock.calls[0]![0].text).not.toMatch(/CONTEUDO_AUTORIZADO|NAO_SELECIONADO/);
});

it("records a run as interrupted when the host closes, and nothing rewrites it afterwards", async () => {
  respond.mockImplementation(async ({ onText, signal }) => { onText("metade"); await delay(10_000, undefined, { signal }); });
  const draft = await drafted(plan);
  await approve(draft);
  await vi.waitFor(() => expect(current().runs[0]!.results[0]).toMatchObject({ status: "running", content: "metade" }));
  await coordinations.closeAll();
  expect(respond.mock.calls[0]![0].signal.aborted).toBe(true);
  expect(coordinations.hasActive()).toBe(false);
  expect(current()).toMatchObject({ status: "finished", runs: [{ status: "interrupted",
    results: [{ status: "interrupted", content: "metade" }, { status: "interrupted" }] }] });
  expect(kinds()).toEqual(["s1"]);
  await expect(drafted(plan)).rejects.toThrow(/encerrando/);
});

it("recovers an interrupted run after a restart without sending anything again", async () => {
  const draft = await drafted(plan);
  const at = new Date().toISOString();
  const { runs: _runs, ...stored } = draft;
  // The state a host leaves behind when it stops between the two subtasks.
  expect(db.startCoordinationRun({ ...stored, status: "running" }, { id: "run", coordinationId: draft.id, revision: draft.revision, plan, references: [], status: "running",
    report: null, startedAt: at, finishedAt: null, results: [
      { subtaskId: "s1", status: "done", content: "Resposta preservada", error: null, startedAt: at, finishedAt: at },
      { subtaskId: "s2", status: "running", content: "metade", error: null, startedAt: at, finishedAt: null }
    ] })).toBe(true);
  db.close();
  db = new SqliteControlRoomStore(join(temp, "control-room.sqlite"));
  service = createLocalControlRoomService(db);
  coordinations = createCoordinationService(db, service, groupAcp);
  coordinations.recoverInterrupted();
  expect(current()).toMatchObject({ status: "finished", notice: expect.stringContaining("reiniciado"), runs: [{ status: "interrupted",
    results: [{ status: "done", content: "Resposta preservada" }, { status: "interrupted", content: "metade" }],
    report: { source: "local", gaps: [{ subtaskId: "s2", status: "interrupted" }] } }] });
  expect(respond).not.toHaveBeenCalled();
});
