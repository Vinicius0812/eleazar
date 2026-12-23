import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createConversationService } from "../src/control-room/conversations.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import { CommitSuggestionService } from "../src/control-room/commit-suggestion.js";
import type { RepositoryPublisher } from "../src/core/control-room.js";
import type { ConversationTurn } from "../src/core/conversations.js";
import type { AgentRunRequest } from "../src/core/contracts.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { resolvePurpose } from "../src/core/purpose-defaults.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { acpRegistry, preferences } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
const codex = { provider: "codex", model: "codex-model" };
const claude = { provider: "claude", model: "claude-model" };
const auto = { provider: "auto", model: null };

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "eleazar-purposes-"));
  const db = join(directory, "state.sqlite");
  const store = new SqliteControlRoomStore(db);
  const service = createLocalControlRoomService(store);
  const project = service.registerProject({ name: "Repo", path: directory, isolation: "direct" });
  const registry = acpRegistry({}, (id) => store.getProviderPreferences(id) ?? preferences());
  const calls: Array<{ provider: string; request: AgentRunRequest }> = [];
  for (const { adapter } of registry.list()) {
    const { provider } = adapter;
    adapter.catalog = async () => ({ runtime: { path: provider, version: "1", source: "fake" }, protocolVersion: 1,
      settings: [], defaultModel: null, models: [{ id: provider + "-model", name: "Modelo" }] });
    adapter.run = async (request) => {
      calls.push({ provider, request });
      const response = JSON.stringify({ type: "fix", scope: "", summary: "corrige", details: [], replacement: "ok" });
      return { provider, status: "success", response, durationMs: 1 };
    };
  }
  const runner = new Orchestrator(registry);
  const executor = new ControlRoomTaskExecutor(service, runner, registry);
  const turns: ConversationTurn[] = [];
  const conversations = createConversationService(store, service, registry, {
    respond: async (turn) => { turns.push(turn); return { text: "ok" }; }
  });
  const publisher = { direct: { inspect: async () => ({ files: ["file"] }) } } as unknown as RepositoryPublisher;
  const suggestions = new CommitSuggestionService(store, publisher, runner);
  const server = createControlRoomServer(service, executor, undefined, undefined, undefined, undefined, undefined, suggestions, conversations);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const { port } = server.address() as { port: number };
  const base = `http://127.0.0.1:${port}/api/control-room`;
  const url = base + "/purpose-defaults";
  const local = url + "?projectId=" + project.id;
  const post = (endpoint: string, body: object) => fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { db, store, service, project, executor, conversations, suggestions, turns, calls, url, local, base, post };
}

describe("Padrões por finalidade", () => {
  it("persiste os dois escopos, substitui somente o solicitado e distingue herança de Automático", async () => {
    const { db, project, url, local, post, store } = await fixture();
    expect(await (await fetch(local)).json()).toEqual({ global: {}, project: {} });
    const global = { implementation: codex, review: claude };
    expect(await (await post(url, { defaults: global })).json()).toEqual({ global, project: {} });
    const override = { implementation: auto };
    expect(await (await post(local, { defaults: override })).json()).toEqual({ global, project: override });
    const reopened = new SqliteControlRoomStore(db);
    try {
      expect(resolvePurpose(reopened, project.id, "implementation")).toEqual(auto);
      expect(resolvePurpose(reopened, project.id, "review")).toEqual(claude);
      expect(resolvePurpose(reopened, project.id, "review", codex)).toEqual(codex);
    } finally { reopened.close(); }
    expect(await (await post(local, { defaults: {} })).json()).toEqual({ global, project: {} });
    expect(resolvePurpose(store, project.id, "implementation")).toEqual(codex);
    expect((await post(url + "?projectId=missing", { defaults: {} })).status).toBe(404);
    store.saveProviderPreferences("claude", preferences({ enabled: false }), new Date().toISOString());
    for (const defaults of [{ conversation: codex }, { editor: codex }, { commit: codex }, { testing: claude },
      { unknown: auto }, { review: { provider: "auto", model: "x" } }, { review: { provider: "missing", model: null } }, []]) {
      expect((await post(url, { defaults })).status).toBe(400);
    }
    expect(store.getPurposeDefaults(null)).toEqual(global);
  });

  it("usa a classificação, respeita substituições e não cruza modelo entre provedores", async () => {
    const { store, service, project, calls, executor, base, post } = await fixture();
    store.savePurposeDefaults(null, { implementation: claude });
    store.savePurposeDefaults(project.id, { implementation: codex });
    const run = async (choice: object) => {
      const task = service.createTask({ projectId: project.id, title: "Teste", prompt: "Implementar painel" });
      expect(task.kind).toBe("implementation");
      expect((await post(base + "/tasks/" + task.id + "/execute", choice)).status).toBe(202);
      await vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false));
      return calls.at(-1)!;
    };
    expect(await run({})).toMatchObject({ provider: "codex", request: { model: "codex-model" } });
    const specific = await run({ provider: "claude" });
    expect(specific.provider).toBe("claude");
    expect(specific.request.model).toBeUndefined();
    expect((await run({ provider: "auto" })).request.model).toBeUndefined();
    store.savePurposeDefaults(project.id, {});
    expect(await run({})).toMatchObject({ provider: "claude", request: { model: "claude-model" } });
  });

  it("aplica as configurações ao Code a cada turno e mantém o Chat geral separado", async () => {
    const { store, project, conversations, turns, base, post } = await fixture();
    store.saveConversationSpaceSettings({ space: "code", model: "space", defaultMode: "chat" }, new Date().toISOString());
    store.savePurposeDefaults(null, { conversation: claude });
    const code = conversations.create({ projectId: project.id });
    const send = async (choice: object, action = "messages") => {
      const response = await post(base + "/conversations/" + code.id + "/" + action, { text: "Olá", ...choice });
      await vi.waitFor(() => expect(conversations.isActive(code.id)).toBe(false));
      return response.status;
    };
    expect(await send({})).toBe(202);
    store.savePurposeDefaults(project.id, { conversation: { provider: "claude", model: "local" } });
    expect(await send({}, "messages/context")).toBe(202);
    expect(await send({ provider: "claude", model: "manual" })).toBe(202);
    expect(await send({ provider: "auto" })).toBe(202);
    expect(turns.map((turn) => turn.model)).toEqual(["claude-model", "local", "manual", "space"]);
    expect(await send({ provider: "codex" })).toBe(400);
    const chat = conversations.create({ space: "chat" });
    await expect(conversations.sendInput(chat.id, "Olá", "general", claude)).rejects.toThrow("Code");
    store.saveProviderPreferences("claude", preferences({ enabled: false }), new Date().toISOString());
    expect(await send({})).toBe(400);
    expect(turns).toHaveLength(4);
  });

  it("usa a escolha correta nas sugestões da tarefa, Central Git e editor", async () => {
    const { store, project, service, calls, suggestions } = await fixture();
    store.saveProviderPreferences("claude", preferences({ defaultModel: "padrão" }), new Date().toISOString());
    store.savePurposeDefaults(null, { editor: { provider: "claude", model: null }, commit: auto });
    store.savePurposeDefaults(project.id, { commit: claude });
    const task = service.createTask({ projectId: project.id, title: "Teste", prompt: "Teste" });
    await suggestions.suggest(task.id);
    await suggestions.suggestSelection(project.id, [{ path: "file", previousPath: null, kind: "modified", additions: 1, deletions: 0 }]);
    const edit = { instruction: "Corrija", selection: "texto" };
    await suggestions.suggestEdit(edit, project.id);
    await suggestions.suggestEdit({ ...edit, provider: "auto" }, project.id);
    expect(calls.map(({ request }) => request.model)).toEqual(["claude-model", "claude-model", "padrão", undefined]);
    expect(calls.every(({ request }) => request.tools === "deny")).toBe(true);
  });
});
