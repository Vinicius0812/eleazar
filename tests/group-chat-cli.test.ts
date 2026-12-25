import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { ConversationService } from "../src/core/conversation-service.js";
import { groupContext, type GroupAcp, type GroupCliOption } from "../src/core/group-chat.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const providers: GroupCliOption[] = [
  { id: "claude", label: "Claude", available: true, models: [{ id: "a", name: "Alpha" }, { id: "b", name: "Beta" }] },
  { id: "codex", label: "Codex", available: true, models: [{ id: "c", name: "Gamma" }] },
  { id: "antigravity", label: "Antigravity", available: false, reason: "Sem isolamento" }
];
const [alpha, beta, gamma] = [
  { provider: "claude", model: "a", task: "planejar" },
  { provider: "claude", model: "b", task: "revisar" },
  { provider: "codex", model: "c", task: "avaliar" }
] as const;
const turn = { text: "pergunta", mode: "cli", confirmExternal: true, assignments: [alpha, beta, gamma] };
const browser = { origin: "http://127.0.0.1:5173", "sec-fetch-mode": "cors", "sec-fetch-site": "same-site" };

it("preflights the whole ACP roster, streams by model and shares only bounded group context", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eleazar-group-acp-"));
  const db = new SqliteControlRoomStore(join(directory, "control-room.sqlite"));
  const options = vi.fn(async () => providers);
  const respond = vi.fn<GroupAcp["respond"]>(async ({ model, onText, signal }) => {
    onText("parcial-" + model);
    if (model === "b") await delay(10_000, undefined, { signal });
    onText("-final");
  });
  const solo = vi.fn(async () => ({ text: "privado" }));
  const conversations = new ConversationService(db, { respond: solo }, {
    catalog: () => ({ projects: [], agents: [] }), workspace: () => null, groupAcp: { options, respond },
    groupDemo: { claude: async ({ onText }) => onText("demonstração"), codex: async ({ onText }) => onText("local") }
  });
  const server = createControlRoomServer(createLocalControlRoomService(db), undefined, undefined, undefined, undefined, undefined, undefined, undefined, conversations);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Porta indisponível");
  const base = `http://127.0.0.1:${address.port}/api/control-room`;
  const chat = conversations.create({ space: "chat" });
  const post = (body: object, headers: Record<string, string> = browser) => fetch(`${base}/conversations/${chat.id}/messages/group`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body)
  });
  const get = async (headers: Record<string, string>) => (await fetch(base + "/conversation-spaces/group-chat", { headers })).json();
  const settled = () => vi.waitFor(() => expect(conversations.isActive(chat.id)).toBe(false));
  try {
    expect(await get({})).toMatchObject({ cli: { state: "blocked" } });
    expect((await post(turn, { ...browser, "x-forwarded-host": "example.com" })).status).toBe(403);
    expect(options).not.toHaveBeenCalled();
    expect(await get(browser)).toMatchObject({ cli: { state: "available", providers } });
    for (const changes of [{ assignments: [] }, { assignments: [alpha, alpha] }, { assignments: [...turn.assignments, gamma] },
      { confirmExternal: false }, { text: "@antigravity" }, { images: [] }, { assignments: [{ provider: "claude", task: "oi" }] }]) {
      expect((await post({ ...turn, ...changes })).status).toBe(400);
    }
    for (const invalid of [{ ...gamma, model: "other" }, { ...gamma, provider: "antigravity" }]) {
      expect((await post({ ...turn, assignments: [alpha, invalid] })).status).toBe(409);
    }
    expect(conversations.get(chat.id).messages).toEqual([]);
    expect(respond).not.toHaveBeenCalled();
    await conversations.sendGroup(chat.id, { text: "nota local", assignments: [{ provider: "claude", task: "a" }, { provider: "codex", task: "b" }] });
    await settled();
    const response = await post({ ...turn, text: "@Claude, pergunta" });
    expect(response.status).toBe(202);
    expect(respond.mock.calls.map(([{ model, text }]) => [model, text])).toEqual([["a", "@Claude, pergunta"], ["b", "@Claude, pergunta"]]);
    expect((await post(turn)).status).toBe(409);
    const snapshot = conversations.get(chat.id).messages.slice(-2);
    expect(snapshot).toMatchObject([{ provider: "claude-cli", model: "a", content: "parcial-a-final" },
      { provider: "claude-cli", model: "b", content: "parcial-b", status: "streaming" }]);
    conversations.cancel(chat.id, snapshot[1]!.id);
    await settled();
    expect(conversations.get(chat.id).messages.at(-1)?.status).toBe("cancelled");
    expect((await post({ ...turn, text: "@codex continue" })).status).toBe(202);
    await settled();
    const request = respond.mock.calls.at(-1)![0];
    expect(request).toMatchObject({ provider: "codex", model: "c", task: "avaliar" });
    expect(request.text).toContain("parcial-a-final");
    expect(request.text).not.toMatch(/parcial-b|nota local|demonstração/);
    const history = groupContext(Array.from({ length: 13 }, (_, index) => ({
      ...snapshot[0]!, content: index === 0 ? "fora da janela" : "x".repeat(1500) + "fim oculto"
    })), "mensagem atual");
    expect(history).not.toMatch(/fora da janela|fim oculto/);
    expect(history.match(/x{1500}/g)).toHaveLength(12);
    expect(history).toContain("mensagem atual");
    expect(solo).not.toHaveBeenCalled();
    options.mockImplementationOnce(async () => {
      conversations.cancel(chat.id);
      return providers;
    });
    expect((await post(turn)).status).toBe(409);
    expect(respond).toHaveBeenCalledTimes(3);
    expect(conversations.hasActiveTurns()).toBe(false);
  } finally {
    conversations.cancel(chat.id);
    await settled();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
