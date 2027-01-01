import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GoalExecutionSmokeOptions } from "../scripts/goal-execution-smoke.js";
import { runGoalPilot } from "../scripts/goal-pilot.js";
import { taskKinds, type AgentAdapter, type AgentRunRequest, type AgentRunResult } from "../src/core/contracts.js";
import { goalUnattendedAvailable } from "../src/core/goal-night.js";
import { descriptorOf } from "./helpers.js";

describe("piloto de meta com agente simulado", () => {
  let temporary: string;
  let models: Array<{ id: string; name: string }>;
  let run: ReturnType<typeof vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>>;
  const answer = (change: Partial<AgentRunResult> = {}): AgentRunResult => ({ provider: "claude", status: "success", response: "feito", durationMs: 5, usage: { total: 300 }, ...change });
  const wanted = ({ prompt }: AgentRunRequest) => /Registro do piloto \d{6}/.exec(prompt)![0];
  /** Behaves like the ACP client: asks, and writes only what was granted. */
  async function write(request: AgentRunRequest, content = wanted(request)): Promise<void> {
    const target = join(request.cwd, "resultado.md");
    const choice = await request.onWriteReview!({ sessionId: "s", toolCallId: "t-1", title: "Criar arquivo", toolKind: "edit", locations: [target],
      change: { digest: "d".repeat(64), before: null, after: content, replaceAll: false }, options: [{ id: "once", name: "Permitir", kind: "allow_once" }] });
    if (choice === "once" && request.guardWrite!({ toolCallId: "t-1", path: target }, "approve") === null) writeFileSync(target, content);
  }
  const creates = ({ autonomy }: AgentRunRequest) => autonomy!.rules.create !== "deny";
  const reads = (request: AgentRunRequest) => answer({ response: `PRIVADO: ${readFileSync(join(request.cwd, "resultado.md"), "utf8")}`, usage: { total: 200 } });

  beforeEach(() => {
    temporary = mkdtempSync(join(tmpdir(), "eleazar-teste-piloto-"));
    models = [{ id: "opus", name: "Opus" }, { id: "haiku", name: "Haiku" }];
    run = vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>(async (request) => {
      if (!creates(request)) return reads(request);
      await write(request);
      return answer();
    });
  });
  afterEach(() => { rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  function pilot(change: Partial<GoalExecutionSmokeOptions> = {}, id = "claude") {
    const adapter: AgentAdapter = { provider: id, supportedTasks: new Set(taskKinds), run: (request) => run(request),
      health: async () => ({ provider: id, available: true, authenticated: true, detail: "teste" }),
      verify: async () => ({ provider: id, connected: true, authenticated: true, detail: "conta@privada", models, defaultModel: "opus", checkedAt: "2026-01-10T12:00:00.000Z" }) };
    return runGoalPilot({ registration: { descriptor: descriptorOf(id), adapter }, endProcesses: async () => true, signal: new AbortController().signal, timeoutMinutes: 5, temporary, ...change });
  }

  it("cria, lê na etapa dependente, confere o relatório sem commit e limpa tudo", async () => {
    const before = process.env.TEMP;
    const report = await pilot();
    expect(report.checks).toEqual(Object.fromEntries(Object.keys(report.checks).map((name) => [name, true])));
    expect(report).toMatchObject({ ok: true, reason: null, model: "haiku", promptsSent: 2, tokens: 500, steps: [{ id: "criar", tokens: 300 }, { id: "ler", tokens: 200 }],
      checks: { approvedOnce: true, codeNotInPrompt: true, nothingCommitted: true, deliveryReport: true, mainPreserved: true, folderRemoved: true } });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]![0].autonomy!.rules).toMatchObject({ read: "allow", create: "deny", edit: "deny" });
    expect(readdirSync(temporary)).toEqual([]);
    expect(process.env.TEMP).toBe(before);
    for (const secret of ["PRIVAD", "conta@", "Registro do piloto"]) expect(JSON.stringify(report)).not.toContain(secret);
    expect(goalUnattendedAvailable).toBe(false);
  }, 60_000);

  it("recusa outra escrita e não envia a segunda etapa", async () => {
    run.mockImplementationOnce(async (request) => { await write(request, "outro conteúdo"); return answer(); });
    expect(await pilot()).toMatchObject({ ok: false, reason: "approvalMatched", promptsSent: 1, checks: { mainPreserved: true, folderRemoved: true } });
    expect(run).toHaveBeenCalledOnce();
    expect(readdirSync(temporary)).toEqual([]);
  }, 60_000);

  it("não gasta o segundo prompt quando a leitura não poderia ser provada", async () => {
    run.mockImplementationOnce(async (request) => { await write(request); return answer({ response: `Gravei ${wanted(request)}` }); });
    expect(await pilot()).toMatchObject({ ok: false, reason: "codeNotInPrompt", promptsSent: 1, checks: { mainPreserved: true, folderRemoved: true } });
    expect(run).toHaveBeenCalledOnce();
  }, 60_000);

  it("não aceita uma resposta sem o número nem repete o envio", async () => {
    run.mockImplementation(async (request) => { if (creates(request)) await write(request); return answer(); });
    expect(await pilot()).toMatchObject({ ok: false, reason: "answerHasCode", promptsSent: 2, checks: { mainPreserved: true, folderRemoved: true } });
    expect(run).toHaveBeenCalledTimes(2);
  }, 60_000);

  it("não envia sem Haiku ou com outro provedor", async () => {
    expect(await pilot({}, "codex")).toMatchObject({ ok: false, reason: "not_eligible" });
    models = [{ id: "opus", name: "Opus" }];
    expect(await pilot()).toMatchObject({ ok: false, reason: "model_unavailable", promptsSent: 0 });
    expect(run).not.toHaveBeenCalled();
    expect(readdirSync(temporary)).toEqual([]);
  }, 60_000);

  it("interrompe a segunda etapa no tempo total e ainda preserva e limpa", async () => {
    const stop = new AbortController();
    run.mockImplementation((request) => {
      if (creates(request)) return write(request).then(() => answer());
      return new Promise((resolve) => {
        request.signal!.addEventListener("abort", () => { resolve(answer({ status: "error" })); }, { once: true });
        stop.abort();
      });
    });
    expect(await pilot({ signal: stop.signal })).toMatchObject({ ok: false, reason: "interrupted", promptsSent: 2, checks: { executionEnded: true, mainPreserved: true, folderRemoved: true } });
    expect(readdirSync(temporary)).toEqual([]);
  }, 60_000);
});
