import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createCoordinationService } from "../src/control-room/coordinations.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import type { AgentAdapter, AgentRunRequest } from "../src/core/contracts.js";
import { captureProblem, hasSecret, maxReviewPatchBytes, newReview, parseReviewReply, redactSecrets, sensitivePath, testEvidence } from "../src/core/coordination-review.js";
import type { CoordinationService } from "../src/core/coordination-service.js";
import type { CoordinationParticipant, CoordinationSubtask, CoordinationView } from "../src/core/coordination.js";
import type { GroupAcp } from "../src/core/group-chat.js";
import { unifiedDiff } from "../src/core/line-diff.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { registryOf } from "./helpers.js";

const alpha: CoordinationParticipant = { provider: "claude", model: "a" };
const beta: CoordinationParticipant = { provider: "claude", model: "b" };
const fakeSecret = "ghp_" + "a".repeat(30);
const opinion = { verdict: "changes_requested", summary: "Falta validar a entrada", findings: [
  { severity: "minor", path: "fora/do/diff.ts", line: 3, message: "Caminho desconhecido" }, { severity: "major", path: "a/one.txt", line: 2, message: "Valide o valor" }
], divergences: [{ topic: "Escopo", expected: "Validar", found: "Só grava" }], tests: { status: "sufficient", note: "relato" } };

type Input = Parameters<GroupAcp["respond"]>[0];
const respond = vi.fn<GroupAcp["respond"]>();
const groupAcp: GroupAcp = { respond, options: async () => [{ id: "claude", label: "Claude", available: true, models: [{ id: "a", name: "Alpha" }, { id: "b", name: "Beta" }] }] };
const isReview = (input: Input) => input.task.includes("revisor de código");
const sentReviews = () => respond.mock.calls.map(([input]) => input).filter(isReview);
/** The diff inside one review turn. */
const sentPatch = (input: Input) => (JSON.parse(input.text.slice(input.text.indexOf("\n") + 1)) as { diff: string }).diff;

let temp: string;
let area: string;
let areaId: string;
let projectId: string;
let conversationId: string;
let db: SqliteControlRoomStore;
let service: ReturnType<typeof createLocalControlRoomService>;
let executor: ControlRoomTaskExecutor;
let coordinations: CoordinationService;
let agents: Record<string, (request: AgentRunRequest) => Promise<void>>;
let answer: string;
let review: (input: Input) => Promise<void>;

const current = () => coordinations.list(conversationId)[0]!;
const results = () => current().runs[0]!.results;
const settled = () => vi.waitFor(() => expect(coordinations.hasActive()).toBe(false), { timeout: 5_000 });
const subtask = (id: string, paths: string[], extra: Partial<CoordinationSubtask> = {}): CoordinationSubtask => ({ id, title: `Título ${id}`, objective: `Objetivo ${id}`,
  scope: "Editar", criteria: ["Pronto"], dependsOn: [], participant: alpha, write: { areaId, paths, editPolicy: "scope" }, reviewer: beta, ...extra });
async function edit(request: AgentRunRequest, path: string, content: string, confirmed = true): Promise<void> {
  const target = join(request.cwd, path);
  const toolCallId = randomUUID();
  const refused = request.guardWrite!({ toolCallId, path: target }, "check") ?? request.guardWrite!({ toolCallId, path: target }, "approve");
  if (refused) throw new Error(refused);
  await writeFile(target, content);
  if (confirmed) request.onUpdate?.({ sessionId: "s", kind: "tool_call_update", payload: { toolCallId, status: "completed" } });
}
async function drafted(subtasks: CoordinationSubtask[]): Promise<CoordinationView> {
  const created = await coordinations.create(conversationId, { id: randomUUID(), text: "PEDIDO_ORIGINAL", references: [], coordinator: alpha, draft: "manual" }, true);
  return coordinations.save(conversationId, created.id, { expectedRevision: 1, plan: { coordinator: alpha, subtasks } }, true);
}
const approve = (item: CoordinationView, extra: object = { confirmWrites: true, confirmReviews: true }) =>
  coordinations.approve(conversationId, item.id, { revision: item.revision, confirmExternal: true, ...extra }, true);
const decide = (extra: object = {}) => coordinations.decide(conversationId, current().id, { runId: current().runs[0]!.id, subtaskId: "s1",
  diffHash: results()[0]!.review!.diffHash, decision: "accepted", ...extra }, true);

beforeEach(async () => {
  temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-coordination-review-"));
  const root = join(temp, "project");
  area = join(root, "area");
  await mkdir(join(area, "a"), { recursive: true });
  await writeFile(join(area, "a", "one.txt"), "base\npreexistente\n");
  db = new SqliteControlRoomStore(join(temp, "control-room.sqlite"));
  service = createLocalControlRoomService(db);
  const project = service.registerProject({ name: "Projeto", path: root });
  projectId = project.id;
  areaId = new ProjectAreas(service).create(projectId, project.directories[0]!.id, "area", "Área").id;
  agents = {};
  answer = "Feito.";
  const adapter: AgentAdapter = {
    provider: "claude", supportedTasks: new Set(["implementation", "unknown"]),
    health: async () => ({ provider: "claude", available: true, authenticated: true, detail: "fake" }),
    run: async (request) => {
      try { await agents[/Título (\w+)/.exec(request.prompt)![1]!]?.(request); return { provider: "claude", status: "success", response: answer, durationMs: 1 }; }
      catch (error) { return { provider: "claude", status: "error", response: "", durationMs: 1, error: (error as Error).message }; }
    }
  };
  const registry = registryOf([adapter]);
  executor = new ControlRoomTaskExecutor(service, new Orchestrator(registry), registry);
  coordinations = createCoordinationService(db, service, groupAcp, executor);
  conversationId = randomUUID();
  const at = new Date().toISOString();
  db.createConversation({ id: conversationId, title: "Nova conversa", space: "code", projectId, createdAt: at, updatedAt: at });
  review = async ({ onText }) => onText(JSON.stringify(opinion));
  respond.mockReset();
  respond.mockImplementation(async (input) => isReview(input) ? review(input) : input.onText(JSON.stringify({ summary: "Síntese", criteria: [],
    divergences: [{ topic: "Validação", positions: [{ subtaskId: "s1", position: "pronto" }, { subtaskId: "s1", position: "falta validar", review: true }] }] })));
});
afterEach(async () => {
  for (const item of coordinations.list(conversationId)) coordinations.cancel(conversationId, item.id);
  await settled();
  await vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false));
  db.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it("needs a different reviewer, a write and a consent bound to the revision", async () => {
  await expect(drafted([subtask("s1", ["a"], { reviewer: alpha })])).rejects.toThrow(/diferente do executor/);
  const { write: _write, ...textOnly } = subtask("s1", ["a"]);
  await expect(coordinations.save(conversationId, current().id, { expectedRevision: 1, plan: { coordinator: alpha, subtasks: [textOnly] } }, true)).rejects.toThrow(/têm revisor/);
  const draft = await coordinations.save(conversationId, current().id, { expectedRevision: 1, plan: { coordinator: alpha, subtasks: [subtask("s1", ["a"])] } }, true);
  await expect(approve(draft, { confirmWrites: true })).rejects.toThrow(/envia o diff/);
  await expect(approve({ ...draft, revision: 1 })).rejects.toThrow(/revisão atual/);
  expect(respond).not.toHaveBeenCalled();
  expect(service.listTasks()).toEqual([]);
});

it("sends each reviewer only its subtask's diff, also when subtasks share a file", async () => {
  answer = "Feito.\nTestes: não consegui executar o vitest.\nDETALHE_DO_EXECUTOR";
  const append = (text: string) => async (request: AgentRunRequest) => edit(request, "a/one.txt", await readFile(join(area, "a", "one.txt"), "utf8") + text);
  agents.s1 = append("linha s1\n");
  agents.s2 = append("linha s2\n");
  await approve(await drafted([subtask("s1", ["a"]), subtask("s2", ["a/one.txt"])]));
  await settled();
  expect(results().map((item) => [item.status, item.review!.status]), JSON.stringify(results())).toEqual([["done", "done"], ["done", "done"]]);
  const sent = sentReviews();
  expect(sent).toHaveLength(2);
  for (const input of sent) {
    expect(input).toMatchObject(beta);
    expect(input.text).toContain("vitest");
    expect(input.text).not.toMatch(/PEDIDO_ORIGINAL|DETALHE_DO_EXECUTOR/);
  }
  const added = (patch: string) => patch.split("\n").filter((line) => /^[+-](?![+-])/.test(line));
  expect(sent.map((input) => added(sentPatch(input))).sort()).toEqual([["+linha s1"], ["+linha s2"]]);
  const [first, second] = results().map((item) => item.review!);
  // The second subtask changed the file the first review was about.
  expect([first!.state, second!.state]).toEqual(["stale", "current"]);
  expect(first!.files[0]!.after).toBe(second!.files[0]!.before);
  expect(first!.opinion).toMatchObject({ verdict: "changes_requested", tests: { status: "sufficient" }, findings: [
    { severity: "major", path: "a/one.txt", line: 2 }, { severity: "minor", path: null, line: null }] });
  expect(first!.tests).toMatchObject({ source: "reported", text: "Testes: não consegui executar o vitest." });
  expect(current().runs[0]!.report!.divergences).toEqual([{ topic: "Validação",
    positions: [{ subtaskId: "s1", position: "pronto" }, { subtaskId: "s1", position: "falta validar", review: true }] }]);
  expect(() => decide()).toThrow(/obsoleto/);
});

it("keeps secrets out of the diff and sends nothing when no file is left", async () => {
  agents.s1 = async (request) => {
    await edit(request, "a/one.txt", "novo\n");
    await edit(request, "a/config.txt", `valor ${fakeSecret}\n`);
    await edit(request, "a/secrets.json", "{}\n");
  };
  agents.s2 = (request) => edit(request, "b.txt", `valor ${fakeSecret}\n`);
  await approve(await drafted([subtask("s1", ["a"]), subtask("s2", ["b.txt"])]));
  await settled();
  const [first, second] = results().map((item) => item.review!);
  expect(first!.files.map((file) => file.path)).toEqual(["a/one.txt"]);
  expect(first!.excluded.map((item) => item.path)).toEqual(["a/config.txt", "a/secrets.json"]);
  expect(second).toMatchObject({ status: "blocked", patch: "", diffHash: null, excluded: [{ path: "b.txt" }] });
  expect(sentReviews()).toHaveLength(1);
  expect(JSON.stringify([respond.mock.calls, current()])).not.toContain(fakeSecret);
  expect(sentReviews()[0]!.text).not.toMatch(/config\.txt|secrets\.json/);
  expect(current().runs[0]!.status).toBe("partial");
});

it("blocks a diff whose authorship is ambiguous and a write that did not finish", async () => {
  agents.s1 = (request) => edit(request, "a/one.txt", "sem confirmação\n", false);
  agents.s2 = async (request) => { await edit(request, "b.txt", "parcial\n"); throw new Error("falha do agente"); };
  await approve(await drafted([subtask("s1", ["a"]), subtask("s2", ["b.txt"])]));
  await settled();
  expect(results().map((item) => [item.status, item.review!.status])).toEqual([["done", "blocked"], ["failed", "blocked"]]);
  expect(results()[0]!.review!.error).toMatch(/autoria/);
  expect(results()[1]!.write!.files).toEqual([{ path: "b.txt", kind: "created" }]);
  expect(sentReviews()).toEqual([]);
});

it("records a decision for the current diff, over HTTP and after a restart, and marks it stale after a change", async () => {
  agents.s1 = (request) => edit(request, "a/one.txt", "revisado\n");
  await approve(await drafted([subtask("s1", ["a"])]));
  await settled();
  expect(() => decide({ diffHash: "outro" })).toThrow(/obsoleto/);
  expect(() => decide({ decision: "publicar" })).toThrow(/decisão válida/);
  const server = createControlRoomServer(service, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, coordinations);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room`;
    const body = JSON.stringify({ runId: current().runs[0]!.id, subtaskId: "s1", diffHash: results()[0]!.review!.diffHash, decision: "accepted", note: "conferido" });
    const post = (headers: Record<string, string>) => fetch(`${base}/conversations/${conversationId}/coordinations/${current().id}/decision`,
      { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
    expect((await post({})).status).toBe(403);
    expect((await post({ origin: "http://127.0.0.1:5173", "sec-fetch-mode": "cors", "sec-fetch-site": "same-site" })).status).toBe(200);
    const listed = await (await fetch(`${base}/projects/${projectId}/areas/${areaId}/reviews`)).json() as unknown[];
    expect(listed).toMatchObject([{ conversationId, subtaskId: "s1", executor: alpha, review: { reviewer: beta, state: "current", decisions: [{ decision: "accepted", note: "conferido" }] } }]);
    expect(JSON.stringify(listed)).not.toContain("+revisado");
    expect((await fetch(`${base}/projects/outro/areas/${areaId}/reviews`)).status).toBe(404);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  // Repeating the same decision adds nothing.
  decide({ note: "conferido" });
  coordinations = createCoordinationService(db, service, groupAcp, executor);
  coordinations.recoverInterrupted();
  expect(results()[0]!.review).toMatchObject({ state: "current", decisions: [{ decision: "accepted" }] });
  expect(results()[0]!.review!.decisions).toHaveLength(1);
  const indexed = () => coordinations.index({ state: "history", projectId, areaId }).items[0]!.run!.steps[0]!.review;
  expect(indexed()).toMatchObject({ state: "current", verdict: "changes_requested", decision: { decision: "accepted" } });
  await writeFile(join(area, "a", "one.txt"), "mudou depois\n");
  expect(indexed()).toMatchObject({ state: "stale", decision: { decision: "accepted" } });
  expect(results()[0]!.review!.state).toBe("stale");
  expect(coordinations.areaReviews(projectId, areaId)[0]!.review.state).toBe("stale");
  expect(() => decide({ decision: "rejected" })).toThrow(/obsoleto/);
  expect(sentReviews()).toHaveLength(1);
});

it("cancels only the review and rejects a malformed opinion, keeping the write", async () => {
  agents.s1 = (request) => edit(request, "a/one.txt", "um\n");
  agents.s2 = (request) => edit(request, "b.txt", "dois\n");
  review = async ({ text, signal, onText }) => {
    if (text.includes("Título s1")) await delay(10_000, undefined, { signal });
    onText(JSON.stringify({ ...opinion, findings: [{ severity: "critica", path: null, message: "x" }] }));
  };
  const draft = await drafted([subtask("s1", ["a"]), subtask("s2", ["b.txt"])]);
  await approve(draft);
  await vi.waitFor(() => expect(sentReviews()).toHaveLength(2), { timeout: 5_000 });
  expect(() => decide()).toThrow(/Aguarde/);
  coordinations.cancel(conversationId, draft.id, "s1");
  await settled();
  expect(results().map((item) => [item.status, item.review!.status])).toEqual([["done", "cancelled"], ["done", "failed"]]);
  expect(current().runs[0]!).toMatchObject({ status: "partial", report: { source: "model" } });
  expect(() => decide()).toThrow(/parecer concluído/);
});

it("marks a review interrupted by a restart without sending it again", async () => {
  const { runs: _runs, ...stored } = await drafted([subtask("s1", ["a"])]);
  const at = new Date().toISOString();
  db.startCoordinationRun({ ...stored, status: "running" }, { id: "run", coordinationId: stored.id, revision: stored.revision, plan: stored.plan, references: [], status: "running",
    report: null, startedAt: at, finishedAt: null, results: [{ subtaskId: "s1", status: "done", content: "Feito", error: null, startedAt: at, finishedAt: at,
      write: { areaId, taskId: null, executionId: null, steps: [], files: [], conflicts: [] }, review: { ...newReview(beta), status: "running" } }] });
  coordinations.recoverInterrupted();
  expect(results()[0]).toMatchObject({ status: "done", review: { status: "interrupted", error: expect.stringContaining("reiniciado") } });
  expect(respond).not.toHaveBeenCalled();
});

it("builds exact diffs", () => {
  expect(unifiedDiff("a", "x\n", "x\n")).toBe("");
  expect(unifiedDiff("a", null, "um\ndois\n")).toBe("diff --git a/a b/a\nnew file\n--- /dev/null\n+++ b/a\n@@ -0,0 +1,2 @@\n+um\n+dois\n");
  expect(unifiedDiff("a", "um", null)).toBe("diff --git a/a b/a\ndeleted file\n--- a/a\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-um\n\\ No newline at end of file\n");
  const lines = Array.from({ length: 20 }, (_, index) => `l${index + 1}`);
  const changed = lines.map((line, index) => index === 1 ? "novo" : index === 15 ? "outro" : line);
  const patch = unifiedDiff("a", lines.join("\n") + "\n", changed.join("\n") + "\n");
  expect(patch.match(/^@@.*@@$/gm)).toEqual(["@@ -1,5 +1,5 @@", "@@ -13,7 +13,7 @@"]);
  expect(patch).toContain("-l2\n+novo\n");
});

it("recognizes secrets, limits the diff and never upgrades missing test evidence", () => {
  for (const text of [fakeSecret, "-----BEGIN PRIVATE KEY-----\nabc", `api_key: "${"x".repeat(12)}"`, `DB_PASSWORD=${"x".repeat(12)}`, "https://user:senha123@host/x"]) {
    expect(hasSecret(text), text.slice(0, 12)).toBe(true);
    expect(hasSecret(redactSecrets(text))).toBe(false);
  }
  for (const text of ["const token = readToken();", "password: string;", "https://example.com/a:b", "MAX_TOKENS = 10"]) expect(hasSecret(text), text).toBe(false);
  expect(["prod.env", "app/secrets.json", "infra/main.tfvars"].every(sensitivePath)).toBe(true);
  expect(["src/environment.ts", "src/secret-manager.ts"].some(sensitivePath)).toBe(false);
  expect(captureProblem({ files: [{ path: "a", kind: "created", before: null, after: "h" }], excluded: [], blocked: null, patch: "x".repeat(maxReviewPatchBytes + 1) })).toMatch(/64 KB/);
  expect(testEvidence("Nada a relatar.")).toEqual({ source: "none", text: "" });
  const parsed = parseReviewReply(JSON.stringify({ ...opinion, verdict: "approved", findings: [{ severity: "blocker", path: null, message: "Falha" }] }),
    { files: [], tests: { source: "none", text: "" } });
  expect(parsed).toMatchObject({ verdict: "changes_requested", tests: { status: "unverified" } });
});
