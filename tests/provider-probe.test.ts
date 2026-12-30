import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { ClaudeAcpClient } from "../src/adapters/claude-acp.js";
import { providerCompatibility, versionNumber } from "../src/adapters/compatibility.js";
import { mergeConsumption, type ConsumptionRecord } from "../src/core/consumption.js";
import { taskKinds, type AgentAdapter, type AgentRunRequest, type AgentRunResult, type AgentVerification } from "../src/core/contracts.js";
import { chooseProbeModel, createProbeRepository, describeProbe, isEconomicalModel, probeProviders, type ProbeOptions } from "../src/provider-probe.js";
import { preferences, registryOf } from "./helpers.js";

const secret = "pessoa@example.invalid C:\\Users\\pessoa";
type Run = (request: AgentRunRequest) => Promise<AgentRunResult>;

function setup(provider: string, fields: { available?: boolean; detail?: string; verification?: Partial<AgentVerification>; run?: Run } = {}) {
  const run = vi.fn<Run>(fields.run ?? (async () => ({ provider, status: "success", response: "OK", durationMs: 5, usage: { total: 12 } })));
  const verify = vi.fn(async (): Promise<AgentVerification> => ({ provider, connected: true, authenticated: true, detail: secret, defaultModel: "grande",
    models: [{ id: "grande", name: "Grande" }, { id: "x-mini", name: "Mini" }], checkedAt: "2026-01-01T00:00:00.000Z", ...fields.verification }));
  const adapter: AgentAdapter = { provider, supportedTasks: new Set(taskKinds), run, verify,
    health: async () => ({ provider, available: fields.available ?? true, authenticated: true, version: "cli 1.5.9", detail: fields.detail ?? secret, executablePath: secret }) };
  return { adapter, run, verify };
}

function workspace(unchanged = true) {
  const remove = vi.fn(async () => true);
  return { remove, createWorkspace: vi.fn(async () => ({ cwd: process.cwd(), unchanged: async () => unchanged, remove })) };
}
const probe = (adapters: AgentAdapter[], options: Partial<ProbeOptions> = {}, deps: Parameters<typeof probeProviders>[2] = workspace()) =>
  probeProviders(registryOf(adapters), { providers: adapters.map(({ provider }) => provider), sendPrompt: false, ...options }, deps);

describe("eleazar probe", () => {
  it("sem opt-in só verifica a conexão e nunca envia prompt nem cria pasta", async () => {
    const [codex, claude, agy] = ["codex", "claude", "antigravity"].map((id) => setup(id));
    const deps = workspace();
    const report = await probe([codex!.adapter, claude!.adapter, agy!.adapter], {}, deps);
    expect(report).toMatchObject({ schemaVersion: 1, command: "probe", promptsEnabled: false, promptsSent: 0, ok: true });
    expect(report.providers.map(({ status, communication }) => [status, communication])).toEqual([["ready", null], ["ready", null], ["ready", null]]);
    for (const item of [codex, claude, agy]) expect(item!.run).not.toHaveBeenCalled();
    expect(deps.createWorkspace).not.toHaveBeenCalled();
  });

  it("envia um único prompt restrito com o modelo econômico, sem expor dados locais", async () => {
    const codex = setup("codex");
    const claude = setup("claude");
    const deps = workspace();
    const report = await probe([codex.adapter, claude.adapter], { sendPrompt: true }, deps);
    expect(report).toMatchObject({ ok: true, promptsSent: 2, providers: [
      { status: "passed", communication: { model: "x-mini", restriction: "restricted_mode", replyMatched: true, usage: { total: 12 }, workspaceRemoved: true } },
      { status: "passed", communication: { restriction: "tools_denied" } }] });
    expect(codex.run).toHaveBeenCalledTimes(1);
    const request = codex.run.mock.calls[0]![0];
    expect(request).toMatchObject({ restricted: true, model: "x-mini", thoughtLevel: "low", thoughtLevelOptional: true, timeoutMs: 90_000 });
    expect(request).not.toHaveProperty("tools");
    expect(request.onPermission?.({ sessionId: "s", toolCallId: "t", title: "t", options: [] })).toBeNull();
    expect(claude.run.mock.calls[0]![0]).toMatchObject({ restricted: true, tools: "deny" });
    expect(deps.remove).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(report) + describeProbe(report)).not.toContain("pessoa");
    expect(Object.keys(report.providers[0]!)).toEqual(["provider", "status", "reason", "action", "cliVersion", "compatibility", "connected",
      "authenticated", "models", "defaultModel", "communication"]);
  });

  it("registra o consumo só dos prompts enviados e não chama de cancelada a parada por ferramenta", async () => {
    const written: ConsumptionRecord[] = [];
    const deps = () => ({ ...workspace(), consumption: { record: (records: readonly ConsumptionRecord[]) => { written.push(...records); } } });
    await probe([setup("codex").adapter], {}, deps());
    expect(written).toEqual([]);
    const tool = setup("claude", { run: async ({ onUpdate }) => {
      onUpdate?.({ sessionId: "s", kind: "tool_call", payload: {} });
      return { provider: "claude", status: "error", response: "", durationMs: 1, error: secret };
    } });
    await probe([setup("codex").adapter, tool.adapter], { sendPrompt: true }, deps());
    expect(mergeConsumption(written)).toMatchObject([
      { origin: "cli_probe", provider: "codex", model: "x-mini", state: "completed", tokens: { total: 12, input: null } },
      { origin: "cli_probe", provider: "claude", state: "failed", coverage: "unavailable" }
    ]);
    expect(JSON.stringify(written)).not.toContain("pessoa");
  });

  it("não envia prompt sem login, cota, modelo conhecido ou provedor ativo", async () => {
    const models = [{ id: "grande", name: "Grande" }];
    for (const [fields, options, quota, reason] of [
      [{ verification: { authenticated: false } }, {}, false, "login_required"],
      [{ verification: { authenticated: null } }, {}, false, "login_unconfirmed"],
      [{}, {}, true, "quota_exhausted"],
      [{ verification: { models } }, {}, false, "no_economical_model"],
      [{}, { model: "outro" }, false, "model_not_announced"],
      [{}, { signal: AbortSignal.abort() }, false, "cancelled"]
    ] as const) {
      const item = setup("codex", fields as Parameters<typeof setup>[1]);
      const report = await probe([item.adapter], { sendPrompt: true, ...options }, { ...workspace(), quotaExhausted: () => quota });
      expect(report).toMatchObject({ ok: false, promptsSent: 0, providers: [{ status: "skipped", reason, action: expect.any(String) }] });
      expect(item.run).not.toHaveBeenCalled();
    }
    const disabled = setup("codex");
    const registry = registryOf([disabled.adapter], () => preferences({ enabled: false }));
    expect((await probeProviders(registry, { providers: ["codex"], sendPrompt: true }, workspace())).providers[0]).toMatchObject({ reason: "disabled" });
    expect(disabled.verify).not.toHaveBeenCalled();
  });

  it("usa o modelo anunciado que o operador escolheu", async () => {
    const item = setup("codex");
    await probe([item.adapter], { sendPrompt: true, model: "grande" });
    expect(item.run.mock.calls[0]![0].model).toBe("grande");
  });

  it("classifica CLI ausente, versão antiga e falhas de conexão", async () => {
    for (const [fields, status, reason] of [
      [{ available: false }, "unavailable", "cli_unavailable"],
      [{ available: false, detail: "Antigravity CLI 1.2.7 nao e suportado via ACP" }, "unavailable", "version_unsupported"],
      [{ verification: { connected: false, detail: "A conexao ACP falhou: Tempo ACP esgotado apos 45 s" } }, "failed", "connection_timeout"],
      [{ verification: { connected: false, detail: "A conexao ACP falhou: x ACP nao anuncia modo default." } }, "failed", "mode_unavailable"],
      [{ verification: { connected: false } }, "failed", "connection_failed"]
    ] as const) {
      expect((await probe([setup("antigravity", fields).adapter])).providers[0]).toMatchObject({ status, reason });
    }
  });

  it("interrompe ao ver ferramenta, detecta escrita e não repete um turno que falhou", async () => {
    const tool = setup("codex", { run: async ({ signal, onUpdate }) => {
      onUpdate?.({ sessionId: "s", kind: "tool_call", payload: {} });
      expect(signal?.aborted).toBe(true);
      return { provider: "codex", status: "error", response: "", durationMs: 1, error: secret };
    } });
    expect((await probe([tool.adapter], { sendPrompt: true })).providers[0]).toMatchObject({ status: "failed", reason: "tool_activity", communication: { toolCalls: 1 } });

    expect((await probe([setup("codex").adapter], { sendPrompt: true }, workspace(false))).providers[0]).toMatchObject({ status: "failed", reason: "workspace_changed" });

    const failed = setup("codex", { run: async () => ({ provider: "codex", status: "error", response: "", durationMs: 1, error: `Tempo ACP esgotado ${secret}` }) });
    const report = await probe([failed.adapter], { sendPrompt: true });
    expect(report.providers[0]).toMatchObject({ status: "failed", reason: "timeout" });
    expect(failed.run).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(report)).not.toContain("pessoa");

    const thrown = setup("codex", { run: async () => { throw new Error(secret); } });
    const deps = workspace();
    expect((await probe([thrown.adapter], { sendPrompt: true }, deps)).providers[0]).toMatchObject({ status: "failed", reason: "probe_error" });
    expect(deps.remove).toHaveBeenCalledTimes(1);
  });

  it("recusa a permissão pedida por um agente ACP simulado sem ferramentas", async () => {
    const client = new ClaudeAcpClient({ entryPath: fileURLToPath(new URL("./fixtures/fake-claude-acp-agent.mjs", import.meta.url)),
      resolveRuntime: async () => ({ path: process.execPath, version: "2.1.358", source: "user" }) });
    const item = setup("claude", { verification: { models: [{ id: "haiku", name: "Haiku" }] }, run: (request) => client.run(request) });
    expect((await probe([item.adapter], { sendPrompt: true })).providers[0])
      .toMatchObject({ status: "failed", reason: "tool_activity", communication: { model: "haiku", permissionsDenied: 1 } });
    // Without `tools`, a restricted Claude turn keeps only the read tools and still grants nothing.
    const onPermission = vi.fn(() => "allow");
    expect(await client.run({ cwd: process.cwd(), prompt: "Editar", restricted: true, onPermission })).toMatchObject({ status: "success", response: "Claude partial denied" });
    expect(onPermission).not.toHaveBeenCalled();
  });

  it("cria e remove um Git vazio em uma pasta com espaços", async () => {
    const root = await mkdtemp(join(tmpdir(), "eleazar probe "));
    try {
      const repository = await createProbeRepository(root);
      expect(existsSync(join(repository.cwd, ".git"))).toBe(true);
      expect(await repository.unchanged()).toBe(true);
      await writeFile(join(repository.cwd, "novo.txt"), "x");
      expect(await repository.unchanged()).toBe(false);
      expect(await repository.remove()).toBe(true);
      expect(existsSync(repository.cwd)).toBe(false);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

describe("compatibilidade", () => {
  it("compara a versão do CLI com a referência e o mínimo", () => {
    expect(versionNumber("codex-cli 0.166.0")).toBe("0.166.0");
    expect(providerCompatibility("codex", "0.166.0")).toMatchObject({ coverage: "reference", bridge: { name: "@agentclientprotocol/codex-acp", version: "2.6.0" } });
    expect(["1.2.7", "1.5.0", "1.5.9", "1.10.0", null].map((version) => providerCompatibility("antigravity", version).coverage))
      .toEqual(["unsupported", "older", "reference", "newer", "unknown"]);
    expect(providerCompatibility("outro", "1.0.0")).toEqual({ coverage: "unknown", referenceVersion: null, minimumVersion: null, bridge: null });
  });

  it("só reconhece nomes econômicos como palavras inteiras", () => {
    for (const id of ["claude-haiku-5-5", "gpt-6-mini", "gemini-4-flash"]) expect(isEconomicalModel({ id, name: id })).toBe(true);
    for (const id of ["gemini-4-neon", "sonnet", "elite"]) expect(isEconomicalModel({ id, name: id })).toBe(false);
  });

  it("aceita um modelo explícito anunciado e mantém o filtro econômico sem escolha", () => {
    const luna = { id: "gpt-6-luna", name: "GPT-6 Luna" };
    const mini = { id: "gpt-6-mini", name: "GPT-6 Mini" };
    expect(chooseProbeModel([luna], "gpt-6-luna")).toBe(luna);
    expect(chooseProbeModel([luna], undefined)).toBeUndefined();
    expect(chooseProbeModel([luna, mini], undefined)).toBe(mini);
    expect(chooseProbeModel([luna, mini], "gpt-6")).toBeUndefined();
  });
});
