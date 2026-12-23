import { access, readdir } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { CommitSuggestionService } from "../src/control-room/commit-suggestion.js";
import { formatCommitMessage, validateCommitDraft } from "../src/core/commit-message.js";
import type { ControlRoomStore, RepositoryPublisher } from "../src/core/control-room.js";
import type { AgentAdapter, AgentRunRequest } from "../src/core/contracts.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { descriptorOf, preferences } from "./helpers.js";
import { ProviderRegistry } from "../src/core/provider-registry.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { ControlRoomService } from "../src/core/control-room-service.js";

const draft = { type: "fix", scope: "PHP 8.5", summary: "remove funções descontinuadas", details: ["Ajusta compatibilidade", "Atualiza testes"] };
function fixture(response = JSON.stringify(draft)) {
  const store = { getTask: vi.fn(() => ({ title: `Corrige PHP https://user:${"s".repeat(210)}@host/repo token=private`, prompt: "PROMPT_SECRETO", dispatchLease: null, usesWorktree: true, projectId: "p", directoryIds: ["d"] })),
    getPurposeDefaults: vi.fn(() => ({})),
    getProject: vi.fn(() => ({ directories: [{ id: "d", path: "PRIVATE_PATH" }] })),
    listTaskWorktrees: vi.fn(() => [{ directoryId: "d", path: "PRIVATE_PATH" }]) } as unknown as ControlRoomStore;
  const publisher = { inspect: vi.fn(async () => ({ changedFiles: 3, files: ["PRIVATE_FILE", "b", "c"], remote: "PRIVATE_REMOTE" })),
    direct: { inspect: vi.fn(async () => ({ files: ["PRIVATE_FILE"] })) } } as unknown as RepositoryPublisher;
  const run = vi.fn(async (request: AgentRunRequest) => {
    expect(await readdir(request.cwd)).toEqual([]);
    expect(request.tools).toBe("deny");
    expect(await request.onPermission!({ sessionId: "s", toolCallId: "t", title: "shell", options: [{ id: "allow", name: "Allow", kind: "allow_once" }] })).toBeNull();
    return { provider: "fake", status: "success" as const, response, durationMs: 1 };
  });
  const adapter: AgentAdapter = { provider: "fake", supportedTasks: new Set(["planning"]),
    health: async () => ({ provider: "fake", available: true, authenticated: true, detail: "fake" }), run };
  const unsafe = { ...adapter, provider: "unsafe", health: vi.fn(async () => ({ provider: "unsafe", available: true, authenticated: true, detail: "fake" })) };
  const orchestrator = new Orchestrator(new ProviderRegistry([
    { descriptor: descriptorOf("unsafe", { affinity: { planning: 100 } }), adapter: unsafe },
    { descriptor: descriptorOf("fake", { supportsToolDenial: true }), adapter }
  ], () => preferences()));
  return { service: new CommitSuggestionService(store, publisher, orchestrator), store, publisher, run, unsafe };
}

describe("Sugestões de edição", () => {
  const input = { instruction: "Remova o trecho", selection: "  trecho\n" };
  it("filtra provedores sem garantia de isolamento antes de rotear e respeita a escolha explícita", async () => {
    const { service, run, unsafe } = fixture('{"replacement":""}');
    expect(await service.suggestEdit(input)).toEqual({ replacement: "", provider: "fake" });
    expect(await service.suggestEdit({ ...input, provider: "fake", model: "compact" })).toEqual({ replacement: "", provider: "fake" });
    expect(run.mock.calls[1]![0]).toMatchObject({ model: "compact", tools: "deny" });
    await expect(access(run.mock.calls[1]![0].cwd)).rejects.toThrow();
    await expect(service.suggestEdit({ ...input, provider: "unsafe" })).rejects.toThrow("sem ferramentas");
    expect(unsafe.health).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each(["", "texto", "{}", '{"replacement":null}', JSON.stringify({ replacement: "x".repeat(32_001) })])("recusa respostas inválidas", async (response) => {
    await expect(fixture(response).service.suggestEdit(input)).rejects.toThrow("Resposta de edição inválida");
  });
});

describe("Commit suggestions", () => {
  it("serves suggestions only through the explicit local POST endpoint", async () => {
    const { service, store, run } = fixture();
    const server = createControlRoomServer(new ControlRoomService(store), undefined, undefined, undefined, undefined, undefined, undefined, service);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as { port: number };
      const url = `http://127.0.0.1:${address.port}/api/control-room/tasks/task/commit-suggestion`;
      expect((await fetch(url)).status).toBe(404);
      expect(run).not.toHaveBeenCalled();
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ draft, provider: "fake" });
      expect(run).toHaveBeenCalledOnce();
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  });
  it("uses Automatico without task dispatch, sends bounded metadata and removes its empty session directory", async () => {
    const { service, run, store } = fixture();
    expect(await service.suggest("task")).toEqual({ draft, provider: "fake" });
    const request = run.mock.calls[0]![0];
    expect(request.prompt).toContain("Corrige PHP https://host/repo [omitido]");
    expect(request.prompt).toContain('"changedFiles":3');
    for (const secret of ["PROMPT_SECRETO", "PRIVATE_PATH", "PRIVATE_FILE", "PRIVATE_REMOTE", "private", "s".repeat(200)]) expect(request.prompt).not.toContain(secret);
    expect(request).not.toHaveProperty("sessionId");
    expect(request).not.toHaveProperty("additionalDirectories");
    await expect(access(request.cwd)).rejects.toThrow();
    expect(store.listTaskWorktrees).toHaveBeenCalledOnce();
  });

  it("suggests a message from the registered primary folder for direct tasks", async () => {
    const { service, store, publisher, run } = fixture();
    vi.mocked(store.getTask).mockReturnValue({ ...store.getTask("task")!, usesWorktree: false });
    expect(await service.suggest("task")).toEqual({ draft, provider: "fake" });
    expect(publisher.direct!.inspect).toHaveBeenCalledWith("PRIVATE_PATH");
    expect(publisher.inspect).not.toHaveBeenCalled();
    expect(run.mock.calls[0]![0].prompt).toContain('"changedFiles":1');
    expect(run.mock.calls[0]![0].prompt).not.toContain("PRIVATE_FILE");
  });

  it.each(["não é JSON", JSON.stringify({ ...draft, type: "shell" }), JSON.stringify({ ...draft, summary: "x\ny" }), "x".repeat(8_001)])("rejects invalid provider output and keeps manual fallback", async (response) => {
    await expect(fixture(response).service.suggest("task")).rejects.toThrow("continue manualmente");
  });

  it("does not call a model during a task turn or with no changes", async () => {
    const first = fixture();
    vi.mocked(first.store.getTask).mockReturnValue({ dispatchLease: "busy" } as ReturnType<ControlRoomStore["getTask"]>);
    await expect(first.service.suggest("task")).rejects.toThrow("Aguarde");
    expect(first.run).not.toHaveBeenCalled();
    const second = fixture();
    vi.mocked(second.publisher.inspect).mockResolvedValue({ remote: null, changedFiles: 0, files: [], commitsAhead: 0 });
    await expect(second.service.suggest("task")).rejects.toThrow("Não há alterações");
    expect(second.run).not.toHaveBeenCalled();
  });

  it("formats the selected type, local timestamp and actual task branch", () => {
    expect(formatCommitMessage(draft, "eleazar/php", new Date(2026, 10, 9, 13, 59))).toEqual({
      title: "🐛 fix(PHP 8.5): remove funções descontinuadas",
      body: "- Ajusta compatibilidade\n- Atualiza testes\n\n[2026-11-09 13:59] Branch: eleazar/php"
    });
    expect(() => validateCommitDraft({ ...draft, details: Array(13).fill("item") })).toThrow();
  });
});
