import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { smokeGoalExecution, type GoalExecutionSmokeOptions } from "../scripts/goal-execution-smoke.js";
import { taskKinds, type AgentAdapter, type AgentRunRequest, type AgentRunResult } from "../src/core/contracts.js";
import { descriptorOf } from "./helpers.js";

describe("smoke da execução com agente simulado", () => {
  let temporary: string;
  let authenticated: boolean;
  let models: Array<{ id: string; name: string }>;
  let run: ReturnType<typeof vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>>;
  const answer = (change: Partial<AgentRunResult> = {}): AgentRunResult => ({ provider: "claude", status: "success", response: "RESPOSTA PRIVADA", durationMs: 5, usage: { total: 300 }, ...change });
  const reads = async ({ cwd }: AgentRunRequest) => answer({ response: `PRIVADA ${readFileSync(join(cwd, "nota.md"), "utf8")}` });

  beforeEach(() => {
    temporary = mkdtempSync(join(tmpdir(), "eleazar-teste-smoke-"));
    authenticated = true;
    models = [{ id: "opus", name: "Opus" }, { id: "haiku", name: "Haiku" }];
    run = vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>(reads);
  });
  afterEach(() => { rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  function smoke(change: Partial<GoalExecutionSmokeOptions> = {}, id = "claude", fields: object = { areaExecution: true, supportsAutonomy: true }) {
    const adapter: AgentAdapter = {
      provider: id, supportedTasks: new Set(taskKinds), run: (request) => run(request),
      health: async () => ({ provider: id, available: true, authenticated: true, detail: "teste" }),
      verify: async () => ({ provider: id, connected: true, authenticated, detail: "conta@privada", models, defaultModel: "opus", checkedAt: "2026-01-10T12:00:00.000Z" })
    };
    return smokeGoalExecution({ registration: { descriptor: descriptorOf("sample-agent", { id, ...fields }), adapter }, endProcesses: async () => true,
      signal: new AbortController().signal, timeoutMinutes: 3, temporary, ...change });
  }

  it("envia um prompt só de leitura, confere consumo e resultado, conclui e limpa tudo", async () => {
    const before = process.env.TEMP;
    const report = await smoke();
    expect(report.checks).toEqual(Object.fromEntries(Object.keys(report.checks).map((name) => [name, true])));
    expect(report).toMatchObject({ ok: true, reason: null, model: "haiku", promptsSent: 1, tokens: 300 });
    expect(run).toHaveBeenCalledOnce();
    const request = run.mock.calls[0]![0];
    expect(request).toMatchObject({ model: "haiku", autonomy: { rules: { read: "allow", create: "deny", edit: "deny" } } });
    expect(request.timeoutMs).toBeLessThanOrEqual(180_000);
    expect(readdirSync(temporary)).toEqual([]);
    expect(process.env.TEMP).toBe(before);
    for (const secret of ["PRIVAD", "conta@", temporary]) expect(JSON.stringify(report)).not.toContain(secret);
  });

  it("não envia sem Claude restrito, sem login ou sem Haiku", async () => {
    expect(await smoke({}, "outro")).toMatchObject({ ok: false, reason: "not_eligible" });
    expect(await smoke({}, "claude", { areaExecution: false, supportsAutonomy: true })).toMatchObject({ ok: false, reason: "not_eligible" });
    models = [{ id: "opus", name: "Opus" }];
    expect(await smoke()).toMatchObject({ ok: false, reason: "model_unavailable" });
    authenticated = false;
    expect(await smoke()).toMatchObject({ ok: false, reason: "not_authenticated", promptsSent: 0 });
    expect(run).not.toHaveBeenCalled();
    expect(readdirSync(temporary)).toEqual([]);
  });

  it("não repete depois de falha, não aceita resposta sem o código e não repassa o erro", async () => {
    run.mockResolvedValueOnce(answer({ status: "error", error: "C:/PRIVADO" }));
    const failed = await smoke();
    expect(failed).toMatchObject({ ok: false, reason: "execution_failed", promptsSent: 1 });
    expect(JSON.stringify(failed)).not.toContain("PRIVADO");
    run.mockResolvedValueOnce(answer());
    expect(await smoke()).toMatchObject({ ok: false, reason: "answerHasCode", promptsSent: 1 });
    expect(run).toHaveBeenCalledTimes(2);
    expect(readdirSync(temporary)).toEqual([]);
  });

  it("reprova consumo ausente, escrita no projeto e processo vivo", async () => {
    run.mockImplementationOnce(async (request) => ({ ...await reads(request), usage: {} }));
    expect(await smoke()).toMatchObject({ ok: false, tokens: null, checks: { consumptionRecorded: false } });
    run.mockImplementationOnce(async (request) => {
      const result = await reads(request);
      writeFileSync(join(request.cwd, "extra.md"), "x");
      return result;
    });
    expect(await smoke()).toMatchObject({ ok: false, reason: "projectUntouched" });
    expect(await smoke({ endProcesses: async () => false })).toMatchObject({ ok: false, reason: "processesEnded" });
  });

  it("interrompe o turno no tempo total e ainda limpa", async () => {
    const stop = new AbortController();
    run.mockImplementationOnce((request) => new Promise((resolve) => {
      request.signal!.addEventListener("abort", () => { resolve(answer({ status: "error" })); }, { once: true });
      stop.abort();
    }));
    expect(await smoke({ signal: stop.signal })).toMatchObject({ ok: false, reason: "interrupted", promptsSent: 1, checks: { executionEnded: true, folderRemoved: true } });
    expect(readdirSync(temporary)).toEqual([]);
  });
});
