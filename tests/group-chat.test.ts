import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { ConversationService } from "../src/core/conversation-service.js";
import type { GroupChatResponder } from "../src/core/group-chat.js";
import type { ConversationMessage, ConversationTurn } from "../src/core/conversations.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const assignments = [
  { provider: "claude", task: "texto exclusivo de Claude" },
  { provider: "codex", task: "texto exclusivo de Codex" }
];
const input = { text: "assunto comum", assignments };

it("isolates demo replies over the local API, preserves their cursor on reconnect, and cancels one reply only", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eleazar-group-chat-"));
  const db = new SqliteControlRoomStore(join(directory, "control-room.sqlite"));
  const service = createLocalControlRoomService(db);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const calls: Array<[string, string, string]> = [];
  const responder = (provider: string): GroupChatResponder => async ({ text, task, signal, onText }) => {
    calls.push([provider, text, task]);
    onText("início-" + provider);
    if (provider === "claude") await delay(10_000, undefined, { signal });
    else { await pending; onText("-final"); }
  };
  const solo = vi.fn(async (_turn: ConversationTurn) => ({ text: "Resposta individual" }));
  const workspace = vi.fn(() => null);
  const conversations = new ConversationService(db, { models: async () => [{ id: "haiku", name: "Haiku" }], respond: solo }, {
    catalog: () => ({ projects: [], agents: [] }), workspace,
    groupDemo: { claude: responder("claude"), codex: responder("codex") }
  });
  const server = createControlRoomServer(service, undefined, undefined, undefined, undefined, undefined, undefined, undefined, conversations);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Porta local indisponível");
  const base = `http://127.0.0.1:${address.port}/api/control-room`;
  const post = (path: string, body: object) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const create = async (space: string) => (await (await post("/conversations", { space })).json()).id as string;
  const groupPath = (id: string) => `/conversations/${id}/messages/group`;
  try {
    expect(await (await fetch(base + "/conversation-spaces/group-chat")).json()).toMatchObject({ demo: true });
    const code = await create("code");
    expect((await post(groupPath(code), input)).status).toBe(400);
    const id = await create("chat");
    expect((await post(groupPath(id), { ...input, mode: "cli" })).status).toBe(409);
    expect((await post(groupPath(id), { ...input, images: [] })).status).toBe(400);
    expect((await post(groupPath(id), { ...input, assignments: [assignments[0], assignments[0]] })).status).toBe(400);
    expect(conversations.get(id).messages).toHaveLength(0);
    expect(calls).toHaveLength(0);
    const started = await post(groupPath(id), input);
    expect(started.status).toBe(202);
    const { user, replies } = await started.json() as { user: ConversationMessage; replies: ConversationMessage[] };
    expect(user.content).toContain("Claude: texto exclusivo de Claude");
    const [claude, codex] = replies as [ConversationMessage, ConversationMessage];
    expect(claude.provider).toBe("claude-demo"); expect(codex.provider).toBe("codex-demo");
    expect(calls).toEqual([
      ["claude", "assunto comum", assignments[0]!.task],
      ["codex", "assunto comum", assignments[1]!.task]
    ]);
    expect((await post(groupPath(id), input)).status).toBe(409);
    const snapshot = await (await fetch(`${base}/conversations/${id}`)).json() as { messages: ConversationMessage[]; lastEventId: string };
    expect(snapshot.messages.map(({ content }) => content).slice(1)).toEqual(["início-claude", "início-codex"]);
    expect((await post(`/conversations/${id}/cancel`, { messageId: claude.id })).status).toBe(200);
    await vi.waitFor(() => expect(conversations.get(id).messages[1]?.status).toBe("cancelled"));
    expect(conversations.get(id).messages[2]?.status).toBe("streaming");
    release();
    await vi.waitFor(() => expect(conversations.isActive(id)).toBe(false));
    expect(conversations.get(id).messages[2]).toMatchObject({ id: codex.id, status: "done", content: "início-codex-final" });
    const after = Number(snapshot.lastEventId.split(":")[1]);
    const replay = conversations.events(id, after);
    expect(replay.filter((event) => event.kind === "chunk").map((event) => event.payload)).toEqual([{ messageId: codex.id, text: "-final" }]);
    expect(replay.filter((event) => event.kind === "updated")).toHaveLength(2);
    expect(workspace).not.toHaveBeenCalled();
    expect(solo).not.toHaveBeenCalled();
    expect((await post(`/conversations/${id}/messages`, { text: "nova pergunta individual" })).status).toBe(202);
    await vi.waitFor(() => expect(solo).toHaveBeenCalledOnce());
    expect(solo.mock.calls[0]![0].prompt).not.toMatch(/assunto comum|texto exclusivo|início-codex/);
  } finally {
    for (const chat of conversations.list()) conversations.cancel(chat.id);
    release();
    await vi.waitFor(() => expect(conversations.list().some((chat) => conversations.isActive(chat.id))).toBe(false));
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("fails closed when the demo is absent and isolates an error from its peer", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eleazar-disabled-group-chat-"));
  const db = new SqliteControlRoomStore(join(directory, "control-room.sqlite"));
  const agent = { respond: vi.fn(async () => ({ text: "" })) };
  const deps = { catalog: () => ({ projects: [], agents: [] }), workspace: () => null };
  try {
    const disabled = new ConversationService(db, agent, deps);
    const chat = disabled.create({ space: "chat" });
    const options = await disabled.groupChatOptions();
    expect(options).toMatchObject({ demo: false, live: false, providers: [], cli: { state: "blocked" } });
    expect(options.cli.providers.map(({ id }) => id)).toEqual(["claude", "codex", "antigravity"]);
    await expect(disabled.sendGroup(chat.id, { ...input, mode: "cli" }, true)).rejects.toThrow(/Nenhuma tarefa foi enviada/);
    await expect(disabled.sendGroup(chat.id, input)).rejects.toThrow(/não está habilitado/);
    expect(disabled.get(chat.id).messages).toEqual([]);
    const enabled = new ConversationService(db, agent, { ...deps, groupDemo: {
      claude: async () => { throw new Error("dados internos"); },
      codex: async ({ onText }) => onText("ok")
    } });
    await enabled.sendGroup(chat.id, input);
    await vi.waitFor(() => expect(enabled.isActive(chat.id)).toBe(false));
    expect(enabled.get(chat.id).messages.slice(1)).toMatchObject([
      { provider: "claude-demo", status: "failed", error: "A resposta deste participante não chegou." },
      { provider: "codex-demo", status: "done", content: "ok" }
    ]);
    const timeout = new ConversationService(db, agent, { ...deps, groupReplyTimeoutMs: 30, groupDemo: {
      claude: async () => new Promise<void>(() => {}),
      codex: async ({ onText }) => onText("continua")
    } });
    const second = timeout.create({ space: "chat" });
    await timeout.sendGroup(second.id, input);
    await vi.waitFor(() => expect(timeout.isActive(second.id)).toBe(false));
    expect(timeout.get(second.id).messages.slice(1)).toMatchObject([
      { provider: "claude-demo", status: "failed", error: "O tempo desta resposta acabou." },
      { provider: "codex-demo", status: "done", content: "continua" }
    ]);
    expect(agent.respond).not.toHaveBeenCalled();
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
