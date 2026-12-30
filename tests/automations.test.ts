import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AutomationService } from "../src/control-room/automations.js";
import { createControlRoomApi } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import type { AutomationRun, AutomationView, ProviderQuotaReading } from "../src/core/automations.js";
import type { AgentRunRequest, AgentRunResult, ProviderCatalog } from "../src/core/contracts.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { acpRegistry, preferences } from "./helpers.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

const free: ProviderQuotaReading = { windows: [{ name: "conta", usedPercent: 10, resetAt: null, durationMinutes: 300 }], budgetUsedPercent: null };
const daily = (time = "09:00") => ({ type: "daily", time, timeZone: "UTC" });

/** Real store, service, router and executor over adapters that never start a process, with a clock the test moves. */
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "eleazar-automacoes-"));
  const root = join(home, "project");
  await mkdir(root);
  const store = new SqliteControlRoomStore(join(home, "db.sqlite"));
  const service = createLocalControlRoomService(store);
  const project = service.registerProject({ name: "Test", path: root, isolation: "direct" });
  const registry = acpRegistry({}, (id) => store.getProviderPreferences(id) ?? preferences());
  const calls: Array<{ provider: string; request: AgentRunRequest }> = [];
  const run = vi.fn(async (provider: string, request: AgentRunRequest): Promise<AgentRunResult> => {
    calls.push({ provider, request });
    return { provider, status: "success", response: "ok", durationMs: 1, usage: { input: 10, output: 5, total: 15 } };
  });
  for (const { adapter } of registry.list()) {
    const { provider } = adapter;
    adapter.run = (request) => run(provider, request);
    adapter.catalog = async (): Promise<ProviderCatalog> => ({ runtime: { path: "fake", version: "1", source: "test" }, protocolVersion: 1, settings: [],
      defaultModel: "base", models: [{ id: "base", name: "Base" }], capabilities: { loadSession: true } });
  }
  const executor = new ControlRoomTaskExecutor(service, new Orchestrator(registry), registry);
  const quota = vi.fn(async (_provider: string): Promise<ProviderQuotaReading> => free);
  const clock = { now: new Date("2026-03-10T08:00:00.000Z"), blocked: false };
  const at = (iso: string) => { clock.now = new Date(iso); };
  const host = () => new AutomationService({ store: store.automations, service, executor, quota, blocked: () => clock.blocked, now: () => clock.now });
  const automations = host();
  cleanup.push(async () => {
    await automations.close();
    await executor.closeAll("fim do teste");
    store.close();
    await rm(home, { force: true, recursive: true, maxRetries: 3 });
  });
  const input = (fields: Record<string, unknown> = {}) => ({ name: "Análise diária", projectId: project.id, directoryId: project.directories[0]!.id,
    prompt: "Analise o projeto", provider: "codex", schedule: daily(), ...fields });
  const active = (fields: Record<string, unknown> = {}): AutomationView => automations.activate(automations.create(input(fields)).id);
  /** Moves the clock, ticks and waits until the run ended and was recorded. */
  const tickAt = async (iso: string, target = automations) => {
    at(iso);
    target.tick();
    await vi.waitFor(() => expect(target.hasActive() || executor.hasActiveRuns()).toBe(false), { timeout: 5_000 });
    target.tick();
  };
  const runs = (id: string): AutomationRun[] => automations.runs(id);
  return { store, service, project, registry, executor, run, calls, quota, clock, at, host, automations, input, active, tickAt, runs };
}

describe("ciclo de vida", () => {
  it("nasce desativada, ativa, edita e pausa sem perder o que estava salvo", async () => {
    const f = await fixture();
    f.automations.start(0);
    const created = f.automations.create(f.input({ description: "Resumo" }));
    expect(created).toMatchObject({ status: "disabled", nextRunAt: null, revision: 1, lastRun: null });
    await f.tickAt("2026-03-10T09:00:00.000Z");
    expect(f.run).not.toHaveBeenCalled();
    f.at("2026-03-10T08:00:00.000Z");
    expect(f.automations.activate(created.id)).toMatchObject({ status: "active", nextRunAt: "2026-03-10T09:00:00.000Z" });
    const edited = f.automations.update(created.id, { schedule: daily("10:30") }, 1);
    expect(edited).toMatchObject({ status: "active", nextRunAt: "2026-03-10T10:30:00.000Z", description: "Resumo", revision: 2 });
    expect(() => f.automations.update(created.id, { name: "Outra" }, 1)).toThrow("alterada em outro lugar");
    expect(f.automations.pause(created.id)).toMatchObject({ status: "paused", nextRunAt: null });
    await f.tickAt("2026-03-10T10:30:00.000Z");
    expect(f.run).not.toHaveBeenCalled();
    expect(f.store.automations.get(created.id)).toMatchObject({ name: "Análise diária", status: "paused" });
  });

  it("recusa destino inválido, provedor desabilitado e horário único no passado", async () => {
    const f = await fixture();
    expect(() => f.automations.create(f.input({ directoryId: "outro" }))).toThrow("diretório");
    expect(() => f.automations.create(f.input({ provider: "inexistente" }))).toThrow("não registrado");
    f.store.saveProviderPreferences("codex", preferences({ enabled: false }), "2026-01-01T00:00:00.000Z");
    expect(() => f.automations.create(f.input())).toThrow("desabilitado");
    const past = f.automations.create(f.input({ provider: "claude", schedule: { type: "once", date: "2026-03-09", time: "09:00", timeZone: "UTC" } }));
    expect(() => f.automations.activate(past.id)).toThrow("já passou");
  });
});

describe("disparo", () => {
  it("cria uma tarefa comum restrita, uma única vez por horário, e registra o consumo", async () => {
    const f = await fixture();
    f.automations.start(0);
    // The project asks for the standard mode; an automation never follows it.
    f.store.saveExecutionSettings(f.project.id, { mode: "standard" });
    const { id } = f.active();
    await f.tickAt("2026-03-10T09:00:10.000Z");
    await f.tickAt("2026-03-10T09:00:20.000Z");
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.calls[0]).toMatchObject({ provider: "codex", request: { restricted: true, prompt: expect.stringContaining("Analise o projeto") } });
    const [run] = f.runs(id);
    expect(run).toMatchObject({ status: "completed", trigger: "schedule", scheduledAt: "2026-03-10T09:00:00.000Z", provider: "codex", usage: { total: 15 }, quota: { verified: true } });
    expect(f.store.getTask(run!.taskId!)).toMatchObject({ status: "completed", kind: "research", usesWorktree: false });
    expect(f.automations.get(id)).toMatchObject({ nextRunAt: "2026-03-11T09:00:00.000Z", consecutiveFailures: 0 });
    // A later message to the same task stays restricted too.
    await f.executor.continueTask(run!.taskId!, "Agora edite");
    await vi.waitFor(() => expect(f.executor.hasActiveRuns()).toBe(false), { timeout: 5_000 });
    expect(f.calls[1]!.request.restricted).toBe(true);
  });

  it("pede contexto reduzido só na automação que o escolheu, registra no evento e não o leva para outros turnos", async () => {
    const f = await fixture();
    f.automations.start(0);
    const settings = (executionId: string) => f.store.listExecutionEvents(executionId).find(({ kind }) => kind === "execution_settings")?.payload;
    const full = f.automations.create(f.input());
    expect(full.lean).toBe(false);
    f.automations.runNow(full.id);
    await f.tickAt("2026-03-10T08:00:05.000Z");
    expect(f.calls[0]!.request).not.toHaveProperty("lean");
    expect(settings(f.runs(full.id)[0]!.executionId!)).toEqual({ mode: "restricted", thoughtLevel: null });

    const { id } = f.active({ lean: true });
    expect(f.store.automations.get(id)).toMatchObject({ lean: true });
    await f.tickAt("2026-03-10T09:00:00.000Z");
    expect(f.calls[1]!.request).toMatchObject({ lean: true, restricted: true });
    const [run] = f.runs(id);
    expect(settings(run!.executionId!)).toEqual({ mode: "restricted", thoughtLevel: null, lean: true });
    await f.executor.continueTask(run!.taskId!, "Detalhe");
    await vi.waitFor(() => expect(f.executor.hasActiveRuns()).toBe(false), { timeout: 5_000 });
    expect(f.calls[2]!.request.restricted).toBe(true);
    expect(f.calls[2]!.request).not.toHaveProperty("lean");

    expect(f.automations.update(id, { lean: false }, 1).lean).toBe(false);
    expect(f.store.automations.get(id)).toMatchObject({ lean: false });
  });

  it("recusa contexto reduzido no Automático e em provedor que não o oferece", async () => {
    const f = await fixture();
    expect(() => f.automations.create(f.input({ provider: "auto", lean: true }))).toThrow("não o Automático");
    for (const provider of ["claude", "antigravity"]) expect(() => f.automations.create(f.input({ provider, lean: true }))).toThrow("não oferece contexto reduzido");
    const task = f.service.createTask({ projectId: f.project.id, title: "Teste", prompt: "Analise", kind: "research" });
    await expect(f.executor.startUnattended(task.id, "claude", undefined, { admit: async () => null, permissionTimeoutMs: 20, permissionExpired: () => {}, lean: true }))
      .rejects.toThrow("não oferece contexto reduzido");
    expect(f.run).not.toHaveBeenCalled();
  });

  it("não repete um horário já registrado, nem com o relógio de volta", async () => {
    const f = await fixture();
    f.automations.start(0);
    const { id } = f.active();
    await f.tickAt("2026-03-10T09:00:00.000Z");
    f.at("2026-03-10T08:30:00.000Z");
    f.automations.update(id, { name: "Renomeada" }, 1);
    await f.tickAt("2026-03-10T09:00:00.000Z");
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.runs(id)).toHaveLength(1);
  });

  it("registra os horários perdidos de uma vez e não os recupera", async () => {
    const f = await fixture();
    const { id } = f.active();
    // The host opens days later, half a minute after a time: even that one is not run.
    f.at("2026-03-13T09:00:30.000Z");
    f.automations.start(0);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.runs(id)).toMatchObject([{ status: "missed", missedCount: 4, scheduledAt: "2026-03-10T09:00:00.000Z" }]);
    expect(f.automations.get(id)).toMatchObject({ status: "active", nextRunAt: "2026-03-14T09:00:00.000Z" });
    // The computer slept through one time and woke up long after it.
    await f.tickAt("2026-03-14T12:00:00.000Z");
    expect(f.runs(id)[0]).toMatchObject({ status: "missed", missedCount: 1 });
    expect(f.run).not.toHaveBeenCalled();
  });

  it("um horário único perdido ou usado desativa a automação", async () => {
    const f = await fixture();
    f.automations.start(0);
    const { id } = f.active({ schedule: { type: "once", date: "2026-03-10", time: "09:00", timeZone: "UTC" } });
    await f.tickAt("2026-03-10T09:00:00.000Z");
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.automations.get(id)).toMatchObject({ status: "disabled", nextRunAt: null });
  });

  it("não dispara nem grava em manutenção ou depois de encerrar", async () => {
    const f = await fixture();
    f.automations.start(0);
    const { id } = f.active();
    f.clock.blocked = true;
    await f.tickAt("2026-03-10T09:00:00.000Z");
    expect(f.runs(id)).toEqual([]);
    expect(() => f.automations.runNow(id)).toThrow("manutenção");
    f.clock.blocked = false;
    await f.automations.close();
    await f.tickAt("2026-03-10T09:00:20.000Z");
    expect(f.runs(id)).toEqual([]);
    expect(f.run).not.toHaveBeenCalled();
  });

  it("não sobrepõe a execução anterior e aplica o limite diário também ao disparo manual", async () => {
    const f = await fixture();
    f.automations.start(0);
    const { id } = f.active({ schedule: { type: "custom", weekdays: [1, 2, 3, 4, 5, 6, 7], times: ["09:00", "10:00", "11:00"], timeZone: "UTC" }, limits: { maxRunsPerDay: 1 } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    f.run.mockImplementationOnce(async (provider) => { await gate; return { provider, status: "success", response: "", durationMs: 1 }; });
    f.at("2026-03-10T09:00:00.000Z");
    f.automations.tick();
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    try {
      f.at("2026-03-10T10:00:00.000Z");
      f.automations.tick();
      expect(f.runs(id)[0]).toMatchObject({ status: "skipped", reasonCode: "overlap" });
      expect(() => f.automations.runNow(id)).toThrow("ainda não terminou");
    } finally { release(); }
    await f.tickAt("2026-03-10T10:00:10.000Z");
    await f.tickAt("2026-03-10T11:00:00.000Z");
    expect(f.runs(id)[0]).toMatchObject({ status: "skipped", reasonCode: "daily_limit" });
    expect(() => f.automations.runNow(id)).toThrow("limite de 1");
    expect(f.run).toHaveBeenCalledOnce();
  });

  it("dispara agora sem ativar nem mover o horário", async () => {
    const f = await fixture();
    f.automations.start(0);
    const { id } = f.automations.create(f.input());
    expect(f.automations.runNow(id)).toMatchObject({ trigger: "manual", scheduledAt: null, status: "dispatching" });
    await f.tickAt("2026-03-10T08:00:05.000Z");
    expect(f.runs(id)).toMatchObject([{ status: "completed", trigger: "manual" }]);
    expect(f.automations.get(id)).toMatchObject({ status: "disabled", nextRunAt: null });
  });

  it("marca como interrompida, sem contar falha, a preparação que outro host deixou aberta", async () => {
    const f = await fixture();
    const { id } = f.active();
    f.store.automations.claim(id, null, [{ id: "aberta", automationId: id, trigger: "schedule", scheduledAt: "2026-03-10T07:00:00.000Z", missedCount: 0, status: "dispatching",
      reasonCode: null, reason: null, taskId: null, executionId: null, provider: null, model: null, usage: null, quota: null, createdAt: "2026-03-10T07:00:00.000Z", finishedAt: null }], "2026-03-10T07:00:00.000Z");
    f.automations.start(0);
    expect(f.runs(id)).toMatchObject([{ status: "interrupted" }]);
    expect(f.automations.get(id).consecutiveFailures).toBe(0);
    expect(f.run).not.toHaveBeenCalled();
  });
});

describe("proteções", () => {
  it("sem reserva ou sem cota confiável não consome, não cria tarefa e não conta falha", async () => {
    const f = await fixture();
    f.automations.start(0);
    const { id } = f.active();
    f.quota.mockResolvedValue({ windows: [...free.windows!, { name: "semanal", usedPercent: 86, resetAt: null, durationMinutes: 10_080 }], budgetUsedPercent: null });
    await f.tickAt("2026-03-10T09:00:00.000Z");
    expect(f.runs(id)[0]).toMatchObject({ status: "skipped", reasonCode: "quota", taskId: null });
    f.quota.mockRejectedValue(new Error("sem resposta"));
    await f.tickAt("2026-03-11T09:00:00.000Z");
    expect(f.runs(id)[0]).toMatchObject({ status: "skipped", reasonCode: "quota_unverified", taskId: null, quota: { verified: false } });
    expect(f.automations.get(id)).toMatchObject({ status: "active", consecutiveFailures: 0 });
    expect(f.store.listTasks()).toEqual([]);
    expect(f.run).not.toHaveBeenCalled();
    f.automations.update(id, { limits: { allowUnverifiedQuota: true } }, 1);
    await f.tickAt("2026-03-12T09:00:00.000Z");
    expect(f.runs(id)[0]).toMatchObject({ status: "completed", quota: { verified: false } });
  });

  it("no Automático, só usa um provedor com cota confirmada", async () => {
    const f = await fixture();
    f.automations.start(0);
    const { id } = f.active({ provider: "auto" });
    f.quota.mockImplementation(async (provider) => provider === "codex" ? free : { windows: null, budgetUsedPercent: null });
    await f.tickAt("2026-03-10T09:00:00.000Z");
    expect(f.calls.map(({ provider }) => provider)).toEqual(["codex"]);
    expect(f.runs(id)[0]).toMatchObject({ status: "completed", provider: "codex", quota: { provider: "codex", verified: true } });
  });

  it("no Automático, passa a outro provedor admitido quando o primeiro não chegou a iniciar", async () => {
    const f = await fixture();
    f.automations.start(0);
    const { id } = f.active({ provider: "auto" });
    f.run.mockImplementationOnce(async (provider) => ({ provider, status: "error", response: "", durationMs: 1, error: "Falta autenticação.", notStarted: true }));
    await f.tickAt("2026-03-10T09:00:00.000Z");
    expect(f.run).toHaveBeenCalledTimes(2);
    const [first, second] = f.run.mock.calls;
    expect(second![0]).not.toBe(first![0]);
    expect(second![1]).toMatchObject({ restricted: true, prompt: first![1].prompt });
    expect(f.runs(id)[0]).toMatchObject({ status: "completed", provider: second![0], reasonCode: null });
  });

  it("confere a cota de novo depois da fila", async () => {
    const f = await fixture();
    f.automations.start(0);
    f.executor.setExecutionLimits(1, {});
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    f.run.mockImplementationOnce(async (provider) => { await gate; return { provider, status: "success", response: "", durationMs: 1 }; });
    await f.executor.start(f.service.createTask({ projectId: f.project.id, title: "Manual", prompt: "Implementar" }).id, "claude");
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    const { id } = f.active();
    try {
      f.at("2026-03-10T09:00:00.000Z");
      f.automations.tick();
      await vi.waitFor(() => expect(f.runs(id)[0]?.status).toBe("running"));
      f.quota.mockResolvedValue({ windows: [{ name: "conta", usedPercent: 99, resetAt: null, durationMinutes: 300 }], budgetUsedPercent: null });
      f.at("2026-03-10T09:30:00.000Z");
    } finally { release(); }
    await f.tickAt("2026-03-10T09:30:00.000Z");
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.runs(id)[0]).toMatchObject({ status: "skipped", reasonCode: "quota" });
    expect(f.automations.get(id).consecutiveFailures).toBe(0);
  });

  it("pausa após falhas seguidas; um sucesso zera a contagem", async () => {
    const f = await fixture();
    f.automations.start(0);
    const { id } = f.active({ limits: { maxConsecutiveFailures: 2 } });
    const failure = async (provider: string): Promise<AgentRunResult> => ({ provider, status: "error", response: "", durationMs: 1, error: "falha simulada" });
    f.run.mockImplementationOnce(failure);
    await f.tickAt("2026-03-10T09:00:00.000Z");
    expect(f.automations.get(id)).toMatchObject({ status: "active", consecutiveFailures: 1, lastRun: { status: "failed" } });
    await f.tickAt("2026-03-11T09:00:00.000Z");
    expect(f.automations.get(id).consecutiveFailures).toBe(0);
    f.run.mockImplementationOnce(failure).mockImplementationOnce(failure);
    await f.tickAt("2026-03-12T09:00:00.000Z");
    await f.tickAt("2026-03-13T09:00:00.000Z");
    expect(f.automations.get(id)).toMatchObject({ status: "paused", nextRunAt: null, consecutiveFailures: 2, statusReason: expect.stringContaining("2 falhas seguidas") });
    await f.tickAt("2026-03-14T09:00:00.000Z");
    expect(f.run).toHaveBeenCalledTimes(4);
    expect(f.automations.activate(id)).toMatchObject({ status: "active", consecutiveFailures: 0 });
  });

  it("um perfil de autonomia no projeto impede a execução, sem afrouxar o modo restrito", async () => {
    const f = await fixture();
    f.automations.start(0);
    f.store.saveAutonomy(f.project.id, { profile: "supervised", rules: {}, paths: [] });
    const { id } = f.active();
    await f.tickAt("2026-03-10T09:00:00.000Z");
    expect(f.run).not.toHaveBeenCalled();
    expect(f.runs(id)[0]).toMatchObject({ status: "failed", reason: expect.stringContaining("perfil de autonomia") });
    expect(f.store.listTasks()[0]?.status).toBe("cancelled");
  });

  it("recusa a permissão sem resposta no prazo e cancela quando não há opção de recusa", async () => {
    const f = await fixture();
    const answers: Array<string | null> = [];
    const ask = (options: Array<{ id: string; name: string; kind: string }>) => async (provider: string, request: AgentRunRequest): Promise<AgentRunResult> => {
      answers.push(await request.onPermission!({ sessionId: "s", toolCallId: "t", title: "Escrever", options }));
      return { provider, status: "success", response: "", durationMs: 1 };
    };
    const allow = { id: "sim", name: "Permitir", kind: "allow_once" };
    const expired = vi.fn();
    const turn = { admit: async () => null, permissionTimeoutMs: 20, permissionExpired: expired };
    const start = async () => {
      const task = f.service.createTask({ projectId: f.project.id, title: "Teste", prompt: "Analise", kind: "research" });
      await f.executor.startUnattended(task.id, "codex", undefined, turn);
      await vi.waitFor(() => expect(f.executor.hasActiveRuns()).toBe(false), { timeout: 5_000 });
      return f.store.getTask(task.id)?.status;
    };
    f.run.mockImplementationOnce(ask([allow, { id: "nao", name: "Recusar", kind: "reject_once" }]));
    expect(await start()).toBe("completed");
    f.run.mockImplementationOnce(ask([allow]));
    expect(await start()).toBe("cancelled");
    expect(answers).toEqual(["nao", null]);
    expect(expired).toHaveBeenCalledTimes(2);
  });
});

describe("API local", () => {
  it("expõe criação, edição, estado, disparo e histórico com validação", async () => {
    const f = await fixture();
    f.automations.start(0);
    const server = createControlRoomApi({ service: f.service, executor: f.executor, automations: f.automations });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.unshift(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
    const { port } = server.address() as { port: number };
    const root = `http://127.0.0.1:${port}/api/control-room/automations`;
    const post = (path: string, body: unknown = {}) => fetch(root + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    const response = await post("", f.input());
    expect(response.status).toBe(201);
    const { id } = await response.json() as AutomationView;
    expect((await post("", f.input({ provider: "claude", lean: true }))).status).toBe(409);
    expect((await post("", f.input({ lean: "sim" }))).status).toBe(400);
    expect((await post("", f.input({ areaId: "a" }))).status).toBe(400);
    expect((await post("", f.input({ projectId: "outro" }))).status).toBe(404);
    expect((await post(`/${id}`, { name: "Sem revisão" })).status).toBe(400);
    expect((await post(`/${id}`, { name: "Antiga", revision: 7 })).status).toBe(409);
    expect(await (await post(`/${id}`, { name: "Nova", revision: 1 })).json()).toMatchObject({ name: "Nova", revision: 2 });
    expect((await post(`/${id}/pause`)).status).toBe(409);
    expect(await (await post(`/${id}/activate`)).json()).toMatchObject({ status: "active" });
    expect((await post(`/${id}/run`, { provider: "claude" })).status).toBe(400);
    expect((await post(`/${id}/run`)).status).toBe(202);
    await f.tickAt("2026-03-10T08:00:05.000Z");
    expect(await (await fetch(`${root}/${id}/runs?limit=10`)).json()).toMatchObject([{ status: "completed", trigger: "manual", usage: { total: 15 } }]);
    expect((await fetch(`${root}/${id}/runs?limit=0`)).status).toBe(400);
    expect(await (await fetch(`${root}?projectId=${f.project.id}`)).json()).toMatchObject([{ id, lastRun: { status: "completed" } }]);
    expect((await fetch(`${root}?projectId=outro`)).status).toBe(404);
    expect((await fetch(`${root}/inexistente`)).status).toBe(404);
    expect(await (await post("", f.input({ lean: true }))).json()).toMatchObject({ lean: true });
  });
});
