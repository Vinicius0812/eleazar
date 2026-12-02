import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowRight, ArrowUp, Bot, ClipboardList, FolderGit2, MessageCircle, Plus, Square, Trash2, User, X } from "lucide-react";

import { AgentMarkdown } from "./AgentMarkdown.js";
import { PermissionCard } from "./ExecutionSession.js";
import { usePendingPermissions } from "./PendingPermissions.js";
import { useConversation } from "./useConversation.js";
import { submitOnShortcut } from "./TaskComposer.js";
import { placeTask } from "../services/board.js";
import { taskStatusLabel } from "../services/labels.js";
import type { ControlRoomClient, Conversation, ConversationMessage, ConversationMode, Project, ProviderStatus, Run, Task, TaskOutboundAction, TaskProposal, TaskPullRequest } from "../services/contracts.js";

/** `#/chat` (new conversation) or `#/chat/:id`; the start page `#/` is the chat too. */
export function chatRoute(hash: string): { conversationId: string | null } | null {
  const [section, id, ...rest] = hash.replace(/^#\/?/, "").split("?")[0]!.split("/");
  if (!section) return { conversationId: null };
  if (section !== "chat" || rest.length) return null;
  if (!id) return { conversationId: null };
  try { return { conversationId: decodeURIComponent(id) }; } catch { return null; }
}
export const chatHash = (conversationId: string) => `#/chat/${encodeURIComponent(conversationId)}`;

export interface ChatFacts {
  projects: Project[];
  tasks: Task[];
  runs: Run[];
  actions: TaskOutboundAction[];
  pullRequests: TaskPullRequest[];
  providers: ProviderStatus[];
}

/**
 * The start screen: talk to the coordinator, which proposes tasks you confirm on cards, or switch on
 * "Conversa" to ask about the code without creating anything (the agent only reads files).
 */
export function ChatPage({ client, conversationId, facts, busy, projectId = null, onExecute, onAdjust, onError }: {
  client: ControlRoomClient;
  conversationId: string | null;
  facts: ChatFacts;
  busy: boolean;
  /** A chat opened from a project page keeps that project in its context. */
  projectId?: string | null;
  onExecute(conversationId: string, proposal: TaskProposal): void;
  onAdjust(conversationId: string, proposal: TaskProposal): void;
  onError(message: string): void;
}) {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [listVersion, setListVersion] = useState(0);
  const chat = useConversation(client, conversationId);
  const [text, setText] = useState("");
  const [mode, setMode] = useState<ConversationMode>("coordinator");
  const [sending, setSending] = useState(false);
  const [keptChatting, setKeptChatting] = useState<string[]>([]);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    client.listConversations().then((items) => { if (alive) setConversations(items); }).catch(() => undefined);
    return () => { alive = false; };
  }, [client, listVersion, conversationId, chat.active]);
  useEffect(() => { end.current?.scrollIntoView?.({ block: "end" }); }, [chat.messages.length, chat.active]);

  const current = conversations.find((item) => item.id === conversationId);
  const pinned = facts.projects.find((project) => project.id === (current?.projectId ?? projectId));
  const visible = conversations.filter((item) => !projectId || item.projectId === projectId);
  // Cards follow their tasks; permissions of those tasks can be answered right on the card.
  const taskIds = new Set(chat.messages.flatMap((message) => message.proposals.map((proposal) => proposal.taskId)).filter((id): id is string => Boolean(id)));
  const [permissionVersion, setPermissionVersion] = useState(0);
  const permissions = usePendingPermissions(client, facts.runs.filter((run) => taskIds.has(run.taskId)), facts.tasks, 3_000, permissionVersion);

  async function send(event?: FormEvent) {
    event?.preventDefault();
    const message = text.trim();
    if (!message || sending || chat.active) return;
    setSending(true);
    try {
      let id = conversationId;
      if (!id) id = (await client.createConversation(projectId ? { projectId } : {})).id;
      await client.sendConversationMessage(id, message, mode);
      setText("");
      if (id !== conversationId) window.location.hash = (projectId ? `#/projects/${encodeURIComponent(projectId)}/chat/${encodeURIComponent(id)}` : chatHash(id)).slice(1);
      setListVersion((value) => value + 1);
    } catch (reason) { onError(reason instanceof Error ? reason.message : "Não foi possível enviar a mensagem."); }
    finally { setSending(false); }
  }
  async function act(operation: () => Promise<unknown>) {
    try { await operation(); } catch (reason) { onError(reason instanceof Error ? reason.message : "Não foi possível concluir a ação."); }
  }
  async function remove(conversation: Conversation) {
    if (!window.confirm(`Excluir a conversa "${conversation.title}"? As tarefas criadas por ela continuam.`)) return;
    await act(async () => {
      await client.deleteConversation(conversation.id);
      setListVersion((value) => value + 1);
      if (conversation.id === conversationId) window.location.hash = projectId ? `/projects/${encodeURIComponent(projectId)}/chat` : "/chat";
    });
  }

  return (
    <section className="chat-page" aria-label="Chat">
      <aside className="chat-list" aria-label="Conversas">
        <a className="secondary chat-new" href={projectId ? `#/projects/${encodeURIComponent(projectId)}/chat` : "#/chat"}><Plus size={15} aria-hidden="true" /> Nova conversa</a>
        <ul>
          {visible.map((item) => (
            <li key={item.id} className={item.id === conversationId ? "active" : ""}>
              <a href={projectId ? `#/projects/${encodeURIComponent(projectId)}/chat/${encodeURIComponent(item.id)}` : chatHash(item.id)} aria-current={item.id === conversationId ? "page" : undefined}>{item.title}</a>
              <button type="button" className="icon-button" aria-label={`Excluir conversa ${item.title}`} title="Excluir conversa" onClick={() => void remove(item)}><Trash2 size={13} aria-hidden="true" /></button>
            </li>
          ))}
          {!visible.length && <li className="chat-list-empty">Nenhuma conversa ainda.</li>}
        </ul>
      </aside>
      <div className="chat-main">
        <header className="chat-heading">
          <h1 id="chat-title" tabIndex={-1}>{current?.title ?? "Nova conversa"}</h1>
          {pinned && <span className="chat-project"><FolderGit2 size={14} aria-hidden="true" /> {pinned.name}</span>}
        </header>
        <div className="chat-messages" aria-live="polite">
          {!conversationId && !chat.messages.length && (
            <div className="chat-empty">
              <strong>O que você quer fazer?</strong>
              <p>Descreva o pedido: o coordenador propõe as tarefas, em um ou mais projetos, e você confirma cada uma antes de qualquer agente começar. Com <b>Conversa</b> ligado, o agente só lê os arquivos e responde, sem criar nada.</p>
              <a className="text-button" href="#/tasks/new"><ClipboardList size={14} aria-hidden="true" /> Preferir o formulário: Tarefa detalhada</a>
            </div>
          )}
          {chat.loading && <p className="chat-note">Carregando a conversa…</p>}
          {chat.error && <div className="error" role="alert">{chat.error}</div>}
          {chat.messages.map((message) => (
            <ChatMessage key={message.id} message={message} facts={facts} busy={busy} permissions={permissions.waiting}
              keptChatting={keptChatting.includes(message.id)}
              onKeepChatting={() => setKeptChatting((items) => [...items, message.id])}
              onRedirect={() => conversationId && void act(() => client.redirectConversation(conversationId, message.id))}
              onExecute={(proposal) => conversationId && onExecute(conversationId, proposal)}
              onAdjust={(proposal) => conversationId && onAdjust(conversationId, proposal)}
              onDismiss={(proposal) => conversationId && void act(() => client.dismissProposal(conversationId, proposal.id))}
              onPermission={(executionId, permissionId, optionId) => void act(async () => { await client.respondPermission(executionId, permissionId, optionId); setPermissionVersion((value) => value + 1); })} />
          ))}
          <div ref={end} />
        </div>
        <form className="chat-composer" onSubmit={(event) => void send(event)}>
          <textarea aria-label="Mensagem" value={text} rows={3} maxLength={20000} onKeyDown={submitOnShortcut} onChange={(event) => setText(event.target.value)}
            placeholder={mode === "chat" ? "Pergunte sobre o código. O agente só lê os arquivos (Ctrl+Enter envia)" : "Peça uma mudança. O coordenador propõe as tarefas para você confirmar (Ctrl+Enter envia)"} />
          <div className="chat-composer-footer">
            <button type="button" className={`chat-mode ${mode === "chat" ? "on" : ""}`} aria-pressed={mode === "chat"} onClick={() => setMode((value) => value === "chat" ? "coordinator" : "chat")}
              title="Conversa: o agente só lê os arquivos e responde, sem criar tarefas">
              <MessageCircle size={15} aria-hidden="true" /> Conversa
            </button>
            <small>{mode === "chat" ? "Só leitura: nenhuma tarefa é criada." : "Coordenador: propõe tarefas; nada roda sem você confirmar."}</small>
            {chat.active && conversationId
              ? <button type="button" className="secondary" onClick={() => void act(() => client.cancelConversation(conversationId))}><Square size={14} aria-hidden="true" /> Parar</button>
              : <button className="primary" disabled={sending || !text.trim()}><ArrowUp size={16} aria-hidden="true" /> {sending ? "Enviando…" : "Enviar"}</button>}
          </div>
        </form>
      </div>
    </section>
  );
}

function ChatMessage({ message, facts, busy, permissions, keptChatting, onKeepChatting, onRedirect, onExecute, onAdjust, onDismiss, onPermission }: {
  message: ConversationMessage;
  facts: ChatFacts;
  busy: boolean;
  permissions: ReturnType<typeof usePendingPermissions>["waiting"];
  keptChatting: boolean;
  onKeepChatting(): void;
  onRedirect(): void;
  onExecute(proposal: TaskProposal): void;
  onAdjust(proposal: TaskProposal): void;
  onDismiss(proposal: TaskProposal): void;
  onPermission(executionId: string, permissionId: string, optionId: string): void;
}) {
  if (message.role === "user") {
    return (
      <article className="chat-message from-user" aria-label="Sua mensagem">
        <span className="chat-author"><User size={14} aria-hidden="true" /> Você{message.mode === "chat" && <span className="chat-tag">Conversa</span>}</span>
        <p className="task-request-text">{message.content}</p>
      </article>
    );
  }
  const who = message.mode === "chat" ? "Assistente" : "Coordenador";
  return (
    <article className={`chat-message from-agent mode-${message.mode}`} aria-label={`Resposta do ${who.toLocaleLowerCase()}`}>
      <span className="chat-author"><Bot size={14} aria-hidden="true" /> {who}</span>
      {message.content && <AgentMarkdown>{message.content}</AgentMarkdown>}
      {message.status === "streaming" && <p className="chat-note" role="status">{message.mode === "chat" ? (message.content ? "Escrevendo…" : "Lendo e pensando…") : "Montando as propostas…"}</p>}
      {message.status === "failed" && <div className="task-failure" role="alert"><strong>A resposta não terminou</strong><p>{message.error ?? "O agente não respondeu."}</p></div>}
      {message.status === "cancelled" && <p className="chat-note">Resposta interrompida.</p>}
      {message.kind === "redirect" && !keptChatting && (
        <div className="chat-card redirect-card" role="group" aria-label="Levar ao coordenador">
          <strong>Isso precisa de um agente trabalhando</strong>
          <p>A conversa só lê arquivos. Quer levar este pedido ao coordenador, com o que já foi conversado? Ele propõe as tarefas e você confirma antes de começar.</p>
          <div className="chat-card-actions">
            <button type="button" className="text-button" onClick={onKeepChatting}>Continuar conversando</button>
            <button type="button" className="primary" disabled={busy} onClick={onRedirect}><ArrowRight size={15} aria-hidden="true" /> Levar ao coordenador</button>
          </div>
        </div>
      )}
      {message.proposals.map((proposal) => (
        <ProposalCard key={proposal.id} proposal={proposal} facts={facts} busy={busy}
          permissions={permissions.find((entry) => entry.task.id === proposal.taskId)}
          onExecute={() => onExecute(proposal)} onAdjust={() => onAdjust(proposal)} onDismiss={() => onDismiss(proposal)} onPermission={onPermission} />
      ))}
    </article>
  );
}

/** A proposed task: Executar or Ajustar before it exists, then a live card of the task it became. */
export function ProposalCard({ proposal, facts, busy, permissions, onExecute, onAdjust, onDismiss, onPermission }: {
  proposal: TaskProposal;
  facts: ChatFacts;
  busy: boolean;
  permissions?: ReturnType<typeof usePendingPermissions>["waiting"][number] | undefined;
  onExecute(): void;
  onAdjust(): void;
  onDismiss(): void;
  onPermission(executionId: string, permissionId: string, optionId: string): void;
}) {
  const project = facts.projects.find((item) => item.id === proposal.projectId);
  const folders = proposal.directoryIds.map((id) => project?.directories.find((directory) => directory.id === id)?.name ?? "pasta removida");
  const agent = proposal.agent === "auto" ? "Automático" : facts.providers.find((item) => item.provider === proposal.agent)?.label ?? proposal.agent;
  const task = proposal.taskId ? facts.tasks.find((item) => item.id === proposal.taskId) : undefined;
  const card = task ? placeTask(task, facts.runs, facts.actions, facts.pullRequests) : undefined;
  return (
    <div className={`chat-card proposal-card status-${proposal.status}`} role="group" aria-label={`Proposta: ${proposal.title}`}>
      <div className="proposal-heading">
        <strong>{proposal.title}</strong>
        {task && <span className={`status ${task.status}`}>{taskStatusLabel[task.status]}</span>}
        {proposal.status === "dismissed" && <span className="chat-tag">Descartada</span>}
      </div>
      <dl className="proposal-facts">
        <div><dt>Projeto</dt><dd>{project?.name ?? "Projeto removido"}</dd></div>
        <div><dt>{folders.length > 1 ? "Pastas" : "Pasta"}</dt><dd>{folders.join(", ")}</dd></div>
        <div><dt>Agente</dt><dd>{agent}</dd></div>
      </dl>
      <details className="proposal-prompt"><summary>Instruções para o agente</summary><p className="task-request-text">{proposal.prompt}</p></details>
      {proposal.status === "proposed" && (
        <div className="chat-card-actions">
          {folders.length > 1 && <small>Executar confirma as {folders.length} pastas: o agente pode alterar todas.</small>}
          <button type="button" className="text-button" disabled={busy} onClick={onDismiss}><X size={14} aria-hidden="true" /> Descartar</button>
          <button type="button" className="secondary" disabled={busy} onClick={onAdjust}>Ajustar</button>
          <button type="button" className="primary" disabled={busy || !project} onClick={onExecute}>Executar</button>
        </div>
      )}
      {proposal.status === "executed" && (
        <div className="proposal-task">
          <span>{card ? card.fact : task ? taskStatusLabel[task.status] : "Tarefa criada"}</span>
          {proposal.taskId && <a className="text-button" href={`#/tasks/${encodeURIComponent(proposal.taskId)}`}>Abrir tarefa <ArrowRight size={14} aria-hidden="true" /></a>}
        </div>
      )}
      {permissions?.permissions.map((permission) => (
        <PermissionCard key={permission.id} permission={permission} busy={busy} onChoose={(optionId) => onPermission(permissions.run.id, permission.id, optionId)} />
      ))}
    </div>
  );
}
