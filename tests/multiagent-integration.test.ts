import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { AcpAgentAdapter } from "../src/adapters/acp-agent-adapter.js";
import { ClaudeAcpClient } from "../src/adapters/claude-acp.js";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { createGroupAcp } from "../src/adapters/group-acp.js";
import { agentProcesses } from "../src/adapters/process-tree.js";
import { createCoordinationService } from "../src/control-room/coordinations.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import type { AgentAdapter, AgentRunRequest } from "../src/core/contracts.js";
import { ConversationService } from "../src/core/conversation-service.js";
import type { CoordinationService } from "../src/core/coordination-service.js";
import type { CoordinationParticipant, CoordinationSubtask } from "../src/core/coordination.js";
import type { GroupAcp } from "../src/core/group-chat.js";
import { isolatedGroup, isolationReader } from "../src/core/isolation.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { registryOf } from "./helpers.js";

// The production wiring from the services down to one ACP process per turn. Only the agent program is simulated.
const entryPath = fileURLToPath(new URL("./fixtures/fake-multiagent-agent.mjs", import.meta.url));
const claude = (model: string): CoordinationParticipant => ({ provider: "claude", model });
const [haiku, sonnet, opus] = [claude("haiku"), claude("sonnet"), claude("opus")];
const outsiders: CoordinationParticipant[] = [{ provider: "codex", model: "haiku" }, { provider: "antigravity", model: "haiku" }];

/** Every prompt handed to an ACP client, in order. */
const sent: Array<{ model: string | undefined; prompt: string }> = [];
const outsiderRun = vi.fn<AgentAdapter["run"]>();
let temp: string, area: string, areaId: string, directoryId: string, conversationId: string;
let db: SqliteControlRoomStore;
let executor: ControlRoomTaskExecutor;
let group: GroupAcp;
let coordinations: CoordinationService;
let conversations: ConversationService;

function acpClient(groupText: boolean) {
  const client = new ClaudeAcpClient({ entryPath, groupText, resolveRuntime: async () => ({ path: process.execPath, version: "2.1.358", source: "user" }) });
  return {
    inspect: client.inspect.bind(client),
    run: (request: AgentRunRequest) => { sent.push({ model: request.model, prompt: request.prompt }); return client.run(request); }
  };
}

beforeEach(() => {
  sent.length = 0;
  outsiderRun.mockReset();
  temp = realpathSync.native(mkdtempSync(join(tmpdir(), "eleazar-multiagente-")));
  area = join(temp, "project", "area");
  mkdirSync(area, { recursive: true });
  db = new SqliteControlRoomStore(join(temp, "control-room.sqlite"));
  const service = createLocalControlRoomService(db);
  const project = service.registerProject({ name: "Projeto", path: join(temp, "project") });
  directoryId = project.directories[0]!.id;
  areaId = new ProjectAreas(service).create(project.id, directoryId, "area", "Área").id;

  const areaClient = acpClient(false);
  const base = new ClaudeAdapter(undefined, "default", undefined, areaClient);
  // The real diagnosis would start the installed CLI.
  vi.spyOn(base, "health").mockResolvedValue({ provider: "claude", available: true, authenticated: true, detail: "simulado" });
  const outsider = (provider: string): AgentAdapter => ({ provider, supportedTasks: base.supportedTasks, run: outsiderRun,
    health: async () => ({ provider, available: true, authenticated: true, detail: "simulado" }) });
  const registry = registryOf([new AcpAgentAdapter(base, { client: areaClient, confirmsLogin: () => false, catalogPolicy: { selectableModes: ["default"] } }),
    outsider("codex"), outsider("antigravity")]);
  executor = new ControlRoomTaskExecutor(service, new Orchestrator(registry), registry);
  group = isolatedGroup(createGroupAcp(undefined, async () => acpClient(true)), isolationReader(registry));
  coordinations = createCoordinationService(db, service, group, executor);
  conversations = new ConversationService(db, { respond: async () => { throw new Error("O chat individual não participa."); } },
    { catalog: () => ({ projects: [], agents: [] }), workspace: () => null, groupAcp: group });
  conversationId = randomUUID();
  const at = new Date().toISOString();
  db.createConversation({ id: conversationId, title: "Nova conversa", space: "code", projectId: project.id, createdAt: at, updatedAt: at });
});
afterEach(async () => {
  await Promise.all([coordinations.closeAll(), conversations.closeAll("Fim do teste.")]);
  await executor.closeAll("Fim do teste.");
  await ended();
  db.close();
  rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const ended = () => vi.waitFor(() => expect(agentProcesses.size).toBe(0), { timeout: 10_000 });
const settled = () => vi.waitFor(() => expect(coordinations.hasActive()).toBe(false), { timeout: 25_000, interval: 50 });
const current = () => coordinations.list(conversationId)[0]!;
const run = () => current().runs[0]!;
const statuses = () => run().results.map((item) => item.status);
const subtask = (id: string, objective: string, participant: CoordinationParticipant, extra: Partial<CoordinationSubtask> = {}): CoordinationSubtask =>
  ({ id, title: `Etapa ${id}`, objective, scope: "Sintético", criteria: ["Pronto"], dependsOn: [], participant, ...extra });
const write = (): Pick<CoordinationSubtask, "write"> => ({ write: { areaId, paths: ["."], editPolicy: "scope" } });
const confirmations = { confirmExternal: true, confirmWrites: true, confirmReviews: true };

const draft = (coordinator = haiku) => coordinations.create(conversationId, { id: randomUUID(), text: "Pedido sintético", references: [], coordinator, draft: "manual" }, true);
async function execute(subtasks: CoordinationSubtask[]) {
  const { id } = await draft();
  const { revision } = await coordinations.save(conversationId, id, { expectedRevision: 1, plan: { coordinator: haiku, subtasks } }, true);
  await coordinations.approve(conversationId, id, { revision, ...confirmations }, true);
  return id;
}

it("coordena planejamento, texto, escrita, revisão e consolidação entre três modelos, só depois da aprovação", async () => {
  const { id } = await coordinations.create(conversationId, { id: randomUUID(), text: "Pedido sintético", references: [], coordinator: haiku, draft: "model", confirmExternal: true }, true);
  await settled();
  expect(current(), JSON.stringify(current())).toMatchObject({ status: "draft", revision: 2, planning: { status: "done" } });
  const [first, second] = current().plan.subtasks;
  expect(second).toMatchObject({ id: "s2", dependsOn: ["s1"], participant: haiku });

  const plan = { coordinator: haiku, subtasks: [first!, { ...second!, objective: "GRAVAR novo.txt", participant: sonnet, reviewer: opus, ...write() }] };
  const { revision } = await coordinations.save(conversationId, id, { expectedRevision: 2, plan }, true);
  for (const missing of ["confirmExternal", "confirmWrites", "confirmReviews"]) {
    await expect(coordinations.approve(conversationId, id, { revision, ...confirmations, [missing]: false }, true)).rejects.toThrow(/[Cc]onfirme/);
  }
  await expect(coordinations.approve(conversationId, id, { revision: revision - 1, ...confirmations }, true)).rejects.toMatchObject({ statusCode: 409 });
  expect(sent.map((item) => item.model)).toEqual(["haiku"]); // only the planning
  expect(existsSync(join(area, "novo.txt"))).toBe(false);

  await coordinations.approve(conversationId, id, { revision, ...confirmations }, true);
  await settled();
  const { results, report, status, consolidation } = run();
  expect(results.map((item) => [item.status, item.content, item.error]), JSON.stringify(results))
    .toEqual([["done", "resposta-haiku", null], ["done", "gravado por sonnet", null]]);
  // The writer received the first answer, the reviewer the diff, and the coordinator all of it.
  expect(readFileSync(join(area, "novo.txt"), "utf8")).toBe("autor sonnet\nresposta-haiku\n");
  const review = results[1]!.review!;
  expect(review).toMatchObject({ status: "done", files: [{ path: "novo.txt", kind: "created" }], opinion: { verdict: "approved" } });
  expect(review.opinion!.summary).toMatch(/^revisor=opus; diff=[\s\S]*\+autor sonnet\n\+resposta-haiku/);
  expect(report).toMatchObject({ source: "model", summary: "s1:done:resposta-haiku | s2:done:gravado por sonnet:approved", gaps: [] });
  expect([status, consolidation?.status]).toEqual(["done", "done"]);
  expect(results[0]!.usage).toEqual({ input: 5, output: 2, total: 7 });

  await coordinations.approve(conversationId, id, { revision, ...confirmations }, true);
  expect(sent.map((item) => item.model)).toEqual(["haiku", "haiku", "sonnet", "opus", "haiku"]);
  coordinations.decide(conversationId, id, { runId: run().id, subtaskId: "s2", diffHash: review.diffHash, decision: "accepted" }, true);
  expect(run().results[1]!.review!.decisions).toMatchObject([{ decision: "accepted" }]);
  await ended();
}, 60_000);

it("leva a resposta de um modelo ao outro na rodada seguinte do grupo e isola a falha de um participante", async () => {
  const { id } = conversations.create({ space: "chat" });
  const round = async (...assignments: Array<{ provider: string; model: string; task: string }>) => {
    await conversations.sendGroup(id, { mode: "cli", confirmExternal: true, text: "Mensagem sintética", assignments }, true);
    await vi.waitFor(() => expect(conversations.isActive(id)).toBe(false), { timeout: 15_000 });
    return conversations.get(id).messages.slice(-assignments.length).map(({ model, status, content }) => [model, status, content]);
  };
  expect(await round({ ...haiku, task: "Abrir" }, { ...sonnet, task: "FERRAMENTA" })).toEqual([["haiku", "done", "resposta-haiku"], ["sonnet", "failed", "antes"]]);
  // Answers of one round are parallel: a participant only sees the others from the next round on.
  expect(await round({ ...opus, task: "Continuar" })).toEqual([["opus", "done", "resposta-opus após (resposta-haiku)"]]);
  await ended();
  expect(sent).toHaveLength(3);
}, 40_000);

it("recusa Codex e Antigravity em todos os papéis sem enviar nada nem trocar de provedor", async () => {
  const chat = conversations.create({ space: "chat" });
  const { id } = await draft();
  for (const outsider of outsiders) {
    const signal = new AbortController().signal;
    await expect(group.respond({ ...outsider, text: "t", task: "t", signal, onText: () => {} })).rejects.toThrow();
    await expect(conversations.sendGroup(chat.id, { mode: "cli", confirmExternal: true, text: "Mensagem", assignments: [{ ...haiku, task: "a" }, { ...outsider, task: "b" }] }, true))
      .rejects.toMatchObject({ statusCode: 409 });
    await expect(draft(outsider)).rejects.toMatchObject({ statusCode: 409 });
    for (const item of [subtask("s1", "Texto", outsider), subtask("s1", "GRAVAR a.txt", outsider, write()), subtask("s1", "GRAVAR a.txt", haiku, { ...write(), reviewer: outsider })]) {
      await expect(coordinations.save(conversationId, id, { expectedRevision: 1, plan: { coordinator: haiku, subtasks: [item] } }, true)).rejects.toMatchObject({ statusCode: 409 });
    }
  }
  expect(current()).toMatchObject({ revision: 1, runs: [] });
  expect(conversations.get(chat.id).messages).toEqual([]);
  expect(sent).toEqual([]);
  expect(outsiderRun).not.toHaveBeenCalled();
}, 40_000);

it("cancela texto e escrita em andamento, encerra os agentes e não consolida", async () => {
  const id = await execute([subtask("s1", "ESPERAR", haiku), subtask("s2", "ESPERAR", sonnet, write()), subtask("s3", "Resumir", opus, { dependsOn: ["s1"] })]);
  await vi.waitFor(() => {
    expect(run().results[0]!.content).toBe("parcial-haiku");
    expect(sent).toHaveLength(2);
    expect(agentProcesses.size).toBe(2);
  }, { timeout: 15_000, interval: 50 });
  coordinations.cancel(conversationId, id);
  await settled();
  await ended(); // the simulated agent ignores the protocol cancel
  expect(statuses()).toEqual(["cancelled", "cancelled", "cancelled"]);
  expect(run()).toMatchObject({ status: "cancelled", report: { source: "local" } });
  expect(run().results[0]!.content).toBe("parcial-haiku");
  expect(sent).toHaveLength(2);
  await vi.waitFor(() => expect(db.hasActiveDispatchForDirectories([directoryId])).toBe(false));
}, 40_000);

it("interrompe a ferramenta não autorizada e bloqueia só o que dependia dela", async () => {
  await execute([subtask("s1", "FERRAMENTA", haiku), subtask("s2", "Resumir", sonnet, { dependsOn: ["s1"] }), subtask("s3", "Analisar", opus),
    // The host granted Write; the real bridge names the finished tool only in the extension data.
    subtask("s4", "GRAVAR trocado.txt TROCAR", sonnet, { ...write(), reviewer: opus })]);
  await settled();
  const { results, status, report } = run();
  expect(statuses(), JSON.stringify(results)).toEqual(["failed", "blocked", "done", "failed"]);
  expect(results[0]!.content).toBe("antes");
  expect(results[3]!.error).toContain("sem autorização do Eleazar");
  expect(results[3]!.review).toMatchObject({ status: "blocked" });
  expect(status).toBe("partial");
  expect(report!.gaps.map((item) => item.subtaskId)).toEqual(["s1", "s2", "s4"]);
  await ended();
  expect(sent).toHaveLength(4); // three subtasks and the consolidation
}, 60_000);

it("não inicia nada no smoke real sem a opção explícita", () => {
  const script = fileURLToPath(new URL("../scripts/smoke-claude-multiagent.ts", import.meta.url));
  const { status, stdout, stderr } = spawnSync(process.execPath, ["--import", "tsx", script, "--json"], { encoding: "utf8", timeout: 20_000, windowsHide: true });
  expect(status, stderr).toBe(2);
  expect(JSON.parse(stdout)).toMatchObject({ ok: false, reason: "opt_in_required", promptsEnabled: false, promptsSent: 0, processesEnded: null, temporaryFolderRemoved: null });
}, 30_000);

it("não confunde a compactação automática do contexto com uma ferramenta da Área", async () => {
  await execute([subtask("s1", "COMPACTAR GRAVAR longo.txt", sonnet, write())]);
  await settled();
  expect(statuses(), JSON.stringify(run().results)).toEqual(["done"]);
  expect(readFileSync(join(area, "longo.txt"), "utf8")).toBe("autor sonnet\n");
}, 40_000);
