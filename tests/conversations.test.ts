import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ConversationService } from "../src/core/conversation-service.js";
import { parseCoordinatorReply, redirectMarker, type ConversationAgent, type ConversationTurn, type CoordinatorCatalog } from "../src/core/conversations.js";
import { AcpConversationAgent } from "../src/adapters/acp-conversation-agent.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createConversationService } from "../src/control-room/conversations.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ControlRoomTaskExecutor, type ControlRoomTaskRunner } from "../src/control-room/task-executor.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import type { AgentRunRequest, RouteDecision } from "../src/core/contracts.js";
import { acpRegistry } from "./helpers.js";

const temporaryDirectories: string[] = [];
afterEach(async () => { await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

const catalog: CoordinatorCatalog = {
  projects: [{ id: "p1", name: "Loja", directories: [{ id: "d1", name: "web", path: "C:\\loja\\web", isGitRepository: true }, { id: "d2", name: "api", path: "C:\\loja\\api", isGitRepository: true }] },
    { id: "p2", name: "Site", directories: [{ id: "d3", name: "site", path: "C:\\site", isGitRepository: false }] }],
  agents: [{ id: "claude", label: "Claude Code" }, { id: "codex", label: "Codex" }]
};

describe("parseCoordinatorReply", () => {
  it("accepts proposals for several projects and drops any that names an id outside the catalog", () => {
    const parsed = parseCoordinatorReply("```json\n" + JSON.stringify({ reply: "Duas tarefas.", proposals: [
      { projectId: "p1", targetDirectoryId: "d1", directoryIds: ["d2", "d1"], title: "Tela", prompt: "Faça a tela", agent: "codex" },
      { projectId: "p2", title: "Texto", prompt: "Ajuste o texto" },
      { projectId: "p9", title: "X", prompt: "Y" },
      { projectId: "p1", targetDirectoryId: "d3", title: "X", prompt: "Y" },
      { projectId: "p1", directoryIds: ["d1", "zz"], title: "X", prompt: "Y" },
      { projectId: "p1", title: "X", prompt: "Y", agent: "gemini" }
    ] }) + "\n```", catalog);
    expect(parsed.reply).toBe("Duas tarefas.");
    expect(parsed.proposals).toEqual([
      { projectId: "p1", targetDirectoryId: "d1", directoryIds: ["d1", "d2"], title: "Tela", prompt: "Faça a tela", agent: "codex" },
      { projectId: "p2", targetDirectoryId: "d3", directoryIds: ["d3"], title: "Texto", prompt: "Ajuste o texto", agent: "auto" }
    ]);
    expect(parsed.rejected).toEqual(["Proposta 3: projeto inexistente.", "Proposta 4: pasta principal inexistente neste projeto.",
      "Proposta 5: pasta inexistente neste projeto.", "Proposta 6: provedor inexistente."]);
  });

  it("recovers literal line breaks inside a task prompt without changing its contents", () => {
    const prompt = "Abra C:\\loja\\web.\n- Confira a \"tarefa\".\r\n\t- Não publique.";
    const raw = JSON.stringify({ reply: "Proponho uma tarefa.", proposals: [{ projectId: "p1", title: "Investigar", prompt }] })
      .replace(/\\[rnt]/g, (escape) => JSON.parse('"' + escape + '"'));
    expect(() => JSON.parse(raw)).toThrow();
    expect(parseCoordinatorReply(raw, catalog)).toMatchObject({
      reply: "Proponho uma tarefa.",
      proposals: [{ projectId: "p1", targetDirectoryId: "d1", prompt }],
      rejected: []
    });
    const wrongProject = raw.replace('"p1"', '"p9"');
    expect(parseCoordinatorReply(wrongProject, catalog)).toMatchObject({
      proposals: [], rejected: ["Proposta 1: projeto inexistente."]
    });
  });

  it("does not guess the rest of an incomplete task proposal", () => {
    const raw = '{"reply":"Proponho","proposals":[{"projectId":"p1","prompt":"Primeiro\nDepois"';
    expect(parseCoordinatorReply(raw, catalog)).toEqual({
      reply: "Não consegui montar o card. Nenhuma tarefa foi criada. Tente enviar o pedido novamente.",
      proposals: [],
      rejected: []
    });
  });

  it("keeps an answer that is not JSON as plain text", () => {
    expect(parseCoordinatorReply("Qual projeto?", catalog)).toEqual({ reply: "Qual projeto?", proposals: [], rejected: [] });
  });
});

class FakeAgent implements ConversationAgent {
  turns: ConversationTurn[] = [];
  constructor(private readonly answer: (turn: ConversationTurn) => string) {}
  async respond(turn: ConversationTurn) {
    this.turns.push(turn);
    const text = this.answer(turn);
    if (turn.mode === "chat") for (const part of text.match(/.{1,8}/gs) ?? []) turn.onText(part);
    return { text };
  }
}

async function store() {
  const directory = await mkdtemp(join(tmpdir(), "eleazar-conversations-"));
  temporaryDirectories.push(directory);
  return new SqliteControlRoomStore(join(directory, ".eleazar", "control-room.sqlite"));
}
const settled = (service: ConversationService, id: string) => vi.waitFor(() => expect(service.isActive(id)).toBe(false));

describe("ConversationService", () => {
  it("shows the text already received to a client that opens the conversation mid-answer, without repeating it", async () => {
    const db = await store();
    try {
      let turn!: ConversationTurn;
      let finish!: (text: string) => void;
      const respond = (input: ConversationTurn) => { turn = input; return new Promise<{ text: string }>((resolve) => { finish = (text) => resolve({ text }); }); };
      const service = new ConversationService(db, { respond }, { catalog: () => catalog, workspace: () => null });
      const { id } = service.create();
      const { assistant } = service.send(id, "Explique", "chat");
      await vi.waitFor(() => expect(turn).toBeDefined());
      for (const part of ["um ", "dois ", "três"]) turn.onText(part);

      const opened = service.get(id);
      expect(opened.messages.at(-1)).toMatchObject({ id: assistant.id, status: "streaming", content: "um dois três" });
      const cursor = Number(opened.lastEventId!.split(":").at(-1));
      expect(service.events(id, cursor)).toEqual([]);
      turn.onText(" quatro");
      expect(service.events(id, cursor).map((event) => event.payload.text)).toEqual([" quatro"]);
      expect(service.get(id).messages.at(-1)?.content).toBe("um dois três quatro");
      // What a crash of the host would leave on record.
      await vi.waitFor(() => expect(db.listConversationMessages(id).at(-1)).toMatchObject({ status: "streaming", content: "um dois três quatro" }), { timeout: 5_000 });

      turn.onText(" sobra"); // leaves a partial save pending when the answer ends
      finish("Resposta final");
      await settled(service, id);
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      expect(db.listConversationMessages(id).at(-1)).toMatchObject({ status: "done", content: "Resposta final" });
      expect(service.get(id).messages.at(-1)?.content).toBe("Resposta final");
    } finally { db.close(); }
  }, 15_000);

  it("keeps an answer the database refuses, shows why, and records it when the database is back", async () => {
    const db = await store();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      let finish!: (text: string) => void;
      const service = new ConversationService(db, { respond: () => new Promise((resolve) => { finish = (text) => resolve({ text }); }) },
        { catalog: () => catalog, workspace: () => null });
      const { id } = service.create();
      service.send(id, "Explique", "chat");
      await vi.waitFor(() => expect(finish).toBeDefined());
      const failing = vi.spyOn(db, "saveConversationMessage").mockImplementation(() => { throw new Error("disco cheio"); });
      finish("Resposta final");
      await settled(service, id);
      expect(service.get(id)).toMatchObject({ active: false });
      expect(service.get(id).messages.at(-1)).toMatchObject({ status: "failed", content: "Resposta final", error: expect.stringContaining("disco cheio") });
      expect(db.listConversationMessages(id).at(-1)).toMatchObject({ status: "streaming" });

      failing.mockRestore();
      await vi.waitFor(() => expect(db.listConversationMessages(id).at(-1)).toMatchObject({ status: "done", content: "Resposta final", error: null }), { timeout: 8_000 });
      expect(service.get(id).messages.at(-1)).toMatchObject({ status: "done" });
      expect(service.events(id).at(-1)).toMatchObject({ kind: "updated" });
    } finally { errors.mockRestore(); db.close(); }
  }, 15_000);

  it("does not let a failing listener or event record end the answer", async () => {
    const db = await store();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const service = new ConversationService(db, new FakeAgent(() => "um dois três"), { catalog: () => catalog, workspace: () => null });
      const { id } = service.create();
      service.onEvent(id, () => { throw new Error("cliente fechado"); });
      const append = db.appendConversationEvent.bind(db);
      vi.spyOn(db, "appendConversationEvent").mockImplementation((...args) => {
        if (args[1] === "chunk") throw new Error("disco cheio");
        return append(...args);
      });
      service.send(id, "Explique", "chat");
      await settled(service, id);
      expect(service.get(id).messages.at(-1)).toMatchObject({ status: "done", content: "um dois três" });
    } finally { errors.mockRestore(); db.close(); }
  });

  it("ends the answers in progress when the host closes, keeping their text and the reason", async () => {
    const db = await store();
    try {
      let turn!: ConversationTurn;
      const respond = (input: ConversationTurn) => { turn = input; return new Promise<{ text: string }>((_, reject) => {
        input.signal.addEventListener("abort", () => reject(new Error("abortado")), { once: true });
      }); };
      const service = new ConversationService(db, { respond }, { catalog: () => catalog, workspace: () => null });
      const { id } = service.create();
      service.send(id, "Explique", "chat");
      await vi.waitFor(() => expect(turn).toBeDefined());
      turn.onText("metade");
      await service.closeAll("O Eleazar foi encerrado.");
      expect(service.hasActiveTurns()).toBe(false);
      expect(db.listConversationMessages(id).at(-1)).toMatchObject({ status: "failed", content: "metade", error: "O Eleazar foi encerrado." });
      expect(() => service.send(id, "Outra", "chat")).toThrow("encerrando");
    } finally { db.close(); }
  });

  it("persists a recovered coordinator proposal as a card, not raw JSON", async () => {
    const db = await store();
    try {
      const prompt = "Confira o push.\nNão publique.";
      const raw = JSON.stringify({ reply: "Proposta pronta.", proposals: [{ projectId: "p1", title: "Conferir push", prompt }] })
        .replace("\\n", "\n");
      const agent = new FakeAgent(() => raw);
      const service = new ConversationService(db, agent, { catalog: () => catalog, workspace: () => null });
      const conversation = service.create();
      service.send(conversation.id, "Investigue o push", "coordinator");
      await settled(service, conversation.id);
      expect(service.get(conversation.id).messages.at(-1)).toMatchObject({
        kind: "proposals", status: "done", content: "Proposta pronta.", proposals: [{ status: "proposed", prompt }]
      });
      expect(agent.turns).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("keeps Chat isolated and uses the configured Haiku with a dedicated system prompt", async () => {
    const db = await store();
    const models = vi.fn(async () => [{ id: "sonnet", name: "Sonnet" }, { id: "haiku", name: "Haiku" }, { id: "fast", name: "Claude Haiku 4.5" }]);
    const respond = vi.fn(async (turn: ConversationTurn) => {
      turn.onText("Olá");
      return { text: redirectMarker, model: turn.model!, provider: "claude", usage: { total: 13 } };
    });
    const readCatalog = vi.fn(() => catalog);
    const workspace = vi.fn(() => null);
    const autoDelegate = vi.fn(async () => []);
    const service = new ConversationService(db, { models, respond }, { catalog: readCatalog, workspace, autoDelegate });
    const chat = service.create({ space: "chat" });
    const code = service.create();
    expect(service.list("chat")).toEqual([chat]);
    expect(service.list("code")).toEqual([code]);
    expect(await service.settings("chat")).toMatchObject({ defaultMode: "general", activeModel: "haiku", models: [{ id: "haiku" }, { id: "fast" }] });
    await expect(service.saveSettings("chat", { model: "sonnet" })).rejects.toMatchObject({ statusCode: 400 });
    await expect(service.saveSettings("chat", { defaultMode: "coordinator" })).rejects.toMatchObject({ statusCode: 400 });
    await service.saveSettings("chat", { model: "fast" });
    await service.saveSettings("code", { model: "sonnet", defaultMode: "chat" });
    expect(db.getConversationSpaceSettings("chat")).toEqual({ space: "chat", model: "fast", defaultMode: "general" });
    expect(db.getConversationSpaceSettings("code")).toEqual({ space: "code", model: "sonnet", defaultMode: "chat" });
    expect(() => service.send(chat.id, "Altere", "coordinator")).toThrow("Modo incompatível");
    expect(() => service.send(code.id, "Olá", "general")).toThrow("Modo incompatível");
    await expect(service.sendInput(chat.id, "Olá", "general", { references: [] })).rejects.toMatchObject({ statusCode: 400 });

    service.send(chat.id, "Olá", "general");
    await settled(service, chat.id);
    expect(respond.mock.calls[0]?.[0]).toMatchObject({ mode: "general", model: "fast", workspace: null, systemPrompt: expect.stringContaining("assistente de conversa geral") });
    expect(respond.mock.calls[0]?.[0].prompt).not.toMatch(/Catálogo|Projetos cadastrados|p1|ELEAZAR:COORDENADOR/);
    expect(service.get(chat.id).messages.at(-1)).toMatchObject({ kind: "text", status: "done", content: redirectMarker, proposals: [], model: "fast", provider: "claude", usage: { total: 13 } });
    expect(service.events(chat.id)).toContainEqual(expect.objectContaining({ kind: "chunk", payload: expect.objectContaining({ text: "Olá" }) }));
    expect(readCatalog).not.toHaveBeenCalled();
    expect(workspace).not.toHaveBeenCalled();
    expect(autoDelegate).not.toHaveBeenCalled();

    models.mockResolvedValue([{ id: "sonnet", name: "Sonnet" }]);
    service.send(chat.id, "Outra", "general");
    await settled(service, chat.id);
    expect(service.get(chat.id).messages.at(-1)).toMatchObject({ status: "failed", error: expect.stringContaining("Haiku") });
    expect(respond).toHaveBeenCalledTimes(1);
    service.send(code.id, "Proponha uma tarefa", "coordinator");
    await settled(service, code.id);
    expect(respond.mock.calls[1]?.[0]).toMatchObject({ model: "sonnet", prompt: expect.stringContaining("Responda SOMENTE com um objeto JSON") });
    expect(respond.mock.calls[1]?.[0].systemPrompt).toBeUndefined();
    db.close();
  });

  it("retains legacy conversations as Code and persists space settings across reopening", async () => {
    const directory = await mkdtemp(join(tmpdir(), "eleazar-legacy-chat-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "control-room.sqlite");
    const legacy = new Database(path);
    legacy.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, project_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO conversations VALUES ('legacy', 'Antiga', NULL, '2026-01-01', '2026-01-01')`);
    legacy.close();
    const db = new SqliteControlRoomStore(path);
    expect(db.getConversation("legacy")).toMatchObject({ title: "Antiga", space: "code" });
    db.saveConversationSpaceSettings({ space: "chat", model: "haiku", defaultMode: "general" }, "2026-01-01");
    db.close();
    const reopened = new SqliteControlRoomStore(path);
    expect(reopened.getConversationSpaceSettings("chat")).toEqual({ space: "chat", model: "haiku", defaultMode: "general" });
    expect(reopened.getConversationSpaceSettings("code")).toBeNull();
    reopened.close();
  });

  it("streams a read-only chat answer, persists it and offers the coordinator when the agent asks for it", async () => {
    const db = await store();
    const agent = new FakeAgent((turn) => turn.mode === "chat" && turn.prompt.includes("rode os testes") ? `Isso pede comandos.\n${redirectMarker}` : turn.mode === "chat" ? "O login fica em auth.ts." : JSON.stringify({ reply: "Proponho uma tarefa.", proposals: [{ projectId: "p1", title: "Rodar testes", prompt: "Rode os testes", agent: "auto" }] }));
    const service = new ConversationService(db, agent, { catalog: () => catalog, workspace: () => ({ cwd: "C:\\loja\\web", additionalDirectories: [] }) });
    const conversation = service.create();
    service.send(conversation.id, "Onde fica o login?", "chat");
    expect(() => service.send(conversation.id, "outra", "chat")).toThrow("Aguarde");
    await settled(service, conversation.id);
    const first = service.get(conversation.id);
    expect(first.conversation.title).toBe("Onde fica o login?");
    expect(first.messages.map((message) => [message.role, message.content, message.status])).toEqual([["user", "Onde fica o login?", "done"], ["assistant", "O login fica em auth.ts.", "done"]]);
    expect(agent.turns[0]).toMatchObject({ mode: "chat", workspace: { cwd: "C:\\loja\\web" } });
    expect(agent.turns[0]!.prompt).toContain("Não altere arquivos");
    const chunks = service.events(conversation.id).filter((event) => event.kind === "chunk").map((event) => event.payload.text).join("");
    expect(chunks).toBe("O login fica em auth.ts.");

    service.send(conversation.id, "Agora rode os testes", "chat");
    await settled(service, conversation.id);
    const card = service.get(conversation.id).messages.at(-1)!;
    expect(card).toMatchObject({ kind: "redirect", content: "Isso pede comandos." });

    service.redirect(conversation.id, card.id);
    await settled(service, conversation.id);
    const messages = service.get(conversation.id).messages;
    expect(messages.at(-2)).toMatchObject({ role: "user", mode: "coordinator", content: "Agora rode os testes" });
    expect(messages.at(-1)).toMatchObject({ mode: "coordinator", kind: "proposals", content: "Proponho uma tarefa.", proposals: [{ projectId: "p1", targetDirectoryId: "d1", status: "proposed" }] });
    // The coordinator gets the earlier conversation as context, and no folder to read.
    expect(agent.turns.at(-1)).toMatchObject({ mode: "coordinator", workspace: null });
    expect(agent.turns.at(-1)!.prompt).toContain("O login fica em auth.ts.");
    const proposal = messages.at(-1)!.proposals[0]!;
    service.updateProposal(conversation.id, proposal.id, { status: "executed", taskId: "t1" });
    expect(() => service.updateProposal(conversation.id, proposal.id, { status: "dismissed" })).toThrow("ja foi executada");
    expect(service.events(conversation.id, 3).every((event) => event.sequence > 3)).toBe(true);
    db.close();
  });

  it("records a failed answer and marks answers cut by a restart", async () => {
    const db = await store();
    const service = new ConversationService(db, { respond: async () => ({ text: "", error: "Sem login." }) }, { catalog: () => catalog, workspace: () => null });
    const conversation = service.create();
    service.send(conversation.id, "Oi", "chat");
    await settled(service, conversation.id);
    expect(service.get(conversation.id).messages.at(-1)).toMatchObject({ status: "failed", error: "Sem login." });
    db.saveConversationMessage({ ...service.get(conversation.id).messages.at(-1)!, id: "cut", status: "streaming" });
    expect(db.failStreamingConversationMessages("Reiniciado", new Date().toISOString())).toBe(1);
    expect(db.getConversationMessage("cut")).toMatchObject({ status: "failed", error: "Reiniciado" });
    db.close();
  });
});

describe("AcpConversationAgent", () => {
  it("reads the project folders in chat and uses no tools, in an empty folder, as coordinator", async () => {
    const requests: AgentRunRequest[] = [];
    const run = vi.fn(async (request: AgentRunRequest) => {
      requests.push(request);
      request.onUpdate?.({ sessionId: "s", kind: "agent_message_chunk", payload: { content: { type: "text", text: "olá" } } });
      expect(await request.onPermission?.({ sessionId: "s", toolCallId: "t", title: "Write", options: [{ id: "ok", name: "ok", kind: "allow_once" }] })).toBeNull();
      return { provider: "claude", status: "success" as const, response: "olá", durationMs: 1 };
    });
    const agent = new AcpConversationAgent(() => ({ run }));
    const chunks: string[] = [];
    const signal = new AbortController().signal;
    await agent.respond({ mode: "chat", prompt: "p", workspace: { cwd: process.cwd(), additionalDirectories: ["x"] }, signal, onText: (text) => chunks.push(text) });
    await agent.respond({ mode: "coordinator", prompt: "p", workspace: null, signal, onText: () => undefined });
    await agent.respond({ mode: "general", prompt: "p", systemPrompt: "Assistente geral", model: "haiku", workspace: { cwd: process.cwd(), additionalDirectories: ["x"] }, signal, onText: () => undefined });
    expect(requests[0]).toMatchObject({ cwd: process.cwd(), additionalDirectories: ["x"], tools: "read" });
    expect(requests[1]).toMatchObject({ tools: "deny", additionalDirectories: [] });
    expect(requests[1]!.cwd).not.toBe(process.cwd());
    expect(requests[2]).toMatchObject({ model: "haiku", systemPrompt: "Assistente geral", tools: "deny", additionalDirectories: [] });
    expect(requests[2]!.cwd).not.toBe(process.cwd());
    expect(chunks).toEqual(["olá"]);
    expect(await new AcpConversationAgent(() => undefined).respond({ mode: "chat", prompt: "p", workspace: null, signal, onText: () => undefined })).toMatchObject({ error: expect.stringContaining("não está registrado") });
  });
});

describe("Delegar sem perguntar", () => {
  it("starts the coordinator's proposals right away only for projects that turned it on", async () => {
    const db = await store();
    const service = createLocalControlRoomService(db);
    const auto = service.registerProject({ name: "Auto", path: process.cwd() });
    const extra = await mkdtemp(join(tmpdir(), "eleazar-conversation-manual-")); temporaryDirectories.push(extra);
    const manual = service.registerProject({ name: "Manual", path: extra });
    expect(service.setProjectAutoDelegate(auto.id, true)).toMatchObject({ autoDelegate: true });
    expect(db.getProject(manual.id)).toMatchObject({ autoDelegate: false });
    const agent = new FakeAgent(() => JSON.stringify({ reply: "Duas.", proposals: [{ projectId: auto.id, title: "A", prompt: "Faça A" }, { projectId: manual.id, title: "M", prompt: "Faça M" }] }));
    const route: RouteDecision = { taskKind: "planning", selected: "claude", candidates: [{ provider: "claude", score: 1, reasons: ["teste"], health: { provider: "claude", available: true, authenticated: true, detail: "ok" } }] };
    const runner: ControlRoomTaskRunner = { router: { route: async () => route }, run: async () => ({ route, result: { provider: "claude", status: "success", response: "Feito.", durationMs: 1 } }) };
    const executor = new ControlRoomTaskExecutor(service, runner, acpRegistry());
    const conversations = createConversationService(db, service, acpRegistry(), agent, executor);
    const conversation = conversations.create();
    conversations.send(conversation.id, "Faça as duas", "coordinator");
    await vi.waitFor(() => expect(conversations.isActive(conversation.id)).toBe(false));
    const [first, second] = conversations.get(conversation.id).messages.at(-1)!.proposals;
    expect(first).toMatchObject({ status: "executed", taskId: expect.any(String) });
    expect(second).toMatchObject({ status: "proposed", taskId: null });
    await vi.waitFor(() => expect(db.getTask(first!.taskId!)?.status).toBe("completed"), { timeout: 10_000 });
    expect(db.listTasks(manual.id)).toHaveLength(0);
    db.close();
  });
});

describe("Conversation API", () => {
  it("streams with replay and turns a confirmed proposal into a running task with every folder it named", async () => {
    const db = await store();
    const service = createLocalControlRoomService(db);
    const extra = await mkdtemp(join(tmpdir(), "eleazar-conversation-extra-")); temporaryDirectories.push(extra);
    const project = service.registerProject({ name: "Core", directories: [{ path: process.cwd() }, { path: extra }] });
    const [first, second] = project.directories;
    const agent = new FakeAgent(() => JSON.stringify({ reply: "Uma tarefa nas duas pastas.", proposals: [{ projectId: project.id, targetDirectoryId: first!.id, directoryIds: [first!.id, second!.id], title: "Integrar", prompt: "Integre as pastas", agent: "claude" }] }));
    const route: RouteDecision = { taskKind: "planning", selected: "claude", candidates: [{ provider: "claude", score: 1, reasons: ["teste"], health: { provider: "claude", available: true, authenticated: true, detail: "ok" } }] };
    const runner: ControlRoomTaskRunner = { router: { route: async () => route }, run: async () => ({ route, result: { provider: "claude", status: "success", response: "Feito.", durationMs: 1 } }) };
    const executor = new ControlRoomTaskExecutor(service, runner, acpRegistry());
    const conversations = createConversationService(db, service, acpRegistry(), Object.assign(agent, {
      models: async () => [{ id: "haiku", name: "Haiku" }, { id: "sonnet", name: "Sonnet" }]
    }));
    const server = createControlRoomServer(service, executor, undefined, undefined, undefined, undefined, undefined, undefined, conversations);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Endereço local indisponível");
      const base = `http://127.0.0.1:${address.port}/api/control-room/conversations`;
      const post = (path: string, body: object) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const chatResponse = await post("", { space: "chat" });
      expect(chatResponse.status).toBe(201);
      const general = await chatResponse.json() as { id: string };
      await expect((await fetch(`${base}?space=chat`)).json()).resolves.toEqual([expect.objectContaining({ id: general.id, space: "chat" })]);
      expect((await post(`/${general.id}/messages`, { text: "Faça uma tarefa", mode: "coordinator" })).status).toBe(400);
      const settingsUrl = new URL("../conversation-spaces/chat/settings", `${base}/`);
      const save = (model: string) => fetch(settingsUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model }) });
      expect((await save("sonnet")).status).toBe(400);
      expect((await save("haiku")).status).toBe(200);
      await expect((await fetch(new URL("../conversation-spaces/settings?space=chat", `${base}/`))).json()).resolves.toMatchObject({ space: "chat", model: "haiku", defaultMode: "general" });
      const conversation = await (await post("", {})).json() as { id: string };
      expect((await post(`/${conversation.id}/messages`, { text: "Integre", mode: "magic" })).status).toBe(400);
      expect((await post(`/${conversation.id}/messages`, { text: "Integre", mode: "coordinator" })).status).toBe(202);
      await vi.waitFor(() => expect(conversations.isActive(conversation.id)).toBe(false));
      const detail = await (await fetch(`${base}/${conversation.id}`)).json() as { messages: Array<{ proposals: Array<{ id: string }> }> };
      const proposalId = detail.messages.at(-1)!.proposals[0]!.id;

      // Replay after the first event only.
      const controller = new AbortController();
      const stream = await fetch(`${base}/${conversation.id}/events`, { headers: { "last-event-id": `${conversation.id}:1` }, signal: controller.signal });
      const reader = stream.body!.getReader();
      let text = "";
      while (!text.includes(`${conversation.id}:3`)) text += new TextDecoder().decode((await reader.read()).value);
      controller.abort();
      expect(text).not.toContain(`id: ${conversation.id}:1\n`);
      expect(text).toContain(`id: ${conversation.id}:2\n`);

      const executed = await post(`/${conversation.id}/proposals/${proposalId}/execute`, {});
      expect(executed.status).toBe(201);
      const body = await executed.json() as { task: { id: string; directoryIds: string[]; status: string }; message: { proposals: Array<{ status: string; taskId: string }> } };
      // The card was the confirmation of the folders: no second approval.
      expect(body.task.directoryIds).toEqual([first!.id, second!.id]);
      expect(body.task.status).not.toBe("waiting_approval");
      expect(body.message.proposals[0]).toMatchObject({ status: "executed", taskId: body.task.id });
      expect(db.getTask(body.task.id)).toMatchObject({ projectId: project.id, targetDirectoryId: first!.id });
      const snapshot = await (await fetch(base.replace(/\/conversations$/, "/snapshot"))).json() as { tasks: unknown[] };
      expect(snapshot.tasks).toContainEqual(expect.objectContaining({ id: body.task.id, projectId: project.id, targetDirectoryId: first!.id }));
      expect((await post(`/${conversation.id}/proposals/${proposalId}/execute`, {})).status).toBe(409);
      await vi.waitFor(() => expect(db.getTask(body.task.id)?.status).toBe("completed"), { timeout: 10_000 });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });
});
