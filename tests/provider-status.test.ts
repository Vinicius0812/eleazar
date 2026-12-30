import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpAgentAdapter } from "../src/adapters/acp-agent-adapter.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { nativeUpdateCommand, updateNativeCli } from "../src/control-room/provider-update.js";

import type { AgentAdapter, AgentHealth, AgentRunRequest, AgentRunResult, ProviderName, TaskKind } from "../src/core/contracts.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { ProviderStatusService } from "../src/control-room/provider-status.js";
import { ProviderReleases } from "../src/control-room/provider-releases.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { registryOf } from "./helpers.js";

const temporaryDirectories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function codexExecutable(roaming: string) {
  return join(roaming, "npm", "node_modules", "@openai", "codex", "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe");
}

describe("provider status service", () => {
  it("confirma o login ao abrir Agentes, mesmo com status inicial em cache", async () => {
    const directory = await mkdtemp(join(tmpdir(), "eleazar-provider-status-")); temporaryDirectories.push(directory);
    const store = new SqliteControlRoomStore(join(directory, "control-room.sqlite"));
    try {
      const service = new ControlRoomService(store, undefined, { useWorktrees: false });
      const base = adapter("antigravity");
      const inspect = vi.fn(async () => ({ configOptions: [], capabilities: {}, protocolVersion: 1, runtime: { path: "agy", version: "1.5.9", source: "user" } })) as unknown as NonNullable<ConstructorParameters<typeof AcpAgentAdapter>[1]["client"]["inspect"]>;
      const wrapped = new AcpAgentAdapter({ ...base, health: async () => ({ ...await base.health(), authenticated: null }) }, {
        client: { inspect }, confirmsLogin: () => true, catalogPolicy: { selectableModes: [] }
      });
      const status = new ProviderStatusService(new Orchestrator(registryOf([wrapped])), service, { read: async () => null });
      expect((await status.list())[0]?.authenticated).toBeNull();
      expect(inspect).not.toHaveBeenCalled();
      expect((await status.listForSetup())[0]).toMatchObject({ authenticated: true, verification: { connected: true } });
      expect((await status.listForSetup())[0]?.authenticated).toBe(true);
      expect(inspect).toHaveBeenCalledTimes(1);
      await status.listForSetup(true);
      expect(inspect).toHaveBeenCalledTimes(2);
    } finally { store.close(); }
  });

  it("only offers known per-user installations on Windows", () => {
    const home = homedir();
    const make = (provider: string, path: string, source = "user") => ({ provider, available: true, version: "1.5.9", executable: { path, source } });
    const agy = make("antigravity", join(home, "AppData", "Local", "agy", "bin", "agy.exe"));
    const claude = make("claude", join(home, ".local", "bin", "claude.exe"));
    expect(nativeUpdateCommand(agy, "win32", home)).toBe("agy update");
    expect(nativeUpdateCommand(claude, "win32", home)).toBe("claude update");
    const npm = make("claude", join(home, "AppData", "Roaming", "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"), "path");
    expect(nativeUpdateCommand(npm, "win32", home)).toBe("claude update");
    expect(nativeUpdateCommand({ ...agy, executable: { ...agy.executable, source: "path" } }, "win32", home)).toBe("agy update");
    expect(nativeUpdateCommand(agy, "linux", home)).toBeNull();
    expect(nativeUpdateCommand(make("antigravity", join(home, "Projeto", "agy.exe")), "win32", home)).toBeNull();
    expect(nativeUpdateCommand({ ...agy, executable: { ...agy.executable, source: "override" } }, "win32", home)).toBeNull();
    expect(nativeUpdateCommand({ ...agy, provider: "codex" }, "win32", home)).toBeNull();
    const roaming = join(home, "AppData", "Roaming");
    const codex = make("codex", codexExecutable(roaming), "path");
    expect(nativeUpdateCommand(codex, "win32", home, undefined, roaming)).toBe("npm install -g @openai/codex@latest");
    for (const source of ["override", "bundled", "desktop"]) {
      expect(nativeUpdateCommand({ ...codex, executable: { ...codex.executable, source } }, "win32", home, undefined, roaming)).toBeNull();
    }
    expect(nativeUpdateCommand(codex, "win32", home, undefined, join(home, "other"))).toBeNull();
  });

  it.skipIf(process.platform !== "win32")("runs only the fixed updater for each installation", async () => {
    const temporary = await mkdtemp(join(tmpdir(), "eleazar-provider-update-")); temporaryDirectories.push(temporary);
    const directory = await realpath(temporary);
    vi.stubEnv("APPDATA", join(directory, "Roaming"));
    vi.stubEnv("LOCALAPPDATA", join(directory, "Local"));
    const node = join(directory, "nodejs", "node.exe");
    const npm = join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js");
    const codex = codexExecutable(process.env.APPDATA!);
    const claude = join(process.env.APPDATA!, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    const agy = join(process.env.LOCALAPPDATA!, "agy", "bin", "agy.exe");
    for (const path of [codex, claude, agy]) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "fixture");
    }
    const runner = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false }));
    const target = (provider: string, path: string) => ({ provider, available: true, version: "1.2.3", updateVersion: "1.2.4", executable: { path, source: "path" } });
    await expect(updateNativeCli(target("codex", codex), runner, node)).rejects.toThrow("npm incluído");
    expect(runner).not.toHaveBeenCalled();
    await mkdir(dirname(npm), { recursive: true });
    await writeFile(npm, "fixture");
    await updateNativeCli(target("codex", codex), runner, node);
    expect(runner).toHaveBeenLastCalledWith(node, [npm, "install", "-g", "@openai/codex@1.2.4", "--prefix", join(process.env.APPDATA!, "npm"), "--ignore-scripts"], expect.objectContaining({ cwd: homedir() }));
    await updateNativeCli(target("claude", claude), runner);
    expect(runner).toHaveBeenLastCalledWith(claude, ["update"], expect.any(Object));
    await updateNativeCli(target("antigravity", agy), runner);
    expect(runner).toHaveBeenLastCalledWith(agy, ["update"], expect.any(Object));
  });

  it("lê a versão de novo ao abrir a tela e lista as instalações do provedor", async () => {
    const directory = await mkdtemp(join(tmpdir(), "eleazar-provider-status-")); temporaryDirectories.push(directory);
    const store = new SqliteControlRoomStore(join(directory, "control-room.sqlite"));
    try {
      let version = "2.1.337";
      const base = adapter("claude");
      const registry = registryOf([{ ...base, health: async () => ({ ...await base.health(), version, executablePath: "claude", executableSource: "path" }) }]);
      const installations = vi.fn(async (active: { path: string; version: string | null } | null) => [
        { path: "claude.cmd", method: "npm" as const, version: active?.version ?? null, active: true },
        { path: "claude.exe", method: "native" as const, version: "2.1.332", active: false }
      ]);
      registry.get("claude")!.installations = installations;
      const status = new ProviderStatusService(new Orchestrator(registry), new ControlRoomService(store), { read: async () => null });
      await status.list();
      version = "2.1.341";
      expect((await status.list())[0]?.version).toBe("2.1.337");
      const [opened] = await status.listForSetup();
      expect(opened).toMatchObject({ version: "2.1.341", installations: [{ version: "2.1.341", active: true }, { version: "2.1.332", active: false }] });
      expect(installations).toHaveBeenLastCalledWith({ path: "claude", version: "2.1.341", source: "path" });
      installations.mockRejectedValueOnce(new Error("disco"));
      expect((await status.listForSetup())[0]).toMatchObject({ available: true, installations: [] });
    } finally { store.close(); }
  });

  it.skipIf(process.platform !== "win32").each([
    ["codex", codexExecutable(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming")), "path"],
    ["claude", join(homedir(), ".local", "bin", "claude.exe"), "user"],
    ["antigravity", join(homedir(), "AppData", "Local", "agy", "bin", "agy.exe"), "user"],
  ] as const)("updates %s, reports both versions, and rejects stale confirmations", async (provider, executable, source) => {
    const directory = await mkdtemp(join(tmpdir(), "eleazar-provider-status-")); temporaryDirectories.push(directory);
    const store = new SqliteControlRoomStore(join(directory, "control-room.sqlite"));
    try {
      const service = new ControlRoomService(store);
      const base = adapter(provider);
      const before = provider === "codex" ? "codex-cli 0.177.1" : "1.5.9";
      const after = provider === "codex" ? "codex-cli 0.177.2" : "1.5.10";
      let version = before;
      const registry = registryOf([{ ...base, health: async () => ({ ...await base.health(), version, executablePath: executable, executableSource: source }) }]);
      const perform = vi.fn(async () => { version = after; });
      const release = after.replace("codex-cli ", "");
      const fetchRelease = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ version: release, tag_name: release, draft: false, prerelease: false }));
      const releases = new ProviderReleases(fetchRelease);
      const status = new ProviderStatusService(new Orchestrator(registry), service, { read: async () => null }, perform, undefined, releases);
      await expect(status.updateCli(provider, "1.5.8", release)).rejects.toThrow("versão mudou");
      await expect(status.updateCli(provider, before, release)).rejects.toThrow("mudou ou expirou");
      expect(fetchRelease).not.toHaveBeenCalled();
      expect(perform).not.toHaveBeenCalled();
      await releases.refresh({ provider, version: before, updateCommand: "fixture" }, false);
      await expect(status.updateCli(provider, before, "8.0.0")).rejects.toThrow("mudou ou expirou");
      const result = await status.updateCli(provider, before, release);
      expect(perform).toHaveBeenCalledWith({ provider, version: before, updateVersion: release, available: true, executable: { path: executable, source } });
      expect(result).toMatchObject({ before, after, statuses: [{ version: after }] });
    } finally { store.close(); }
  });

  it("rejeita origem ausente, origem externa e campo de comando na rota da atualização", async () => {
    const directory = await mkdtemp(join(tmpdir(), "eleazar-provider-status-")); temporaryDirectories.push(directory);
    const store = new SqliteControlRoomStore(join(directory, "control-room.sqlite"));
    const service = new ControlRoomService(store);
    const status = new ProviderStatusService(new Orchestrator(registryOf([adapter("antigravity")])), service, { read: async () => null });
    const update = vi.spyOn(status, "updateCli").mockResolvedValue({ statuses: [], before: "1.5.9", after: "1.5.10" });
    const server = createControlRoomServer(service, undefined, status);
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("API offline");
      const origin = `http://127.0.0.1:${address.port}`;
      const post = (from?: string, fields: object = { expectedVersion: "1.5.9", expectedRelease: "1.5.10" }, provider = "antigravity") => fetch(`${origin}/api/control-room/providers/${provider}/update-cli`, {
        method: "POST", headers: { "Content-Type": "application/json", ...(from ? { Origin: from } : {}) }, body: JSON.stringify(fields)
      });
      expect((await post()).status).toBe(403);
      expect((await post("https://example.com")).status).toBe(403);
      expect((await post(origin, { expectedVersion: "1.5.9", expectedRelease: "1.5.10", command: "custom" })).status).toBe(400);
      expect(update).not.toHaveBeenCalled();
      expect(await (await post(origin)).json()).toMatchObject({ before: "1.5.9", after: "1.5.10" });
      expect(update).toHaveBeenCalledWith("antigravity", "1.5.9", "1.5.10");
      expect((await post(origin, { expectedVersion: "codex-cli 0.177.1", expectedRelease: "0.177.4" }, "codex")).status).toBe(200);
      expect(update).toHaveBeenCalledWith("codex", "codex-cli 0.177.1", "0.177.4");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      store.close();
    }
  });
  it("prefere limites reais do Codex e usa somente tokens observados para Antigravity", async () => {
    const directory = await mkdtemp(join(tmpdir(), "eleazar-provider-status-")); temporaryDirectories.push(directory);
    const store = new SqliteControlRoomStore(join(directory, ".eleazar", "control-room.sqlite"));
    const service = new ControlRoomService(store, undefined, { useWorktrees: false });
    const project = service.registerProject({ name: "Core", path: process.cwd() });
    const task = service.createTask({ projectId: project.id, title: "Tokens", prompt: "Teste" });
    const running = await service.dispatch(task.id, { selectedProvider: "antigravity", reason: "teste", candidates: [], requestedActions: [] });
    service.finishProviderRun(task.id, running.dispatchLease!, { provider: "antigravity", status: "success", response: "ok", durationMs: 1, usage: { total: 42 } });

    const statuses = await new ProviderStatusService(new Orchestrator(registryOf([adapter("codex"), adapter("antigravity")])), service, {
      read: async () => ({ usedPercent: 35, resetAt: "2026-09-21T00:00:00.000Z", windowDurationMins: 300, lifetimeTokens: 500, todayTokens: 120 })
    }).list();

    expect(statuses).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: "codex", usage: expect.objectContaining({ source: "codex_account", usedPercent: 35, resetAt: "2026-09-21T00:00:00.000Z" }) }),
      expect.objectContaining({ provider: "antigravity", usage: expect.objectContaining({ source: "eleazar_executions", totalTokens: 42, resetAt: null }) })
    ]));
    store.close();
  });

  it("conta os tokens de hoje contra o orcamento diario salvo e entrega o sinal ao roteador", async () => {
    const directory = await mkdtemp(join(tmpdir(), "eleazar-provider-status-")); temporaryDirectories.push(directory);
    const store = new SqliteControlRoomStore(join(directory, ".eleazar", "control-room.sqlite"));
    const service = new ControlRoomService(store, undefined, { useWorktrees: false });
    const project = service.registerProject({ name: "Core", path: process.cwd() });
    const task = service.createTask({ projectId: project.id, title: "Tokens", prompt: "Teste" });
    const running = await service.dispatch(task.id, { selectedProvider: "antigravity", reason: "teste", candidates: [], requestedActions: [] });
    service.finishProviderRun(task.id, running.dispatchLease!, { provider: "antigravity", status: "success", response: "ok", durationMs: 1, usage: { total: 900 } });
    const registry = registryOf([adapter("codex"), adapter("antigravity")], (id) => store.getProviderPreferences(id));
    const status = new ProviderStatusService(new Orchestrator(registry), service, { read: async () => null });
    expect(status.quotaSignal("antigravity")).toBeNull();
    await status.updatePreferences("antigravity", { dailyTokenBudget: 1_000 });
    expect(store.getProviderPreferences("antigravity")).toMatchObject({ dailyTokenBudget: 1_000 });
    const signal = status.quotaSignal("antigravity");
    expect(signal).toEqual({ usedPercent: 90, source: "budget", resetAt: expect.any(String) });
    expect(Date.parse(signal!.resetAt!)).toBeGreaterThan(Date.now());
    const listed = (await status.list(true)).find((item) => item.provider === "antigravity");
    expect(listed?.usage).toMatchObject({ todayTokens: 900, quota: { usedPercent: 90, state: "low", dailyTokenBudget: 1_000 } });
    await status.updatePreferences("antigravity", { dailyTokenBudget: null });
    expect(store.getProviderPreferences("antigravity")?.dailyTokenBudget).toBeUndefined();
    store.close();
  });

  it("mantém a cota esgotada até a renovação e só a libera depois de uma nova leitura", async () => {
    const directory = await mkdtemp(join(tmpdir(), "eleazar-provider-status-")); temporaryDirectories.push(directory);
    const store = new SqliteControlRoomStore(join(directory, "control-room.sqlite"));
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const resetAt = new Date(now + 3_600_000).toISOString();
      const window = (name: string, usedPercent: number) => ({ name, usedPercent, resetAt, durationMinutes: 300 });
      const account = (usedPercent: number) => ({ usedPercent: 10, resetAt, windowDurationMins: 300, lifetimeTokens: null, todayTokens: null,
        windows: [window("conta, janela principal", 10), window("conta, janela secundária", usedPercent), window("codex_outro, janela principal", 100)] });
      const read = vi.fn(async (): Promise<ReturnType<typeof account> | null> => account(100));
      const status = new ProviderStatusService(new Orchestrator(registryOf([adapter("codex")])), new ControlRoomService(store), { read });
      expect((await status.list())[0]?.usage.quota).toMatchObject({ usedPercent: 100, state: "exhausted" });
      now += 30 * 60_000;
      expect(status.quotaSignal("codex")).toMatchObject({ usedPercent: 100, source: "account", resetAt });
      expect(status.quotaSignal("codex")?.unconfirmed).toBeUndefined();

      now += 31 * 60_000;
      expect(status.quotaSignal("codex")).toMatchObject({ unconfirmed: true });
      read.mockResolvedValueOnce(null);
      await status.refreshQuota(["codex"]);
      expect(status.quotaSignal("codex")).toMatchObject({ unconfirmed: true });
      await status.refreshQuota(["codex"]);
      expect(read).toHaveBeenCalledTimes(2);

      now += 60_000;
      read.mockResolvedValue({ ...account(5), windows: [{ ...window("conta, janela principal", 5), resetAt: new Date(now + 3_600_000).toISOString() }] });
      await status.refreshQuota(["claude"]);
      expect(read).toHaveBeenCalledTimes(2);
      await status.refreshQuota(["codex"]);
      expect(status.quotaSignal("codex")).toMatchObject({ usedPercent: 5, windows: [{ usedPercent: 5 }] });
      expect(status.quotaSignal("codex")?.unconfirmed).toBeUndefined();
    } finally { clock.mockRestore(); store.close(); }
  });

  it("mantem o provider disponivel sem inventar quota quando a leitura de conta falha", async () => {
    const directory = await mkdtemp(join(tmpdir(), "eleazar-provider-status-")); temporaryDirectories.push(directory);
    const store = new SqliteControlRoomStore(join(directory, ".eleazar", "control-room.sqlite"));
    const service = new ControlRoomService(store, undefined, { useWorktrees: false });
    const statuses = await new ProviderStatusService(new Orchestrator(registryOf([adapter("codex"), adapter("antigravity")])), service, { read: async () => null }).list();
    expect(statuses.find((status) => status.provider === "codex")?.usage).toMatchObject({ source: "eleazar_executions", usedPercent: null, resetAt: null, totalTokens: 0 });
    store.close();
  });
});

function adapter(provider: ProviderName): AgentAdapter {
  return {
    provider,
    supportedTasks: new Set<TaskKind>(["unknown"]),
    health: async (): Promise<AgentHealth> => ({ provider, available: true, authenticated: true, version: "test", detail: "Teste" }),
    run: async (_request: AgentRunRequest): Promise<AgentRunResult> => ({ provider, status: "success", response: "ok", durationMs: 1 })
  };
}

describe("quotaFor", () => {
  it("usa o mais apertado entre o limite da conta e o orcamento diario", async () => {
    const { quotaFor } = await import("../src/control-room/provider-status.js");
    expect(quotaFor(null, null, 500)).toBeNull();
    expect(quotaFor(null, 1_000, 850)).toMatchObject({ usedPercent: 85, source: "budget", state: "low", todayTokens: 850 });
    expect(quotaFor(40, 1_000, 1_200)).toMatchObject({ usedPercent: 120, source: "budget", state: "exhausted" });
    expect(quotaFor(90, 1_000, 100)).toMatchObject({ usedPercent: 90, source: "account", state: "low" });
    expect(quotaFor(10, null, 0)).toMatchObject({ usedPercent: 10, source: "account", state: "ok", dailyTokenBudget: null });
  });
});
