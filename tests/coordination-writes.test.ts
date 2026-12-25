import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ClaudeAcpClient } from "../src/adapters/claude-acp.js";
import { createCoordinationService } from "../src/control-room/coordinations.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import type { AgentAdapter, AgentRunRequest } from "../src/core/contracts.js";
import type { CoordinationService } from "../src/core/coordination-service.js";
import type { CoordinationSubtask, CoordinationView } from "../src/core/coordination.js";
import type { GroupAcp } from "../src/core/group-chat.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { scopesOverlap } from "../src/core/write-scope.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { registryOf } from "./helpers.js";

const alpha = { provider: "claude", model: "a" } as const;
const respond = vi.fn<GroupAcp["respond"]>();
const groupAcp: GroupAcp = { respond, options: async () => [{ id: "claude", label: "Claude", available: true, models: [{ id: "a", name: "Alpha" }] }] };

let temp: string;
let area: string;
let areaId: string;
let projectId: string;
let directoryId: string;
let conversationId: string;
let db: SqliteControlRoomStore;
let service: ReturnType<typeof createLocalControlRoomService>;
let executor: ControlRoomTaskExecutor;
let coordinations: CoordinationService;
/** What the fake agent does in each task, by the id in its title. */
let agents: Record<string, (request: AgentRunRequest) => Promise<void>>;
let started: string[];
let releases: Array<() => void>;

const current = () => coordinations.list(conversationId)[0]!;
const results = () => current().runs[0]!.results;
const settled = () => vi.waitFor(() => expect(coordinations.hasActive()).toBe(false), { timeout: 5_000 });
const subtask = (id: string, paths: string[], dependsOn: string[] = []): CoordinationSubtask => ({ id, title: `Título ${id}`, objective: `Objetivo ${id}`,
  scope: "Editar", criteria: ["Pronto"], dependsOn, participant: alpha, write: { areaId, paths, editPolicy: "scope" } });
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  releases.push(open);
  return { open, opened };
}
/** Behaves like the ACP client: asks the guard, writes only when allowed and reports the end of the tool. */
async function edit(request: AgentRunRequest, path: string, content: string): Promise<void> {
  const target = join(request.cwd, path);
  const toolCallId = randomUUID();
  const refused = request.guardWrite!({ toolCallId, path: target }, "check") ?? request.guardWrite!({ toolCallId, path: target }, "approve");
  if (refused) throw new Error(refused);
  await writeFile(target, content);
  request.onUpdate?.({ sessionId: "s", kind: "tool_call_update", payload: { toolCallId, status: "completed" } });
}
async function drafted(subtasks: CoordinationSubtask[]): Promise<CoordinationView> {
  const created = await coordinations.create(conversationId, { id: randomUUID(), text: "PEDIDO_ORIGINAL", references: [], coordinator: alpha, draft: "manual" }, true);
  return coordinations.save(conversationId, created.id, { expectedRevision: 1, plan: { coordinator: alpha, subtasks } }, true);
}
const approve = (item: CoordinationView, extra: object = { confirmWrites: true }) =>
  coordinations.approve(conversationId, item.id, { revision: item.revision, confirmExternal: true, ...extra }, true);

beforeEach(async () => {
  temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-coordination-write-"));
  const root = join(temp, "project");
  area = join(root, "area");
  await mkdir(join(area, "a"), { recursive: true });
  await mkdir(join(area, "b"));
  await writeFile(join(area, "a", "one.txt"), "original");
  await writeFile(join(area, "b", "two.txt"), "original");
  db = new SqliteControlRoomStore(join(temp, "control-room.sqlite"));
  service = createLocalControlRoomService(db);
  const project = service.registerProject({ name: "Projeto", path: root });
  projectId = project.id;
  directoryId = project.directories[0]!.id;
  areaId = new ProjectAreas(service).create(projectId, directoryId, "area", "Área").id;
  agents = {}; started = []; releases = [];
  const adapter: AgentAdapter = {
    provider: "claude", supportedTasks: new Set(["implementation", "unknown"]),
    health: async () => ({ provider: "claude", available: true, authenticated: true, detail: "fake" }),
    run: async (request) => {
      const id = /Título (\w+)/.exec(request.prompt)![1]!;
      started.push(id);
      try { await agents[id]?.(request); return { provider: "claude", status: "success", response: `Feito ${id}`, durationMs: 1 }; }
      catch (error) { return { provider: "claude", status: "error", response: "", durationMs: 1, error: (error as Error).message }; }
    }
  };
  const registry = registryOf([adapter]);
  executor = new ControlRoomTaskExecutor(service, new Orchestrator(registry), registry);
  coordinations = createCoordinationService(db, service, groupAcp, executor);
  conversationId = randomUUID();
  const at = new Date().toISOString();
  db.createConversation({ id: conversationId, title: "Nova conversa", space: "code", projectId, createdAt: at, updatedAt: at });
  respond.mockReset();
  respond.mockImplementation(async ({ onText }) => onText("texto"));
});
afterEach(async () => {
  for (const release of releases) release();
  await settled();
  await vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false));
  db.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it("binds the approval to the reviewed files and policy, and needs its own confirmation", async () => {
  await expect(drafted([subtask("s1", ["../fora"])])).rejects.toThrow(/relativos/);
  expect(current().revision).toBe(1);
  const save = (paths: string[], refreshContext = false) => coordinations.save(conversationId, current().id, { expectedRevision: current().revision, refreshContext,
    plan: { coordinator: alpha, subtasks: [subtask("s1", paths)] } }, true);
  await expect(save([".env"])).rejects.toThrow(/s1/);
  const draft = await save(["a", "a/one.txt"]);
  expect(draft.grants).toMatchObject([{ subtaskId: "s1", folder: "area", paths: ["a"], editPolicy: "scope", policy: null, fileCount: 1 }]);
  await expect(approve(draft, {})).rejects.toThrow(/edita arquivos/);
  await writeFile(join(area, "a", "one.txt"), "mudou depois da revisão");
  await expect(approve(draft)).rejects.toThrow(/mudaram depois da revisão/);
  const refreshed = await save(["a"], true);
  db.saveAutonomy(null, { profile: "supervised", rules: {}, paths: [] });
  await expect(approve(refreshed)).rejects.toThrow(/mudaram depois da revisão/);
  expect(started).toEqual([]);
  expect(service.listTasks()).toEqual([]);
  expect(current().status).toBe("draft");
});

it("runs independent scopes together, serializes overlapping ones and records each subtask's files", async () => {
  const wait = gate();
  agents.s1 = async (request) => { await wait.opened; await edit(request, "a/one.txt", "s1"); };
  agents.s2 = async (request) => { await wait.opened; await edit(request, "b/new.txt", "s2"); };
  agents.s3 = async (request) => { expect(await readFile(join(area, "a", "one.txt"), "utf8")).toBe("s1"); await edit(request, "a/one.txt", "s3!"); };
  await approve(await drafted([subtask("s1", ["a"]), subtask("s2", ["b"]), subtask("s3", ["a/one.txt"])]));
  await vi.waitFor(() => expect([...started].sort()).toEqual(["s1", "s2"]));
  expect(results()[2]!.status).toBe("pending");
  wait.open();
  await settled();
  expect(started[2]).toBe("s3");
  expect(results().map((item) => item.status), JSON.stringify(results())).toEqual(["done", "done", "done"]);
  expect(results().map((item) => item.write!.files)).toEqual([[{ path: "a/one.txt", kind: "modified" }], [{ path: "b/new.txt", kind: "created" }], [{ path: "a/one.txt", kind: "modified" }]]);
  const task = service.getTask(results()[0]!.write!.taskId!)!;
  expect(task).toMatchObject({ areaId, usesWorktree: false, status: "completed" });
  expect(task.prompt).not.toContain("PEDIDO_ORIGINAL");
  await expect(executor.continueTask(task.id, "Continue")).rejects.toThrow(/coordenação aprovada/);
  expect(db.hasActiveDispatchForDirectories([directoryId])).toBe(false);
});

it("stops on outside changes without overwriting them and blocks the dependents", async () => {
  let aborted = false;
  agents.s1 = async (request) => {
    await writeFile(join(area, "a", "one.txt"), "trabalho de outra pessoa");
    try { await edit(request, "a/one.txt", "agente"); } finally { aborted = request.signal!.aborted; }
  };
  agents.s3 = async () => { await writeFile(join(area, "b", "two.txt"), "mudança sem autorização"); };
  await approve(await drafted([subtask("s1", ["a"]), subtask("s2", ["a"], ["s1"]), subtask("s3", ["b"])]));
  await settled();
  expect(results().map((item) => item.status)).toEqual(["conflict", "blocked", "conflict"]);
  expect(aborted).toBe(true);
  expect(await readFile(join(area, "a", "one.txt"), "utf8")).toBe("trabalho de outra pessoa");
  expect(results()[0]!.write).toMatchObject({ files: [], conflicts: [{ path: "a/one.txt" }] });
  expect(results()[2]!.write).toMatchObject({ files: [], conflicts: [{ path: "b/two.txt" }] });
  expect(started).not.toContain("s2");
});

it("refuses writes outside the approved paths and keeps the reason", async () => {
  agents.s1 = (request) => edit(request, "b/two.txt", "fora");
  await approve(await drafted([subtask("s1", ["a"])]));
  await settled();
  expect(results()[0]).toMatchObject({ status: "failed", error: expect.stringContaining("fora do escopo aprovado"), write: { files: [], conflicts: [] } });
  expect(await readFile(join(area, "b", "two.txt"), "utf8")).toBe("original");
});

it("does not start while another writer holds the folder", async () => {
  const wait = gate();
  agents.outro = () => wait.opened;
  const other = service.createTask({ projectId, title: "Título outro", prompt: "Editar", kind: "implementation" });
  await executor.start(other.id, "claude");
  await approve(await drafted([subtask("s1", ["a"])]));
  await settled();
  expect(results()[0]).toMatchObject({ status: "conflict", error: expect.stringContaining("ocupa a pasta") });
  expect(started).not.toContain("s1");
  expect(service.getTask(results()[0]!.write!.taskId!)?.status).toBe("cancelled");
});

it("keeps the folder reserved after a cancellation until the agent process ends", async () => {
  const wait = gate();
  agents.s1 = async (request) => { await edit(request, "a/one.txt", "parcial"); await wait.opened; };
  const draft = await drafted([subtask("s1", ["a"])]);
  await approve(draft);
  await vi.waitFor(() => expect(results()[0]!.write?.files).toHaveLength(1));
  coordinations.cancel(conversationId, draft.id);
  await vi.waitFor(() => expect(service.getTask(results()[0]!.write!.taskId!)?.status).toBe("cancelled"));
  expect(db.hasActiveDispatchForDirectories([directoryId])).toBe(true);
  expect(coordinations.hasActive()).toBe(true);
  wait.open();
  await settled();
  expect(db.hasActiveDispatchForDirectories([directoryId])).toBe(false);
  expect(results()[0]).toMatchObject({ status: "cancelled", write: { files: [{ path: "a/one.txt", kind: "modified" }] } });
});

it("recovers a restart without resuming writes and keeps what was recorded", async () => {
  const draft = await drafted([subtask("s1", ["a"])]);
  const at = new Date().toISOString();
  const { runs: _runs, ...stored } = draft;
  const queued = service.createTask({ projectId, areaId, title: "Título s1", prompt: "Editar", coordinationRunId: "run" });
  db.startCoordinationRun({ ...stored, status: "running" }, { id: "run", coordinationId: draft.id, revision: draft.revision, plan: draft.plan, references: [], status: "running",
    report: null, startedAt: at, finishedAt: null, results: [{ subtaskId: "s1", status: "running", content: "", error: null, startedAt: at, finishedAt: null,
      write: { areaId, taskId: queued.id, executionId: null, steps: [], files: [{ path: "a/one.txt", kind: "modified" }], conflicts: [] } }] });
  coordinations = createCoordinationService(db, service, groupAcp, executor);
  coordinations.recoverInterrupted();
  expect(results()[0]).toMatchObject({ status: "interrupted", error: expect.stringContaining("Central Git"), write: { files: [{ path: "a/one.txt" }] } });
  expect(service.getTask(queued.id)?.status).toBe("cancelled");
  expect(started).toEqual([]);
});

it("compares scopes by path and by physical identity", () => {
  const scope = (path: string, ...ids: string[]) => ({ targets: [{ path, ids }] });
  expect(scopesOverlap(scope("c:/p/a", "1:2", "1:1"), scope("c:/p/a/b", "1:3", "1:2", "1:1"))).toBe(true);
  expect(scopesOverlap(scope("c:/p/a", "1:2", "1:1"), scope("c:/p/ab", "1:4", "1:1"))).toBe(false);
  // Two names of the same folder, and a file reached through the other name.
  expect(scopesOverlap(scope("c:/p/a", "1:2", "1:1"), scope("x:/alias", "1:2"))).toBe(true);
  expect(scopesOverlap(scope("c:/p/a", "1:2", "1:1"), scope("x:/alias/new.txt", "1:2/new.txt", "1:2"))).toBe(true);
});

it("asks the host guard before the ACP client grants a write", async () => {
  const cwd = join(area, "a");
  const write = (name: string) => { const path = join(cwd, name); return { tool: { name: "Write", kind: "edit", rawInput: { file_path: path, content: "x" }, locations: [{ path }] } }; };
  const client = new ClaudeAcpClient({ entryPath: fileURLToPath(new URL("./fixtures/fake-claude-acp-agent.mjs", import.meta.url)),
    resolveRuntime: async () => ({ path: process.execPath, version: "test", source: "user" }) });
  const guardWrite = vi.fn((item: { path: string }, _stage: "check" | "approve") => item.path.endsWith("no.txt") ? "recusado" : null);
  const run = await client.run({ cwd, editPolicy: "scope", assertAreaScope() {}, guardWrite,
    prompt: "POLICY_REQUESTS\n" + JSON.stringify({ requests: [write("yes.txt"), write("no.txt")] }) });
  expect(run.status, run.error).toBe("success");
  expect(JSON.parse(run.response)).toEqual([{ outcome: "selected", optionId: "once" }, { outcome: "cancelled" }]);
  expect(guardWrite.mock.calls.map(([, stage]) => stage)).toEqual(["check", "approve", "check"]);
}, 15_000);
