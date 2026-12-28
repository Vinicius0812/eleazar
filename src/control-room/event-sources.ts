import type { ConversationEvent } from "../core/conversations.js";
import type { ConversationService } from "../core/conversation-service.js";
import type { ExecutionEvent } from "../core/control-room.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import type { EventSource } from "./event-stream.js";
import type { ProjectTerminals, TerminalEvent } from "./project-terminal.js";

/** Stays open after an answer: the next message of the conversation uses the same stream. */
export function conversationEvents(conversations: ConversationService, conversationId: string): EventSource<ConversationEvent> {
  conversations.events(conversationId, 0, 1); // an unknown conversation is refused before the stream starts
  return {
    id: conversationId, invalidCursor: "Last-Event-ID invalido para esta conversa.",
    read: (after, limit) => conversations.events(conversationId, after, limit),
    subscribe: (listener) => conversations.onEvent(conversationId, listener),
    isLast: () => false, ended: () => false
  };
}

export function executionEvents(service: ControlRoomService, executionId: string): EventSource<ExecutionEvent> {
  if (!service.store.getExecution(executionId)) throw Object.assign(new Error("Execucao nao encontrada."), { statusCode: 404 });
  return {
    id: executionId, invalidCursor: "Last-Event-ID invalido para esta execucao.",
    read: (after, limit) => service.listExecutionEvents(executionId, after, limit),
    subscribe: (listener) => service.onExecutionEvent(executionId, listener),
    isLast: (event) => ["completed", "failed", "cancelled", "interrupted"].includes(event.kind),
    ended: () => ["completed", "failed", "cancelled"].includes(service.store.getExecution(executionId)?.status ?? "")
  };
}

/** The only source without a database behind it: what the terminal dropped from its buffer comes as a notice. */
export function terminalEvents(terminals: ProjectTerminals, sessionId: string): EventSource<TerminalEvent> {
  terminals.get(sessionId);
  return {
    id: sessionId, invalidCursor: "Last-Event-ID invalido para este terminal.",
    read: (after, limit) => terminals.eventsAfter(sessionId, after, limit),
    subscribe: (listener) => terminals.follow(sessionId, listener),
    isLast: (event) => event.kind === "exit",
    ended: () => terminals.get(sessionId).closed
  };
}
