import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
      "Proposta 5: pasta inexistente neste projeto.", "Proposta 6: agente inexistente."]);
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
    expect(requests[0]).toMatchObject({ cwd: process.cwd(), additionalDirectories: ["x"], tools: "read" });
    expect(requests[1]).toMatchObject({ tools: "deny", additionalDirectories: [] });
    expect(requests[1]!.cwd).not.toBe(process.cwd());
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
    const conversations = createConversationService(db, service, acpRegistry(), agent);
    const server = createControlRoomServer(service, executor, undefined, undefined, undefined, undefined, undefined, undefined, conversations);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Endereço local indisponível");
      const base = `http://127.0.0.1:${address.port}/api/control-room/conversations`;
      const post = (path: string, body: object) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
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
