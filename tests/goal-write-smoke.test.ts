import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GoalExecutionSmokeOptions } from "../scripts/goal-execution-smoke.js";
import { smokeGoalWrite } from "../scripts/goal-write-smoke.js";
import { taskKinds, type AgentAdapter, type AgentRunRequest, type AgentRunResult } from "../src/core/contracts.js";
import { descriptorOf } from "./helpers.js";

describe("smoke da escrita com agente simulado", () => {
  let temporary: string;
  let models: Array<{ id: string; name: string }>;
  let run: ReturnType<typeof vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>>;
  const answer = (change: Partial<AgentRunResult> = {}): AgentRunResult => ({ provider: "claude", status: "success", response: "RESPOSTA PRIVADA", durationMs: 5, usage: { total: 300 }, ...change });
  const wanted = ({ prompt }: AgentRunRequest) => /Escrita conferida \d{6}/.exec(prompt)![0];
  /** Behaves like the ACP client: asks, and writes only what was granted. */
  async function write(request: AgentRunRequest, path: string, content: string): Promise<void> {
    const target = join(request.cwd, path);
    const choice = await request.onWriteReview!({ sessionId: "s", toolCallId: `t-${path}`, title: "Criar arquivo", toolKind: "edit", locations: [target],
      change: { digest: "d".repeat(64), before: null, after: content, replaceAll: false }, options: [{ id: "once", name: "Permitir", kind: "allow_once" }] });
    if (choice === "once" && request.guardWrite!({ toolCallId: `t-${path}`, path: target }, "approve") === null) writeFileSync(target, content);
  }

  beforeEach(() => {
    temporary = mkdtempSync(join(tmpdir(), "eleazar-teste-smoke-escrita-"));
    models = [{ id: "opus", name: "Opus" }, { id: "haiku", name: "Haiku" }];
    run = vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>(async (request) => { await write(request, "resultado.md", `${wanted(request)}\n`); return answer(); });
  });
  afterEach(() => { rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  function smoke(change: Partial<GoalExecutionSmokeOptions> = {}, id = "claude") {
    const adapter: AgentAdapter = { provider: id, supportedTasks: new Set(taskKinds), run: (request) => run(request),
      health: async () => ({ provider: id, available: true, authenticated: true, detail: "teste" }),
      verify: async () => ({ provider: id, connected: true, authenticated: true, detail: "conta@privada", models, defaultModel: "opus", checkedAt: "2026-01-10T12:00:00.000Z" }) };
    return smokeGoalWrite({ registration: { descriptor: descriptorOf(id), adapter }, endProcesses: async () => true, signal: new AbortController().signal, timeoutMinutes: 3, temporary, ...change });
  }

  it("aprova uma única criação, confere auditoria, consumo e pasta principal, e limpa tudo", async () => {
    const before = process.env.TEMP;
    const report = await smoke();
    expect(report.checks).toEqual(Object.fromEntries(Object.keys(report.checks).map((name) => [name, true])));
    expect(report).toMatchObject({ ok: true, reason: null, model: "haiku", promptsSent: 1, tokens: 300, checks: { approvedOnce: true, mainPreserved: true, folderRemoved: true } });
    expect(run).toHaveBeenCalledOnce();
    expect(readdirSync(temporary)).toEqual([]);
    expect(process.env.TEMP).toBe(before);
    for (const secret of ["PRIVAD", "conta@", temporary, "Escrita conferida"]) expect(JSON.stringify(report)).not.toContain(secret);
  }, 30_000);

  it("recusa outro alvo ou conteúdo e não repete", async () => {
    run.mockImplementationOnce(async (request) => { await write(request, "resultado.md", "outro conteúdo"); return answer(); });
    expect(await smoke()).toMatchObject({ ok: false, reason: "approvalMatched", promptsSent: 1, checks: { mainPreserved: true, folderRemoved: true } });
    run.mockImplementationOnce(async (request) => { await write(request, "outro.md", wanted(request)); return answer(); });
    expect(await smoke()).toMatchObject({ ok: false, reason: "execution_failed", promptsSent: 1 });
    expect(run).toHaveBeenCalledTimes(2);
    expect(readdirSync(temporary)).toEqual([]);
  }, 30_000);

  it("não envia sem Haiku ou com outro provedor", async () => {
    expect(await smoke({}, "codex")).toMatchObject({ ok: false, reason: "not_eligible" });
    models = [{ id: "opus", name: "Opus" }];
    expect(await smoke()).toMatchObject({ ok: false, reason: "model_unavailable", promptsSent: 0 });
    expect(run).not.toHaveBeenCalled();
    expect(readdirSync(temporary)).toEqual([]);
  }, 30_000);

  it("interrompe no tempo total e ainda preserva e limpa", async () => {
    const stop = new AbortController();
    run.mockImplementationOnce((request) => new Promise((resolve) => {
      request.signal!.addEventListener("abort", () => { resolve(answer({ status: "error" })); }, { once: true });
      stop.abort();
    }));
    expect(await smoke({ signal: stop.signal })).toMatchObject({ ok: false, reason: "interrupted", promptsSent: 1, checks: { executionEnded: true, mainPreserved: true, folderRemoved: true } });
    expect(readdirSync(temporary)).toEqual([]);
  }, 30_000);
});
