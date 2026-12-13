import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { ChatPage } from "./ChatPage.js";
import type { ControlRoomClient, Conversation, ConversationMessage } from "../services/contracts.js";

const at = "2026-12-13T06:00:00.000Z";
const conversation: Conversation = { id: "group", title: "Demonstração", space: "chat", projectId: null, createdAt: at, updatedAt: at };
const reply: ConversationMessage = { id: "reply-1", conversationId: conversation.id, role: "assistant", mode: "general", kind: "text",
  content: "", proposals: [], status: "streaming", error: null, createdAt: at, updatedAt: at, provider: "claude-demo" };

function display(extra: Partial<ControlRoomClient> = {}) {
  const client = {
    listConversations: vi.fn(async () => [conversation]),
    getConversation: vi.fn(async () => ({ conversation, messages: [], active: false, lastEventId: null })),
    streamConversationEvents: vi.fn(() => new Promise<void>(() => undefined)),
    getConversationSpaceSettings: vi.fn(async () => ({ space: "chat", model: null, defaultMode: "general", activeModel: null, models: [] })),
    getGroupChatOptions: vi.fn(async () => ({ demo: true, providers: [{ id: "claude", label: "Claude" }, { id: "codex", label: "Codex" }] })),
    sendConversationMessage: vi.fn(),
    sendGroupMessage: vi.fn(async () => undefined),
    cancelConversation: vi.fn(async () => undefined),
    ...extra,
  } as unknown as ControlRoomClient;
  render(<ChatPage client={client} conversationId={conversation.id} requestedSpace="chat"
    facts={{ projects: [], tasks: [], runs: [], actions: [], pullRequests: [], providers: [] }} busy={false}
    onExecute={() => {}} onAdjust={() => {}} onError={() => {}} />);
  return client;
}

beforeEach(() => { window.sessionStorage.clear(); window.localStorage.clear(); window.history.replaceState(null, "", "#/chat/group"); });

it("sends distinct assignments without using the normal chat or exposing an attachment action", async () => {
  const client = display();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Chat em grupo (demonstração)" }));
  expect(screen.queryByRole("button", { name: "Anexar imagem" })).toBeNull();
  await user.type(screen.getByRole("textbox", { name: "Mensagem" }), "Revise a tela");
  await user.type(screen.getByRole("textbox", { name: "Tarefa para Claude" }), "Texto");
  expect(screen.getByRole("button", { name: "Enviar" })).toBeDisabled();
  await user.type(screen.getByRole("textbox", { name: "Tarefa para Codex" }), "Testes");
  await user.click(screen.getByRole("button", { name: "Enviar" }));
  await waitFor(() => expect(client.sendGroupMessage).toHaveBeenCalledWith("group", "Revise a tela", [
    { provider: "claude", task: "Texto" }, { provider: "codex", task: "Testes" }
  ]));
  expect(client.sendConversationMessage).not.toHaveBeenCalled();
});

it("cancels a specific reply in a restored demonstration chat", async () => {
  const client = display({ getConversation: async () => ({
    conversation, messages: [reply, { ...reply, id: "reply-2", provider: "codex-demo" }], active: true, lastEventId: null
  }) });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Parar resposta de Claude" }));
  expect(client.cancelConversation).toHaveBeenCalledExactlyOnceWith("group", "reply-1");
  expect(screen.getByText("Codex (simulado)")).toBeInTheDocument();
});
