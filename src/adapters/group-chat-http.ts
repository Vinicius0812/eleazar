import { agentSlots } from "../core/agent-slots.js";
import { uncachedInput } from "../core/consumption.js";
import type { TokenUsage } from "../core/contracts.js";
import type { GroupChatResponder, GroupProvider } from "../core/group-chat.js";

const openAiUrl = "https://api.openai.com/v1/responses";
const anthropicUrl = "https://api.anthropic.com/v1/messages";
const maxOutputTokens = 1024;
const maxResponseBytes = 128 * 1024;
const maxResponseChars = 16_000;
const keyNames = ["ELEAZAR_GROUP_CHAT_OPENAI_API_KEY", "ELEAZAR_GROUP_CHAT_ANTHROPIC_API_KEY"] as const;
export type GroupApiResponders = Readonly<Record<GroupProvider, GroupChatResponder>>;

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  // Windows environments are case-insensitive, including before forwarding env to children.
  return Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1]?.trim();
}

/** Drop group API secrets before passing the environment to Vite or the agent subprocesses. */
export function scrubGroupApiKeys(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) if (keyNames.some((name) => name === key.toUpperCase())) delete env[key];
}

/**
 * Explicit configuration only. No reading credential files, CLI session, user env aliases or
 * provider discovery. Production callers use global fetch; tests inject synthetic transport.
 */
export function configureGroupApis(env: NodeJS.ProcessEnv, fetcher: typeof fetch = fetch): GroupApiResponders | undefined {
  const openAiKey = envValue(env, keyNames[0]);
  const anthropicKey = envValue(env, keyNames[1]);
  scrubGroupApiKeys(env);
  if (envValue(env, "ELEAZAR_GROUP_CHAT_LIVE") !== "1") return undefined;
  const openAiModel = envValue(env, "ELEAZAR_GROUP_CHAT_OPENAI_MODEL");
  const anthropicModel = envValue(env, "ELEAZAR_GROUP_CHAT_ANTHROPIC_MODEL");
  const goodKey = (value?: string): value is string => Boolean(value && /^[!-~]{8,512}$/.test(value));
  const goodModel = (value?: string): value is string => Boolean(value && /^[a-zA-Z0-9_.:-]{1,100}$/.test(value));
  if (!goodKey(openAiKey) || !goodKey(anthropicKey) || !goodModel(openAiModel) || !goodModel(anthropicModel)) return undefined;

  const secrets = [openAiKey, anthropicKey];
  return {
    codex: Object.assign(responder("codex", openAiUrl, { authorization: `Bearer ${openAiKey}` }, (task) => ({
      model: openAiModel, input: task, store: false, max_output_tokens: maxOutputTokens, stream: false
    }), openAiText, openAiUsage, fetcher, secrets), { model: openAiModel }),
    claude: Object.assign(responder("claude", anthropicUrl, { "x-api-key": anthropicKey, "anthropic-version": "2026-10-21" }, (task) => ({
      model: anthropicModel, max_tokens: maxOutputTokens, stream: false,
      messages: [{ role: "user", content: task }]
    }), anthropicText, anthropicUsage, fetcher, secrets), { model: anthropicModel })
  };
}

function responder(provider: GroupProvider, url: string, headers: Record<string, string>, body: (task: string) => object,
  text: (json: unknown) => string, usage: (json: unknown) => TokenUsage | undefined, fetcher: typeof fetch, secrets: readonly string[]): GroupChatResponder {
  return async ({ task, signal, onText, onUsage, onSlotWait }) => {
    let release: (() => void) | undefined;
    try {
      signal.throwIfAborted();
      if (secrets.some((secret) => task.includes(secret))) throw new Error();
      release = await agentSlots.acquire(provider, { signal, onWait: onSlotWait });
      const response = await fetcher(url, {
        method: "POST", redirect: "error", signal, headers: { ...headers, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body(task))
      });
      if (!response.ok || response.redirected || response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
        void response.body?.cancel().catch(() => undefined);
        throw new Error();
      }
      const json = await readBoundedJson(response);
      // Before the text is checked: an answer that is refused here was already charged.
      const reported = usage(json);
      if (reported) onUsage?.(reported);
      const result = text(json);
      signal.throwIfAborted();
      if (!result.trim() || result.length > maxResponseChars || secrets.some((secret) => result.includes(secret))) throw new Error();
      onText(result);
    } catch {
      // Deliberately omit response bodies, credentials, transport messages and remote headers.
      throw new Error("O participante não retornou uma resposta de texto válida.");
    } finally { release?.(); }
  };
}

async function readBoundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error();
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let raw = "";
  let ended = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) { ended = true; break; }
      bytes += value.byteLength;
      if (bytes > maxResponseBytes) throw new Error();
      raw += decoder.decode(value, { stream: true });
    }
    return JSON.parse(raw + decoder.decode()) as unknown;
  } finally {
    if (!ended) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  return value as Record<string, unknown>;
}

type Counts = Partial<Record<keyof TokenUsage, number | undefined>>;
const fieldsOf = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
/** Only valid counts leave the answer; anything else is unknown, never zero. */
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
function known(counts: Counts): TokenUsage | undefined {
  const entries = Object.entries(counts).filter(([, value]) => value !== undefined);
  return entries.length ? Object.fromEntries(entries) as TokenUsage : undefined;
}

/** The input includes what was read from and written to the cache. The write is only reported when available. */
function openAiUsage(json: unknown): TokenUsage | undefined {
  const raw = fieldsOf(fieldsOf(json).usage);
  const { cached_tokens: cacheRead, cache_write_tokens: cacheWrite } = fieldsOf(raw.input_tokens_details);
  return known({ input: uncachedInput(raw.input_tokens, cacheRead, cacheWrite), output: count(raw.output_tokens),
    thinking: count(fieldsOf(raw.output_tokens_details).reasoning_tokens), cacheRead: count(cacheRead), cacheWrite: count(cacheWrite), total: count(raw.total_tokens) });
}

/** This API reports no total. It stays unknown instead of being calculated. */
function anthropicUsage(json: unknown): TokenUsage | undefined {
  const raw = fieldsOf(fieldsOf(json).usage);
  return known({ input: count(raw.input_tokens), output: count(raw.output_tokens), cacheRead: count(raw.cache_read_input_tokens), cacheWrite: count(raw.cache_creation_input_tokens) });
}

function textParts(value: unknown, type: "text" | "output_text"): string {
  if (!Array.isArray(value) || !value.length) throw new Error();
  return value.map((item) => {
    const part = object(item);
    const allowed = type === "text" ? ["type", "text", "citations"] : ["type", "text", "annotations", "logprobs"];
    if (part.type !== type || typeof part.text !== "string" || Object.keys(part).some((key) => !allowed.includes(key))) throw new Error();
    return part.text;
  }).join("\n\n");
}

function openAiText(value: unknown): string {
  const response = object(value);
  if (response.object !== "response" || response.status !== "completed" || response.error != null ||
      response.incomplete_details != null || (response.tools !== undefined && (!Array.isArray(response.tools) || response.tools.length)) ||
      !Array.isArray(response.output) || !response.output.length || response.output.length > 8) throw new Error();
  let reply: Record<string, unknown> | undefined;
  for (const result of response.output) {
    const item = object(result);
    if (reply) throw new Error(); // exactly one final assistant message
    if (item.type === "reasoning") {
      // Documented metadata for reasoning models. Never render, persist, or send it back.
      const allowed = ["type", "id", "summary", "content", "encrypted_content", "status"];
      const typedParts = (value: unknown, kind: string) => Array.isArray(value) && value.every((entry) => {
        const segment = object(entry);
        return segment.type === kind && typeof segment.text === "string" && Object.keys(segment).length === 2;
      });
      if (Object.keys(item).some((key) => !allowed.includes(key)) || typeof item.id !== "string" ||
          !typedParts(item.summary, "summary_text") || (item.content != null && !typedParts(item.content, "reasoning_text")) ||
          (item.encrypted_content != null && typeof item.encrypted_content !== "string") ||
          (item.status != null && item.status !== "completed")) throw new Error();
      continue;
    }
    if (item.type !== "message" || item.role !== "assistant" || item.status !== "completed" ||
        Object.keys(item).some((key) => !["type", "id", "status", "role", "content", "phase"].includes(key))) throw new Error();
    if (item.phase != null && item.phase !== "final_answer") throw new Error();
    reply = item;
  }
  if (!reply) throw new Error();
  return textParts(reply.content, "output_text");
}

function anthropicText(value: unknown): string {
  const response = object(value);
  if (response.type !== "message" || response.role !== "assistant" ||
      (response.stop_reason !== "end_turn" && response.stop_reason !== "max_tokens") || response.stop_sequence != null) throw new Error();
  return textParts(response.content, "text");
}
