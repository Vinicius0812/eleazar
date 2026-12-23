import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import { autonomySettings, parseAutonomy, type AutonomyPolicy } from "../src/core/autonomy.js";
import { previewAreaPolicy, previewPolicy } from "../src/core/autonomy-rules.js";
import type { AgentRunRequest } from "../src/core/contracts.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { acpRegistry } from "./helpers.js";

const automatic: AutonomyPolicy = { profile: "automatic", rules: {}, paths: [] };
const supervised: AutonomyPolicy = { profile: "supervised", rules: {}, paths: [{ path: "src/locked", access: "deny" }] };
const advanced: AutonomyPolicy = { profile: "advanced", rules: { create: "deny", edit: "allow" },
  paths: [{ path: "src/locked", access: "review" }, { path: "notes", access: "read-only" }] };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "eleazar-autonomy-"));
  const root = join(home, "project");
  await mkdir(join(root, "src"), { recursive: true });
  const db = join(home, "db.sqlite");
  const store = new SqliteControlRoomStore(db);
  const service = createLocalControlRoomService(store);
  const project = service.registerProject({ name: "Test", path: root, isolation: "direct" });
  const task = () => service.createTask({ projectId: project.id, title: "Teste", prompt: "Implementar painel" });
  const registry = acpRegistry();
  const calls: AgentRunRequest[] = [];
  const run = vi.fn(async (input: AgentRunRequest) => {
    calls.push(input);
    return { provider: "claude", status: "success" as const, response: "ok", durationMs: 1, sessionId: "previous" };
  });
  registry.get("claude")!.adapter.run = run;
  registry.get("claude")!.adapter.catalog = async () => ({ runtime: { path: "fake", version: "1", source: "test" },
    protocolVersion: 1, settings: [], models: [], defaultModel: null, capabilities: { loadSession: true } });
  const runner = new Orchestrator(registry);
  const executor = new ControlRoomTaskExecutor(service, runner, registry);
  const server = createControlRoomServer(service, executor);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    await rm(home, { force: true, recursive: true, maxRetries: 3 });
  });
  const { port } = server.address() as { port: number };
  const global = `http://127.0.0.1:${port}/api/control-room/autonomy`;
  const local = global + "?projectId=" + project.id;
  const save = (url: string, policy: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ policy }) });
  const settled = () => vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false), { timeout: 5_000 });
  return { global, local, db, store, project, task, service, calls, runner, run, executor, save, settled, root };
}

describe("Autonomia das tarefas", () => {
  it("mantém bloqueios ancestrais e grafias distintas ao combinar Área e projeto", () => {
    const parent = previewPolicy({ profile: "automatic", rules: {}, paths: [
      { path: "src", access: "read-only" }, { path: "src/Secret", access: "deny" }, { path: "src/secret", access: "review" }
    ] })!;
    expect(previewAreaPolicy(automatic, parent, "src")).toEqual({ profile: "automatic",
      rules: { read: "allow", create: "deny", edit: "deny" }, paths: [
        { path: "Secret", access: "deny" }, { path: "secret", access: "review" }
      ] });
    expect(previewAreaPolicy(automatic, previewPolicy({ profile: "advanced", rules: {}, paths: [
      { path: "src", access: "deny" }
    ] }), "src/nested")?.rules).toEqual({ read: "deny", create: "deny", edit: "deny" });
  });

  it("salva perfis independentes, herda regras e restrições no avançado e restaura com null", async () => {
    const f = await fixture();
    const empty = { global: null, project: null, effective: null };
    expect(await (await fetch(f.local)).json()).toEqual(empty);
    expect((await f.save(f.global, supervised)).status).toBe(200);
    const combined = await (await f.save(f.local, advanced)).json();
    expect(combined).toEqual({ global: supervised, project: advanced, effective: {
      profile: "advanced", rules: { read: "allow", create: "deny", edit: "allow" }, paths: [supervised.paths[0], advanced.paths[1]]
    } });
    const reopened = new SqliteControlRoomStore(f.db);
    try { expect(autonomySettings(reopened, f.project.id)).toEqual(combined); } finally { reopened.close(); }
    expect(await (await f.save(f.local, automatic)).json()).toMatchObject({
      effective: { profile: "automatic", rules: { read: "allow", create: "allow", edit: "allow" }, paths: [] }
    });
    expect(await (await f.save(f.local, null)).json()).toMatchObject({
      project: null, effective: { profile: "supervised", rules: { read: "allow", create: "ask", edit: "ask" } }
    });
    expect(await (await f.save(f.global, null)).json()).toEqual(empty);
    expect((await f.save(f.global + "?projectId=missing", automatic)).status).toBe(404);
  });

  it("recusa permissões desconhecidas e caminhos ambíguos sem sobrescrever o escopo", async () => {
    const f = await fixture();
    await f.save(f.local, automatic);
    for (const path of ["", "/etc", "../file", "x/./a", "src/", "x//y", "a\\b", "C:/x", "x:y", ".*", "x/.GIT", "a. ", "AUX.txt", "PROGRA~1", "a\0b"]) {
      expect(() => parseAutonomy({ ...advanced, paths: [{ path, access: "deny" }] })).toThrow();
    }
    for (const policy of [{ ...automatic, rules: { edit: "ask" } }, { ...advanced, rules: { shell: "allow" } },
      { ...advanced, paths: [{ path: "a", access: "allow" }] }, { ...advanced, paths: [...advanced.paths, ...advanced.paths] }, {}, false]) {
      expect((await f.save(f.local, policy)).status).toBe(400);
    }
    expect(f.store.getAutonomy(f.project.id)).toEqual(automatic);
  });

  it("filtra o Automático, rejeita provedor incompatível e audita a revisão mais restritiva", async () => {
    const f = await fixture();
    f.store.saveAutonomy(null, advanced);
    const task = f.task();
    const decision = await f.runner.router.route({ prompt: task.prompt, requireAutonomy: true });
    expect(decision.candidates.map((item) => item.provider)).toEqual(["claude"]);
    await expect(f.executor.start(task.id, "codex")).rejects.toThrow(/autonomia/);
    await expect(f.executor.start(task.id, "claude", undefined, "previous")).rejects.toThrow(/sessão nova/);
    await f.executor.start(task.id, undefined, undefined, undefined, undefined, "review");
    await f.settled();
    expect(f.calls[0]?.autonomy).toEqual({ ...advanced, rules: { read: "allow", create: "deny", edit: "ask" } });
    const execution = f.store.listExecutions(task.id)[0]!;
    const policies = f.store.listExecutionEvents(execution.id).filter((event) => event.kind === "edit_policy");
    expect(policies).toMatchObject([{ payload: { mode: "review", autonomy: f.calls[0]!.autonomy, scopeExpansion: false } }]);
    await f.executor.continueTask(task.id, "Continue");
    await f.settled();
    expect(f.calls[1]?.sessionId).toBeUndefined();
    expect(f.calls[1]?.autonomy?.rules.edit).toBe("allow");
    f.store.saveAutonomy(null, null);
    await expect(f.executor.start(f.task().id, "claude", undefined, "previous")).rejects.toThrow("nao pertence");
  });

  it("não deixa uma tarefa aguardando vaga executar com o perfil antigo", async () => {
    const f = await fixture();
    f.executor.setExecutionLimits(1, {});
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    f.run.mockImplementationOnce(async () => { await gate; return { provider: "claude", status: "success", response: "", durationMs: 0, sessionId: "old" }; });
    const waiting = f.task();
    await f.executor.start(f.task().id, "claude");
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    try {
      await f.executor.start(waiting.id, "codex");
      f.store.saveAutonomy(f.project.id, supervised);
    } finally { release(); }
    await f.settled();
    expect(f.store.getTask(waiting.id)?.status).toBe("failed");
    expect(f.store.listExecutions(waiting.id)[0]?.summary).toContain("autonomia");
  });

  it("aplica a política em Área e impede raízes sobrepostas de contornar caminhos restritos", async () => {
    const f = await fixture();
    f.store.saveAutonomy(null, supervised);
    const area = new ProjectAreas(f.service).create(f.project.id, f.project.directories[0]!.id, "src", "Fonte");
    const task = f.service.createTask({ projectId: f.project.id, areaId: area.id, title: "Área", prompt: "Veja" });
    await f.executor.start(task.id, "claude");
    await f.settled();
    expect(f.calls[0]?.autonomy?.paths).toEqual([{ path: "locked", access: "deny" }]);
    const nested = f.service.updateProject(f.project.id, { name: "Teste", directories: [{ id: area.directoryId }, { path: join(f.root, "src") }] });
    const both = f.service.createTask({ projectId: nested.id, directoryIds: nested.directories.map((dir) => dir.id), scopeConfirmed: true, title: "Duas", prompt: "Veja" });
    await expect(f.executor.start(both.id)).rejects.toThrow(/sobreposição/);
    expect(f.run).toHaveBeenCalledOnce();
  });

  it("rebaseia restrições herdadas na Área, persiste limites locais e omite caminhos negados", async () => {
    const f = await fixture();
    const areaHost = new ProjectAreas(f.service);
    const area = areaHost.create(f.project.id, f.project.directories[0]!.id, "src", "Fonte");
    await writeFile(join(f.root, "src", "visible.ts"), "visible");
    await writeFile(join(f.root, "src", "hidden.ts"), "hidden");
    const parent: AutonomyPolicy = { profile: "automatic", rules: {}, paths: [
      { path: "src", access: "review" }, { path: "src/hidden.ts", access: "deny" }
    ] };
    const local: AutonomyPolicy = { profile: "advanced", rules: { edit: "allow" }, paths: [
      { path: "visible.ts", access: "read-only" }
    ] };
    expect((await f.save(f.global, parent)).status).toBe(200);
    const url = f.local + "&areaId=" + area.id;
    expect((await f.save(url, local)).status).toBe(200);
    const settings = await (await fetch(url)).json();
    expect(settings).toEqual({ global: parent, project: null, area: local, effective: {
      profile: "advanced", rules: { read: "allow", create: "ask", edit: "ask" },
      paths: [{ path: "hidden.ts", access: "deny" }, { path: "visible.ts", access: "read-only" }]
    } });
    const reopened = new SqliteControlRoomStore(f.db);
    try { expect(autonomySettings(reopened, f.project.id, area.id)).toEqual(settings); } finally { reopened.close(); }
    expect(await areaHost.executionFiles(join(f.root, "src"), settings.effective)).toEqual(["visible.ts"]);
    const ask = await (await f.save(url, { ...local, rules: { read: "ask", edit: "allow" } })).json();
    expect(ask.effective.rules.read).toBe("ask");
    expect(await areaHost.executionFiles(join(f.root, "src"), ask.effective)).toEqual([]);
    expect(() => areaHost.references(f.project.id, area.id, [{ areaId: area.id, projectId: f.project.id,
      directoryId: area.directoryId, path: "visible.ts", kind: "file" }], false)).toThrow(/bloqueada/);
    expect((await f.save(url, local)).status).toBe(200);
    expect(() => areaHost.references(f.project.id, area.id, [{ areaId: area.id, projectId: f.project.id,
      directoryId: area.directoryId, path: "hidden.ts", kind: "file" }], false)).toThrow(/bloqueada/);
    const task = f.service.createTask({ projectId: f.project.id, areaId: area.id, title: "Área", prompt: "Leia a Área" });
    await f.executor.start(task.id, "claude");
    await f.settled();
    expect(f.calls[0]?.autonomy).toEqual(settings.effective);
    expect(f.calls[0]?.prompt).toContain("visible.ts");
    expect(f.calls[0]?.prompt).not.toContain("hidden.ts");
    const events = f.store.listExecutionEvents(f.store.listExecutions(task.id)[0]!.id);
    expect(events.find(event => event.kind === "edit_policy")?.payload.autonomy).toEqual(settings.effective);
    const referenced = f.service.createTask({ projectId: f.project.id, areaId: area.id, title: "Referência antiga",
      prompt: "Leia\n\nArquivos e pastas de referência (caminhos relativos à Área):\n" + JSON.stringify([{ kind: "file", path: "visible.ts" }]) });
    expect((await f.save(url, { ...local, paths: [{ path: "visible.ts", access: "deny" }] })).status).toBe(200);
    await f.executor.start(referenced.id, "claude");
    await f.settled();
    expect(f.store.getTask(referenced.id)?.status).toBe("failed");
    expect(f.calls).toHaveLength(1);
    expect((await f.save(f.local + "&areaId=missing", local)).status).toBe(404);
  });
});
