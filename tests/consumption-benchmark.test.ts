import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { acpTokens, benchmarkRegistration, cliArguments, parseCliOutput, runBenchmark, type BenchmarkOptions } from "../scripts/consumption-paths.js";
import { acpEnvironment, leanAcpEnvironment } from "../src/adapters/codex-runtime.js";
import type { ProcessOptions, ProcessResult } from "../src/adapters/process-runner.js";
import type { ProviderQuotaReading } from "../src/core/automations.js";
import { taskKinds, type AgentAdapter, type AgentRunRequest, type AgentRunResult } from "../src/core/contracts.js";
import { probePrompt } from "../src/provider-probe.js";
import { descriptorOf } from "./helpers.js";

const folders: string[] = [];
afterEach(async () => { for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true, maxRetries: 5 }); });
const temporary = async () => {
  const folder = await mkdtemp(join(tmpdir(), "eleazar-consumo-"));
  folders.push(folder);
  return folder;
};

const lines = (...events: unknown[]) => events.map((event) => JSON.stringify(event)).join("\n");
const codexOutput = lines({ type: "thread.started", thread_id: "conta-secreta" },
  { type: "item.completed", item: { type: "agent_message", text: "OK" } },
  { type: "turn.completed", usage: { input_tokens: 19_000, cached_input_tokens: 4_000, output_tokens: 5, reasoning_output_tokens: 0 } });
const free: ProviderQuotaReading = { windows: [{ name: "conta", usedPercent: 10, resetAt: null, durationMinutes: 300 }], budgetUsedPercent: null };

/** Real database, router and executor. The adapter and the CLI are simulated: no process or model is started. */
async function fixture(provider = "codex", turn?: (request: AgentRunRequest) => Partial<AgentRunResult>) {
  const requests: AgentRunRequest[] = [];
  const models = [{ id: "gpt-6-luna", name: "Luna" }];
  const adapter: AgentAdapter = {
    provider, supportedTasks: new Set(taskKinds),
    health: async () => ({ provider, available: true, authenticated: true, version: "1.2.3", executablePath: "C:\\conta-secreta\\cli.exe", detail: "conta-secreta" }),
    verify: async () => ({ provider, connected: true, authenticated: true, detail: "conta-secreta", models, defaultModel: null, checkedAt: new Date().toISOString() }),
    catalog: async () => ({ runtime: { path: "fake", version: "1", source: "test" }, protocolVersion: 1, settings: [], defaultModel: null, models, capabilities: { loadSession: false } }),
    run: async (request) => {
      requests.push(request);
      return { provider, status: "success", response: "OK", durationMs: 1, usage: { input: 20_000, cacheRead: 0, output: 5, total: 20_005 }, ...turn?.(request) };
    }
  };
  const runner = vi.fn(async (_command: string, _args: readonly string[], _options?: ProcessOptions): Promise<ProcessResult> =>
    ({ exitCode: 0, stdout: codexOutput, stderr: "conta-secreta", durationMs: 1, timedOut: false }));
  const quota = vi.fn(async () => free);
  const stateFolder = await temporary();
  const run = (options: Partial<BenchmarkOptions> = {}) => runBenchmark({ provider, model: "gpt-6-luna", paths: ["cli", "acp", "eleazar"], variant: "current",
    allowUnverifiedQuota: false, signal: new AbortController().signal, ...options }, {
    registration: { descriptor: descriptorOf(provider), adapter }, runner, quota, stateFolder,
    createWorkspace: async () => {
      const cwd = await temporary();
      return { cwd, unchanged: async () => (await readdir(cwd)).length === 0, remove: async () => { await rm(cwd, { recursive: true, force: true }); return true; } };
    }
  });
  return { requests, runner, quota, run };
}

describe("benchmark de consumo", () => {
  it("envia um prompt por caminho, em modo restrito, e informa só números e códigos", async () => {
    const f = await fixture();
    const report = await f.run();
    expect(report).toMatchObject({ ok: true, reason: null, cliVersion: "1.2.3", turnsStarted: 3, contextDelta: { acpMinusCli: 1_000, eleazarMinusAcp: 0 } });
    expect(report.paths.map(({ path, status }) => [path, status])).toEqual([["cli", "measured"], ["acp", "measured"], ["eleazar", "measured"]]);
    expect(f.runner).toHaveBeenCalledTimes(1);
    expect(f.runner.mock.calls[0]![2]).toMatchObject({ stdin: probePrompt });
    expect(f.requests).toHaveLength(2);
    for (const request of f.requests) {
      expect(request).toMatchObject({ restricted: true, model: "gpt-6-luna", timeoutMs: 90_000 });
      expect(request.sessionId).toBeUndefined();
      expect(request).not.toHaveProperty("lean");
      expect(request.prompt).toContain(probePrompt);
    }
    expect(report.paths[2]!.promptChars).toBeGreaterThan(report.paths[1]!.promptChars!);
    expect(JSON.stringify(report)).not.toMatch(/conta-secreta|eleazar-consumo|Responda/);
  });

  it("mede a variante lean pelos mesmos caminhos do produto", async () => {
    const f = await fixture();
    expect(await f.run({ variant: "lean" })).toMatchObject({ ok: true, variant: "lean", turnsStarted: 3 });
    expect(f.runner.mock.calls[0]![1]).toContain("features.apps=false");
    expect(f.requests.map(({ lean, restricted }) => [lean, restricted])).toEqual([[true, true], [true, true]]);
  });

  it("não envia nada sem cota confirmada ou com modelo não anunciado", async () => {
    const f = await fixture();
    f.quota.mockResolvedValue({ windows: null, budgetUsedPercent: null });
    expect(await f.run()).toMatchObject({ ok: false, reason: "quota_unverified", turnsStarted: 0 });
    f.quota.mockResolvedValue({ windows: [{ ...free.windows![0]!, usedPercent: 90 }], budgetUsedPercent: null });
    expect(await f.run({ allowUnverifiedQuota: true })).toMatchObject({ ok: false, reason: "quota", turnsStarted: 0 });
    expect(await f.run({ model: "outro" })).toMatchObject({ ok: false, reason: "model_not_announced", turnsStarted: 0 });
    expect(f.runner).not.toHaveBeenCalled();
    expect(f.requests).toHaveLength(0);
  });

  it("para no primeiro caminho sem medida, sem nova tentativa", async () => {
    const f = await fixture("codex", (request) => {
      request.onUpdate?.({ sessionId: "s", kind: "tool_call", payload: {} });
      expect(request.signal?.aborted).toBe(true);
      return { status: "error", response: "", error: "C:\\conta-secreta" };
    });
    const report = await f.run();
    expect(report).toMatchObject({ ok: false, reason: "tool_activity", turnsStarted: 2 });
    expect(report.paths[2]).toMatchObject({ status: "skipped", reason: "previous_not_measured", turnStarted: false });
    expect(f.requests).toHaveLength(1);
    expect(JSON.stringify(report)).not.toContain("conta-secreta");
  });

  it("informa tempo esgotado e uso ausente sem estimar", async () => {
    const f = await fixture();
    f.runner.mockResolvedValueOnce({ exitCode: null, stdout: "", stderr: "", durationMs: 1, timedOut: true });
    expect(await f.run({ paths: ["cli"] })).toMatchObject({ reason: "timeout", paths: [{ tokens: null }] });
    f.runner.mockResolvedValueOnce({ exitCode: 0, stdout: lines({ type: "turn.completed" }), stderr: "", durationMs: 1, timedOut: false });
    expect(await f.run({ paths: ["cli"] })).toMatchObject({ reason: "usage_missing", paths: [{ tokens: null }] });
  });

  it("pula o CLI do Antigravity e não deduz o contexto dele", async () => {
    const f = await fixture("antigravity");
    const report = await f.run({ paths: ["cli", "acp"], allowUnverifiedQuota: true });
    expect(report).toMatchObject({ ok: true, turnsStarted: 1, contextDelta: { acpMinusCli: null } });
    expect(report.paths).toMatchObject([{ status: "skipped", reason: "unsupported" }, { status: "measured", tokens: { total: 20_005, context: null } }]);
    expect(f.runner).not.toHaveBeenCalled();
  });
});

describe("leitura e variante", () => {
  it("normaliza o cache dos CLIs e da ponte ACP", () => {
    expect(parseCliOutput("codex", codexOutput)).toMatchObject({ completed: true, toolActivity: false,
      tokens: { context: 19_000, uncachedInput: 15_000, cacheRead: 4_000, cacheWrite: null, output: 5, total: 19_005 } });
    expect(parseCliOutput("codex", lines({ type: "item.started", item: { type: "command_execution" } })).toolActivity).toBe(true);
    expect(parseCliOutput("claude", JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "OK",
      usage: { input_tokens: 3, cache_read_input_tokens: 100, cache_creation_input_tokens: 50, output_tokens: 4 } }))).toMatchObject({ completed: true,
      tokens: { context: 153, uncachedInput: 3, output: 4, total: 157 } });
    expect(acpTokens("codex", { input: 15_000, cacheRead: 4_000, output: 5, total: 19_005 })).toMatchObject({ context: 19_000 });
    expect(acpTokens("codex", undefined)).toBeNull();
  });

  it("a variante lean só desliga recursos opcionais e mantém as proteções", () => {
    const current = JSON.parse(acpEnvironment("codex").CODEX_CONFIG!) as Record<string, unknown>;
    const { features, ...rest } = JSON.parse(leanAcpEnvironment("codex").CODEX_CONFIG!) as Record<string, unknown>;
    expect(rest).toEqual(current);
    expect(Object.values(features as Record<string, boolean>).every((value) => value === false)).toBe(true);
    expect(features).not.toHaveProperty("hooks");
    expect(cliArguments("codex", "m", "current")!.join(" ")).not.toContain("features.");
    expect(cliArguments("codex", "m", "lean")).toEqual(expect.arrayContaining(["features.plugins=false", "read-only", "--ephemeral"]));
    expect(() => benchmarkRegistration("claude", "lean")).toThrow("somente para o Codex");
  });
});
