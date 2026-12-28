import { useCallback, useEffect, useState } from "react";

import type { ControlRoomClient, Conversation, ConversationEvent, ConversationMessage } from "../services/contracts.js";
import { inBatches } from "../services/in-batches.js";

const reconnectMs = 1_500;

/**
 * Applies the events of one network read: a new or updated message replaces its copy; a chunk
 * extends a streaming answer. The list is copied once per read, and only when something changed.
 */
export function applyConversationEvents(messages: ConversationMessage[], events: readonly ConversationEvent[]): ConversationMessage[] {
  let next = messages;
  const put = (index: number, message: ConversationMessage) => { if (next === messages) next = [...messages]; next[index] = message; };
  // The message being answered is one of the last.
  const find = (id: string) => { let index = next.length - 1; while (index >= 0 && next[index]!.id !== id) index -= 1; return index; };
  for (const { kind, payload } of events) {
    if ((kind === "message" || kind === "updated") && payload.message) {
      const index = find(payload.message.id);
      put(index === -1 ? next.length : index, payload.message);
    }
    if (kind === "chunk" && payload.messageId && payload.text) {
      const index = find(payload.messageId);
      const current = next[index];
      if (current?.status === "streaming") put(index, { ...current, content: current.content + payload.text });
    }
  }
  return next;
}

/**
 * Messages of one conversation, kept live: the persisted state first, then the event stream from
 * the point that state ends (Last-Event-ID), reconnecting while the page is open.
 */
export function useConversation(client: ControlRoomClient, conversationId: string | null, onMissing?: (() => void) | undefined) {
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [version, setVersion] = useState(0);

  useEffect(() => {
    setMessages([]); setError("");
    if (!conversationId) { setLoading(false); return; }
    let alive = true;
    const controller = new AbortController();
    let lastId: string | undefined;
    const receive = inBatches<ConversationEvent>((events) => { if (alive) setMessages((current) => applyConversationEvents(current, events)); });
    const onEvent = (event: ConversationEvent) => { lastId = event.id; receive(event); };
    setLoading(true);
    void (async () => {
      try {
        const detail = await client.getConversation(conversationId);
        if (!alive) return;
        setConversation(detail.conversation);
        setMessages(detail.messages);
        lastId = detail.lastEventId ?? undefined;
      } catch (reason) {
        if (alive) {
          if (reason instanceof Error && "status" in reason && reason.status === 404) onMissing?.();
          setError(reason instanceof Error ? reason.message : "Não foi possível abrir a conversa.");
        }
        return;
      } finally {
        if (alive) setLoading(false);
      }
      while (alive) {
        try {
          await client.streamConversationEvents(conversationId, { afterId: lastId, signal: controller.signal, onEvent });
          if (alive) setError("");
        } catch (reason) {
          if (!alive) return;
          setError(reason instanceof Error ? `Conexão com a conversa interrompida: ${reason.message}` : "Conexão com a conversa interrompida.");
        }
        await new Promise((resolve) => setTimeout(resolve, reconnectMs));
      }
    })();
    return () => { alive = false; controller.abort(); };
  }, [client, conversationId, onMissing, version]);

  const reload = useCallback(() => setVersion((value) => value + 1), []);
  const opened = conversation?.id === conversationId ? conversation : null;
  const visibleMessages = opened ? messages : [];
  const active = visibleMessages.some((message) => message.status === "streaming");
  return { conversation: opened, messages: visibleMessages, loading, error, active, reload };
}
