import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createGoalExecution, type GoalExecution } from "../src/control-room/goal-execution.js";
import { LocalGoalPlanService } from "../src/control-room/goal-plans.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import { taskKinds, type AgentAdapter, type AgentRunRequest, type AgentRunResult, type ProviderQuotaSignal } from "../src/core/contracts.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { LocalProject } from "../src/core/control-room.js";
import { completeGoalNight, defaultGoalNight, goalNightPhase, goalNightReserveIssue, goalNightWindow } from "../src/core/goal-night.js";
import { ProviderRegistry } from "../src/core/provider-registry.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { descriptorOf } from "./helpers.js";

const ids = ["sample-agent", "claude"];
/** 02:00 in São Paulo. */
const begin = "2026-01-10T05:00:00.000Z";
const at = (time: string) => new Date(`2026-01-10T${time}.000Z`);
const status = (statusCode: number) => expect.objectContaining({ statusCode });

describe("regras da Madrugada", () => {
  it("o corte é o próximo 06h de São Paulo depois do início e não se move", () => {
    const night = (start: string) => goalNightWindow(defaultGoalNight, new Date(start));
    expect(night(begin)).toEqual({ prepareAt: "2026-01-10T08:40:00.000Z", lastOperationAt: "2026-01-10T08:50:00.000Z", cutoffAt: "2026-01-10T09:00:00.000Z" });
    // 23:00 of the day before, and exactly at the cutoff.
    expect(night("2026-01-10T02:00:00.000Z").cutoffAt).toBe("2026-01-10T09:00:00.000Z");
    expect(night("2026-01-10T09:00:00.000Z").cutoffAt).toBe("2026-01-11T09:00:00.000Z");
    const window = night(begin);
    expect(["08:39:59", "08:40:00", "08:50:00", "09:00:00"].map((time) => goalNightPhase(window, at(time)))).toEqual(["open", "preparing", "closing", "over"]);
  });

  it("a reserva precisa ser conhecida e vale para a pior janela", () => {
    const issue = (quota: ProviderQuotaSignal | null) => goalNightReserveIssue(completeGoalNight(), quota);
    expect(issue({ usedPercent: 85, source: "account" })).toBeNull();
    expect(issue({ usedPercent: 85.1, source: "account" })).toContain("15%");
    expect(issue({ usedPercent: 10, source: "budget", blocked: true })).not.toBeNull();
    expect(issue({ usedPercent: 10, source: "account", unconfirmed: true })).not.toBeNull();
    expect(issue(null)).not.toBeNull();
  });
});

describe("execução da Madrugada", () => {
  let home: string;
  let store: SqliteControlRoomStore;
  let goals: LocalGoalService;
  let plans: LocalGoalPlanService;
  let execution: GoalExecution;
  let project: LocalProject;
  let now: Date;
  let quota: (provider: string) => ProviderQuotaSignal | null;
  let asked: Array<readonly string[]>;
  let run: ReturnType<typeof vi.fn<(provider: string, request: AgentRunRequest) => Promise<AgentRunResult>>>;
  const answer = (change: Partial<AgentRunResult> = {}): AgentRunResult => ({ provider: "claude", status: "success", response: "Feito", durationMs: 5, usage: { total: 100 }, ...change });

  beforeEach(async () => {
    now = new Date(begin);
    quota = () => ({ usedPercent: 20, source: "budget" });
    asked = [];
    home = await mkdtemp(join(tmpdir(), "eleazar-madrugada-"));
    await mkdir(join(home, "um"));
    await writeFile(join(home, "um", "guia.md"), "conteúdo");
    store = new SqliteControlRoomStore(join(home, "dados", "control-room.sqlite"));
    const service = new ControlRoomService(store);
    project = service.registerProject({ name: "Um", directories: [{ path: join(home, "um") }] });
    run = vi.fn<(provider: string, request: AgentRunRequest) => Promise<AgentRunResult>>(async () => answer());
    const registry = new ProviderRegistry(ids.map((provider) => {
      const adapter: AgentAdapter = { provider, supportedTasks: new Set(taskKinds), run: (request) => run(provider, request),
        health: async () => ({ provider, available: true, authenticated: true, detail: "teste" }),
        verify: async () => ({ provider, connected: true, authenticated: true, detail: "teste", models: [{ id: "small", name: "Small" }], defaultModel: "small", checkedAt: begin }) };
      return { descriptor: descriptorOf(provider, { areaExecution: true, supportsAutonomy: true }), adapter };
    }));
    const options = { store: store.goals, service, providers: () => ids, now: () => now };
    goals = new LocalGoalService(options);
    plans = new LocalGoalPlanService({ ...options, goals });
    execution = createGoalExecution({ goals, plans, store: store.goals, runs: store.goalRuns, service, registry, consumption: store.consumption, quota: (id) => quota(id),
      routing: { previewRouting: async (_scope, limits) => {
        asked.push(limits!.providers);
        return { selected: { provider: limits!.providers[0]!, model: "small" }, reason: "", estimate: { suspended: null } } as never;
      } }, approvals: "operator", tickMs: 5, now: () => now });
  });
  afterEach(async () => {
    await execution.executor.closeAll();
    store.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const input = (night?: object) => ({ title: "Meta", objective: "Objetivo", projectId: project.id, areaIds: [], priority: "normal",
    criteria: [{ id: "guia", description: "Guia", kind: "file", directoryId: null, path: "guia.md", expectation: "exists" }],
    limits: { deadline: "2026-01-12T00:00:00.000Z", maxTokens: 100_000, maxAttempts: 50, maxStepsWithoutProgress: 20 },
    allowedProviders: ids, routingStrategy: "balanced", autonomyProfile: "automatic", permissions: { preset: "night", ...(night ? { night } : {}) } });
  function approved(night?: object, suggested: object | null = { provider: "claude", model: "small" }): string {
    const draft = goals.create(input(night));
    const { revision } = plans.move(draft.id, "planning", { expectedRevision: draft.revision });
    const step = (id: string, dependsOn: string[]) => ({ id, title: `Etapa ${id}`, description: "Descrição", instructions: id === "a" ? "Ler o guia e listar os tópicos" : "Conferir se os tópicos listados estão no guia", projectId: project.id, areaIds: [], dependsOn,
      goalCriterionIds: ["guia"], criteria: [], suggested, estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: 10_000, maxDurationMinutes: 60, maxAttempts: 9 },
      permissions: { create: false, edit: false, targets: [] }, priority: "normal" });
    const view = plans.save(draft.id, { expectedRevision: revision, previousVersion: null, plan: { summary: "Resumo", steps: [step("a", []), step("b", ["a"])] } });
    plans.decide(draft.id, { expectedRevision: view.goal.revision, planVersion: 1, definitionVersion: 1, decision: "approved" });
    return draft.id;
  }
  const body = (id: string, change: object = {}) =>
    ({ requestId: randomUUID(), expectedRevision: goals.get(id).revision, planVersion: 1, definitionVersion: 1, confirmExternal: true, confirmAttended: true, ...change });
  async function start(id: string): Promise<void> {
    execution.controls.start(id, body(id));
    await execution.executor.settled(id);
  }

  it("só começa com o acompanhamento confirmado e termina com um resumo que sai dos registros", async () => {
    const id = approved();
    expect(() => execution.controls.start(id, body(id, { confirmAttended: false }))).toThrow(status(409));
    expect(run).not.toHaveBeenCalled();
    await start(id);
    expect(goals.get(id).status).toBe("completed");
    expect(execution.controls.view(id).night).toMatchObject({ phase: "open", unattended: false, extraCredits: "not_verified", window: { cutoffAt: "2026-01-10T09:00:00.000Z" },
      summary: { status: "completed", steps: { completed: 2, total: 2 }, attempts: { sent: 2, failed: 0 }, tokens: { reported: 200, complete: true } } });
  });

  it("na preparação conclui a etapa em andamento e não envia a próxima", async () => {
    run.mockImplementationOnce(async () => { now = at("08:41:00"); return answer(); });
    const id = approved();
    await start(id);
    expect(run).toHaveBeenCalledOnce();
    expect(store.goalRuns.listGoalStepAttempts(id)).toMatchObject([{ stepId: "a", state: "completed" }]);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("05:40") });
    expect(execution.controls.view(id).night).toMatchObject({ phase: "preparing", summary: { steps: { completed: 1, total: 2 } } });
  });

  it("depois das 05:50 recusa ações e não verifica, sem perder a resposta", async () => {
    run.mockImplementationOnce(async (_provider, request) => {
      expect(() => { request.assertAreaScope!(); }).not.toThrow();
      now = at("08:50:00");
      expect(() => { request.assertAreaScope!(); }).toThrow("05:50");
      return answer();
    });
    const id = approved();
    await start(id);
    expect(store.goalRuns.listGoalStepAttempts(id)).toMatchObject([{ state: "verifying" }]);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("05:50") });
  });

  it("interrompe o turno antes das 06h", async () => {
    // Close enough for the cutoff, and not the 60 minutes of the step, to limit the turn.
    now = at("08:30:00");
    run.mockImplementationOnce((_provider, request) => new Promise((resolve) => {
      expect(request.timeoutMs).toBeLessThanOrEqual(30 * 60_000 - 30_000);
      request.signal!.addEventListener("abort", () => { resolve(answer({ status: "error", response: "" })); }, { once: true });
      now = at("08:59:30");
    }));
    const id = approved();
    await start(id);
    expect(store.goalRuns.listGoalStepAttempts(id)).toMatchObject([{ state: "interrupted", tokens: 100 }]);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("06:00") });
  });

  it("limita cada etapa a três envios", async () => {
    run.mockImplementation(async () => answer({ status: "error", response: "" }));
    const id = approved();
    await start(id);
    for (let count = 2; count <= 4; count += 1) {
      const { next } = execution.controls.view(id);
      execution.controls.resume(id, body(id, { confirmResume: true, retryAttemptId: next!.action === "retry" ? next!.attemptId : null }));
      await execution.executor.settled(id);
    }
    expect(run).toHaveBeenCalledTimes(3);
    expect(goals.get(id).statusReason).toContain("limite de 3");
  });

  it("abaixo da reserva nada é enviado", async () => {
    quota = () => ({ usedPercent: 86, source: "budget" });
    const id = approved();
    await start(id);
    expect(run).not.toHaveBeenCalled();
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("reserva de 15%") });
  });

  it("a preferência só ordena, e o outro agente entra quando o preferido não pode", async () => {
    await start(approved({ preferredProvider: "claude" }, null));
    expect(asked[0]).toEqual(["claude"]);
    expect(run.mock.calls.map(([provider]) => provider)).toEqual(["claude", "claude"]);
    run.mockClear();
    quota = (provider) => provider === "claude" ? null : { usedPercent: 20, source: "budget" };
    await start(approved({ preferredProvider: "claude" }, null));
    expect(run.mock.calls.map(([provider]) => provider)).toEqual(["sample-agent", "sample-agent"]);
  });

  it("a configuração só restringe os limites", () => {
    expect(goals.create(input({ cutoffAt: "05:00", lastOperationAt: "04:50", prepareAt: "04:30", minReservePercent: 30, maxAttempts: 1 })).definition.permissions)
      .toMatchObject({ preset: "night", night: { cutoffAt: "05:00", maxAttempts: 1 } });
    for (const night of [{ cutoffAt: "06:01" }, { cutoffAt: "05:45" }, { prepareAt: "05:55" }, { lastOperationAt: "06:00" }, { minReservePercent: 14 }, { maxAttempts: 4 }, { maxAttempts: 0 },
      { preferredProvider: "codex" }, { extraCredits: true }]) {
      expect(() => goals.create(input(night)), JSON.stringify(night)).toThrow(status(400));
    }
    expect(() => goals.create({ ...input(), permissions: { preset: "development", night: {} } })).toThrow(status(400));
  });
});
