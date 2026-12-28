import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpAgentAdapter, toProviderCatalog } from "../src/adapters/acp-agent-adapter.js";
import { nodeAcpLaunch, type AcpSessionInfo } from "../src/adapters/acp-client.js";
import { AntigravityAcpClient } from "../src/adapters/antigravity-acp.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import { taskKinds, type AgentAdapter, type AgentRunRequest, type AgentRunResult, type AgentVerification, type AnnouncedExecution, type ProviderCatalog } from "../src/core/contracts.js";
import { executionSettings, parseExecutionSettings, resolveExecutionSettings, thoughtLevelFor, type ExecutionSettingsView } from "../src/core/execution-settings.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { ProviderRegistry } from "../src/core/provider-registry.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { acpRegistry, descriptorOf, preferences } from "./helpers.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

const announced = (restrictedMode: boolean | null, levels: string[]): AnnouncedExecution => ({ restrictedMode,
  thoughtLevel: levels.length ? { options: levels.map((id) => ({ id, name: `Nível ${id}` })), current: levels[0]! } : null });

/** Real store, router, executor and API over adapters that never start a process. `quarto` has no restricted policy. */
async function fixture(sessions: Record<string, AnnouncedExecution> = {}) {
  const home = await mkdtemp(join(tmpdir(), "eleazar-execution-"));
  const root = join(home, "project");
  await mkdir(join(root, "src"), { recursive: true });
  const db = join(home, "db.sqlite");
  const store = new SqliteControlRoomStore(db);
  const service = createLocalControlRoomService(store);
  const project = service.registerProject({ name: "Test", path: root, isolation: "direct" });
  const fourth: AgentAdapter = { provider: "quarto", supportedTasks: new Set(taskKinds),
    health: async () => ({ provider: "quarto", available: true, authenticated: true, detail: "teste" }),
    run: async () => ({ provider: "quarto", status: "success", response: "", durationMs: 1 }) };
  const registry = new ProviderRegistry([...acpRegistry().list(), { descriptor: descriptorOf("quarto"), adapter: fourth }],
    (id) => store.getProviderPreferences(id) ?? preferences());
  const calls: Array<{ provider: string; request: AgentRunRequest }> = [];
  const catalog = vi.fn();
  const run = vi.fn(async (provider: string, request: AgentRunRequest): Promise<AgentRunResult> => {
    calls.push({ provider, request });
    return { provider, status: "success", response: "ok", durationMs: 1 };
  });
  for (const { adapter } of registry.list()) {
    const { provider } = adapter;
    adapter.run = (request) => run(provider, request);
    adapter.catalog = async (): Promise<ProviderCatalog> => {
      catalog(provider);
      const execution = sessions[provider];
      return { runtime: { path: "fake", version: "1", source: "test" }, protocolVersion: 1, settings: [], defaultModel: "base",
        models: [{ id: "base", name: "Base" }, { id: "outro", name: "Outro" }], capabilities: { loadSession: true }, ...(execution ? { execution } : {}) };
    };
  }
  const runner = new Orchestrator(registry);
  const executor = new ControlRoomTaskExecutor(service, runner, registry);
  const server = createControlRoomServer(service, executor);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    await rm(home, { force: true, recursive: true, maxRetries: 3 });
  });
  const { port } = server.address() as { port: number };
  const global = `http://127.0.0.1:${port}/api/control-room/execution-settings`;
  const local = `${global}?projectId=${project.id}`;
  const view = async (url: string) => await (await fetch(url)).json() as ExecutionSettingsView;
  const save = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const task = () => service.createTask({ projectId: project.id, title: "Teste", prompt: "Implementar painel" });
  const settled = () => vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false), { timeout: 5_000 });
  const events = (taskId: string) => store.listExecutionEvents(store.listExecutions(taskId)[0]!.id).filter((event) => event.kind === "execution_settings");
  return { db, store, service, project, registry, runner, executor, calls, run, catalog, global, local, view, save, task, settled, events };
}

describe("herança das configurações de execução", () => {
  it("resolve cada campo separadamente e distingue herdar de escolher o padrão do provedor", () => {
    const global = parseExecutionSettings({ mode: "restricted", thoughtLevels: { codex: "high", claude: "low" } });
    const project = parseExecutionSettings({ thoughtLevels: { codex: null } });
    const effective = resolveExecutionSettings(global, project);
    expect(effective).toEqual({ mode: "restricted", modeOrigin: "global",
      thoughtLevels: { codex: { value: null, origin: "project" }, claude: { value: "low", origin: "global" } } });
    expect(["codex", "claude", "antigravity", "constructor"].map((id) => thoughtLevelFor(effective, id))).toEqual([undefined, "low", undefined, undefined]);
    expect(resolveExecutionSettings(global, { mode: "standard" })).toMatchObject({ mode: "standard", modeOrigin: "project" });
    expect(resolveExecutionSettings({})).toEqual({ mode: "standard", modeOrigin: "default", thoughtLevels: {} });
  });

  it("persiste os dois escopos e restaura a herança com null", async () => {
    const f = await fixture();
    expect(await f.view(f.local)).toMatchObject({ global: {}, project: {}, effective: { mode: "standard", modeOrigin: "default" }, autonomyActive: false });
    const global = { mode: "restricted", thoughtLevels: { codex: "high" } };
    expect((await f.save(f.global, { settings: global })).status).toBe(200);
    const project = { mode: "standard", thoughtLevels: { codex: null } };
    expect(await (await f.save(f.local, { settings: project })).json()).toMatchObject({ global, project, effective: { mode: "standard", modeOrigin: "project" } });
    const reopened = new SqliteControlRoomStore(f.db);
    try { expect(executionSettings(reopened, f.project.id)).toMatchObject({ global, project }); } finally { reopened.close(); }
    const restored = await (await f.save(f.local, { settings: null })).json() as ExecutionSettingsView;
    expect(restored).toMatchObject({ project: {}, effective: { mode: "restricted", modeOrigin: "global", thoughtLevels: { codex: { value: "high", origin: "global" } } } });
    expect(await (await f.save(f.global, { settings: null })).json()).toMatchObject({ global: {}, effective: { mode: "standard", modeOrigin: "default" } });
  });

  it("recusa valores inválidos sem alterar o que estava salvo", async () => {
    const f = await fixture();
    const saved = { mode: "restricted" as const };
    await f.save(f.local, { settings: saved });
    for (const settings of [{ mode: "livre" }, { mode: null }, { sandbox: "off" }, [], "restricted", { thoughtLevels: [] }, { thoughtLevels: { codex: "" } },
      { thoughtLevels: { codex: " high" } }, { thoughtLevels: { codex: 3 } }, { thoughtLevels: { Auto: "high" } }, { thoughtLevels: { inexistente: "high" } }]) {
      expect((await f.save(f.local, { settings })).status).toBe(400);
    }
    expect((await f.save(f.local, {})).status).toBe(400);
    expect((await f.save(f.local, { settings: saved, projectId: "outro" })).status).toBe(400);
    expect((await f.save(f.global + "?projectId=inexistente", { settings: saved })).status).toBe(404);
    expect(f.store.getExecutionSettings(f.project.id)).toEqual(saved);
    // A level of a provider that left the host stays until the operator removes it.
    f.store.saveExecutionSettings(f.project.id, { thoughtLevels: { antigo: "high" } });
    expect((await f.save(f.local, { settings: { ...saved, thoughtLevels: { antigo: "high" } } })).status).toBe(200);
    expect((await f.save(f.local, { settings: { thoughtLevels: { antigo: "low" } } })).status).toBe(400);
  });
});

describe("despacho com configurações de execução", () => {
  it("sem escolha salva, mantém o pedido e o histórico como antes", async () => {
    const f = await fixture();
    const task = f.task();
    await f.executor.start(task.id, "claude");
    await f.settled();
    expect(f.calls[0]!.request).not.toHaveProperty("restricted");
    expect(f.calls[0]!.request).not.toHaveProperty("thoughtLevel");
    expect(f.events(task.id)).toEqual([]);
    expect(f.catalog).not.toHaveBeenCalled();
  });

  it("envia modo e nível do provedor escolhido, registra na rodada e repete no turno seguinte", async () => {
    const f = await fixture({ codex: announced(true, ["low", "high"]), claude: announced(null, ["medium", "max"]) });
    f.store.saveExecutionSettings(null, { mode: "restricted", thoughtLevels: { codex: "high", claude: "max" } });
    const task = f.task();
    await f.executor.start(task.id, "codex");
    await f.settled();
    expect(f.calls[0]).toMatchObject({ provider: "codex", request: { restricted: true, thoughtLevel: "high" } });
    expect(f.calls[0]!.request).not.toHaveProperty("thoughtLevelOptional");
    expect(f.events(task.id)).toMatchObject([{ payload: { mode: "restricted", thoughtLevel: "high" } }]);
    await f.executor.continueTask(task.id, "Continue");
    await f.settled();
    expect(f.calls[1]).toMatchObject({ provider: "codex", request: { restricted: true, thoughtLevel: "high" } });

    f.store.saveExecutionSettings(f.project.id, { mode: "standard", thoughtLevels: { claude: null } });
    const other = f.task();
    await f.executor.start(other.id, "claude");
    await f.settled();
    expect(f.calls[2]!.provider).toBe("claude");
    expect(f.calls[2]!.request).not.toHaveProperty("restricted");
    expect(f.calls[2]!.request).not.toHaveProperty("thoughtLevel");
    // The first run keeps what it was started with.
    expect(f.store.listExecutionEvents(f.store.listExecutions(task.id)[1]!.id).filter((event) => event.kind === "execution_settings")).toHaveLength(1);
  });

  it("no Automático, considera só quem declara uma política restrita", async () => {
    const f = await fixture();
    const candidates = async (requireRestricted: boolean) => (await f.runner.router.route({ prompt: "x", requireRestricted })).candidates.map((item) => item.provider).sort();
    expect(await candidates(false)).toEqual(["antigravity", "claude", "codex", "quarto"]);
    expect(await candidates(true)).toEqual(["antigravity", "claude", "codex"]);
    f.store.saveExecutionSettings(null, { mode: "restricted" });
    await f.executor.start(f.task().id, "auto");
    await f.settled();
    expect(f.calls[0]!.request.restricted).toBe(true);
    expect(f.calls[0]!.provider).not.toBe("quarto");
  });

  it("recusa o que o provedor não oferece ou não anunciou, sem enviar nada nem tirar a tarefa da fila", async () => {
    const f = await fixture({ codex: announced(false, ["low", "high"]), claude: announced(null, []), antigravity: announced(true, ["low", "high"]) });
    f.store.saveExecutionSettings(null, { mode: "restricted" });
    const task = f.task();
    await expect(f.executor.start(task.id, "quarto")).rejects.toThrow(/não oferece um modo restrito/);
    await expect(f.executor.start(task.id, "codex")).rejects.toThrow(/não anunciou o modo read-only/);
    f.store.saveExecutionSettings(null, { thoughtLevels: { claude: "high", antigravity: "max" } });
    await expect(f.executor.start(task.id, "claude")).rejects.toThrow(/Disponíveis: nenhum/);
    await expect(f.executor.start(task.id, "antigravity")).rejects.toThrow(/não anunciou o nível de raciocínio max. Disponíveis: low, high/);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.store.getTask(task.id)?.status).toBe("queued");
    expect(f.store.listExecutions(task.id)).toEqual([]);
  });

  it("deixa a sessão da rodada decidir quando o catálogo não é conclusivo", async () => {
    const f = await fixture({ antigravity: announced(true, ["low"]) });
    f.store.saveExecutionSettings(null, { thoughtLevels: { antigravity: "max", codex: "high" } });
    // Another model may announce other levels, and codex said nothing about its own.
    await f.executor.start(f.task().id, "antigravity", "outro");
    await f.settled();
    await f.executor.start(f.task().id, "codex");
    await f.settled();
    expect(f.calls.map(({ request }) => request.thoughtLevel)).toEqual(["max", "high"]);
    expect(f.calls.every(({ request }) => request.thoughtLevelOptional === undefined)).toBe(true);
  });

  it("recusa o modo restrito em Área e com perfil de autonomia, sem afrouxar nenhum dos dois", async () => {
    const f = await fixture({ claude: announced(null, ["high"]) });
    f.store.saveExecutionSettings(null, { mode: "restricted" });
    const area = new ProjectAreas(f.service).create(f.project.id, f.project.directories[0]!.id, "src", "Fonte");
    const areaTask = f.service.createTask({ projectId: f.project.id, areaId: area.id, title: "Área", prompt: "Veja" });
    await expect(f.executor.start(areaTask.id, "claude")).rejects.toThrow(/não está disponível em Áreas/);
    f.store.saveAutonomy(null, { profile: "supervised", rules: {}, paths: [] });
    expect(await f.view(f.local)).toMatchObject({ autonomyActive: true });
    await expect(f.executor.start(f.task().id, "claude")).rejects.toThrow(/perfil de autonomia/);
    await expect(f.executor.previewRouting({ projectId: f.project.id, areaId: null, kind: "implementation" })).rejects.toThrow(/perfil de autonomia/);
    expect(f.run).not.toHaveBeenCalled();

    // The level alone changes no permission, so it applies to both.
    f.store.saveExecutionSettings(null, { thoughtLevels: { claude: "high" } });
    await f.executor.start(areaTask.id, "claude");
    await f.settled();
    expect(f.calls[0]!.request).toMatchObject({ thoughtLevel: "high", autonomy: { profile: "supervised" } });
    expect(f.calls[0]!.request.assertAreaScope).toBeTypeOf("function");
    expect(f.calls[0]!.request).not.toHaveProperty("restricted");
  });

  it("não executa com as configurações antigas uma tarefa que esperava vaga", async () => {
    const f = await fixture();
    f.executor.setExecutionLimits(1, {});
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    f.run.mockImplementationOnce(async (provider) => { await gate; return { provider, status: "success", response: "", durationMs: 0 }; });
    const running = f.task();
    const waiting = f.task();
    await f.executor.start(running.id, "claude");
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    try {
      await f.executor.start(waiting.id, "codex");
      f.store.saveExecutionSettings(f.project.id, { mode: "restricted" });
    } finally { release(); }
    await f.settled();
    expect(f.store.getTask(running.id)?.status).toBe("completed");
    expect(f.store.getTask(waiting.id)?.status).toBe("failed");
    expect(f.store.listExecutions(waiting.id)[0]?.summary).toContain("configurações de execução mudaram");
    expect(f.run).toHaveBeenCalledOnce();
  });
});

describe("capacidades por provedor", () => {
  it("separa disponível, indisponível e desconhecido sem abrir sessões", async () => {
    const f = await fixture();
    const verification = (provider: string, fields: Partial<AgentVerification>): AgentVerification => ({ provider, connected: true, authenticated: true, detail: "ok",
      models: [], defaultModel: "base", checkedAt: "2026-12-28T12:00:00.000Z", ...fields });
    f.registry.get("codex")!.adapter.lastVerification = () => verification("codex", { execution: announced(true, ["low", "high"]) });
    f.registry.get("antigravity")!.adapter.lastVerification = () => verification("antigravity", { execution: announced(false, []) });
    f.registry.get("quarto")!.adapter.lastVerification = () => verification("quarto", { connected: false });
    const providers = Object.fromEntries((await f.view(f.global)).providers.map((item) => [item.provider, item]));
    expect(providers.codex).toMatchObject({ checkedAt: "2026-12-28T12:00:00.000Z", restricted: { state: "available", kind: "agent_mode", mode: "read-only" },
      thoughtLevel: { state: "available", options: [{ id: "low" }, { id: "high" }], current: "low", model: "base" },
      area: { state: "unavailable" }, group: { state: "unavailable", reason: "O modo de leitura do Codex ACP ainda permite ferramentas." } });
    expect(providers.antigravity).toMatchObject({ restricted: { state: "unavailable", reason: "A última sessão não anunciou o modo plan." }, thoughtLevel: { state: "unavailable", options: [] } });
    // Claude's restriction is applied by Eleazar; its levels are only known after a session.
    expect(providers.claude).toMatchObject({ checkedAt: null, restricted: { state: "available", kind: "read_tools" }, thoughtLevel: { state: "unknown", options: [] },
      area: { state: "available" }, group: { state: "unknown" } });
    expect(providers.quarto).toMatchObject({ restricted: { state: "unavailable", kind: null }, thoughtLevel: { state: "unknown", reason: "A última verificação de conexão falhou." }, group: { state: "unavailable" } });
    expect(f.catalog).not.toHaveBeenCalled();
    expect(f.run).not.toHaveBeenCalled();
  });

  it("lê modo e níveis da sessão aberta na verificação, sem prompt", async () => {
    const entry = fileURLToPath(new URL("./fixtures/fake-antigravity-acp-agent.mjs", import.meta.url));
    const client = new AntigravityAcpClient({ launch: () => nodeAcpLaunch(entry), resolveRuntime: async () => ({ path: process.execPath, version: "1.5.9", source: "user" }) });
    const run = vi.fn();
    const adapter = new AcpAgentAdapter({ provider: "antigravity", supportedTasks: new Set(taskKinds), run,
      health: async () => ({ provider: "antigravity", available: true, authenticated: true, detail: "teste" }) },
    { client, confirmsLogin: () => true, catalogPolicy: { selectableModes: ["default"], restrictedMode: "plan" } });
    expect((await adapter.verify()).execution).toEqual({ restrictedMode: true,
      thoughtLevel: { options: [{ id: "low", name: "low" }, { id: "high", name: "high" }], current: "high" } });
    expect(run).not.toHaveBeenCalled();
  });

  it("não considera anunciado um modo ausente de uma das listas ou em seletores ambíguos", () => {
    const mode = (id: string, values: string[]) => ({ id, name: id, category: "mode", type: "select", currentValue: values[0], options: values.map((value) => ({ value, name: value })) });
    const read = (configOptions: unknown[], modes: string[] | null = null) => toProviderCatalog({
      runtime: { path: "x", version: "1", source: "test" }, protocolVersion: 1, agentName: "x", capabilities: {}, sessionId: "s", configOptions,
      modes: modes && { currentModeId: modes[0], availableModes: modes.map((id) => ({ id, name: id })) }
    } as unknown as AcpSessionInfo, { selectableModes: ["default"], restrictedMode: "plan" }).execution;
    expect(read([mode("mode", ["default", "plan"])])).toEqual({ restrictedMode: true, thoughtLevel: null });
    expect(read([], ["default", "plan"])).toMatchObject({ restrictedMode: true });
    expect(read([mode("mode", ["default"])], ["default", "plan"])).toMatchObject({ restrictedMode: false });
    expect(read([mode("mode", ["default", "plan"]), mode("policy", ["default", "plan"])])).toMatchObject({ restrictedMode: false });
    expect(read([])).toMatchObject({ restrictedMode: false });
  });
});
