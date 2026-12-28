import { describe, expect, it } from "vitest";

import type { ConversationEvent, ConversationMessage, ExecutionEvent } from "../services/contracts.js";
import { deriveSession, SessionLog } from "./session-log.js";
import { applyConversationEvents } from "./useConversation.js";

const at = "2026-01-01T00:00:00.000Z";
const event = (sequence: number, kind: string, payload: Record<string, unknown> = {}): ExecutionEvent => ({ executionId: "run", sequence, id: `run:${sequence}`, kind, payload, createdAt: at });
/** A long turn: text, a tool call and its update, over and over. */
const long = Array.from({ length: 10_000 }, (_, index) => {
  const step = Math.floor(index / 10);
  if (index % 10 === 8) return event(index + 1, "tool_call", { toolCallId: `t${step}`, title: `Ferramenta ${step}`, status: "pending" });
  if (index % 10 === 9) return event(index + 1, "tool_call_update", { toolCallId: `t${step}`, status: "completed" });
  return event(index + 1, "agent_message_chunk", { text: `${index} ` });
});

describe("SessionLog", () => {
  it("chega ao mesmo resultado evento a evento, em lotes ou de uma vez, com 10 mil eventos", () => {
    const whole = deriveSession(long);
    expect(whole.items).toHaveLength(2_000);
    const single = new SessionLog();
    for (const item of long) single.absorb([item]);
    expect(single.view().items).toEqual(whole.items);
    const batches = new SessionLog();
    for (let index = 0; index < long.length; index += 333) batches.absorb(long.slice(Math.max(0, index - 50), index + 333));
    expect(batches.view().items).toEqual(whole.items);
    expect(batches.lastId).toBe("run:10000");
  });

  it("ignora repetidos, reordena um evento atrasado e mantém o que não mudou", () => {
    const log = new SessionLog();
    expect(log.absorb([event(1, "started"), event(2, "agent_message_chunk", { text: "a" }), event(3, "tool_call", { toolCallId: "t", title: "Ler", locations: ["x"] })])).toBe(true);
    const before = log.view();
    expect(log.absorb([event(2, "agent_message_chunk", { text: "a" })])).toBe(false);
    expect(log.view()).toBe(before);
    log.absorb([event(5, "tool_call_update", { toolCallId: "t", status: "completed" })]);
    const after = log.view();
    expect(after.items[0]).toBe(before.items[0]);
    // A view already handed to the screen never changes afterwards.
    expect(before.items[1]).toMatchObject({ tools: [{ status: null, locations: ["x"] }] });
    expect(after.items[1]).toMatchObject({ tools: [{ title: "Ler", status: "completed", locations: ["x"] }] });
    log.absorb([event(4, "agent_message_chunk", { text: "b" })]);
    expect(log.view().items.map((item) => item.kind)).toEqual(["message", "tools", "message"]);
    expect(log.lastId).toBe("run:5");
  });

  it("resume o estado da rodada sem varrer os eventos", () => {
    const log = new SessionLog();
    log.absorb([event(1, "started")]);
    expect(log.view()).toMatchObject({ started: true, active: false, settled: false, failure: null, editPolicy: null });
    log.absorb([event(2, "edit_policy", { mode: "scope" }), event(3, "permission_auto_decision", { decision: "approved" }), event(4, "interrupted", { reason: "x" })]);
    expect(log.view()).toMatchObject({ active: true, settled: true, failure: { sequence: 4 }, editPolicy: { sequence: 2 }, autoDecisions: [{ sequence: 3 }] });
    expect(log.settled).toBe(true);
  });

  it("guarda as configurações pedidas para a rodada e não as inventa em rodadas antigas", () => {
    const settings = event(2, "execution_settings", { mode: "restricted", thoughtLevel: "high" });
    const configured = new SessionLog();
    configured.absorb([event(1, "started"), settings]);
    expect(configured.view().executionSettings).toEqual(settings);
    const older = new SessionLog();
    older.absorb([event(1, "started")]);
    expect(older.view().executionSettings).toBeNull();
  });
});

describe("applyConversationEvents", () => {
  const message = (id: string, status: ConversationMessage["status"] = "streaming"): ConversationMessage =>
    ({ id, conversationId: "c", role: "assistant", mode: "chat", kind: "text", content: "", proposals: [], status, error: null, createdAt: at, updatedAt: at });
  const change = (sequence: number, kind: ConversationEvent["kind"], payload: ConversationEvent["payload"]): ConversationEvent => ({ conversationId: "c", sequence, id: `c:${sequence}`, kind, payload, createdAt: at });

  it("aplica um lote de 10 mil trechos sem alterar a lista recebida", () => {
    const messages = [message("antiga", "done"), message("nova")];
    const next = applyConversationEvents(messages, Array.from({ length: 10_000 }, (_, index) => change(index + 1, "chunk", { messageId: "nova", text: `${index} ` })));
    expect(next[1]!.content.split(" ")).toHaveLength(10_001);
    expect(next[0]).toBe(messages[0]);
    expect(messages[1]!.content).toBe("");
  });

  it("substitui, acrescenta e ignora trechos de respostas já encerradas", () => {
    const messages = [message("a", "done")];
    expect(applyConversationEvents(messages, [change(1, "chunk", { messageId: "a", text: "x" }), change(2, "chunk", { messageId: "ausente", text: "x" })])).toBe(messages);
    const next = applyConversationEvents(messages, [change(3, "message", { message: message("b") }), change(4, "chunk", { messageId: "b", text: "oi" }), change(5, "updated", { message: { ...message("a", "failed"), error: "e" } })]);
    expect(next).toMatchObject([{ id: "a", status: "failed" }, { id: "b", content: "oi" }]);
  });
});
