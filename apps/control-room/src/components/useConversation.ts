import { useCallback, useEffect, useState } from "react";

import type { ControlRoomClient, Conversation, ConversationEvent, ConversationMessage } from "../services/contracts.js";

const reconnectMs = 1_500;

/** Applies one stream event: a new or updated message replaces its copy; a chunk extends a streaming answer. */
export function applyConversationEvent(messages: ConversationMessage[], event: ConversationEvent): ConversationMessage[] {
  const message = event.payload.message;
  if ((event.kind === "message" || event.kind === "updated") && message) {
    return messages.some((item) => item.id === message.id) ? messages.map((item) => item.id === message.id ? message : item) : [...messages, message];
  }
  if (event.kind === "chunk" && event.payload.messageId && event.payload.text) {
    return messages.map((item) => item.id === event.payload.messageId && item.status === "streaming" ? { ...item, content: item.content + event.payload.text } : item);
  }
  return messages;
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
    const onEvent = (event: ConversationEvent) => { lastId = event.id; setMessages((current) => applyConversationEvent(current, event)); };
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
