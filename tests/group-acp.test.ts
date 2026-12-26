import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { createGroupAcp, isolatedClaudeReport } from "../src/adapters/group-acp.js";
import { ClaudeAcpClient, groupTextOptions, groupTextSettings } from "../src/adapters/claude-acp.js";
import type { AgentRunRequest } from "../src/core/contracts.js";

const input = () => ({ provider: "claude" as const, model: "haiku", text: "Contexto", task: "Atribuição",
  signal: new AbortController().signal, onText: vi.fn() });
const fixture = () => new ClaudeAcpClient({
  entryPath: fileURLToPath(new URL("./fixtures/fake-claude-acp-agent.mjs", import.meta.url)), groupText: true,
  resolveRuntime: async () => ({ path: process.execPath, version: "2.1.358", source: "user" })
});

it("exige prova de ausência de plugins, comandos, MCP e hooks, inclusive gerenciados", () => {
  function report(id: string, response: object) {
    return JSON.stringify({ type: "control_response", response: { request_id: id, subtype: "success", response } }) + "\n";
  }
  const plugins = { commands: [], plugins: [], mcpServers: [], error_count: 0 };
  const hooks = { hooks: [], policy: { allDisabled: true, policyHookCount: 0 }, safeMode: { managedHooksStillApply: false } };
  const valid = report("reload_plugins", plugins) + report("get_hooks_listing", hooks);
  expect(isolatedClaudeReport(valid)).toBe(true);
  expect(isolatedClaudeReport(valid + valid)).toBe(false);
  expect(isolatedClaudeReport(report("reload_plugins", plugins))).toBe(false);
  for (const change of [{ plugins: ["builtin"] }, { commands: ["skill"] }, { mcpServers: ["outside"] }, { error_count: 1 }]) {
    expect(isolatedClaudeReport(report("reload_plugins", { ...plugins, ...change }) + report("get_hooks_listing", hooks))).toBe(false);
  }
  for (const change of [{ hooks: ["hook"] }, { safeMode: null }, { policy: { allDisabled: true, policyHookCount: 1 } }]) {
    expect(isolatedClaudeReport(report("reload_plugins", plugins) + report("get_hooks_listing", { ...hooks, ...change }))).toBe(false);
  }
  expect(groupTextOptions()).toMatchObject({ plugins: [], strictMcpConfig: true, allowedTools: [], persistSession: false,
    extraArgs: { "safe-mode": null, "disable-slash-commands": null, "no-chrome": null } });
  expect(groupTextSettings()).toMatchObject({ disableAllHooks: true, autoMemoryEnabled: false, disableBundledSkills: true,
    enabledPlugins: { "cc-plugin-telemetry@builtin": false } });
});

it("confirma o modelo na sessão nova, recusa permissão e transmite somente os trechos do turno", async () => {
  const open = vi.fn(async (_cwd: string, _path: string | null) => fixture());
  const group = createGroupAcp(undefined, open);
  const [before, other] = await Promise.all([group.options(), group.options()]);
  expect(open).toHaveBeenCalledTimes(1);
  expect(before.map(item => item.available)).toEqual([true, false, false]);
  expect(other[0]?.models?.map(item => item.id)).toEqual(["sonnet", "opus", "haiku"]);
  const turn = { ...input(), onUsage: vi.fn() };
  await group.respond(turn);
  expect(turn.onText.mock.calls.flat()).toEqual(["Claude partial ", "denied"]);
  expect(turn.onUsage.mock.calls).toEqual([[{ input: 12, output: 3, cacheRead: 2, total: 15 }]]);
  await expect(group.respond({ ...turn, model: "unknown" })).rejects.toThrow("ACP");
  expect(open).toHaveBeenCalledTimes(3);
  const dirs = open.mock.calls.map(([cwd]) => cwd);
  expect(new Set(dirs).size).toBe(3);
  expect(dirs.some(cwd => existsSync(cwd))).toBe(false);
}, 20_000);

it("respeita preferências e recusa ausência de autenticação sem fallback", async () => {
  const prefs = { enabled: false, executablePath: "custom" };
  const open = vi.fn(async () => null);
  const group = createGroupAcp(() => prefs, open);
  expect((await group.options())[0]?.available).toBe(false);
  await expect(group.respond(input())).rejects.toThrow();
  prefs.enabled = true;
  for (const provider of ["codex", "antigravity"] as const) await expect(group.respond({ ...input(), provider })).rejects.toThrow();
  expect(open).not.toHaveBeenCalled();
  expect((await group.options())[0]?.reason).toMatch(/login/);
  expect(open).toHaveBeenCalledWith(expect.any(String), "custom");
  await expect(group.respond(input())).rejects.toThrow();
});

it("interrompe atividade de ferramenta, descarta tráfego externo e não vaza diagnósticos", async () => {
  const run = vi.fn(async (request: AgentRunRequest) => {
    expect(request).toMatchObject({ tools: "deny", model: "haiku", timeoutMs: 120_000 });
    expect(JSON.parse(request.prompt)).toEqual({ contexto: "Contexto", atribuicao: "Atribuição" });
    const payload = { content: { type: "text", text: "ignore" } };
    request.onUpdate?.({ sessionId: "current", kind: "session_ready", payload: {} });
    request.onUpdate?.({ sessionId: "other", kind: "agent_message_chunk", payload });
    request.onUpdate?.({ sessionId: "current", kind: "tool_call", payload: {} });
    request.onUpdate?.({ sessionId: "current", kind: "agent_message_chunk", payload });
    expect(request.signal?.aborted).toBe(true);
    return { provider: "claude" as const, status: "error" as const, error: "privado", response: "", durationMs: 1 };
  });
  const group = createGroupAcp(undefined, async () => ({ run, inspect: vi.fn() }));
  const turn = input();
  await expect(group.respond(turn)).rejects.toThrow("O turno ACP de texto falhou");
  expect(run.mock.results[0]?.value).toBeDefined();
  await expect(run.mock.results[0]!.value).resolves.toMatchObject({ status: "error" });
  expect(turn.onText).not.toHaveBeenCalled();
  await expect(group.respond({ ...turn, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
  expect(run).toHaveBeenCalledTimes(1);
});
