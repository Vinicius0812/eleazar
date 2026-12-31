import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { smokeGoalPlanner, type GoalPlannerSmokeOptions } from "../scripts/goal-planner-smoke.js";
import { taskKinds, type AgentAdapter, type AgentRunRequest, type AgentRunResult } from "../src/core/contracts.js";
import { descriptorOf } from "./helpers.js";

describe("smoke do planejador com agente simulado", () => {
  let temporary: string;
  let authenticated: boolean;
  let run: ReturnType<typeof vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>>;
  const endProcesses = vi.fn(async () => true);
  const step = (change: object = {}) => ({ id: "ler", title: "Ler a pasta", description: "Conferir", instructions: "Listar a pasta", kind: "analysis", areaIds: [], dependsOn: [], goalCriterionIds: ["relato"],
    criteria: [], permissions: { create: false, edit: false, targets: [] }, priority: "normal", ...change });
  const answer = (change: Partial<AgentRunResult> = {}, steps: unknown[] = [step({ kind: taskKinds[0] })]): AgentRunResult =>
    ({ provider: "claude", status: "success", response: JSON.stringify({ summary: "RESPOSTA PRIVADA", steps }), durationMs: 5, usage: { total: 300 }, ...change });

  beforeEach(() => {
    temporary = mkdtempSync(join(tmpdir(), "eleazar-teste-smoke-"));
    authenticated = true;
    endProcesses.mockClear();
    run = vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>(async () => answer());
  });
  afterEach(() => { rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  function smoke(change: Partial<GoalPlannerSmokeOptions> = {}, tools: object = { supportsToolDenial: true }) {
    const adapter: AgentAdapter = {
      provider: "claude", supportedTasks: new Set(taskKinds), run: (request) => run(request),
      health: async () => ({ provider: "claude", available: true, authenticated: true, detail: "teste" }),
      verify: async () => ({ provider: "claude", connected: true, authenticated, detail: "conta@privada", models: [{ id: "opus", name: "Opus" }, { id: "haiku", name: "Haiku" }], defaultModel: "opus", checkedAt: "2026-01-10T12:00:00.000Z" })
    };
    return smokeGoalPlanner({ registration: { descriptor: descriptorOf("sample-agent", { id: "claude", ...tools }), adapter }, endProcesses, signal: new AbortController().signal, timeoutMinutes: 3, temporary, ...change });
  }

  it("envia um prompt, confere consumo e versão, aprova sem executar e limpa tudo", async () => {
    const before = process.env.TEMP;
    const report = await smoke();
    expect(report).toMatchObject({ ok: true, reason: null, model: "haiku", promptsSent: 1, planVersion: 1, steps: 1, tokens: 300 });
    expect(Object.keys(report.checks)).toHaveLength(11);
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![0]).toMatchObject({ tools: "deny", model: "haiku", timeoutMs: 180_000 });
    expect(endProcesses).toHaveBeenCalledOnce();
    expect(readdirSync(temporary)).toEqual([]);
    expect(process.env.TEMP).toBe(before);
    for (const secret of ["PRIVAD", "conta@", temporary]) expect(JSON.stringify(report)).not.toContain(secret);
  });

  it("não envia sem login, sem o modelo pedido ou sem sessão sem ferramentas", async () => {
    expect(await smoke({}, {})).toMatchObject({ ok: false, reason: "not_eligible" });
    expect(await smoke({ model: "ausente" })).toMatchObject({ ok: false, reason: "model_unavailable" });
    authenticated = false;
    expect(await smoke()).toMatchObject({ ok: false, reason: "not_authenticated", promptsSent: 0 });
    expect(run).not.toHaveBeenCalled();
    expect(readdirSync(temporary)).toEqual([]);
  });

  it("não repete depois de falha e não repassa o erro do provedor", async () => {
    run.mockResolvedValueOnce(answer({ status: "error", error: "C:/PRIVADO" }));
    const report = await smoke();
    expect(report).toMatchObject({ ok: false, reason: "planning_failed", promptsSent: 1 });
    expect(JSON.stringify(report)).not.toContain("PRIVADO");
    expect(run).toHaveBeenCalledOnce();
    expect(readdirSync(temporary)).toEqual([]);
  });

  it("reprova quando o consumo não foi informado", async () => {
    run.mockResolvedValueOnce(answer({ usage: {} }));
    expect(await smoke()).toMatchObject({ ok: false, reason: "consumptionRecorded", tokens: null });
  });

  it("interrompe o turno no tempo total e ainda limpa", async () => {
    const stop = new AbortController();
    run.mockImplementationOnce((request) => new Promise((resolve) => {
      request.signal!.addEventListener("abort", () => resolve(answer({ status: "error" })), { once: true });
      stop.abort();
    }));
    expect(await smoke({ signal: stop.signal })).toMatchObject({ ok: false, reason: "interrupted", promptsSent: 1 });
    expect(readdirSync(temporary)).toEqual([]);
  });

  it("reprova a limpeza quando um processo fica vivo", async () => {
    expect(await smoke({ endProcesses: async () => false })).toMatchObject({ ok: false, reason: "processesEnded" });
  });
});
