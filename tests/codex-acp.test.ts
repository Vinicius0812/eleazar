import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { AcpClient, nodeAcpLaunch, turnLimits } from "../src/adapters/acp-client.js";
import { CodexAcpClient } from "../src/adapters/codex-acp.js";
import { resolveCodexRuntime } from "../src/adapters/codex-runtime.js";

// Test seam: before the real process termination, optionally wait (bounded) for a report file that the fixture
// writes after it receives the client's response to a permission request. That proves the late traffic was
// processed and which outcome was sent; the real termination still runs afterwards, so nothing is left behind.
const cleanup = vi.hoisted(() => ({ waitForReport: "", entered: undefined as (() => void) | undefined,
  /** Reports that the process did not end, although the real termination ran and nothing is left behind. */
  failure: "", child: undefined as import("node:child_process").ChildProcess | undefined }));
vi.mock("../src/adapters/process-tree.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/adapters/process-tree.js")>();
  const { existsSync } = await import("node:fs");
  return { ...actual, terminateProcessTree: async (...args: Parameters<typeof actual.terminateProcessTree>) => {
    cleanup.entered?.();
    for (let waited = 0; cleanup.waitForReport && !existsSync(cleanup.waitForReport) && waited < 3_000; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await actual.terminateProcessTree(...args);
    if (cleanup.failure) { cleanup.child = args[0]; throw new Error(cleanup.failure); }
  } };
});

async function withTempCwd<T>(report: string, body: (cwd: string, reportPath: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), "eleazar-acp-late-"));
  const reportPath = join(cwd, report);
  cleanup.waitForReport = reportPath;
  try { return await body(cwd, reportPath); } finally {
    cleanup.waitForReport = ""; cleanup.entered = undefined;
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
const readReport = (path: string) => JSON.parse(readFileSync(path, "utf8")) as { outcome: string };

const entryPath =fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));
function client() {
  return new CodexAcpClient({ entryPath, resolveRuntime: async () => ({ path: process.execPath, version: "codex-cli 0.167.0", source: "override" }) });
}

describe("Codex ACP stdio", () => {
  it("aceita modo por opções agrupadas e recusa seletores de modo ambíguos", async () => {
    const info = await client().inspect(process.cwd(), "config-only");
    expect(info.configOptions[1]).toMatchObject({ id: "mode", currentValue: "workspace-write" });
    await expect(client().inspect(process.cwd(), "config-duplicate")).rejects.toThrow("inequívoca");
  });

  it("recusa um turno restrito quando a sessão não anuncia o modo de leitura", async () => {
    expect(await client().run({ cwd: process.cwd(), prompt: "Fazer", restricted: true }))
      .toMatchObject({ status: "error", response: "", error: "codex ACP nao anuncia modo read-only." });
  });

  it("usa o ambiente reduzido só no turno que o pede, e recusa quando não pode aplicá-lo", async () => {
    const environment = vi.fn(() => ({ ...process.env }));
    const leanEnvironment = vi.fn(() => ({ ...process.env }));
    const deps = { resolveRuntime: async () => ({ path: process.execPath, version: "1", source: "test" }), launch: () => nodeAcpLaunch(entryPath),
      requiredMode: "workspace-write", restrictedMode: "workspace-write", environment };
    const turn = { cwd: process.cwd(), prompt: "Fazer", restricted: true as const };
    const compatible = new AcpClient("codex", { ...deps, leanEnvironment });
    expect(await compatible.run({ ...turn, lean: true })).toMatchObject({ status: "success" });
    expect([environment.mock.calls.length, leanEnvironment.mock.calls.length]).toEqual([0, 1]);
    expect(await compatible.run(turn)).toMatchObject({ status: "success" });
    expect([environment.mock.calls.length, leanEnvironment.mock.calls.length]).toEqual([1, 1]);
    const refused = { status: "error", error: expect.stringContaining("contexto reduzido") };
    expect(await new AcpClient("outro", deps).run({ ...turn, lean: true })).toMatchObject(refused);
    expect(await compatible.run({ cwd: turn.cwd, prompt: turn.prompt, lean: true })).toMatchObject(refused);
    expect(await compatible.run({ ...turn, lean: true, sessionId: "anterior" })).toMatchObject(refused);
    expect([environment.mock.calls.length, leanEnvironment.mock.calls.length]).toEqual([1, 1]);
  });

  it("aceita ELEAZAR_CODEX_PATH entre aspas", async () => {
    vi.stubEnv("ELEAZAR_CODEX_PATH", `"${process.execPath}"`);
    try { expect(await resolveCodexRuntime()).toMatchObject({ path: process.execPath, source: "override" }); }
    finally { vi.unstubAllEnvs(); }
  });

  it("negocia versao, capacidades e modelos sem enviar prompt", async () => {
    const info = await client().inspect(process.cwd());
    expect(info).toMatchObject({ agentName: "fake-acp", sessionId: "fake-session", capabilities: { loadSession: true } });
    expect(info.configOptions[0]).toMatchObject({ id: "model", category: "model" });
  });

  it("recebe mensagens fragmentadas e updates, seleciona modelo anunciado e encaminha permissao", async () => {
    const updates: string[] = [];
    const onPermission = vi.fn(async () => "allow");
    const result = await client().run({ cwd: process.cwd(), prompt: "Fazer", model: "gpt-6.1-sol", sessionId: "anterior",
      onUpdate: (update) => updates.push(update.kind), onPermission });
    expect(result).toMatchObject({ status: "success", response: "parte 1 parte 2 permitiu", sessionId: "anterior" });
    expect(updates).toEqual(expect.arrayContaining(["session_ready", "agent_message_chunk", "tool_call", "tool_call_update"]));
    expect(onPermission).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "tool-1", sessionId: "anterior" }));
  });

  it("preserva resposta e tokens, avisa e fecha os canais quando a limpeza do processo falha", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    cleanup.failure = "O processo filho PID 1 nao encerrou em 3000 ms.";
    try {
      const result = await client().run({ cwd: process.cwd(), prompt: "USAGE", onPermission: async () => "allow" });
      expect(result).toMatchObject({ status: "success", response: "parte 1 parte 2 permitiu", usage: { input: 30, output: 12, total: 42 },
        warnings: [expect.stringContaining("nao encerrou")] });
      expect(result.error).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("nao encerrou"));
      const { stdin, stdout, stderr } = cleanup.child!;
      expect([stdin!.writableEnded || stdin!.destroyed, stdout!.destroyed, stderr!.destroyed]).toEqual([true, true, true]);
      // A failed turn keeps its own reason too.
      const failed = await client().run({ cwd: process.cwd(), prompt: "Fazer", model: "inventado" });
      expect(failed).toMatchObject({ status: "error", error: expect.stringContaining("nao anunciado"), warnings: [expect.any(String)] });
    } finally {
      cleanup.failure = ""; cleanup.child = undefined;
      warn.mockRestore();
    }
    expect(await client().run({ cwd: process.cwd(), prompt: "Fazer" })).not.toHaveProperty("warnings");
  });

  it("nao atribui ao novo turno o historico reemitido por session/load", async () => {
    const updates: Array<{ kind: string; payload: unknown }> = [];
    const onPermission = vi.fn(async () => "allow");
    const result = await client().run({ cwd: process.cwd(), prompt: "Fazer", sessionId: "replay-session",
      onUpdate: (update) => updates.push({ kind: update.kind, payload: update.payload }), onPermission });
    expect(result).toMatchObject({ status: "success", sessionId: "replay-session", response: "parte 1 parte 2 permitiu pre:cancelled" });
    expect(result.response).not.toContain("OLD_HISTORY");
    expect(result.usage).toBeUndefined();
    const seen = JSON.stringify(updates);
    expect(seen).not.toContain("OLD_");
    expect(updates.map((item) => item.kind)).not.toContain("usage_update");
    expect(updates[0]?.kind).toBe("session_ready"); // the turn's visible events start after the ready marker
    // Only the new turn's permission reaches the executor; the pre-prompt one was cancelled by the client.
    expect(onPermission).toHaveBeenCalledTimes(1);
    expect(onPermission).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "tool-1" }));
  });

  it("ignora mensagem, ferramenta e permissao que chegam depois da resposta terminal do turno", async () => {
    await withTempCwd("late-report.json", async (cwd, report) => {
      const updates: string[] = [];
      const onPermission = vi.fn(async () => "allow");
      const result = await client().run({ cwd, prompt: "LATE", onUpdate: (update) => updates.push(JSON.stringify(update)), onPermission });
      expect(result).toMatchObject({ status: "success", response: "parte 1 parte 2 permitiu" });
      expect(JSON.stringify([result, updates])).not.toContain("LATE_");
      expect(onPermission).toHaveBeenCalledTimes(1); // the active turn's permission only
      expect(onPermission).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "tool-1" }));
      expect(readReport(report)).toEqual({ outcome: "cancelled" }); // positive proof: the late request was received and cancelled
    });
  });

  it("cancela uma escolha que ainda estava pendente quando a execucao foi abortada e encerrada", async () => {
    await withTempCwd("slow-report.json", async (cwd, report) => {
      const controller = new AbortController();
      let release: (choice: string) => void = () => undefined;
      let notifyPermission = () => {};
      const permissionAsked = new Promise<void>((resolve) => { notifyPermission = resolve; });
      const onPermission = vi.fn(() => new Promise<string>((resolve) => { release = resolve; notifyPermission(); }));
      const inTeardown = new Promise<void>((resolve) => { cleanup.entered = resolve; });
      const running = client().run({ cwd, prompt: "SLOW", signal: controller.signal, timeoutMs: 10_000, onPermission });
      const endedEarly = running.then((result) => { throw new Error(result.error ?? "ACP ended before the test could answer the permission."); });
      try {
        await Promise.race([permissionAsked, endedEarly]);
        expect(onPermission).toHaveBeenCalledTimes(1);
        controller.abort();
        await Promise.race([inTeardown, endedEarly]); // the turn window is closed and the connection is still open
        release("allow");
        const result = await running;
        expect(result).toMatchObject({ status: "error", error: expect.stringContaining("cancelada"), response: "parte 1 parte 2" });
        expect(readReport(report)).toEqual({ outcome: "cancelled" });
      } finally {
        controller.abort();
        release("allow");
        await running;
      }
    });
  });

  it("nega permissao sem callback e rejeita modelo nao anunciado", async () => {
    expect(await client().run({ cwd: process.cwd(), prompt: "Fazer" })).toMatchObject({ status: "success", response: "parte 1 parte 2 negou" });
    expect(await client().run({ cwd: process.cwd(), prompt: "Fazer", model: "inventado" })).toMatchObject({ status: "error", error: expect.stringContaining("nao anunciado") });
  });

  it("cancela, expira e informa encerramento prematuro", async () => {
    const controller = new AbortController();
    const cancelled = client().run({ cwd: process.cwd(), prompt: "HANG", signal: controller.signal, timeoutMs: 3000 });
    setTimeout(() => controller.abort(), 100);
    expect(await cancelled).toMatchObject({ status: "error", error: expect.stringContaining("cancelada") });
    expect(await client().run({ cwd: process.cwd(), prompt: "HANG", timeoutMs: 100 })).toMatchObject({ status: "error", error: expect.stringContaining("esgotado") });
    expect(await client().run({ cwd: process.cwd(), prompt: "EXIT", timeoutMs: 2000 })).toMatchObject({ status: "error", error: expect.stringContaining("encerrou") });
  });

  it("guarda o consumo que o agente informa ao ser cancelado, inclusive o cache gravado", async () => {
    const controller = new AbortController();
    const result = await client().run({ cwd: process.cwd(), prompt: "CANCELUSAGE", signal: controller.signal,
      onUpdate: ({ kind }) => { if (kind === "session_ready") setTimeout(() => controller.abort(), 100); } });
    expect(result).toMatchObject({ status: "error", error: "Execucao ACP cancelada.", usage: { input: 8, output: 0, cacheWrite: 5, total: 13 } });
  });

  // This fixture starts a real subprocess. Leave room for Windows startup under suite load,
  // then prove the exact event that should suspend the inactivity watchdog.
  const idleWindowMs = 750;

  it("encerra por inatividade quando o agente não envia atividade", async () => {
    expect(await client().run({ cwd: process.cwd(), prompt: "HANG", timeoutMs: 10_000, idleTimeoutMs: idleWindowMs }))
      .toMatchObject({ status: "error", error: expect.stringContaining("sem enviar atividade") });
  });

  it("mantém o turno ativo durante uma ferramenta, até o limite total", async () => {
    const onUpdate = vi.fn();
    const result = await client().run({
      cwd: process.cwd(), prompt: "TOOLHANG", timeoutMs: 2600, idleTimeoutMs: idleWindowMs, onUpdate
    });
    expect(onUpdate).toHaveBeenCalledWith(expect.objectContaining({
      kind: "tool_call", payload: expect.objectContaining({ toolCallId: "tool-long", status: "in_progress" })
    }));
    expect(result).toMatchObject({ status: "error", error: expect.stringContaining("limite total") });
  });

  it("mantém o turno ativo enquanto espera a decisão do operador", async () => {
    const onPermission = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, idleWindowMs + 350));
      return "allow";
    });
    expect(await client().run({ cwd: process.cwd(), prompt: "Fazer", timeoutMs: 10_000, idleTimeoutMs: idleWindowMs, onPermission }))
      .toMatchObject({ status: "success", response: "parte 1 parte 2 permitiu" });
    expect(onPermission).toHaveBeenCalledTimes(1);
  });

  // Real subprocess, simulated clock: a limit that fires while the clock advances decides the error of the turn.
  async function hangFor(ms: number, env: Record<string, string | undefined>) {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const controller = new AbortController();
    try {
      let ready = () => {};
      const started = new Promise<void>((resolve) => { ready = resolve; });
      const running = client().run({ cwd: process.cwd(), prompt: "HANG", signal: controller.signal,
        onUpdate: (update) => { if (update.kind === "session_ready") ready(); } });
      await Promise.race([started, running]);
      await vi.advanceTimersByTimeAsync(ms);
      controller.abort();
      return await running;
    } finally {
      controller.abort();
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  }

  it("com os dois limites em zero, o turno só termina quando o operador cancela", async () => {
    const result = await hangFor(3 * 60 * 60_000, { ELEAZAR_AGENT_TURN_TIMEOUT_MINUTES: "0", ELEAZAR_AGENT_IDLE_TIMEOUT_MINUTES: "0" });
    expect(result).toMatchObject({ status: "error", error: "Execucao ACP cancelada." });
  });

  it("zero em um limite não desliga o outro", async () => {
    // Exactly the limit: going further would also expire the simulated deadline of the process teardown.
    expect(await hangFor(60 * 60_000, { ELEAZAR_AGENT_TURN_TIMEOUT_MINUTES: undefined, ELEAZAR_AGENT_IDLE_TIMEOUT_MINUTES: "0" }))
      .toMatchObject({ status: "error", error: expect.stringContaining("limite total") });
    expect(await hangFor(10 * 60_000, { ELEAZAR_AGENT_TURN_TIMEOUT_MINUTES: "0", ELEAZAR_AGENT_IDLE_TIMEOUT_MINUTES: undefined }))
      .toMatchObject({ status: "error", error: expect.stringContaining("sem enviar atividade") });
  });

  it("le os limites do turno do ambiente, em minutos, com 0 para desligar", () => {
    expect(turnLimits({})).toEqual({ totalMs: 60 * 60_000, idleMs: 10 * 60_000 });
    expect(turnLimits({ ELEAZAR_AGENT_TURN_TIMEOUT_MINUTES: "120", ELEAZAR_AGENT_IDLE_TIMEOUT_MINUTES: "2,5" })).toEqual({ totalMs: 120 * 60_000, idleMs: 150_000 });
    expect(turnLimits({ ELEAZAR_AGENT_TURN_TIMEOUT_MINUTES: "0", ELEAZAR_AGENT_IDLE_TIMEOUT_MINUTES: "abc" })).toEqual({ totalMs: null, idleMs: 10 * 60_000 });
  });
});
