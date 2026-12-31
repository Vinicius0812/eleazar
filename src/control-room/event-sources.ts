import type { ConversationEvent } from "../core/conversations.js";
import type { ConversationService } from "../core/conversation-service.js";
import type { ExecutionEvent } from "../core/control-room.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import type { GoalRunEvent } from "../core/goal-run-types.js";
import { isTerminalGoalStatus } from "../core/goal-state.js";
import type { EventSource } from "./event-stream.js";
import type { GoalRunFeed } from "./goal-run-feed.js";
import type { LocalGoalService } from "./goals.js";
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

/** Fields the host wrote. The text of an agent, a path or an account never becomes an event. */
export interface GoalStreamEvent extends Omit<GoalRunEvent, "goalId" | "type"> { id: string; kind: GoalRunEvent["type"] }

/** Stays open while the goal is paused: resuming it uses the same stream. It ends with the goal. */
export function goalRunEvents(runs: GoalRunFeed, goals: Pick<LocalGoalService, "get">, goalId: string): EventSource<GoalStreamEvent> {
  goals.get(goalId);
  /** Last event handed to this stream, by a page or by an announcement. */
  let seen = 0;
  const read = (after: number, limit: number): GoalStreamEvent[] => {
    const page = runs.listGoalRunEvents(goalId, after, limit).map(({ goalId: id, type, ...event }) => ({ ...event, id: `${id}:${event.sequence}`, kind: type }));
    seen = page.at(-1)?.sequence ?? after;
    return page;
  };
  // A cancelled goal still has the end of its turn to announce.
  const ended = () => isTerminalGoalStatus(goals.get(goalId).status) && runs.listGoalRuns(goalId).at(-1)?.status !== "running";
  return {
    id: goalId, invalidCursor: "Last-Event-ID invalido para esta meta.",
    read, ended,
    subscribe: (listener) => runs.follow(goalId, () => { for (const event of read(seen, 200)) listener(event); }),
    // An earlier run may have ended long before the goal did.
    isLast: ({ kind, sequence }) => kind === "run_ended" && ended() && runs.listGoalRunEvents(goalId, sequence, 1).length === 0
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
