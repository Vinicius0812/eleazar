import { randomUUID } from "node:crypto";

import {
  chatPrompt, conversationTitle, coordinatorPrompt, parseCoordinatorReply, readRedirect,
  type Conversation, type ConversationAgent, type ConversationEvent, type ConversationMessage, type ConversationMode,
  type ConversationStore, type ConversationWorkspace, type CoordinatorCatalog, type TaskProposal
} from "./conversations.js";

export interface ConversationServiceDeps {
  /** Projects, folders and agents the coordinator may name. */
  catalog(): CoordinatorCatalog;
  /** Folders a chat may read; with a project id, that project's folders only. */
  workspace(projectId: string | null): ConversationWorkspace | null;
  /**
   * Called after the coordinator proposed tasks. Returns the proposals that were run right away
   * (projects set to "Delegar sem perguntar"); the others stay as cards.
   */
  autoDelegate?(conversation: Conversation, proposals: TaskProposal[]): Promise<Array<{ proposalId: string; taskId: string }>>;
  now?(): string;
}

function failure(message: string, statusCode: number): Error { return Object.assign(new Error(message), { statusCode }); }

/**
 * Runs the main chat: persists every message, streams the answer as replayable events and, in
 * coordinator mode, turns the answer into validated task proposals. It never creates or runs a task
 * by itself; the host does that when the operator presses Executar.
 */
export class ConversationService {
  readonly #listeners = new Map<string, Set<(event: ConversationEvent) => void>>();
  readonly #active = new Map<string, AbortController>();

  constructor(private readonly store: ConversationStore, private readonly agent: ConversationAgent, private readonly deps: ConversationServiceDeps) {}

  list(): Conversation[] { return this.store.listConversations(); }

  /** The conversation with its messages; `lastEventId` is where its event stream continues from. */
  get(id: string): { conversation: Conversation; messages: ConversationMessage[]; active: boolean; lastEventId: string | null } {
    const conversation = this.#require(id);
    const sequence = this.store.lastConversationEventSequence(id);
    return { conversation, messages: this.store.listConversationMessages(id), active: this.#active.has(id), lastEventId: sequence ? `${id}:${sequence}` : null };
  }

  create(input: { title?: string; projectId?: string | null } = {}): Conversation {
    const projectId = input.projectId ?? null;
    if (projectId && !this.deps.catalog().projects.some((project) => project.id === projectId)) throw failure("Projeto nao encontrado.", 404);
    const at = this.#now();
    const conversation: Conversation = { id: randomUUID(), title: input.title?.trim().slice(0, 120) || "Nova conversa", projectId, createdAt: at, updatedAt: at };
    this.store.createConversation(conversation);
    return conversation;
  }

  delete(id: string): void {
    this.#require(id);
    if (this.#active.has(id)) throw failure("Aguarde a resposta terminar ou cancele antes de excluir a conversa.", 409);
    this.store.deleteConversation(id);
  }

  /** Records the operator's message and starts the answer in the background. */
  send(conversationId: string, text: string, mode: ConversationMode): { user: ConversationMessage; assistant: ConversationMessage } {
    const conversation = this.#require(conversationId);
    const content = text.trim();
    if (!content) throw failure("Escreva a mensagem.", 400);
    if (content.length > 20_000) throw failure("A mensagem passa de 20.000 caracteres.", 400);
    if (this.#active.has(conversationId)) throw failure("Aguarde a resposta anterior terminar.", 409);
    const previous = this.store.listConversationMessages(conversationId);
    const user = this.#message(conversationId, "user", mode, content, "done");
    this.store.saveConversationMessage(user);
    this.#emit(conversationId, "message", { message: user });
    if (!previous.length && conversation.title === "Nova conversa") this.store.updateConversation({ ...conversation, title: conversationTitle(content), updatedAt: user.createdAt });
    const assistant = this.#message(conversationId, "assistant", mode, "", "streaming");
    this.store.saveConversationMessage(assistant);
    this.#emit(conversationId, "message", { message: assistant });
    const controller = new AbortController();
    this.#active.set(conversationId, controller);
    void this.#answer(this.store.getConversation(conversationId) ?? conversation, previous, content, assistant, controller);
    return { user, assistant };
  }

  /**
   * Moves a chat request the agent could not do to the coordinator, with the conversation as context:
   * the user message right before the redirect card is sent again in coordinator mode.
   */
  redirect(conversationId: string, messageId: string): { user: ConversationMessage; assistant: ConversationMessage } {
    const messages = this.store.listConversationMessages(conversationId);
    const index = messages.findIndex((message) => message.id === messageId);
    const card = messages[index];
    if (!card || card.kind !== "redirect") throw failure("Mensagem de redirecionamento nao encontrada.", 404);
    const asked = messages.slice(0, index).reverse().find((message) => message.role === "user");
    if (!asked) throw failure("Nao ha pedido para redirecionar.", 409);
    this.#update({ ...card, kind: "text" });
    return this.send(conversationId, asked.content, "coordinator");
  }

  cancel(conversationId: string): void {
    this.#require(conversationId);
    this.#active.get(conversationId)?.abort();
  }

  /** Marks a proposal as run (with its task) or set aside; the card follows the task afterwards. */
  updateProposal(conversationId: string, proposalId: string, patch: { status: TaskProposal["status"]; taskId?: string }): ConversationMessage {
    const { message, proposal } = this.proposal(conversationId, proposalId);
    if (proposal.status !== "proposed") throw failure(proposal.status === "executed" ? "Esta proposta ja foi executada." : "Esta proposta foi descartada.", 409);
    return this.#update({ ...message, proposals: message.proposals.map((item) => item.id === proposalId ? { ...item, status: patch.status, taskId: patch.taskId ?? item.taskId } : item) });
  }

  proposal(conversationId: string, proposalId: string): { message: ConversationMessage; proposal: TaskProposal } {
    this.#require(conversationId);
    for (const message of this.store.listConversationMessages(conversationId)) {
      const proposal = message.proposals.find((item) => item.id === proposalId);
      if (proposal) return { message, proposal };
    }
    throw failure("Proposta nao encontrada.", 404);
  }

  events(conversationId: string, afterSequence = 0): ConversationEvent[] {
    this.#require(conversationId);
    return this.store.listConversationEvents(conversationId, afterSequence);
  }

  onEvent(conversationId: string, listener: (event: ConversationEvent) => void): () => void {
    const listeners = this.#listeners.get(conversationId) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(conversationId, listeners);
    return () => { listeners.delete(listener); if (!listeners.size) this.#listeners.delete(conversationId); };
  }

  isActive(conversationId: string): boolean { return this.#active.has(conversationId); }

  async #answer(conversation: Conversation, previous: ConversationMessage[], text: string, assistant: ConversationMessage, controller: AbortController): Promise<void> {
    const catalog = this.deps.catalog();
    const mode = assistant.mode;
    let streamed = "";
    try {
      const prompt = mode === "chat" ? chatPrompt(text, previous, catalog, conversation.projectId) : coordinatorPrompt(text, previous, catalog, conversation.projectId);
      const workspace = mode === "chat" ? this.deps.workspace(conversation.projectId) : null;
      const result = await this.agent.respond({ mode, prompt, workspace, signal: controller.signal, onText: (chunk) => {
        if (mode !== "chat" || !chunk) return;
        streamed += chunk;
        this.#emit(conversation.id, "chunk", { messageId: assistant.id, text: chunk });
      } });
      if (controller.signal.aborted) { this.#update({ ...assistant, content: result.text || streamed, status: "cancelled" }); return; }
      if (result.error && !result.text.trim()) { this.#update({ ...assistant, content: streamed, status: "failed", error: result.error }); return; }
      if (mode === "chat") {
        const answer = readRedirect(result.text || streamed);
        this.#update({ ...assistant, content: answer.text, kind: answer.redirect ? "redirect" : "text", status: "done", error: result.error ?? null });
        return;
      }
      const parsed = parseCoordinatorReply(result.text, catalog);
      const proposals = parsed.proposals.map((item): TaskProposal => ({ ...item, id: randomUUID(), status: "proposed", taskId: null }));
      const notes = parsed.rejected.length ? `\n\n_Propostas descartadas por citarem algo que não existe: ${parsed.rejected.join(" ")}_` : "";
      let saved = this.#update({ ...assistant, content: `${parsed.reply}${notes}`.trim(), kind: proposals.length ? "proposals" : "text", proposals, status: "done", error: result.error ?? null });
      if (proposals.length && this.deps.autoDelegate) {
        const started = await this.deps.autoDelegate(conversation, proposals).catch(() => []);
        if (started.length) saved = this.#update({ ...saved, proposals: saved.proposals.map((item) => {
          const run = started.find((entry) => entry.proposalId === item.id);
          return run ? { ...item, status: "executed" as const, taskId: run.taskId } : item;
        }) });
      }
    } catch (error) {
      this.#update({ ...assistant, content: streamed, status: controller.signal.aborted ? "cancelled" : "failed", error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.#active.delete(conversation.id);
    }
  }

  #update(message: ConversationMessage): ConversationMessage {
    const updated = { ...message, updatedAt: this.#now() };
    this.store.saveConversationMessage(updated);
    const conversation = this.store.getConversation(message.conversationId);
    if (conversation) this.store.updateConversation({ ...conversation, updatedAt: updated.updatedAt });
    this.#emit(message.conversationId, "updated", { message: updated });
    return updated;
  }

  #message(conversationId: string, role: ConversationMessage["role"], mode: ConversationMode, content: string, status: ConversationMessage["status"]): ConversationMessage {
    const at = this.#now();
    return { id: randomUUID(), conversationId, role, mode, kind: "text", content, proposals: [], status, error: null, createdAt: at, updatedAt: at };
  }

  #emit(conversationId: string, kind: ConversationEvent["kind"], payload: Record<string, unknown>): void {
    const event = this.store.appendConversationEvent(conversationId, kind, payload, this.#now());
    for (const listener of this.#listeners.get(conversationId) ?? []) listener(event);
  }

  #require(id: string): Conversation {
    const conversation = this.store.getConversation(id);
    if (!conversation) throw failure("Conversa nao encontrada.", 404);
    return conversation;
  }

  #now(): string { return this.deps.now?.() ?? new Date().toISOString(); }
}
