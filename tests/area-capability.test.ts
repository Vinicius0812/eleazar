import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createConversationService } from "../src/control-room/conversations.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import { supportsAreaExecution, taskKinds, type AgentAdapter, type ProviderDescriptor } from "../src/core/contracts.js";
import type { ControlRoomTask, LocalProject } from "../src/core/control-room.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { ProviderRegistry } from "../src/core/provider-registry.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { descriptorOf, preferences } from "./helpers.js";

/** A provider the product does not know: only what it declares can let it into an Area. */
const capable: Partial<ProviderDescriptor> = { areaExecution: true, editPolicies: ["scope", "review"], automaticByDefault: true };

let home: string;
let store: SqliteControlRoomStore;
let service: ReturnType<typeof createLocalControlRoomService>;
let project: LocalProject;
let areaId: string;
let runs: Array<{ provider: string; cwd: string }>;

beforeEach(async () => {
  home = await mkdtemp(join(await realpath(tmpdir()), "eleazar-area-capability-"));
  await mkdir(join(home, "project", "alpha"), { recursive: true });
  store = new SqliteControlRoomStore(join(home, "state.sqlite"));
  service = createLocalControlRoomService(store);
  project = service.registerProject({ name: "Projeto", path: join(home, "project") });
  areaId = new ProjectAreas(service).create(project.id, project.directories[0]!.id, "alpha", "Alpha").id;
  runs = [];
});
afterEach(async () => {
  store.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function registry(providers: Record<string, Partial<ProviderDescriptor>>, disabled: string[] = []): ProviderRegistry {
  return new ProviderRegistry(Object.entries(providers).map(([id, fields]) => {
    const adapter: AgentAdapter = {
      provider: id, supportedTasks: new Set(taskKinds),
      health: async () => ({ provider: id, available: true, authenticated: true, detail: "falso" }),
      run: async (request) => {
        request.assertAreaScope?.();
        runs.push({ provider: id, cwd: request.cwd });
        await writeFile(join(request.cwd, "novo.txt"), "feito");
        return { provider: id, status: "success", response: "ok", durationMs: 1 };
      }
    };
    return { descriptor: descriptorOf(id, fields), adapter };
  }), (id) => preferences({ enabled: !disabled.includes(id) }));
}
function executorOf(providers: ProviderRegistry): ControlRoomTaskExecutor {
  return new ControlRoomTaskExecutor(service, new Orchestrator(providers), providers);
}
function areaTask(): ControlRoomTask {
  return service.createTask({ projectId: project.id, areaId, title: "Área", prompt: "Crie um arquivo", kind: "implementation" });
}

it.each(["nebula", "auto"])("runs an Area task with any provider that declares the capability (%s)", async (choice) => {
  const executor = executorOf(registry({ nebula: capable, plain: { automaticByDefault: true } }));
  const task = areaTask();
  await executor.start(task.id, choice);
  await vi.waitFor(() => expect(["completed", "failed"]).toContain(store.getTask(task.id)?.status), { timeout: 10_000 });
  expect(store.getTask(task.id)?.status, store.listExecutions(task.id)[0]?.summary ?? "").toBe("completed");
  expect(runs).toEqual([{ provider: "nebula", cwd: join(home, "project", "alpha") }]);
  expect(await readFile(join(home, "project", "alpha", "novo.txt"), "utf8")).toBe("feito");
}, 15_000);

it.each<[string, string, Partial<ProviderDescriptor>]>([
  ["ACP without the capability", "plain", {}],
  ["the capability outside ACP", "oldstyle", { ...capable, transport: "legacy" }],
  ["Claude itself outside ACP", "claude", { transport: "legacy" }]
])("refuses %s before anything runs", async (_case, id, fields) => {
  const providers = registry({ [id]: fields });
  const task = areaTask();
  await expect(executorOf(providers).start(task.id, id)).rejects.toMatchObject({ statusCode: 409 });
  await expect(executorOf(providers).start(task.id, "auto")).rejects.toThrow();
  await expect(service.dispatch(task.id, { selectedProvider: id, descriptor: providers.get(id)!.descriptor, reason: "teste", candidates: [], requestedActions: ["read_project"] }))
    .rejects.toMatchObject({ statusCode: 409 });
  expect(store.getTask(task.id)?.status).toBe("queued");
  expect(store.listExecutions(task.id)).toEqual([]);
  expect(runs).toEqual([]);
});

it("fails closed when the descriptor is missing or belongs to another provider", async () => {
  const task = areaTask();
  const request = { selectedProvider: "claude", reason: "teste", candidates: [], requestedActions: ["read_project" as const] };
  await expect(service.dispatch(task.id, request)).rejects.toMatchObject({ statusCode: 409 });
  await expect(service.dispatch(task.id, { ...request, descriptor: descriptorOf("nebula", capable) })).rejects.toMatchObject({ statusCode: 409 });
  await expect(service.dispatch(task.id, { ...request, selectedProvider: null, descriptor: descriptorOf("nebula", capable) })).rejects.toMatchObject({ statusCode: 409 });
  expect(store.listExecutions(task.id)).toEqual([]);
  expect(supportsAreaExecution(undefined)).toBe(false);
});

it("offers the coordinator of an Area only the enabled providers with the capability", async () => {
  const propose = async (providers: ProviderRegistry, agent: string) => {
    const reply = JSON.stringify({ reply: "Sugestão", proposals: [{ projectId: project.id, title: "Tarefa", prompt: "Pedido", agent }] });
    const conversations = createConversationService(store, service, providers, { respond: async () => ({ text: reply }) });
    const { id } = conversations.create({ projectId: project.id, areaId });
    await conversations.sendInput(id, "Proponha", "coordinator", {});
    await vi.waitFor(() => expect(conversations.isActive(id)).toBe(false));
    return conversations.get(id).messages.at(-1)!.proposals.map((proposal) => proposal.agent);
  };
  const one = { nebula: capable, plain: {} };
  expect(await propose(registry(one), "auto")).toEqual(["nebula"]);
  expect(await propose(registry(one), "plain")).toEqual([]);
  const two = { ...one, quasar: capable };
  expect(await propose(registry(two), "auto")).toEqual(["auto"]);
  expect(await propose(registry(two), "quasar")).toEqual(["quasar"]);
  expect(await propose(registry(two, ["quasar"]), "auto")).toEqual(["nebula"]);
});
