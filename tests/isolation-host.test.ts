import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createCoordinationService } from "../src/control-room/coordinations.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import type { AgentAdapter, AgentRunRequest } from "../src/core/contracts.js";
import type { CoordinationService } from "../src/core/coordination-service.js";
import type { CoordinationParticipant, CoordinationPlan, CoordinationSubtask } from "../src/core/coordination.js";
import type { GroupAcp } from "../src/core/group-chat.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { registryOf } from "./helpers.js";

const alpha: CoordinationParticipant = { provider: "claude", model: "a" };
const beta: CoordinationParticipant = { provider: "claude", model: "b" };
const codex: CoordinationParticipant = { provider: "codex", model: "c" };
/** A transport that wrongly announces Codex: the role check of the host must still refuse it. */
const respond = vi.fn<GroupAcp["respond"]>();
const groupAcp: GroupAcp = { respond, options: async () => [
  { id: "claude", label: "Claude", available: true, models: [{ id: "a", name: "A" }, { id: "b", name: "B" }] },
  { id: "codex", label: "Codex", available: true, models: [{ id: "c", name: "C" }] }] };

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
let agent: (request: AgentRunRequest) => Promise<void>;
const run = vi.fn<AgentAdapter["run"]>();

const results = () => coordinations.list(conversationId)[0]!.runs[0]!.results;
const settled = () => vi.waitFor(() => expect(coordinations.hasActive()).toBe(false), { timeout: 5_000 });
const subtask = (id: string, extra: Partial<CoordinationSubtask> = {}): CoordinationSubtask => ({ id, title: `Título ${id}`, objective: "Objetivo", scope: "Escopo",
  criteria: ["Pronto"], dependsOn: [], participant: alpha, ...extra });
const write = (): Pick<CoordinationSubtask, "write"> => ({ write: { areaId, paths: ["."], editPolicy: "scope" } });

beforeEach(async () => {
  temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-isolamento-host-"));
  area = join(temp, "project", "area");
  await mkdir(area, { recursive: true });
  await writeFile(join(area, "one.txt"), "original");
  await writeFile(join(temp, "fora.txt"), "sintético");
  db = new SqliteControlRoomStore(join(temp, "control-room.sqlite"));
  service = createLocalControlRoomService(db);
  const project = service.registerProject({ name: "Projeto", path: join(temp, "project") });
  projectId = project.id;
  directoryId = project.directories[0]!.id;
  areaId = new ProjectAreas(service).create(projectId, directoryId, "area", "Área").id;
  agent = async () => {};
  run.mockReset();
  run.mockImplementation(async (request) => { await agent(request); return { provider: "claude", status: "success", response: "Feito", durationMs: 1 }; });
  const adapter = (provider: string): AgentAdapter => ({ provider, supportedTasks: new Set(["implementation", "unknown"]), run,
    health: async () => ({ provider, available: true, authenticated: true, detail: "falso" }) });
  const registry = registryOf([adapter("claude"), adapter("codex")]);
  executor = new ControlRoomTaskExecutor(service, new Orchestrator(registry), registry);
  coordinations = createCoordinationService(db, service, groupAcp, executor);
  conversationId = randomUUID();
  const at = new Date().toISOString();
  db.createConversation({ id: conversationId, title: "Nova conversa", space: "code", projectId, createdAt: at, updatedAt: at });
  respond.mockReset();
  respond.mockImplementation(async ({ onText }) => onText("texto"));
});
afterEach(async () => {
  for (const item of coordinations.list(conversationId)) coordinations.cancel(conversationId, item.id);
  await settled();
  await vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false));
  db.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function runInArea() {
  const task = service.createTask({ projectId, areaId, title: "Área", prompt: "Editar", kind: "implementation" });
  await executor.start(task.id, "claude");
  await vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false), { timeout: 5_000 });
  const execution = db.listExecutions(task.id)[0]!;
  return { status: service.getTask(task.id)?.status, summary: execution.summary, scope: db.listExecutionEvents(execution.id).find((event) => event.kind === "area_scope")?.payload };
}

it.each(["hard link", "junction"])("recusa a Área com %s antes de chamar o provedor", async (kind) => {
  await mkdir(join(area, "sub"));
  if (kind === "junction") await symlink(temp, join(area, "sub", "atalho"), "junction");
  else await link(join(temp, "fora.txt"), join(area, "sub", "atalho"));
  const { status, summary, scope } = await runInArea();
  expect(status).toBe("failed");
  expect(summary).toContain("vínculo");
  expect(summary).toContain("sub/atalho");
  expect(scope).toBeUndefined();
  expect(run).not.toHaveBeenCalled();
});

it("executa a Área sem vínculos elegíveis e registra a garantia e o que ficou fora da conferência", async () => {
  await symlink(temp, join(area, "node_modules"), "junction");
  const { status, summary, scope } = await runInArea();
  expect(status, summary ?? "").toBe("completed");
  expect(run).toHaveBeenCalledOnce();
  expect(scope).toMatchObject({ areaId, guarantee: "cooperative", osSandbox: false, itemsChecked: 1, itemsSkipped: 1 });
});

it("bloqueia o plano pelo papel de cada participante, sem trocar de provedor nem enviar nada", async () => {
  const create = (coordinator: CoordinationParticipant) => coordinations.create(conversationId, { id: randomUUID(), text: "Pedido", references: [], coordinator, draft: "manual" }, true);
  await expect(create(codex)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/^Coordenador: .*Codex/) });
  const draft = await create(alpha);
  const save = (item: CoordinationSubtask, coordinator = alpha) => coordinations.save(conversationId, draft.id,
    { expectedRevision: 1, plan: { coordinator, subtasks: [item] } satisfies CoordinationPlan }, true);
  await expect(save(subtask("s1"), codex)).rejects.toThrow(/^Coordenador: /);
  await expect(save(subtask("s1", { participant: codex }))).rejects.toThrow(/^Subtarefa s1: .*Codex/);
  await expect(save(subtask("s1", { participant: codex, ...write() }))).rejects.toThrow(/^Subtarefa s1: .*limitada aos arquivos da Área/);
  await expect(save(subtask("s1", { ...write(), reviewer: codex }))).rejects.toThrow(/^Subtarefa s1, revisor: .*Codex/);
  expect(coordinations.list(conversationId)[0]).toMatchObject({ revision: 1, runs: [] });
  expect(respond).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

async function approve(subtasks: CoordinationSubtask[]) {
  const { id } = await coordinations.create(conversationId, { id: randomUUID(), text: "Pedido", references: [], coordinator: alpha, draft: "manual" }, true);
  const { revision } = await coordinations.save(conversationId, id, { expectedRevision: 1, plan: { coordinator: alpha, subtasks } }, true);
  await coordinations.approve(conversationId, id, { revision, confirmExternal: true, confirmWrites: true, confirmReviews: true }, true);
}

it("registra na execução a garantia usada em cada papel", async () => {
  await approve([subtask("s1"), subtask("s2", { ...write(), reviewer: beta })]);
  await settled();
  expect(results().map((item) => item.status), JSON.stringify(results())).toEqual(["done", "done"]);
  const guarantee = { guarantee: "cooperative", osSandbox: false };
  expect(coordinations.list(conversationId)[0]!.runs[0]!.isolation).toEqual([
    { role: "coordinator", subtaskId: null, participant: alpha, ...guarantee }, { role: "group", subtaskId: "s1", participant: alpha, ...guarantee },
    { role: "area", subtaskId: "s2", participant: alpha, ...guarantee }, { role: "reviewer", subtaskId: "s2", participant: beta, ...guarantee }]);
});

it("mantém a pasta reservada e não inicia outra escrita enquanto o agente não encerra", async () => {
  let exit!: () => void;
  const ended = new Promise<void>((resolve) => { exit = resolve; });
  agent = async (request) => { request.onProcessUnended!(ended); };
  try {
    await approve([subtask("s1", write()), subtask("s2", write()), subtask("s3", { ...write(), dependsOn: ["s1"] })]);
    await settled();
    expect(results().map((item) => item.status), JSON.stringify(results())).toEqual(["failed", "conflict", "blocked"]);
    expect(results()[0]!.error).toContain("não confirmou o encerramento");
    expect(results()[1]!.error).toContain("ocupa a pasta");
    expect(run).toHaveBeenCalledOnce();
    expect(db.hasActiveDispatchForDirectories([directoryId])).toBe(true);
  } finally { exit(); }
  await vi.waitFor(() => expect(db.hasActiveDispatchForDirectories([directoryId])).toBe(false));
});
