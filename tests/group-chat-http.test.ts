import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { configureGroupApis } from "../src/adapters/group-chat-http.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { resolveDevCommands } from "../src/control-room/dev-commands.js";
import { groupChatDemo } from "../src/control-room/group-chat-demo.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ConversationService } from "../src/core/conversation-service.js";
import type { GroupChatResponder } from "../src/core/group-chat.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const config = (): NodeJS.ProcessEnv => ({
  ELEAZAR_GROUP_CHAT_LIVE: "1",
  ELEAZAR_GROUP_CHAT_OPENAI_API_KEY: "fake-openai-key",
  ELEAZAR_GROUP_CHAT_ANTHROPIC_API_KEY: "fake-anthropic-key",
  ELEAZAR_GROUP_CHAT_OPENAI_MODEL: "configured-openai-model",
  ELEAZAR_GROUP_CHAT_ANTHROPIC_MODEL: "configured-anthropic-model"
});
const json = (data: unknown, status = 200) => Response.json(data, { status });
const openAi = (content: unknown) => json({ object: "response", status: "completed", tools: [], error: null, incomplete_details: null,
  output: [{ type: "reasoning", id: "rs_example", summary: [{ type: "summary_text", text: "never show reasoning metadata" }], encrypted_content: "opaque" },
    { type: "message", role: "assistant", status: "completed", content }] });
const anthropic = (content: unknown) => json({ type: "message", role: "assistant", stop_reason: "end_turn", stop_sequence: null, content });
const say = (type: string, text: string) => [{ type, text }];

it("keeps dedicated secrets server-side and requires opt-in, two keys and explicit models", () => {
  const fetcher = vi.fn<typeof fetch>();
  const env = config();
  expect(configureGroupApis(env, fetcher)).toBeTruthy();
  expect(Object.keys(env).some((key) => key.endsWith("_API_KEY"))).toBe(false);
  expect(configureGroupApis({ ...config(), ELEAZAR_GROUP_CHAT_LIVE: "0" }, fetcher)).toBeUndefined();
  expect(configureGroupApis({ ...config(), ELEAZAR_GROUP_CHAT_OPENAI_MODEL: "" }, fetcher)).toBeUndefined();
  expect(configureGroupApis({ ...config(), ELEAZAR_GROUP_CHAT_ANTHROPIC_API_KEY: "", ANTHROPIC_API_KEY: "unused-generic-key" }, fetcher)).toBeUndefined();
  expect(fetcher).not.toHaveBeenCalled();
  vi.stubEnv("ELEAZAR_GROUP_CHAT_OPENAI_API_KEY", "example-only");
  vi.stubEnv("ELEAZAR_GROUP_CHAT_ANTHROPIC_API_KEY", "example-only");
  try {
    const uiEnv = resolveDevCommands(resolve(import.meta.dirname, ".."))[1]?.env;
    expect(uiEnv).toBeDefined();
    expect(Object.keys(uiEnv ?? {}).some((key) => /ELEAZAR_GROUP_CHAT_.*_API_KEY/i.test(key))).toBe(false);
  } finally { vi.unstubAllEnvs(); }
});

it("fails closed on a tool call, mixed schema, redirects, invalid content type, or oversized result", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const group = configureGroupApis(config(), fetcher)!;
  const onText = vi.fn();
  const turn = { text: "ignored", task: "task", signal: new AbortController().signal, onText };
  const cases: Array<[GroupChatResponder, Response]> = [
    [group.codex, openAi([{ type: "output_text", text: "allowed" }, { type: "function_call", name: "never" }])],
    [group.claude, anthropic([{ type: "tool_use", name: "never" }])],
    [group.claude, anthropic([{ type: "text", text: "not valid", input: { tool: "never" } }])],
    [group.codex, new Response(null, { status: 302, headers: { location: "https://example.com/" } })],
    [group.codex, new Response("provider raw error", { headers: { "content-type": "text/plain" } })],
    [group.claude, anthropic(say("text", "x".repeat(131_072)))],
    [group.claude, anthropic(say("text", "erro que inclui fake-openai-key"))],
    [group.codex, json({ object: "response", status: "completed", output: [{ type: "reasoning", id: "rs_bad", summary: [], arguments: "{}" }, { type: "message", role: "assistant", status: "completed", content: say("output_text", "no") }] })],
    [group.codex, json({ object: "response", status: "completed", output: [{ type: "function_call", arguments: "{}" }, { type: "message", role: "assistant", status: "completed", content: say("output_text", "no") }] })]
  ];
  for (const [respond, response] of cases) {
    fetcher.mockResolvedValueOnce(response);
    await expect(respond(turn)).rejects.toThrow(/^O participante não retornou uma resposta de texto válida\.$/);
  }
  await expect(group.codex({ ...turn, task: "trecho com fake-anthropic-key" })).rejects.toThrow(/resposta de texto válida/);
  expect(onText).not.toHaveBeenCalled();
  expect(fetcher).toHaveBeenCalledTimes(cases.length);
});

it("reports the usage of each API, also when the text is refused, and keeps what is missing unknown", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const group = configureGroupApis(config(), fetcher)!;
  expect([group.codex.model, group.claude.model]).toEqual(["configured-openai-model", "configured-anthropic-model"]);
  const answer = async (respond: GroupChatResponder, response: Response, usage: unknown) => {
    const onUsage = vi.fn();
    fetcher.mockResolvedValueOnce(json({ ...await response.json() as object, usage }));
    await respond({ text: "", task: "task", signal: new AbortController().signal, onText: vi.fn(), onUsage }).catch(() => undefined);
    return onUsage.mock.calls.flat();
  };
  const text = () => openAi(say("output_text", "ok"));
  expect(await answer(group.codex, text(), { input_tokens: 50, input_tokens_details: { cached_tokens: 20 }, output_tokens: 9, output_tokens_details: { reasoning_tokens: 4 }, total_tokens: 59 }))
    .toEqual([{ input: 30, cacheRead: 20, output: 9, thinking: 4, total: 59 }]);
  // Official example: 2400 of input, of which 1600 were read from the cache and 400 written to it.
  const cached = (details: object, input = 2_400) => answer(group.codex, text(), { input_tokens: input, input_tokens_details: details, output_tokens: 300, total_tokens: input + 300 });
  expect(await cached({ cached_tokens: 1_600, cache_write_tokens: 400 })).toEqual([{ input: 400, cacheRead: 1_600, cacheWrite: 400, output: 300, total: 2_700 }]);
  expect(await cached({ cached_tokens: 1_600, cache_write_tokens: 0 })).toEqual([{ input: 800, cacheRead: 1_600, cacheWrite: 0, output: 300, total: 2_700 }]);
  expect(await cached({ cached_tokens: 1_600, cache_write_tokens: 800 })).toEqual([{ input: 0, cacheRead: 1_600, cacheWrite: 800, output: 300, total: 2_700 }]);
  expect(await cached({ cached_tokens: 1_600, cache_write_tokens: null })).toEqual([{ input: 800, cacheRead: 1_600, output: 300, total: 2_700 }]);
  expect(await cached({ cache_write_tokens: 400 })).toEqual([{ cacheWrite: 400, output: 300, total: 2_700 }]);
  // An invalid or contradictory count leaves the input unknown, never zero.
  for (const invalid of [-1, 1.5, "400"]) {
    expect(await cached({ cached_tokens: 1_600, cache_write_tokens: invalid })).toEqual([{ cacheRead: 1_600, output: 300, total: 2_700 }]);
  }
  expect(await cached({ cached_tokens: 1_600, cache_write_tokens: 801 })).toEqual([{ cacheRead: 1_600, cacheWrite: 801, output: 300, total: 2_700 }]);
  // Without the cached count, the input outside the cache is unknown.
  expect(await answer(group.codex, text(), { input_tokens: 50, output_tokens: 0 })).toEqual([{ output: 0 }]);
  expect(await answer(group.codex, text(), { input_tokens: -1, output_tokens: 1.5, total_tokens: "9" })).toEqual([]);
  expect(await answer(group.codex, text(), undefined)).toEqual([]);
  expect(await answer(group.claude, anthropic([{ type: "tool_use", name: "never" }]), { input_tokens: 3, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 8 }))
    .toEqual([{ input: 3, output: 2, cacheRead: 0, cacheWrite: 8 }]);
});

it("separates and confirms live API requests, never falls back, and isolates HTTP failures, timeout and cancel", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eleazar-group-api-test-"));
  const db = new SqliteControlRoomStore(join(directory, "control-room.sqlite"));
  const room = createLocalControlRoomService(db);
  let waitForAnthropic = false;
  let aborts = 0;
  const fetcher = vi.fn<typeof fetch>(async (url, options) => {
    if (url === "https://api.openai.com/v1/responses") return openAi(say("output_text", "Resposta OpenAI"));
    if (url !== "https://api.anthropic.com/v1/messages") throw Error("Unexpected target");
    if (waitForAnthropic) {
      try { await delay(10_000, undefined, { signal: options?.signal ?? undefined }); }
      catch { aborts++; throw Error("fake credentials should never be logged"); }
    }
    return json({ detail: "private error body should never be logged" }, 401);
  });
  const normal = vi.fn(async () => ({ text: "" }));
  const conversations = new ConversationService(db, { respond: normal }, {
    catalog: () => ({ projects: [], agents: [] }), workspace: () => null, groupDemo: {
      claude: async ({ onText }) => onText("demo Claude"),
      codex: async ({ onText }) => onText("demo Codex")
    }, groupLive: configureGroupApis(config(), fetcher)!, groupReplyTimeoutMs: 450
  });
  const server = createControlRoomServer(room, undefined, undefined, undefined, undefined, undefined, undefined, undefined, conversations);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No local address");
  const base = `http://127.0.0.1:${address.port}/api/control-room`;
  const browser = { origin: "http://127.0.0.1:5173", "sec-fetch-mode": "cors", "sec-fetch-site": "same-site" };
  const post = (path: string, body: object, headers: Record<string, string> = browser) => fetch(base + path, { method: "POST",
    headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const chat = conversations.create({ space: "chat" });
  const code = conversations.create({ space: "code" });
  const groupPath = `/conversations/${chat.id}/messages/group`;
  const draft = { text: "Nota comum sigilosa", assignments: [{ provider: "claude", task: "Só Anthropic" }, { provider: "codex", task: "Só OpenAI" }] };
  const live = { ...draft, mode: "live", confirmExternal: true };
  const settled = () => vi.waitFor(() => expect(conversations.get(chat.id).active).toBe(false), { timeout: 4_000 });
  try {
    expect(await (await fetch(base + "/conversation-spaces/group-chat")).json()).toMatchObject({ live: false, demo: true });
    expect(await (await fetch(base + "/conversation-spaces/group-chat", { headers: browser })).json()).toMatchObject({ live: true });
    expect((await post(groupPath, live, {})).status).toBe(403);
    expect((await post(groupPath, live, { ...browser, "x-forwarded-host": "public.example" })).status).toBe(403);
    expect((await post(groupPath, live, { ...browser, origin: "https://public.example" })).status).toBe(403);
    expect((await post(groupPath, { ...live, confirmExternal: false })).status).toBe(400);
    expect((await post(groupPath, { ...live, references: [] })).status).toBe(400);
    expect((await post(`/conversations/${code.id}/messages/group`, live)).status).toBe(400);
    expect((await post(groupPath, { ...draft, mode: "demo" })).status).toBe(202);
    await settled();
    expect(fetcher).not.toHaveBeenCalled();
    expect((await post(groupPath, live)).status).toBe(202);
    await settled();
    const requests = fetcher.mock.calls.map(([url, opts]) => ({ url, method: opts?.method, redirect: opts?.redirect,
      headers: opts?.headers, payload: JSON.parse(String(opts?.body)) as unknown }));
    expect(requests).toEqual([
      { url: "https://api.anthropic.com/v1/messages", method: "POST", redirect: "error",
        headers: { "x-api-key": "fake-anthropic-key", "anthropic-version": "2026-10-21", "content-type": "application/json", accept: "application/json" },
        payload: { model: "configured-anthropic-model", max_tokens: 1024, stream: false, messages: [{ role: "user", content: "Só Anthropic" }] } },
      { url: "https://api.openai.com/v1/responses", method: "POST", redirect: "error",
        headers: { authorization: "Bearer fake-openai-key", "content-type": "application/json", accept: "application/json" },
        payload: { model: "configured-openai-model", max_output_tokens: 1024, stream: false, store: false, input: "Só OpenAI" } }
    ]);
    const detail = conversations.get(chat.id);
    expect(detail.messages.slice(-2)).toMatchObject([{ provider: "claude-api", status: "failed", content: "" },
      { provider: "codex-api", status: "done", content: "Resposta OpenAI" }]);
    expect(JSON.stringify(detail)).not.toMatch(/private error body|fake-openai-key|fake-anthropic-key|never show reasoning metadata|opaque/);

    waitForAnthropic = true;
    const request = await post(groupPath, live);
    const { replies } = await request.json() as { replies: Array<{ id: string }> };
    expect(replies).toHaveLength(2);
    expect((await post(`/conversations/${chat.id}/cancel`, { messageId: replies[0]?.id })).status).toBe(200);
    await settled();
    expect(conversations.get(chat.id).messages.slice(-2)).toMatchObject([{ status: "cancelled" }, { status: "done" }]);
    expect((await post(groupPath, live)).status).toBe(202);
    await settled();
    expect(conversations.get(chat.id).messages.slice(-2)).toMatchObject([{ status: "failed", error: "O tempo desta resposta acabou." }, { status: "done" }]);
    expect(aborts).toBe(2);
    expect(fetcher).toHaveBeenCalledTimes(6);
    expect(normal).not.toHaveBeenCalled();
    const off = new ConversationService(db, { respond: normal }, { catalog: () => ({ projects: [], agents: [] }), workspace: () => null, groupDemo: groupChatDemo });
    await expect(off.sendGroup(chat.id, live, true)).rejects.toThrow(/não está habilitado/);
    expect(fetcher).toHaveBeenCalledTimes(6);
  } finally {
    conversations.cancel(chat.id);
    await settled();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
