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
    getGroupChatOptions: vi.fn(async () => ({ demo: true, live: false, providers: [{ id: "claude", label: "Claude" }, { id: "codex", label: "Codex" }] })),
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

it("confirms the exact live draft on each send, labels APIs distinctly, and keeps the normal route unused", async () => {
  const client = display({
    getGroupChatOptions: async () => ({ demo: true, live: true, providers: [{ id: "claude", label: "Claude" }, { id: "codex", label: "Codex" }] })
  });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Chat em grupo (APIs externas)" }));
  expect(screen.getByRole("button", { name: "Chat em grupo (demonstração)" })).toBeInTheDocument();
  expect(screen.getByText(/a mensagem abaixo é uma nota local/i)).toBeInTheDocument();
  await user.type(screen.getByRole("textbox", { name: "Mensagem" }), "Nota local");
  await user.type(screen.getByRole("textbox", { name: "Tarefa para Anthropic API" }), "Tarefa A");
  await user.type(screen.getByRole("textbox", { name: "Tarefa para OpenAI API" }), "Tarefa B");
  const consent = screen.getByRole("checkbox", { name: /confirmo o envio das tarefas/i });
  expect(screen.getByRole("button", { name: "Enviar" })).toBeDisabled();
  await user.click(consent);
  await user.type(screen.getByRole("textbox", { name: "Tarefa para OpenAI API" }), "!");
  expect(consent).not.toBeChecked();
  expect(screen.getByRole("button", { name: "Enviar" })).toBeDisabled();
  await user.click(consent);
  await user.click(screen.getByRole("button", { name: "Enviar" }));
  await waitFor(() => expect(client.sendGroupMessage).toHaveBeenCalledExactlyOnceWith("group", "Nota local", [
    { provider: "claude", task: "Tarefa A" }, { provider: "codex", task: "Tarefa B!" }
  ], { mode: "live", confirmExternal: true }));
  expect(consent).not.toBeChecked();
  expect(client.sendConversationMessage).not.toHaveBeenCalled();
});

it("shows CLI readiness without enabling a group send or requiring API keys", async () => {
  const client = display({ getGroupChatOptions: async () => ({ demo: false, live: false, providers: [], cli: {
    state: "blocked", providers: [{ id: "codex", label: "Codex", reason: "O modo somente leitura ainda expõe recursos além do texto." }]
  } }) });
  const user = userEvent.setup();
  await user.click(await screen.findByText("Chat em grupo (CLI/ACP)"));
  expect(screen.getByText(/sem pedir chaves de API/i)).toBeVisible();
  expect(screen.getByText(/ainda expõe recursos/i)).toBeVisible();
  expect(screen.queryByRole("button", { name: "Chat em grupo (APIs externas)" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: /tarefa para/i })).toBeNull();
  expect(client.sendGroupMessage).not.toHaveBeenCalled();
  expect(client.sendConversationMessage).not.toHaveBeenCalled();
});
