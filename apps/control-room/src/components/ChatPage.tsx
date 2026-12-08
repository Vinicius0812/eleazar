import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ArrowRight, ArrowUp, Bot, ChevronDown, ClipboardList, FolderX, Lock, MessageCircle, Plus, Square, Trash2, User, X } from "lucide-react";

import { AgentMarkdown } from "./AgentMarkdown.js";
import { acceptedImages, ChatImagePreview, readChatImage, SentChatImages, validateChatImages } from "./ChatImages.js";
import { ChatReferences, chatMention, chatReferenceLabel } from "./ChatReferences.js";
import { ProjectIcon } from "./ProjectIcon.js";
import { Select } from "./Select.js";
import { ProjectBriefPicker, type ProjectBriefSelection } from "./ProjectBrief.js";
import type { ChatReference } from "../services/chat-reference-types.js";
import { PermissionCard } from "./ExecutionSession.js";
import { usePendingPermissions } from "./PendingPermissions.js";
import { useConversation } from "./useConversation.js";
import { submitOnShortcut } from "./TaskComposer.js";
import { placeTask } from "../services/board.js";
import { taskStatusLabel } from "../services/labels.js";
import type { ControlRoomClient, Conversation, ConversationMessage, ConversationMode, ConversationSendContext, ConversationSpace, ConversationSpaceSettings, Project, ProviderStatus, Run, Task, TaskOutboundAction, TaskProposal, TaskPullRequest } from "../services/contracts.js";

/** `#/chat` (new conversation) or `#/chat/:id`; the start page `#/` is the chat too. */
export function chatRoute(hash: string): { conversationId: string | null; space?: ConversationSpace } | null {
  const [section, id, ...rest] = hash.replace(/^#\/?/, "").split("?")[0]!.split("/");
  if (!section) return { conversationId: null };
  if (section !== "chat" || rest.length) return null;
  if (!id) {
    const space = new URLSearchParams(hash.split("?")[1]).get("space");
    return { conversationId: null, ...(space === "chat" || space === "code" ? { space } : {}) };
  }
  try { return { conversationId: decodeURIComponent(id) }; } catch { return null; }
}
export const chatHash = (conversationId: string) => `#/chat/${encodeURIComponent(conversationId)}`;
export function preferredChatHash(): string {
  try { if (window.localStorage.getItem("eleazar.chatSpace") === "chat") return "#/chat?space=chat"; } catch { /* storage may be disabled */ }
  return "#/chat";
}
type ImageDelivery = { imageIds: string[]; provider: string };
type DraftContext = { key: string; files: File[]; references: ChatReference[]; projectId: string | null };
const draftKey = (conversationId: string | null, projectId: string | null, space: ConversationSpace) =>
  `eleazar.chatDraft:${JSON.stringify(space === "chat" ? [projectId, conversationId, space] : [projectId, conversationId])}`;
function readDraft(key: string): string {
  try { return window.sessionStorage.getItem(key) ?? ""; } catch { return ""; }
}
function saveDraft(key: string, text: string) {
  try { if (text) window.sessionStorage.setItem(key, text); else window.sessionStorage.removeItem(key); } catch { /* storage may be disabled */ }
}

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
export function ChatPage({ client, conversationId, facts, busy, projectId = null, requestedSpace, onExecute, onAdjust, onError, onMissingTasks }: {
  client: ControlRoomClient;
  conversationId: string | null;
  facts: ChatFacts;
  busy: boolean;
  /** A chat opened from a project page keeps that project in its context. */
  projectId?: string | null;
  requestedSpace?: ConversationSpace | undefined;
  onExecute(conversationId: string, proposal: TaskProposal, options?: ImageDelivery): void;
  onMissingTasks?(): void;
  onAdjust(conversationId: string, proposal: TaskProposal): void;
  onError(message: string): void;
}) {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [listOpen, setListOpen] = useState(false);
  const listId = useId();
  const listToggle = useRef<HTMLButtonElement>(null);
  const [listVersion, setListVersion] = useState(0);
  const chat = useConversation(client, conversationId);
  const current = conversations.find((item) => item.id === conversationId) ?? chat.conversation;
  const space = projectId ? "code" : current?.space ?? requestedSpace ?? (preferredChatHash().includes("?") ? "chat" : "code");
  const knownSpace = !conversationId || Boolean(current) || Boolean(projectId);
  const general = space === "chat";
  const key = draftKey(conversationId, projectId, space);
  const [draft, setDraft] = useState(() => ({ key, text: readDraft(key) }));
  const text = draft.key === key ? draft.text : readDraft(key);
  const [draftContexts, setDraftContexts] = useState<DraftContext[]>([]);
  const context = draftContexts.find((item) => item.key === key) ?? { key, files: [], references: [], projectId: null };
  const files = context.files;
  const [attachmentError, setAttachmentError] = useState("");
  const [brief, setBrief] = useState<ProjectBriefSelection | null>(null);
  const [mention, setMention] = useState<ReturnType<typeof chatMention>>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const pendingConversation = useRef<{ key: string; projectId: string | null; id: string } | null>(null);
  const [codeMode, setMode] = useState<ConversationMode | null>(null);
  const [settings, setSettings] = useState<ConversationSpaceSettings | null>(null);
  const [settingsError, setSettingsError] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const activeSettings = settings?.space === space ? settings : null;
  const mode = general ? "general" : codeMode ?? activeSettings?.defaultMode ?? "coordinator";
  const settingsReady = Boolean(activeSettings);
  const [sending, setSending] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [keptChatting, setKeptChatting] = useState<string[]>([]);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!projectId && knownSpace) {
      try { window.localStorage.setItem("eleazar.chatSpace", space); } catch { /* storage may be disabled */ }
    }
  }, [projectId, knownSpace, space]);

  useEffect(() => {
    if (!knownSpace) return;
    let alive = true;
    setSettingsError("");
    client.getConversationSpaceSettings(space, general || showSettings).then(
      (value) => { if (alive) setSettings(value); },
      (error: unknown) => { if (alive) setSettingsError(error instanceof Error ? error.message : "Não foi possível carregar os modelos."); }
    );
    return () => { alive = false; };
  }, [client, space, general, showSettings, knownSpace]);

  useEffect(() => {
    let alive = true;
    client.listConversations().then((items) => { if (alive) setConversations(items); }).catch(() => undefined);
    return () => { alive = false; };
  }, [client, listVersion, conversationId, chat.active]);
  useEffect(() => { end.current?.scrollIntoView?.({ block: "end" }); }, [chat.messages.length, chat.active]);
  useEffect(() => { setMention(null); setBrief(null); setAttachmentError(""); }, [key]);
  useEffect(() => {
    if (!listOpen) return;
    function onEscape(event: KeyboardEvent) {
      if (event.key === "Escape") { setListOpen(false); listToggle.current?.focus(); }
    }
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [listOpen]);

  const selectedProjectId = general ? null : projectId ?? (conversationId ? current?.projectId ?? null : context.projectId);
  const pinned = facts.projects.find((project) => project.id === selectedProjectId);
  const visible = conversations.filter((item) => (item.space ?? "code") === space && (!projectId || item.projectId === projectId));
  const chatBlocked = general && (!activeSettings?.activeModel || Boolean(settingsError));
  const newHref = projectId ? `#/projects/${encodeURIComponent(projectId)}/chat` : general ? "#/chat?space=chat" : "#/chat";
  const lastAnswer = chat.messages.at(-1);
  const previousMessage = chat.messages.at(-2);
  const recoverable = lastAnswer?.role === "assistant" && lastAnswer.status === "failed" &&
    previousMessage?.role === "user" && previousMessage.attachments?.length && client.conversationImageUrl
    ? previousMessage : null;
  // Cards follow their tasks; permissions of those tasks can be answered right on the card.
  const taskIds = new Set(chat.messages.flatMap((message) => message.proposals.map((proposal) => proposal.taskId)).filter((id): id is string => Boolean(id)));
  const missingTaskIds = [...taskIds].filter((id) => !facts.tasks.some((task) => task.id === id)).sort().join(",");
  useEffect(() => {
    if (missingTaskIds) onMissingTasks?.();
  }, [missingTaskIds, onMissingTasks]);
  const [permissionVersion, setPermissionVersion] = useState(0);
  const permissions = usePendingPermissions(client, facts.runs.filter((run) => taskIds.has(run.taskId)), facts.tasks, 3_000, permissionVersion);

  function updateText(value: string) {
    setDraft({ key, text: value });
    saveDraft(key, value);
  }

  function setDraftContext(next: DraftContext) {
    // Attachments don't go to disk until send. Bound retained unsent drafts in the browser.
    setDraftContexts((items) => {
      const rest = items.filter((item) => item.key !== next.key);
      return next.files.length || next.references.length || next.projectId ? [next, ...rest].slice(0, 6) : rest;
    });
  }

  function addFiles(added: File[]) {
    if (!added.length || sending || chat.active) return;
    const error = validateChatImages(files, added);
    setAttachmentError(error ?? "");
    if (!error) setDraftContext({ ...context, files: [...files, ...added] });
  }

  async function send(event?: FormEvent) {
    event?.preventDefault();
    const message = text.trim();
    if ((!message && !files.length) || sending || chat.active || chatBlocked || savingSettings || !knownSpace) return;
    const startHash = window.location.hash;
    setSending(true);
    try {
      let id = conversationId;
      if (!id) {
        const pending = pendingConversation.current;
        if (pending?.key === key && pending.projectId === selectedProjectId) id = pending.id;
        else {
          id = (await client.createConversation(general ? { space } : selectedProjectId ? { projectId: selectedProjectId } : {})).id;
          pendingConversation.current = { key, projectId: selectedProjectId, id };
        }
      }
      const extra: ConversationSendContext = {};
      if (files.length) extra.images = await Promise.all(files.map(readChatImage));
      if (!general && context.references.length) extra.references = context.references;
      if (!general && brief && brief.projectId === selectedProjectId) extra.projectBriefRevision = brief.revision;
      if (Object.keys(extra).length) await client.sendConversationMessage(id, message, mode, extra);
      else await client.sendConversationMessage(id, message, mode);
      updateText("");
      setDraftContext({ key, files: [], references: [], projectId: context.projectId });
      setAttachmentError("");
      setBrief(null);
      setMention(null);
      pendingConversation.current = null;
      if (id !== conversationId && window.location.hash === startHash) {
        window.location.hash = (projectId ? `#/projects/${encodeURIComponent(projectId)}/chat/${encodeURIComponent(id)}` : chatHash(id)).slice(1);
      }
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
      if (conversation.id === conversationId) window.location.hash = newHref;
    });
  }

  async function recoverDraft(message: ConversationMessage) {
    if (!client.conversationImageUrl || text || files.length || context.references.length || recovering || sending) return;
    const hash = window.location.hash;
    setRecovering(true);
    try {
      const restored = await Promise.all((message.attachments ?? []).map(async (item) => {
        const remote = await fetch(client.conversationImageUrl!(message.conversationId, item.id), { credentials: "omit" });
        if (!remote.ok) throw new Error("Uma imagem não está mais disponível. Anexe o arquivo novamente.");
        const bytes = await remote.blob();
        if (bytes.size !== item.size || bytes.type !== item.mimeType) throw new Error("Uma imagem não pôde ser recuperada. Anexe o arquivo novamente.");
        return new File([bytes], item.name, { type: item.mimeType });
      }));
      if (window.location.hash !== hash) return;
      updateText(message.content);
      setDraftContext({ ...context, files: restored, references: message.references ?? [] });
      if (message.mode !== "general") setMode(message.mode);
      textarea.current?.focus();
    } catch (error) {
      if (window.location.hash === hash) setAttachmentError(error instanceof Error ? error.message : "Não foi possível recuperar o rascunho.");
    } finally { setRecovering(false); }
  }

  function closeCompactList() {
    if (!listOpen) return;
    setListOpen(false);
    listToggle.current?.focus();
  }

  function saveSettings(input: Partial<Pick<ConversationSpaceSettings, "model" | "defaultMode">>) {
    setSavingSettings(true);
    void act(async () => {
      try {
        const saved = await client.saveConversationSpaceSettings(space, input);
        setSettings((current) => input.model === undefined && current?.space === space ? { ...saved, models: current.models } : saved);
        if (input.defaultMode) setMode(null);
      } finally { setSavingSettings(false); }
    });
  }

  return (
    <section className="chat-page" aria-label="Chat">
      <button type="button" className="secondary chat-list-toggle" ref={listToggle} aria-expanded={listOpen} aria-controls={listId} onClick={() => setListOpen((open) => !open)}>
        <MessageCircle size={15} aria-hidden="true" /> Conversas <ChevronDown size={14} aria-hidden="true" />
      </button>
      <aside id={listId} className={`chat-list${listOpen ? " is-open" : ""}`} aria-label="Conversas" hidden={!listOpen}>
        <a className="secondary chat-new" href={newHref} onClick={closeCompactList}><Plus size={15} aria-hidden="true" /> Nova conversa</a>
        <ul>
          {visible.map((item) => (
            <li key={item.id} className={item.id === conversationId ? "active" : ""}>
              <a href={projectId ? `#/projects/${encodeURIComponent(projectId)}/chat/${encodeURIComponent(item.id)}` : chatHash(item.id)} aria-current={item.id === conversationId ? "page" : undefined} onClick={closeCompactList}>{item.title}</a>
              <button type="button" className="icon-button" aria-label={`Excluir conversa ${item.title}`} title="Excluir conversa" onClick={() => void remove(item)}><Trash2 size={13} aria-hidden="true" /></button>
            </li>
          ))}
          {!visible.length && <li className="chat-list-empty">Nenhuma conversa ainda.</li>}
        </ul>
      </aside>
      <div className="chat-main">
        <header className="chat-header">
          <div className="chat-heading">
            {!projectId && <div className="chat-mode-group" role="group" aria-label="Espaço de conversa">
              <button type="button" className={`chat-mode ${!general ? "on" : ""}`} aria-pressed={!general} disabled={sending || savingSettings} onClick={() => { if (general) window.location.hash = "/chat?space=code"; }}>Code</button>
              <button type="button" className={`chat-mode ${general ? "on" : ""}`} aria-pressed={general} disabled={sending || savingSettings} onClick={() => { if (!general) window.location.hash = "/chat?space=chat"; }}>Chat</button>
            </div>}
            {general && <Select aria-label="Modelo do Chat" size="compact"
              value={activeSettings?.activeModel ?? ""} disabled={savingSettings || !activeSettings?.models.length}
              placeholder={settingsReady ? "Modelo econômico indisponível" : "Consultando modelos…"}
              options={(activeSettings?.models ?? []).map(({ id, name }) => ({ value: id, label: name }))}
              onChange={(model) => saveSettings({ model })} />}
            {general && !settingsError && settingsReady && chatBlocked && <p className="chat-note">Selecione um Haiku anunciado pelo Claude Code para conversar.</p>}
            {!general && <details open={showSettings} onToggle={(event) => setShowSettings(event.currentTarget.open)}>
              <summary>Modelo do Code · {activeSettings?.activeModel ?? "Padrão do Claude Code"}</summary>
              {showSettings && <>
                <Select aria-label="Modelo do Code" size="compact" value={activeSettings?.model ?? ""} disabled={savingSettings || !settingsReady}
                  options={[{ value: "", label: "Padrão do provedor" }, ...(activeSettings?.models ?? []).map(({ id, name }) => ({ value: id, label: name }))]}
                  onChange={(model) => saveSettings({ model: model || null })} />
                <Select aria-label="Modo padrão do Code" size="compact" value={activeSettings?.defaultMode ?? "coordinator"} disabled={savingSettings || !settingsReady}
                  options={[{ value: "coordinator", label: "Propor tarefas" }, { value: "chat", label: "Perguntar sobre o projeto" }]}
                  onChange={(defaultMode) => saveSettings({ defaultMode })} />
              </>}
            </details>}
            {settingsError && (general || showSettings) && <p role="alert" className="chat-note">{settingsError}</p>}
          </div>
          {conversationId && <div className="chat-heading">
            <h1 id="chat-title" tabIndex={-1}>{current?.title ?? "Conversa"}</h1>
          </div>}
        </header>
        <div className="chat-messages" aria-live="polite">
          {!conversationId && !chat.messages.length && (
            <div className="chat-empty">
              <span className="chat-empty-mark" aria-hidden="true"><Bot size={28} /></span>
              <strong>Eleazar</strong>
              <h1 id="chat-title" tabIndex={-1}>{general ? "Sobre o que vamos conversar?" : "O que vamos construir?"}</h1>
              {!general && <><p>Descreva uma mudança ou pergunte sobre seu projeto. Escolha o modo antes de enviar.</p>
              <a className="text-button" href="#/tasks/new"><ClipboardList size={14} aria-hidden="true" /> Preferir o formulário: Tarefa detalhada</a></>}
            </div>
          )}
          {chat.loading && <p className="chat-note">Carregando a conversa…</p>}
          {chat.error && <div className="error" role="alert">{chat.error}</div>}
          {chat.messages.map((message) => (
            <ChatMessage key={message.id} message={message} facts={facts} busy={busy} permissions={permissions.waiting}
              imageUrl={client.conversationImageUrl ? (id) => client.conversationImageUrl!(message.conversationId, id) : undefined}
              keptChatting={keptChatting.includes(message.id)}
              onKeepChatting={() => setKeptChatting((items) => [...items, message.id])}
              onRedirect={() => conversationId && void act(() => client.redirectConversation(conversationId, message.id))}
              onExecute={(proposal, options) => conversationId && (options ? onExecute(conversationId, proposal, options) : onExecute(conversationId, proposal))}
              onAdjust={(proposal) => conversationId && onAdjust(conversationId, proposal)}
              onDismiss={(proposal) => conversationId && void act(() => client.dismissProposal(conversationId, proposal.id))}
              onPermission={(executionId, permissionId, optionId) => void act(async () => { await client.respondPermission(executionId, permissionId, optionId); setPermissionVersion((value) => value + 1); })} />
          ))}
          <div ref={end} />
        </div>
        <form className="chat-composer" onSubmit={(event) => void send(event)}>
          {recoverable && !text && !files.length && !context.references.length && <button type="button" className="text-button chat-recover"
            disabled={recovering || sending} onClick={() => void recoverDraft(recoverable)}>{recovering ? "Recuperando…" : "Recuperar última mensagem no rascunho"}</button>}
          <textarea ref={textarea} aria-label="Mensagem" value={text} rows={3} maxLength={20000} disabled={sending || recovering}
            onKeyDown={(event) => {
              if (event.key === "Escape" && mention) { event.preventDefault(); setMention(null); return; }
              if (event.key === "ArrowDown" && mention) {
                const result = event.currentTarget.form?.querySelector<HTMLButtonElement>("[data-chat-reference-result]:not(:disabled)");
                if (result) { event.preventDefault(); result.focus(); return; }
              }
              submitOnShortcut(event);
            }}
            onChange={(event) => { updateText(event.target.value); if (!general) setMention(chatMention(event.target.value, event.target.selectionStart)); }}
            onClick={(event) => { if (!general) setMention(chatMention(event.currentTarget.value, event.currentTarget.selectionStart)); }}
            onPaste={(event) => {
              const pasted = Array.from(event.clipboardData.files ?? []).filter((file) => file.type.startsWith("image/"));
              if (!pasted.length) pasted.push(...Array.from(event.clipboardData.items ?? []).filter((item) => item.kind === "file" && item.type.startsWith("image/")).flatMap((item) => item.getAsFile() ?? []));
              if (pasted.length) { event.preventDefault(); addFiles(pasted); }
            }}
            placeholder={general ? "Escreva sua mensagem…" : mode === "chat" ? "O que você quer entender sobre o projeto?" : "O que você quer mudar? Você também pode colar uma imagem."} />
          {files.length > 0 && <ul className="chat-image-list" aria-label="Imagens para enviar">{files.map((file, index) =>
            <ChatImagePreview key={`${index}-${file.name}-${file.lastModified}`} file={file} disabled={sending} onRemove={() => {
              setDraftContext({ ...context, files: files.filter((_, i) => i !== index) });
              setAttachmentError("");
            }} />)}</ul>}
          {attachmentError && <p className="chat-attachment-feedback" role="alert">{attachmentError}</p>}
          <input ref={fileInput} type="file" accept={acceptedImages} multiple hidden aria-label="Selecionar imagens"
            onChange={(event) => { addFiles(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
          {pinned && <ProjectBriefPicker key={pinned.id} client={client} projectId={pinned.id} selection={brief} onSelectionChange={setBrief} />}
          <div className="chat-composer-footer">
            {general ? <button type="button" className="secondary" onClick={() => fileInput.current?.click()}>Anexar imagem</button> : <>
              <ChatReferences key={key} client={client} project={pinned ?? null} value={context.references} onChange={(references) => setDraftContext({ ...context, references })} query={mention?.query ?? null}
                onMentionDismiss={(selected) => {
                  if (mention && selected) {
                    updateText(text.slice(0, mention.start) + text.slice(mention.end));
                    textarea.current?.focus();
                    requestAnimationFrame(() => textarea.current?.setSelectionRange(mention.start, mention.start));
                  }
                  setMention(null);
                }} onAttachImage={() => fileInput.current?.click()} />
              <ChatProjectChip client={client} projects={facts.projects} project={pinned ?? null} disabled={sending}
                locked={Boolean(conversationId || projectId || chat.messages.length)} imagesHint={files.length > 0}
                newConversationHref={conversationId && pinned ? `#/projects/${encodeURIComponent(pinned.id)}/chat` : null}
                onChange={(next) => {
                  setBrief(null);
                  setDraftContext({ ...context, projectId: next, references: context.references.filter((item) => !("projectId" in item)) });
                }} />
              <div className="chat-mode-group" role="group" aria-label="Modo da mensagem">
                <button type="button" className={`chat-mode ${mode === "coordinator" ? "on" : ""}`} aria-pressed={mode === "coordinator"} onClick={() => setMode("coordinator")}>Propor tarefas</button>
                <button type="button" className={`chat-mode ${mode === "chat" ? "on" : ""}`} aria-pressed={mode === "chat"} onClick={() => setMode("chat")}>Perguntar sobre o projeto</button>
              </div>
            </>}
            {chat.active && conversationId
              ? <button type="button" className="secondary chat-send" onClick={() => void act(() => client.cancelConversation(conversationId))}><Square size={14} aria-hidden="true" /> Parar</button>
              : <button className="primary chat-send" aria-keyshortcuts="Control+Enter" title="Enviar (Ctrl+Enter)" disabled={sending || savingSettings || chatBlocked || !knownSpace || (!text.trim() && !files.length)}>
                <ArrowUp size={16} aria-hidden="true" /> {sending ? "Enviando…" : "Enviar"}<kbd className="chat-send-shortcut" aria-hidden="true">Ctrl ↵</kbd>
              </button>}
          </div>
          {!general && <p className="chat-composer-hint">{composerHint({ mode, pinned: pinned ?? null, projects: facts.projects, extraContext: Boolean(files.length || context.references.length || brief) })}</p>}
        </form>
      </div>
    </section>
  );
}

/** The one hint under the message box: the most relevant fact about what sending will do. */
function composerHint({ mode, pinned, projects, extraContext }: { mode: ConversationMode; pinned: Project | null; projects: Project[]; extraContext: boolean }): string {
  if (mode === "chat") return !pinned && projects.length > 0 ? "Só leitura, sem projeto fixado: a leitura pode abranger as pastas cadastradas." : "Só leitura: nenhuma tarefa será criada.";
  if (extraContext) return "Propostas com anexos ou contexto extra pedem confirmação.";
  if (pinned?.autoDelegate) return "Delegação automática ativa neste projeto.";
  if (!pinned && projects.some((project) => project.autoDelegate)) return "Alguns projetos podem delegar automaticamente.";
  return "As tarefas passam pela sua confirmação.";
}

/**
 * The project of the conversation, as a chip next to the references button. It can be changed only
 * before the first message of a new conversation; afterwards it stays as a plain chip.
 */
function ChatProjectChip({ client, projects, project, locked, disabled, imagesHint, newConversationHref, onChange }: {
  client: ControlRoomClient;
  projects: Project[];
  project: Project | null;
  locked: boolean;
  disabled: boolean;
  imagesHint: boolean;
  newConversationHref: string | null;
  onChange(projectId: string | null): void;
}) {
  const images = imagesHint ? " As imagens desta mensagem serão enviadas ao Claude." : "";
  const face = (item: Project | null) => item
    ? <><ProjectIcon client={client} projectId={item.id} size={14} /><span className="chat-project-name">{item.name}</span></>
    : <><span className="chat-project-none" aria-hidden="true"><FolderX size={14} /></span><span className="chat-project-name">Sem projeto</span></>;
  if (locked || !projects.length) {
    if (!project && !projects.length) return null;
    return <span className="chat-project-lock">
      <span className="chat-project-chip is-locked" title={`${project ? `Esta conversa usa o projeto ${project.name}.` : "Esta conversa não tem projeto fixado."} Para usar outro, comece uma nova conversa.${images}`}>
        {face(project)}<Lock className="chat-project-lock-icon" size={12} aria-hidden="true" />
      </span>
      {newConversationHref && <a className="text-button chat-project-new" href={newConversationHref}><Plus size={13} aria-hidden="true" /> Nova conversa neste projeto</a>}
    </span>;
  }
  return <Select variant="chip" size="compact" className="chat-project-chip" aria-label="Projeto da conversa" searchable={projects.length > 5}
    searchLabel="Buscar projeto" searchPlaceholder="Buscar projeto…" emptyText="Nenhum projeto encontrado." disabled={disabled}
    title={`Escolha o projeto antes da primeira mensagem; depois ele fica fixo nesta conversa.${images}`}
    value={project?.id ?? ""} onChange={(value) => onChange(value || null)}
    renderTrigger={() => face(project)}
    options={[{ value: "", label: "Sem projeto", description: "A conversa pode abranger as pastas cadastradas", icon: <FolderX size={14} /> },
      ...projects.map((item) => ({ value: item.id, label: item.name, icon: <ProjectIcon client={client} projectId={item.id} size={14} /> }))]} />;
}

function ChatMessage({ message, facts, busy, permissions, keptChatting, imageUrl, onKeepChatting, onRedirect, onExecute, onAdjust, onDismiss, onPermission }: {
  message: ConversationMessage;
  facts: ChatFacts;
  busy: boolean;
  permissions: ReturnType<typeof usePendingPermissions>["waiting"];
  keptChatting: boolean;
  onKeepChatting(): void;
  onRedirect(): void;
  imageUrl?: ((id: string) => string) | undefined;
  onExecute(proposal: TaskProposal, options?: ImageDelivery): void;
  onAdjust(proposal: TaskProposal): void;
  onDismiss(proposal: TaskProposal): void;
  onPermission(executionId: string, permissionId: string, optionId: string): void;
}) {
  if (message.role === "user") {
    return (
      <article className="chat-message from-user" aria-label="Sua mensagem">
        <span className="chat-author"><User size={14} aria-hidden="true" /> Você{message.mode === "chat" && <span className="chat-tag">Conversa</span>}</span>
        {message.content && <p className="task-request-text">{message.content}</p>}
        {message.attachments?.length ? <SentChatImages images={message.attachments} {...(imageUrl ? { url: imageUrl } : {})} /> : null}
        {message.references?.length ? <ul className="chat-sent-references" aria-label="Referências enviadas">{message.references.map((item, index) => <li className="chat-tag" key={index}>{chatReferenceLabel(item)}</li>)}</ul> : null}
      </article>
    );
  }
  const who = message.mode === "coordinator" ? "Coordenador" : "Assistente";
  const sources = facts.tasks.filter((task) => message.briefSourceTaskIds?.includes(task.id));
  return (
    <article className={`chat-message from-agent mode-${message.mode}`} aria-label={`Resposta do ${who.toLocaleLowerCase()}`}>
      <span className="chat-author"><Bot size={14} aria-hidden="true" /> {who}</span>
      {message.content && <AgentMarkdown>{message.content}</AgentMarkdown>}
      {message.model && <p className="chat-note">{message.model}{message.usage?.total !== undefined && ` · ${message.usage.total.toLocaleString("pt-BR")} tokens`}</p>}
      {sources.length > 0 && message.status === "done" && <details>
        <summary>Tarefas ligadas à memória usada</summary>
        <ul>{sources.map((task) => <li key={task.id}><a href={`#/tasks/${encodeURIComponent(task.id)}`}>{task.title}</a></li>)}</ul>
      </details>}
      {message.status === "streaming" && <p className="chat-note" role="status">{message.mode === "coordinator" ? "Montando as propostas…" : message.mode === "chat" && !message.content ? "Lendo e pensando…" : "Escrevendo…"}</p>}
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
          onExecute={(options) => onExecute(proposal, options)} onAdjust={() => onAdjust(proposal)} onDismiss={() => onDismiss(proposal)} onPermission={onPermission} />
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
  onExecute(options?: ImageDelivery): void;
  onAdjust(): void;
  onDismiss(): void;
  onPermission(executionId: string, permissionId: string, optionId: string): void;
}) {
  const [imageIds, setImageIds] = useState<string[]>([]);
  const [recipient, setRecipient] = useState("");
  const recipients = facts.providers.filter((provider) => provider.transport === "acp" && provider.roles.implementer && provider.preferences.enabled && provider.available);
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
        <div><dt>Provedor</dt><dd>{facts.providers.find((entry) => entry.provider === recipient && imageIds.length)?.label ?? agent}</dd></div>
        {proposal.references?.filter((item) => item.kind === "profile").map((item, index) => <div key={index}><dt>Perfil</dt><dd>{chatReferenceLabel(item)}</dd></div>)}
      </dl>
      {proposal.references?.length ? <ul className="chat-sent-references" aria-label="Referências que serão aplicadas na tarefa">
        {proposal.references.map((item, index) => <li className="chat-tag" key={index}>{chatReferenceLabel(item)}</li>)}
      </ul> : null}
      <details className="proposal-prompt"><summary>Instruções para o agente</summary><p className="task-request-text">{proposal.prompt}</p></details>
      {proposal.status === "proposed" && Boolean(proposal.attachments?.length) && <fieldset className="chat-proposal-images" disabled={busy}>
        <legend>Enviar imagens à tarefa (opcional)</legend>
        <p>Por padrão, o agente recebe só as instruções. Marque as imagens que você quer enviar, inclusive se a tarefa for retomada depois.</p>
        {proposal.attachments?.map((item) => <label key={item.id}><input type="checkbox" checked={imageIds.includes(item.id)}
          onChange={(event) => setImageIds(event.target.checked ? [...imageIds, item.id] : imageIds.filter((id) => id !== item.id))} /> {item.name}</label>)}
        {imageIds.length > 0 && <label>Agente que receberá as imagens <Select value={recipient} onChange={setRecipient}
          options={[{ value: "", label: "Escolha um agente" }, ...recipients.map((item) => ({ value: item.provider, label: item.label }))]} /></label>}
        {imageIds.length > 0 && !recipients.length && <p>Nenhum agente disponível para verificar. Abra Configurações → Agentes ou desmarque as imagens.</p>}
      </fieldset>}
      {proposal.status === "proposed" && (
        <div className="chat-card-actions">
          {folders.length > 1 && <small>Executar confirma as {folders.length} pastas: o agente pode alterar todas.</small>}
          <button type="button" className="text-button" disabled={busy} onClick={onDismiss}><X size={14} aria-hidden="true" /> Descartar</button>
          <button type="button" className="secondary" disabled={busy || imageIds.length > 0 || Boolean(proposal.references?.length)}
            title={proposal.references?.length ? "Para preservar o contexto, peça os ajustes no chat e revise a nova proposta." : undefined} onClick={onAdjust}>Ajustar</button>
          <button type="button" className="primary" disabled={busy || !project || (imageIds.length > 0 && !recipients.some((item) => item.provider === recipient))}
            onClick={() => imageIds.length ? onExecute({ imageIds, provider: recipient }) : onExecute()}>Executar</button>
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
