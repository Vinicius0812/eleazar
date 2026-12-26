import { useEffect, useId, useRef, useState, type CSSProperties, type FormEvent } from "react";
import { ArrowRight, ArrowUp, Bot, ChevronDown, ClipboardList, FolderX, Lock, Ellipsis, MessageCircle, Plus, Square, Trash2, User, X } from "lucide-react";

import { AgentMarkdown } from "./AgentMarkdown.js";
import { acceptedImages, ChatImagePreview, readChatImage, SentChatImages, validateChatImages } from "./ChatImages.js";
import { ChatReferenceChips, ChatReferences, chatMention, chatReferenceLabel } from "./ChatReferences.js";
import { ProjectIcon } from "./ProjectIcon.js";
import { Select } from "./Select.js";
import { ProjectBriefPicker, type ProjectBriefSelection } from "./ProjectBrief.js";
import { MemoryPicker } from "./ProjectMemory.js";
import type { ChatReference } from "../services/chat-reference-types.js";
import { PermissionCard } from "./ExecutionSession.js";
import { usePendingPermissions } from "./PendingPermissions.js";
import { useConversation } from "./useConversation.js";
import { useChatArea } from "./useChatArea.js";
import { ChatAreaPicker } from "./ChatAreaPicker.js";
import { BrainContextPreview } from "./BrainContextPreview.js";
import { ChatAreaTask } from "./ChatAreaTask.js";
import { AutonomySummary } from "./AutonomySummary.js";
import { useAutonomy } from "../services/autonomy.js";
import { ComposerPopover } from "./ComposerPopover.js";
import { CoordinationPanel, ParticipantSelect, eligibleProviders } from "./Coordination.js";
import { WorkspaceSplitter, useCompactPanel, usePanelPreference, usePanelWidth } from "./WorkspaceSplitter.js";
import { submitOnShortcut } from "./TaskComposer.js";
import { placeTask } from "../services/board.js";
import { taskStatusLabel } from "../services/labels.js";
import { lastChatKey } from "../services/startup.js";
import type { ControlRoomClient, Conversation, ConversationMessage, ConversationMode, ConversationSendContext, ConversationSpace, ConversationSpaceSettings, CoordinationParticipant, CreateCoordinationInput, GroupChatMode, GroupChatOptions, GroupCliProvider, GroupProvider, MemoryRef, Project, ProjectArea, ProviderStatus, Run, Task, TaskOutboundAction, TaskProposal, TaskPullRequest } from "../services/contracts.js";
import { effectiveLabel, usePurposeDefaults } from "../services/purpose-defaults.js";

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
export const chatHash = (conversationId: string, projectId?: string | null) => `${projectId ? `#/projects/${encodeURIComponent(projectId)}` : "#"}/chat/${encodeURIComponent(conversationId)}`;
export function preferredChatHash(): string {
  try { if (window.localStorage.getItem("eleazar.chatSpace") === "chat") return "#/chat?space=chat"; } catch { /* storage may be disabled */ }
  return "#/chat";
}
type ProposalDelivery = { provider: string; imageIds?: string[] };
type DraftContext = { key: string; files: File[]; references: ChatReference[]; projectId: string | null };
const emptyAssignments = { claude: "", codex: "" };
type CliPick = { provider: GroupCliProvider | ""; model: string; task: string };
const emptyPick: CliPick = { provider: "", model: "", task: "" };
const cliReply = /^(claude|codex|antigravity)-(cli|acp)$/;
const cliNames: Record<GroupCliProvider, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity" };
const cliMention = /(^|[^\w@])@(claude|codex|antigravity)(?![\w-])/gi;
function cliMentions(text: string): GroupCliProvider[] {
  const found = new Set<GroupCliProvider>();
  for (const match of text.matchAll(cliMention)) found.add(match[2]!.toLowerCase() as GroupCliProvider);
  return [...found];
}
function cliTask(text: string, mentioned: boolean) {
  const stripped = mentioned ? text.replace(cliMention, "$1").replace(/[ \t]{2,}/g, " ").trim() : text.trim();
  const task = stripped || text.trim();
  return task.length > 2_000 ? "Responda à mensagem atual." : task;
}
function isGroupReply(provider?: string) { return provider === "claude-demo" || provider === "codex-demo" || provider === "claude-api" || provider === "codex-api" || cliReply.test(provider ?? ""); }
const draftKey = (conversationId: string | null, projectId: string | null, space: ConversationSpace, areaId: string | null) =>
  `eleazar.chatDraft:${JSON.stringify(areaId ? [projectId, conversationId, areaId] : space === "chat" ? [projectId, conversationId, space] : [projectId, conversationId])}`;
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
export function ChatPage({ client, conversationId, facts, busy, projectId = null, requestedSpace, onExecute, onAdjust, onError, onMissingTasks, onMissingConversation }: {
  client: ControlRoomClient;
  conversationId: string | null;
  facts: ChatFacts;
  busy: boolean;
  /** A chat opened from a project page keeps that project in its context. */
  projectId?: string | null;
  requestedSpace?: ConversationSpace | undefined;
  onExecute(conversationId: string, proposal: TaskProposal, options?: ProposalDelivery): void;
  onMissingTasks?(): void;
  onMissingConversation?: (() => void) | undefined;
  onAdjust(conversationId: string, proposal: TaskProposal): void;
  onError(message: string): void;
}) {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const compactList = useCompactPanel("(max-width: 1000px)");
  const listPanel = usePanelWidth("conversations");
  const [desktopListOpen, setDesktopListOpen] = usePanelPreference<boolean>("eleazar.workspaceConversationsOpen", true, (value) => typeof value === "boolean");
  const [compactListOpen, setCompactListOpen] = usePanelPreference<boolean>("eleazar.workspaceConversationsCompactOpen", false, (value) => typeof value === "boolean");
  const listOpen = compactList ? compactListOpen : desktopListOpen;
  const setListOpen = compactList ? setCompactListOpen : setDesktopListOpen;
  const [toolbarPanel, setToolbarPanel] = useState<"scope" | "options" | null>(null);
  const listId = useId();
  const listToggle = useRef<HTMLButtonElement>(null);
  const [listVersion, setListVersion] = useState(0);
  const chat = useConversation(client, conversationId, onMissingConversation);
  const current = chat.conversation ?? conversations.find((item) => item.id === conversationId);
  const space = projectId ? "code" : current?.space ?? requestedSpace ?? (preferredChatHash().includes("?") ? "chat" : "code");
  const knownSpace = !conversationId || Boolean(current);
  const general = space === "chat";
  const [groupOptions, setGroupOptions] = useState<GroupChatOptions | null>(null);
  const [groupSelection, setGroupSelection] = useState<{ key: string; mode: GroupChatMode | null } | null>(null);
  const [externalConsent, setExternalConsent] = useState(false);
  const [assignments, setAssignments] = useState<Record<GroupProvider, string>>(emptyAssignments);
  const query = new URLSearchParams(window.location.hash.split("?")[1]);
  const draftProject = !conversationId && !general ? query.get("project") : null;
  const areaId = general ? null : conversationId ? current?.areaId ?? null : query.get("area");
  const key = draftKey(conversationId, projectId ?? (areaId ? current?.projectId ?? draftProject : null), space, areaId);
  const newestGroupReply = [...chat.messages].reverse().find((message) => isGroupReply(message.provider));
  const previousMode: GroupChatMode | null = newestGroupReply?.provider?.endsWith("-api") ? "live"
    : cliReply.test(newestGroupReply?.provider ?? "") ? "cli" : newestGroupReply ? "demo" : null;
  const groupMode = general ? (groupSelection?.key === key ? groupSelection.mode : previousMode) : null;
  const groupAvailable = Boolean(general && client.sendGroupMessage && groupOptions?.providers.length === 2);
  const demoAvailable = Boolean(groupAvailable && groupOptions?.demo);
  const liveAvailable = Boolean(groupAvailable && groupOptions?.live);
  const canCoordinate = !general && Boolean(client.createCoordination && client.listCoordinations);
  const [coordinationKey, setCoordinationKey] = useState<string | null>(null);
  const coordinating = canCoordinate && coordinationKey === key;
  const [coordinator, setCoordinator] = useState<CoordinationParticipant | null>(null);
  const [coordinationDraft, setCoordinationDraft] = useState<CreateCoordinationInput["draft"]>("model");
  const [memories, setMemories] = useState<MemoryRef[]>([]);
  const coordinationRequest = useRef<{ signature: string; id: string } | null>(null);
  const [cliPicks, setCliPicks] = useState<CliPick[]>([emptyPick]);
  const cliEnabled = groupOptions?.cli?.state === "available" ? groupOptions.cli.providers.filter((provider) =>
    provider.available === true && (provider.models?.length ?? 0) > 0) : [];
  const cliAvailable = Boolean(general && client.sendGroupCliMessage && cliEnabled.length > 0);
  const [draft, setDraft] = useState(() => ({ key, text: readDraft(key) }));
  const text = draft.key === key ? draft.text : readDraft(key);
  const cliMentioned = cliMentions(text);
  const pickValid = (pick: CliPick) => Boolean(pick.provider) &&
    Boolean(cliEnabled.find((provider) => provider.id === pick.provider)?.models?.some((model) => model.id === pick.model));
  const pickLabel = (pick: CliPick) => {
    const provider = cliEnabled.find((item) => item.id === pick.provider);
    return `${provider?.label ?? pick.provider} · ${provider?.models?.find((model) => model.id === pick.model)?.name ?? pick.model}`;
  };
  const cliPairs = cliPicks.map((pick) => `${pick.provider}\u0000${pick.model}`);
  const cliDuplicate = cliPicks.length > 1 && new Set(cliPairs).size !== cliPairs.length;
  // @menções filtram todos os participantes selecionados do provedor mencionado.
  const cliTargets = cliMentioned.length ? cliPicks.filter((pick) => pick.provider && cliMentioned.includes(pick.provider)) : cliPicks;
  const cliUnknownTarget = cliMentioned.some((id) => !cliEnabled.some((provider) => provider.id === id));
  const cliUnselectedMention = !cliUnknownTarget && cliMentioned.some(id => !cliTargets.some(pick => pick.provider === id));
  const cliReady = cliAvailable && cliPicks.length >= 1 && cliPicks.length <= 3 && cliPicks.every(pickValid) && !cliDuplicate &&
    !cliUnknownTarget && !cliUnselectedMention && cliTargets.length >= 1;
  const updatePick = (index: number, patch: Partial<CliPick>) => {
    setExternalConsent(false);
    setCliPicks((previous) => previous.map((pick, i) => i === index ? { ...pick, ...patch } : pick));
  };
  const selectedGroupAvailable = groupMode === "live" ? liveAvailable : groupMode === "cli" ? cliAvailable : demoAvailable;
  const groupBlocked = Boolean(groupMode && (!selectedGroupAvailable || (groupMode === "cli"
    ? !cliReady || !externalConsent
    : !assignments.claude.trim() || !assignments.codex.trim() || (groupMode === "live" && !externalConsent))));
  const [draftContexts, setDraftContexts] = useState<DraftContext[]>([]);
  const context = draftContexts.find((item) => item.key === key) ?? { key, files: [], references: [], projectId: null };
  const files = context.files;
  const [attachmentError, setAttachmentError] = useState("");
  const [brief, setBrief] = useState<ProjectBriefSelection | null>(null);
  const [includeAreaContents, setIncludeAreaContents] = useState(false);
  const [mention, setMention] = useState<ReturnType<typeof chatMention>>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const pendingConversation = useRef<{ key: string; projectId: string | null; id: string } | null>(null);
  const [codeMode, setMode] = useState<ConversationMode | null>(null);
  const [settings, setSettings] = useState<ConversationSpaceSettings | null>(null);
  const [settingsError, setSettingsError] = useState("");
  const [loadingModels, setLoadingModels] = useState(true);
  const [savingSettings, setSavingSettings] = useState(false);
  const activeSettings = settings?.space === space ? settings : null;
  const mode = general ? "general" : codeMode ?? activeSettings?.defaultMode ?? "coordinator";
  const settingsReady = Boolean(activeSettings);
  const modelOptions = [...new Map((activeSettings?.models ?? []).filter(({ id }) => id).map(({ id, name }) => [id, { value: id, label: name }])).values()];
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
    if (!chat.conversation) return;
    try { window.localStorage.setItem(lastChatKey, chatHash(chat.conversation.id, projectId ?? chat.conversation.projectId)); } catch { /* storage may be disabled */ }
  }, [chat.conversation, projectId]);

  useEffect(() => {
    if (!knownSpace) return;
    let alive = true;
    setSettingsError("");
    setLoadingModels(true);
    void (async () => {
      try {
        // Restore Code's saved mode before starting provider discovery.
        if (space === "code") {
          const saved = await client.getConversationSpaceSettings(space, false);
          if (!alive) return;
          setSettings(saved);
        }
        const discovered = await client.getConversationSpaceSettings(space, true);
        if (alive) setSettings(discovered);
      } catch (error) {
        if (alive) setSettingsError(error instanceof Error ? error.message : "Não foi possível carregar os modelos.");
      } finally {
        if (alive) setLoadingModels(false);
      }
    })();
    return () => { alive = false; };
  }, [client, space, knownSpace]);

  useEffect(() => {
    let alive = true;
    if ((general || coordinating) && knownSpace) void client.getGroupChatOptions?.().then((options) => { if (alive) setGroupOptions(options); }).catch(() => { if (alive) setGroupOptions(null); });
    return () => { alive = false; };
  }, [client, general, coordinating, knownSpace]);
  useEffect(() => { setAssignments(emptyAssignments); setCliPicks([emptyPick]); setCoordinator(null); setExternalConsent(false); }, [key]);
  useEffect(() => { end.current?.scrollIntoView?.({ block: "end" }); }, [chat.messages.length, chat.active]);
  useEffect(() => { setMention(null); setBrief(null); setIncludeAreaContents(false); setAttachmentError(""); setToolbarPanel(null); }, [key]);
  useEffect(() => {
    if (!compactList || !listOpen) return;
    function onEscape(event: KeyboardEvent) {
      if (event.key === "Escape" && (event.target === listToggle.current || (event.target instanceof Node && document.getElementById(listId)?.contains(event.target)))) {
        setCompactListOpen(false); listToggle.current?.focus();
      }
    }
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [compactList, listId, listOpen, setCompactListOpen]);

  const selectedProjectId = general ? null : projectId ?? (conversationId ? current?.projectId ?? null : draftProject ?? context.projectId);
  // A selection belongs to one project and Area; it never follows the operator to another one.
  useEffect(() => { setMemories([]); setExternalConsent(false); }, [key, selectedProjectId]);
  const allowsOverride = knownSpace && !general && !areaId;
  const defaults = usePurposeDefaults(allowsOverride ? client : undefined, selectedProjectId ?? undefined);
  const messageKey = JSON.stringify([key, selectedProjectId, areaId]);
  const [override, setOverride] = useState({ key: "", value: "" });
  const overrideValue = allowsOverride && override.key === messageKey ? override.value : "";
  const codeDefault = activeSettings?.activeModel ?? "padrão do provedor";
  const effectiveModel = overrideValue === "auto" ? codeDefault : overrideValue === "claude" ? "Claude · padrão do provedor"
    : overrideValue ? overrideValue.slice(6) : defaults?.error ?? effectiveLabel(defaults?.data, "conversation", facts.providers, codeDefault);
  const scoped = useChatArea(client, selectedProjectId, areaId, chat.messages.some((message) => message.proposals.some((proposal) => proposal.taskId)));
  const area = scoped.area;
  const areaBlocked = areaId !== null && (!area || Boolean(conversationId && current?.projectId !== selectedProjectId));
  useEffect(() => {
    if ((conversationId && !knownSpace) || (areaId && !selectedProjectId)) return;
    let alive = true;
    client.listConversations(areaId && selectedProjectId ? { projectId: selectedProjectId, areaId } : undefined)
      .then((items) => { if (alive) setConversations(items); }).catch(() => undefined);
    return () => { alive = false; };
  }, [client, listVersion, conversationId, knownSpace, chat.active, selectedProjectId, areaId]);
  const pinned = facts.projects.find((project) => project.id === selectedProjectId);
  const visible = conversations.filter((item) => (item.space ?? "code") === space && (item.areaId ?? null) === areaId && (!projectId || item.projectId === projectId));
  const conversationGroups = [...new Set(visible.map((item) => item.projectId))].map((id) => ({
    id, label: facts.projects.find((project) => project.id === id)?.name ?? (id ? "Projeto indisponível" : "Sem projeto"),
    items: visible.filter((item) => item.projectId === id),
  }));
  const chatBlocked = general ? !activeSettings?.activeModel || Boolean(settingsError) : !settingsReady && codeMode === null;
  const coordinationProviders = groupOptions?.cli?.providers ?? [];
  const coordinationProblem = !selectedProjectId ? "Escolha um projeto para coordenar modelos."
    : files.length ? "Remova as imagens: a coordenação aceita texto, arquivos e pastas."
      : context.references.some((item) => item.kind === "skill" || item.kind === "profile") ? "Remova skills e agentes: a coordenação aceita apenas arquivos e pastas como contexto." : "";
  const coordinationReady = !coordinationProblem && Boolean(coordinator) && (coordinationDraft === "manual" || externalConsent);
  const sendBlocked = coordinating ? !coordinationReady || !text.trim()
    : groupMode ? groupBlocked || !text.trim() || files.length > 0 : chatBlocked || (!text.trim() && !files.length);
  const newBase = projectId ? `#/projects/${encodeURIComponent(projectId)}/chat` : general ? "#/chat?space=chat" : "#/chat";
  function hrefForScope(nextProject: string, nextArea: string | null) {
    const params = new URLSearchParams(projectId ? {} : { space: "code", project: nextProject });
    if (nextArea) params.set("area", nextArea);
    return params.size ? `${newBase}?${params}` : newBase;
  }
  const newHref = areaId && selectedProjectId ? hrefForScope(selectedProjectId, areaId) : newBase;
  const chatFacts = areaId ? { ...facts, tasks: scoped.tasks, runs: scoped.runs, actions: [], pullRequests: [] } : facts;
  function changeArea(next: string | null) {
    if (!selectedProjectId || conversationId || sending) return;
    window.location.hash = hrefForScope(selectedProjectId, next);
  }
  const lastAnswer = chat.messages.at(-1);
  const previousMessage = chat.messages.at(-2);
  const recoverable = lastAnswer?.role === "assistant" && lastAnswer.status === "failed" &&
    previousMessage?.role === "user" && previousMessage.attachments?.length && client.conversationImageUrl
    ? previousMessage : null;
  // Cards follow their tasks; permissions of those tasks can be answered right on the card.
  const taskIds = new Set(chat.messages.flatMap((message) => message.proposals.map((proposal) => proposal.taskId)).filter((id): id is string => Boolean(id)));
  const missingTaskIds = [...taskIds].filter((id) => !facts.tasks.some((task) => task.id === id)).sort().join(",");
  useEffect(() => {
    if (!areaId && missingTaskIds) onMissingTasks?.();
  }, [areaId, missingTaskIds, onMissingTasks]);
  const [permissionVersion, setPermissionVersion] = useState(0);
  const permissions = usePendingPermissions(client, chatFacts.runs.filter((run) => taskIds.has(run.taskId)), chatFacts.tasks, 3_000, permissionVersion);

  function updateText(value: string) {
    setExternalConsent(false);
    setDraft({ key, text: value });
    saveDraft(key, value);
  }

  function setDraftContext(next: DraftContext) {
    setExternalConsent(false);
    // Attachments don't go to disk until send. Bound retained unsent drafts in the browser.
    setDraftContexts((items) => {
      const rest = items.filter((item) => item.key !== next.key);
      return next.files.length || next.references.length || next.projectId ? [next, ...rest].slice(0, 6) : rest;
    });
  }

  function addFiles(added: File[]) {
    if (!added.length || sending || chat.active) return;
    if (groupMode) { setAttachmentError("O chat em grupo aceita apenas texto."); return; }
    if (areaId) { setAttachmentError("Anexos não estão disponíveis nas Áreas."); return; }
    const error = validateChatImages(files, added);
    setAttachmentError(error ?? "");
    if (!error) setDraftContext({ ...context, files: [...files, ...added] });
  }

  async function send(event?: FormEvent) {
    event?.preventDefault();
    const message = text.trim();
    if (sending || chat.loading || chat.active || savingSettings || !knownSpace || areaBlocked || sendBlocked) return;
    const startHash = window.location.hash;
    setSending(true);
    try {
      let id = conversationId;
      if (!id) {
        const pending = pendingConversation.current;
        if (pending?.key === key && pending.projectId === selectedProjectId) id = pending.id;
        else {
          const created = await client.createConversation(general ? { space } : selectedProjectId
            ? { projectId: selectedProjectId, ...(areaId ? { areaId } : {}) } : {});
          if (areaId && (created.areaId !== areaId || created.projectId !== selectedProjectId)) {
            throw new Error("O servidor não confirmou o limite da Área. Sua mensagem não foi enviada.");
          }
          id = created.id;
          pendingConversation.current = { key, projectId: selectedProjectId, id };
        }
      }
      if (coordinating) {
        if (!coordinator || !client.createCoordination) throw new Error("Escolha o modelo coordenador. Nada foi enviado.");
        const input = { text: message, references: context.references, ...(memories.length ? { memories } : {}), coordinator, draft: coordinationDraft };
        // The same draft keeps its id, so trying again after a lost response cannot plan twice.
        const signature = JSON.stringify([id, input]);
        if (coordinationRequest.current?.signature !== signature) coordinationRequest.current = { signature, id: crypto.randomUUID() };
        await client.createCoordination(id, { id: coordinationRequest.current.id, ...input, ...(externalConsent ? { confirmExternal: true as const } : {}) });
        coordinationRequest.current = null;
        setCoordinationKey(null);
        setMemories([]);
        setExternalConsent(false);
      } else if (groupMode) {
        if (!selectedGroupAvailable || (groupMode !== "cli" && !client.sendGroupMessage)) throw new Error("Modo de grupo indisponível. Nada foi enviado.");
        if (groupMode === "cli") {
          if (!externalConsent || !cliReady || !client.sendGroupCliMessage) throw new Error("Confirme o envio aos CLIs e escolha um modelo anunciado. Nada foi enviado.");
          const task = cliTask(message, cliMentioned.length > 0);
          const cliAssignments = cliTargets.map((pick) => ({ provider: pick.provider as GroupCliProvider, model: pick.model, task: pick.task.trim() || task }));
          setExternalConsent(false);
          await client.sendGroupCliMessage(id, message, cliAssignments, { confirmExternal: externalConsent });
        } else if (groupMode === "live") {
          const tasks = groupOptions!.providers.map(({ id: provider }) => ({ provider, task: assignments[provider].trim() }));
          if (!externalConsent) throw new Error("Confirme o envio às APIs ou selecione a demonstração.");
          setExternalConsent(false);
          await client.sendGroupMessage!(id, message, tasks, { mode: "live", confirmExternal: true });
        } else {
          const tasks = groupOptions!.providers.map(({ id: provider }) => ({ provider, task: assignments[provider].trim() }));
          await client.sendGroupMessage!(id, message, tasks);
        }
      } else {
        const extra: ConversationSendContext = {};
        if (overrideValue) {
          extra.provider = overrideValue === "auto" ? "auto" : "claude";
          if (overrideValue.startsWith("model:")) extra.model = overrideValue.slice(6);
        }
        if (!areaId && files.length) extra.images = await Promise.all(files.map(readChatImage));
        if (!general && context.references.length) extra.references = context.references.filter((reference) =>
          areaId ? "areaId" in reference && reference.areaId === areaId : !("areaId" in reference && reference.areaId));
        if (!areaId && !general && brief && brief.projectId === selectedProjectId) extra.projectBriefRevision = brief.revision;
        if (areaId) {
          extra.areaId = areaId;
          if (mode === "chat" && includeAreaContents && extra.references?.some((ref) => ref.kind === "file")) extra.includeReferenceContents = true;
        }
        if (Object.keys(extra).length) await client.sendConversationMessage(id, message, mode, extra);
        else await client.sendConversationMessage(id, message, mode);
      }
      setAssignments(emptyAssignments);
      setOverride({ key: "", value: "" });
      updateText("");
      setDraftContext({ key, files: [], references: [], projectId: context.projectId });
      setAttachmentError("");
      setIncludeAreaContents(false);
      setBrief(null);
      setMention(null);
      pendingConversation.current = null;
      if (id !== conversationId && window.location.hash === startHash) {
        window.location.hash = chatHash(id, projectId);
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
      try {
        const stored = window.localStorage.getItem(lastChatKey);
        if (stored === chatHash(conversation.id) || stored === chatHash(conversation.id, conversation.projectId)) window.localStorage.removeItem(lastChatKey);
      } catch { /* storage may be disabled */ }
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
    if (!compactList || !listOpen) return;
    setCompactListOpen(false);
    listToggle.current?.focus();
  }

  function saveModel(model: string | null) {
    setSavingSettings(true);
    void act(async () => {
      try {
        setSettings(await client.saveConversationSpaceSettings(space, { model }));
      } finally { setSavingSettings(false); }
    });
  }

  return (
    <section className={`chat-page${!compactList && listOpen ? " with-conversations" : ""}`} aria-label="Chat"
      style={{ "--workspace-conversations-width": `${listPanel.width}px` } as CSSProperties}>
      <button type="button" className="secondary chat-list-toggle" ref={listToggle} aria-expanded={listOpen} aria-controls={listId} onClick={() => setListOpen((open) => !open)}>
        <MessageCircle size={15} aria-hidden="true" /> Conversas <ChevronDown size={14} aria-hidden="true" />
      </button>
      {!compactList && listOpen && <WorkspaceSplitter {...listPanel} className="workspace-chat-splitter" controls={listId} label="Redimensionar conversas" />}
      <aside id={listId} className={`chat-list${listOpen ? " is-open" : ""}`} aria-label="Conversas" hidden={!listOpen}>
        <a className="secondary chat-new" href={newHref} onClick={closeCompactList}><Plus size={15} aria-hidden="true" /> Nova conversa</a>
        {conversationGroups.map(({ id, label, items }) => <div className="chat-list-group" key={id ?? "no-project"}>
          {!projectId && <h2>{label}</h2>}
          <ul aria-label={label}>{items.map((item) => (
            <li key={item.id} className={item.id === conversationId ? "active" : ""}>
              <a href={chatHash(item.id, projectId)} aria-current={item.id === conversationId ? "page" : undefined} onClick={closeCompactList}>{item.title}</a>
              <button type="button" className="icon-button" aria-label={`Excluir conversa ${item.title}`} title="Excluir conversa" onClick={() => void remove(item)}><Trash2 size={13} aria-hidden="true" /></button>
            </li>
          ))}</ul>
        </div>)}
        {!visible.length && <p className="chat-list-empty">Nenhuma conversa ainda.</p>}
      </aside>
      <div className="chat-main">
        <header className="chat-header">
          <div className="chat-heading">
            {!projectId && <div className="chat-mode-group" role="group" aria-label="Espaço de conversa">
              <button type="button" className={`chat-mode ${!general ? "on" : ""}`} aria-pressed={!general} disabled={sending || savingSettings} onClick={() => { if (general) window.location.hash = "/chat?space=code"; }}>Code</button>
              <button type="button" className={`chat-mode ${general ? "on" : ""}`} aria-pressed={general} disabled={sending || savingSettings} onClick={() => { if (!general) window.location.hash = "/chat?space=chat"; }}>Chat</button>
            </div>}
          </div>
          {conversationId && <div className="chat-heading">
            <h1 id="chat-title" tabIndex={-1}>{current?.title ?? "Conversa"}</h1>
          </div>}
        </header>
        <div className="chat-messages" aria-live="polite">
          {!conversationId && !chat.messages.length && (
            <div className="chat-empty">
              <h1 id="chat-title" tabIndex={-1}>{general ? "Sobre o que vamos conversar?" : "O que vamos construir?"}</h1>
              {!general && <p>Descreva uma mudança ou pergunte sobre seu projeto.</p>}
            </div>
          )}
          {chat.loading && <p className="chat-note">Carregando a conversa…</p>}
          {chat.error && <div className="error" role="alert">{chat.error}</div>}
          {chat.messages.map((message) => (
            <ChatMessage key={message.id} message={message} facts={chatFacts} busy={busy} permissions={permissions.waiting} area={area} client={client} reloadArea={scoped.reload}
              imageUrl={client.conversationImageUrl ? (id) => client.conversationImageUrl!(message.conversationId, id) : undefined}
              keptChatting={keptChatting.includes(message.id)}
              onCancel={conversationId ? () => void act(() => client.cancelConversation(conversationId, message.id)) : undefined}
              onKeepChatting={() => setKeptChatting((items) => [...items, message.id])}
              onRedirect={() => conversationId && void act(() => client.redirectConversation(conversationId, message.id))}
              onExecute={(proposal, options) => !areaBlocked && conversationId && (options ? onExecute(conversationId, proposal, options) : onExecute(conversationId, proposal))}
              onAdjust={(proposal) => conversationId && onAdjust(conversationId, proposal)}
              onDismiss={(proposal) => conversationId && void act(() => client.dismissProposal(conversationId, proposal.id))}
              onPermission={(executionId, permissionId, optionId) => void act(async () => { await client.respondPermission(executionId, permissionId, optionId); setPermissionVersion((value) => value + 1); })} />
          ))}
          {conversationId && canCoordinate && <CoordinationPanel key={conversationId} client={client} conversationId={conversationId} projectId={selectedProjectId ?? undefined} areaId={areaId ?? undefined} version={listVersion} onError={onError} />}
          <div ref={end} />
        </div>
        <form className="chat-composer" onSubmit={(event) => void send(event)}>
          {recoverable && !text && !files.length && !context.references.length && <button type="button" className="text-button chat-recover"
            disabled={recovering || sending} onClick={() => void recoverDraft(recoverable)}>{recovering ? "Recuperando…" : "Recuperar última mensagem no rascunho"}</button>}
          {general && !groupMode && groupOptions?.cli?.state === "blocked" && <details className="chat-group-cli-status">
            <summary>Chat em grupo (CLI/ACP) <span>Indisponível</span></summary>
            <p>O grupo usa as contas conectadas nos CLIs, sem pedir chaves de API. Nenhuma sessão de texto sem ferramentas está disponível agora.</p>
            <ul>{groupOptions.cli.providers.map((provider) => <li key={provider.id}><strong>{provider.label}:</strong> {provider.reason}</li>)}</ul>
            <p>O Chat normal continua disponível e não é usado como alternativa automática.</p>
          </details>}
          {groupMode === "live" && <p className="chat-composer-hint">A mensagem abaixo é uma nota local. Somente as tarefas de cada campo são enviadas.</p>}
          <textarea ref={textarea} aria-label="Mensagem" value={text} rows={3} maxLength={20000} disabled={sending || recovering}
            onKeyDown={(event) => {
              if (event.key === "Escape" && mention) { event.preventDefault(); setMention(null); return; }
              if (event.key === "ArrowDown" && mention) {
                const result = event.currentTarget.form?.querySelector<HTMLButtonElement>("[data-chat-reference-result]:not(:disabled)");
                if (result) { event.preventDefault(); result.focus(); return; }
              }
              submitOnShortcut(event);
            }}
            onChange={(event) => { updateText(event.target.value); if (groupMode === "cli") setExternalConsent(false); if (!general) setMention(chatMention(event.target.value, event.target.selectionStart)); }}
            onClick={(event) => { if (!general) setMention(chatMention(event.currentTarget.value, event.currentTarget.selectionStart)); }}
            onPaste={(event) => {
              const pasted = Array.from(event.clipboardData.files ?? []).filter((file) => file.type.startsWith("image/"));
              if (!pasted.length) pasted.push(...Array.from(event.clipboardData.items ?? []).filter((item) => item.kind === "file" && item.type.startsWith("image/")).flatMap((item) => item.getAsFile() ?? []));
              if (pasted.length) { event.preventDefault(); addFiles(pasted); }
            }}
            placeholder={general ? "Escreva sua mensagem…" : areaId ? (mode === "chat" ? "O que você quer entender nesta Área?" : "O que você quer mudar nesta Área?") : mode === "chat" ? "O que você quer entender sobre o projeto?" : "O que você quer mudar?"} />
          {coordinating && <fieldset className="chat-group-assignments chat-group-cli">
            <legend>Coordenar modelos</legend>
            <div className="chat-group-participant">
              <label>Modelo coordenador
                <ParticipantSelect label="Modelo coordenador" value={coordinator} providers={coordinationProviders} disabled={sending}
                  onChange={(next) => { setCoordinator(next); setExternalConsent(false); }} /></label>
              <label>Como montar o plano
                <select aria-label="Como montar o plano" value={coordinationDraft} disabled={sending}
                  onChange={(event) => { setCoordinationDraft(event.target.value === "manual" ? "manual" : "model"); setExternalConsent(false); }}>
                  <option value="model">O coordenador propõe</option>
                  <option value="manual">Eu escrevo, sem enviar nada agora</option>
                </select></label>
            </div>
            <p className="chat-composer-hint">Você revisa e edita o plano antes de aprovar. Os participantes respondem somente em texto, a menos que você permita, no plano, que uma subtarefa edite caminhos de uma Área. O contexto inclui o pedido, o conteúdo dos arquivos selecionados pelo + e as memórias que você marcar. Pastas são enviadas apenas como caminho, e o histórico da conversa fica de fora.</p>
            {coordinationProblem && <p role="alert" className="chat-composer-hint">{coordinationProblem}</p>}
            {groupOptions && !eligibleProviders(coordinationProviders).length && <p role="alert" className="chat-composer-hint">Nenhum modelo com sessão de texto isolada está disponível agora.</p>}
            <ul aria-label="Provedores não elegíveis">{coordinationProviders.filter((provider) => !eligibleProviders([provider]).length).map((provider) =>
              <li key={provider.id}><strong>{provider.label}:</strong> {provider.reason ?? "Indisponível."}</li>)}</ul>
          </fieldset>}
          {coordinating && selectedProjectId && !areaBlocked && <MemoryPicker client={client} projectId={selectedProjectId} areaId={areaId} selected={memories} disabled={sending}
            onChange={(next) => { setMemories(next); setExternalConsent(false); }} />}
          {coordinating && coordinationDraft === "model" && <label className="chat-area-context">
            <input type="checkbox" checked={externalConsent} disabled={sending || Boolean(coordinationProblem) || !coordinator || !text.trim()}
              onChange={(event) => setExternalConsent(event.target.checked)} /> Confirmo o envio do pedido, de {context.references.length} referência(s) e de {memories.length} memória(s) selecionada(s) ao coordenador para propor o plano. Pode haver consumo da assinatura.
          </label>}
          {groupMode === "cli" && <fieldset className="chat-group-assignments chat-group-cli">
            <legend>Participantes e modelos (CLI/ACP)</legend>
            <p className="chat-composer-hint">Escolha até três modelos. Use @Claude, @Codex ou @Antigravity para enviar só aos participantes dos provedores mencionados. Deixe a tarefa em branco para pedir uma resposta à mensagem.</p>
            {cliPicks.map((pick, index) => {
              const provider = cliEnabled.find((item) => item.id === pick.provider);
              const targeted = cliTargets.includes(pick);
              const number = index + 1;
              return <div key={index} className="chat-group-participant">
                <label>Provedor do participante {number}
                  <select aria-label={`Provedor do participante ${number}`} value={pick.provider} disabled={sending || chat.active}
                    onChange={(event) => updatePick(index, { provider: event.target.value as GroupCliProvider | "", model: "" })}>
                    <option value="">Selecione um provedor</option>
                    {cliEnabled.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
                  </select></label>
                <label>Modelo do participante {number}
                  <select aria-label={`Modelo do participante ${number}`} value={pick.model} disabled={sending || chat.active || !provider}
                    onChange={(event) => updatePick(index, { model: event.target.value })}>
                    <option value="">Selecione um modelo</option>
                    {(provider?.models ?? []).map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
                  </select></label>
                <label>Tarefa do participante {number}
                  <textarea aria-label={`Tarefa do participante ${number}`} rows={2} maxLength={2000} value={pick.task} disabled={sending || chat.active}
                    onChange={(event) => updatePick(index, { task: event.target.value })} /></label>
                {!targeted && cliMentioned.length > 0 && <small> Fora desta mensagem</small>}
                {cliPicks.length > 1 && <button type="button" className="text-button" disabled={sending || chat.active}
                  aria-label={`Remover participante ${number}`} onClick={() => { setExternalConsent(false); setCliPicks((previous) => previous.filter((_, i) => i !== index)); }}>Remover</button>}
              </div>;
            })}
            {cliPicks.length < 3 && <button type="button" className="secondary" disabled={sending || chat.active}
              onClick={() => { setExternalConsent(false); setCliPicks((previous) => [...previous, emptyPick]); }}>Adicionar participante</button>}
            {cliDuplicate && <p role="alert" className="chat-composer-hint">Cada par provedor/modelo só pode aparecer uma vez.</p>}
            {cliUnselectedMention && <p role="alert" className="chat-composer-hint">Selecione um participante para cada provedor mencionado.</p>}
            {cliUnknownTarget && <p role="alert" className="chat-composer-hint">Há uma menção a um provedor indisponível. Remova-a para enviar.</p>}
            <ul aria-label="Provedores indisponíveis">{(groupOptions?.cli?.providers ?? []).filter((provider) => !cliEnabled.includes(provider)).map((provider) =>
              <li key={provider.id}><strong>{provider.label}:</strong> {provider.reason ?? "Indisponível."}</li>)}</ul>
          </fieldset>}
          {groupMode === "cli" && <label className="chat-area-context">
            <input type="checkbox" checked={externalConsent} disabled={sending || chat.active || !cliReady || !text.trim()}
              onChange={(event) => setExternalConsent(event.target.checked)} /> Confirmo o envio desta mensagem e o compartilhamento de até 12 mensagens anteriores de CLI desta conversa com {cliTargets.filter(pickValid).map(pickLabel).join(", ") || "nenhum participante"} pelos CLIs conectados. Pode haver consumo das assinaturas.
          </label>}
          {groupMode && groupMode !== "cli" && <fieldset className="chat-group-assignments">
            <legend>{groupMode === "live" ? "Divida as tarefas entre as APIs externas" : "Divida a mensagem entre os participantes simulados"}</legend>
            {(["claude", "codex"] as const).map((provider) => {
              const label = groupMode === "live" ? (provider === "claude" ? "Anthropic API" : "OpenAI API") : (provider === "claude" ? "Claude" : "Codex");
              return <label key={provider}>Para {label}<textarea aria-label={`Tarefa para ${label}`} disabled={sending || chat.active} rows={2} maxLength={2000}
                value={assignments[provider]} onChange={(event) => {
                  setExternalConsent(false);
                  setAssignments((previous) => ({ ...previous, [provider]: event.target.value }));
                }} /></label>;
            })}
          </fieldset>}
          {groupMode === "live" && <label className="chat-area-context">
            <input type="checkbox" checked={externalConsent} disabled={sending || chat.active || !liveAvailable ||
              !assignments.claude.trim() || !assignments.codex.trim()} onChange={(event) => setExternalConsent(event.target.checked)} /> Confirmo o envio das tarefas à OpenAI e à Anthropic pelas APIs. Pode haver cobrança separada das assinaturas dos CLIs.
          </label>}
          {files.length > 0 && <ul className="chat-image-list" aria-label="Imagens para enviar">{files.map((file, index) =>
            <ChatImagePreview key={`${index}-${file.name}-${file.lastModified}`} file={file} disabled={sending} onRemove={() => {
              setDraftContext({ ...context, files: files.filter((_, i) => i !== index) });
              setAttachmentError("");
            }} />)}</ul>}
          {attachmentError && <p className="chat-attachment-feedback" role="alert">{attachmentError}</p>}
          <input ref={fileInput} type="file" accept={acceptedImages} multiple hidden aria-label="Selecionar imagens"
            onChange={(event) => { addFiles(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
          {area && !coordinating && mode === "chat" && context.references.some((item) => item.kind === "file") && <label className="chat-area-context">
            <input type="checkbox" checked={includeAreaContents} onChange={(event) => setIncludeAreaContents(event.target.checked)} /> Incluir o conteúdo dos arquivos selecionados
          </label>}
          {area && !coordinating && mode === "chat" && <BrainContextPreview key={area.id} client={client} area={area} references={context.references} />}
          {pinned && !areaId && !coordinating && <ProjectBriefPicker key={pinned.id} client={client} projectId={pinned.id} selection={brief} onSelectionChange={setBrief} />}
          {!general && (!areaId || area) && <ChatReferenceChips value={context.references} onChange={(references) => setDraftContext({ ...context, references })} />}
          <div className="chat-composer-footer">
            {((demoAvailable || groupMode === "demo") || (liveAvailable || groupMode === "live") || cliAvailable || groupMode === "cli") && (
              <>
                {(cliAvailable || groupMode === "cli") && <button type="button" aria-pressed={groupMode === "cli"} className="secondary" disabled={sending || chat.active || files.length > 0}
                  onClick={() => { setGroupSelection({ key, mode: groupMode === "cli" ? null : "cli" }); setAttachmentError(""); setAssignments(emptyAssignments); setExternalConsent(false); }}>
                  {groupMode === "cli" ? "Para: CLIs conectados" : "Chat em grupo (CLI/ACP)"}
                </button>}
                {(demoAvailable || groupMode === "demo") && <button type="button" aria-pressed={groupMode === "demo"} className="secondary" disabled={sending || chat.active || files.length > 0}
                  onClick={() => { setGroupSelection({ key, mode: groupMode === "demo" ? null : "demo" }); setAttachmentError(""); setAssignments(emptyAssignments); setExternalConsent(false); }}>
                  {groupMode === "demo" ? "Para: Claude e Codex (simulados)" : "Chat em grupo (demonstração)"}
                </button>}
                {(liveAvailable || groupMode === "live") && <button type="button" aria-pressed={groupMode === "live"} className="secondary" disabled={sending || chat.active || files.length > 0}
                  onClick={() => { setGroupSelection({ key, mode: groupMode === "live" ? null : "live" }); setAttachmentError(""); setAssignments(emptyAssignments); setExternalConsent(false); }}>
                  {groupMode === "live" ? "Para: OpenAI e Anthropic (APIs)" : "Chat em grupo (APIs externas)"}
                </button>}
              </>
            )}
            {general ? (!groupMode && <button type="button" className="secondary" onClick={() => fileInput.current?.click()}>Anexar imagem</button>) : <>
              {(!areaId || area) && <ChatReferences separateChips key={key} client={client} project={pinned ?? null} area={area} value={context.references} onChange={(references) => setDraftContext({ ...context, references })} query={mention?.query ?? null}
                onMentionDismiss={(selected) => {
                  if (mention && selected) {
                    updateText(text.slice(0, mention.start) + text.slice(mention.end));
                    textarea.current?.focus();
                    requestAnimationFrame(() => textarea.current?.setSelectionRange(mention.start, mention.start));
                  }
                  setMention(null);
                }} {...(!areaId ? { onAttachImage: () => fileInput.current?.click() } : {})} />}
              {(pinned || facts.projects.length > 0 || areaId) ? <ComposerPopover className="composer-scope" label="Projeto e Área"
                open={toolbarPanel === "scope"} onOpen={(open) => setToolbarPanel(open ? "scope" : null)} disabled={sending}
                trigger={<><span className="composer-project-label">{pinned?.name ?? "Sem projeto"}</span>
                  {pinned && <><span aria-hidden="true">›</span><span className="composer-area-label">{area?.name ?? (areaId ? "Área indisponível" : "Projeto inteiro")}</span></>}
                  {conversationId ? <Lock size={13} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}</>}>
              <ChatProjectChip client={client} projects={facts.projects} project={pinned ?? null} disabled={sending}
                locked={Boolean(conversationId || projectId || chat.messages.length)} imagesHint={files.length > 0}
                newConversationHref={conversationId && pinned ? areaId ? newHref : `#/projects/${encodeURIComponent(pinned.id)}/chat` : null}
                onChange={(next) => {
                  setBrief(null);
                  if (areaId || draftProject) window.location.hash = next ? hrefForScope(next, null) : newBase;
                  setDraftContext({ ...context, projectId: next, references: context.references.filter((item) => !("projectId" in item)) });
                }} />
              {pinned && client.listProjectAreas && <ChatAreaPicker key={pinned.id} client={client} project={pinned} areas={scoped.areas} areaId={areaId}
                locked={Boolean(conversationId)} loading={scoped.loading} error={scoped.error} disabled={sending || !knownSpace}
                onRetry={scoped.reload} onChange={changeArea} onCreated={(next) => { scoped.acceptCreated(next); changeArea(next.id); }} />}
              </ComposerPopover> : <span className="composer-empty-scope">Sem projeto</span>}
            </>}
            {!general && <Select aria-label="Modo da mensagem" className="chat-message-mode" size="compact" variant="chip"
              value={coordinating ? "coordination" : mode} disabled={sending} onChange={(value) => {
                setExternalConsent(false);
                setCoordinationKey(value === "coordination" ? key : null);
                if (value !== "coordination") setMode(value === "chat" ? "chat" : "coordinator");
              }}
              renderTrigger={() => coordinating ? "Coordenar" : mode === "chat" ? "Perguntar" : "Propor"}
              options={[{ value: "coordinator", label: "Propor tarefas" }, { value: "chat", label: "Perguntar sobre o projeto" },
                ...(canCoordinate ? [{ value: "coordination", label: "Coordenar modelos" }] : [])]} />}
            {!groupMode && !coordinating && <ComposerPopover label="Mais opções" className="composer-options" open={toolbarPanel === "options"}
              onOpen={(open) => setToolbarPanel(open ? "options" : null)} trigger={<Ellipsis size={18} aria-hidden="true" />}>
            {allowsOverride && <>
              <small>Somente nesta mensagem</small>
              <Select aria-label="Modelo desta mensagem" className="chat-model-picker" size="compact"
                disabled={sending || savingSettings || loadingModels || !settingsReady} value={overrideValue}
                onChange={(value) => setOverride({ key: messageKey, value })}
                options={[{ value: "", label: "Usar padrão" }, { value: "auto", label: "Automático · padrão do Code" },
                  { value: "claude", label: "Padrão do Claude" }, ...modelOptions.map((item) => ({ ...item, value: "model:" + item.value }))]} />
              <small>Padrão do espaço Code</small>
            </>}
            <Select key={space} aria-label={general ? "Modelo do Chat" : "Modelo do Code"} className="chat-model-picker"
              size="compact" variant="chip" value={(general ? activeSettings?.activeModel : activeSettings?.model) ?? ""}
              disabled={sending || savingSettings || loadingModels || !settingsReady || (general && !modelOptions.length)}
              placeholder={loadingModels ? "Consultando modelos…" : "Modelo indisponível"}
              options={general || !settingsReady ? modelOptions : [{
                value: "", label: "Padrão do provedor", description: activeSettings?.model == null ? activeSettings?.activeModel ?? undefined : undefined
              }, ...modelOptions]}
              onChange={(model) => saveModel(model || null)} />
            {!general && !areaId && <a className="text-button" href="#/tasks/new"><ClipboardList size={14} aria-hidden="true" /> Tarefa detalhada</a>}
            </ComposerPopover>}
            {chat.active && conversationId
              ? <button type="button" className="secondary chat-send" onClick={() => void act(() => client.cancelConversation(conversationId))}><Square size={14} aria-hidden="true" /> Parar</button>
              : <button className="primary chat-send" aria-label={sending ? "Enviando" : "Enviar"} aria-keyshortcuts="Control+Enter" title="Enviar (Ctrl+Enter)" disabled={sending || chat.loading || savingSettings || areaBlocked || !knownSpace || sendBlocked}>
                <ArrowUp size={17} aria-hidden="true" />
              </button>}
          </div>
          {settingsError && !groupMode && <p role="alert" className="chat-composer-hint">{settingsError}</p>}
          {groupMode === "demo" && <p className="chat-composer-hint">Demonstração local: nenhum modelo recebe dados e nenhum arquivo ou comando é acessado.{!demoAvailable && " O piloto não está habilitado neste servidor."}</p>}
          {groupMode === "cli" && <p className="chat-composer-hint">Usa as contas já conectadas nos CLIs, sem chaves de API. Cada participante responde em sua própria mensagem e vê o histórico compartilhado.{!cliAvailable && " Nenhum CLI está disponível neste servidor."}</p>}
          {groupMode === "live" && <p className="chat-composer-hint">Sem histórico, arquivos ou ferramentas. Parar não desfaz um pedido já recebido pelo provedor.{!liveAvailable && " As APIs só estão disponíveis no painel local quando configuradas."}</p>}
          {general && !groupMode && !settingsError && settingsReady && chatBlocked && <p className="chat-composer-hint">Selecione um Haiku anunciado pelo Claude Code para conversar.</p>}
          {areaBlocked && <p role="status" className="chat-composer-hint">{scoped.loading ? "Carregando a Área…" : scoped.error || "A Área está indisponível. Nenhuma mensagem será enviada ao projeto inteiro."}</p>}
          {!areaBlocked && scoped.error && <p role="status" className="chat-composer-hint">{scoped.error}</p>}
          {scoped.taskError && areaId && <p role="status" className="chat-composer-hint">{scoped.taskError}</p>}
          {area && !coordinating && <p className="chat-composer-hint">{mode === "chat" ? "Consulta sem ferramentas. Se quiser incluir um arquivo, selecione-o pelo +." : "O coordenador prepara uma proposta; a execução com edição usa um provedor compatível e fica limitada à pasta da Área."}</p>}
          {area && <p className="chat-composer-hint">Área <code>{area.path}</code> · <a href={`#/projects/${encodeURIComponent(area.projectId)}/files?area=${encodeURIComponent(area.id)}`}>Arquivos e editor</a> · <a href={`#/git?project=${encodeURIComponent(area.projectId)}&area=${encodeURIComponent(area.id)}`}>Central Git</a></p>}
          {!general && !areaId && !coordinating && <p className="chat-composer-hint">
            <span>{composerHint({ mode, pinned: pinned ?? null, projects: facts.projects, extraContext: Boolean(files.length || context.references.length || brief) })}</span>
            {allowsOverride && settingsReady && <> <span>Nesta mensagem · {effectiveModel}</span></>}
          </p>}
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

function ChatMessage({ message, facts, busy, permissions, area, client, reloadArea, keptChatting, imageUrl, onCancel, onKeepChatting, onRedirect, onExecute, onAdjust, onDismiss, onPermission }: {
  message: ConversationMessage;
  facts: ChatFacts;
  busy: boolean;
  permissions: ReturnType<typeof usePendingPermissions>["waiting"];
  area?: ProjectArea | undefined;
  client: ControlRoomClient;
  reloadArea(): void;
  keptChatting: boolean;
  onCancel?: (() => void) | undefined;
  onKeepChatting(): void;
  onRedirect(): void;
  imageUrl?: ((id: string) => string) | undefined;
  onExecute(proposal: TaskProposal, options?: ProposalDelivery): void;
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
  const demoLabel = message.provider === "claude-demo" ? "Claude" : message.provider === "codex-demo" ? "Codex" : null;
  const apiLabel = message.provider === "claude-api" ? "Anthropic API (Claude)" : message.provider === "codex-api" ? "OpenAI API" : null;
  const cliId = cliReply.exec(message.provider ?? "")?.[1] as GroupCliProvider | undefined;
  const cliLabel = cliId ? `${cliNames[cliId]} (CLI${message.model ? ` · ${message.model}` : ""})` : null;
  const who = cliLabel ?? apiLabel ?? (demoLabel ? `${demoLabel} (simulado)` : message.mode === "coordinator" ? "Coordenador" : "Assistente");
  const sources = facts.tasks.filter((task) => message.briefSourceTaskIds?.includes(task.id));
  return (
    <article className={`chat-message from-agent mode-${message.mode}`} aria-label={`Resposta do ${who.toLocaleLowerCase()}`}>
      <span className="chat-author"><Bot size={14} aria-hidden="true" /> {who}</span>
      {message.content && (apiLabel || cliLabel ? <p className="task-request-text">{message.content}</p> : <AgentMarkdown>{message.content}</AgentMarkdown>)}
      {message.model && <p className="chat-note">{message.model}{message.usage?.total !== undefined && ` · ${message.usage.total.toLocaleString("pt-BR")} tokens`}</p>}
      {sources.length > 0 && message.status === "done" && <details>
        <summary>Tarefas ligadas à memória usada</summary>
        <ul>{sources.map((task) => <li key={task.id}><a href={`#/tasks/${encodeURIComponent(task.id)}`}>{task.title}</a></li>)}</ul>
      </details>}
      {message.status === "streaming" && <p className="chat-note" role="status">{message.mode === "coordinator" ? "Montando as propostas…" : message.mode === "chat" && !message.content ? "Lendo e pensando…" : "Escrevendo…"}</p>}
      {message.status === "failed" && <div className="task-failure" role="alert"><strong>A resposta não terminou</strong><p>{message.error ?? "O agente não respondeu."}</p></div>}
      {message.status === "cancelled" && <p className="chat-note">Resposta interrompida.</p>}
      {(apiLabel || demoLabel || cliLabel) && message.status === "streaming" && onCancel && <button type="button" className="text-button" onClick={onCancel}>Parar resposta de {cliId ? `${cliNames[cliId]}${message.model ? ` (${message.model})` : ""}` : apiLabel ?? demoLabel}</button>}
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
        <ProposalCard key={proposal.id} proposal={proposal} facts={facts} busy={busy} area={area} client={client} reloadArea={reloadArea}
          permissions={permissions.find((entry) => entry.task.id === proposal.taskId)}
          onExecute={(options) => onExecute(proposal, options)} onAdjust={() => onAdjust(proposal)} onDismiss={() => onDismiss(proposal)} onPermission={onPermission} />
      ))}
    </article>
  );
}

/** A proposed task: Executar or Ajustar before it exists, then a live card of the task it became. */
export function ProposalCard({ proposal, facts, busy, permissions, area, client, reloadArea, onExecute, onAdjust, onDismiss, onPermission }: {
  proposal: TaskProposal;
  facts: ChatFacts;
  busy: boolean;
  permissions?: ReturnType<typeof usePendingPermissions>["waiting"][number] | undefined;
  area?: ProjectArea | undefined;
  client?: ControlRoomClient;
  reloadArea?(): void;
  onExecute(options?: ProposalDelivery): void;
  onAdjust(): void;
  onDismiss(): void;
  onPermission(executionId: string, permissionId: string, optionId: string): void;
}) {
  const [imageIds, setImageIds] = useState<string[]>([]);
  const [recipient, setRecipient] = useState("");
  const [areaProvider, setAreaProvider] = useState("");
  const recipients = facts.providers.filter((provider) => provider.transport === "acp" && provider.roles.implementer && provider.preferences.enabled && provider.available);
  const project = facts.projects.find((item) => item.id === proposal.projectId);
  const areaProposal = proposal.areaId !== undefined;
  const autonomy = useAutonomy(areaProposal ? client : undefined, proposal.projectId, proposal.areaId);
  const policy = autonomy?.data?.effective;
  const policyLoading = areaProposal && Boolean(client?.getAutonomy) && !autonomy;
  const areaChoices = facts.providers.filter((provider) => !policyLoading && provider.areaExecution && (!policy || provider.supportsAutonomy)
    && provider.transport === "acp" && provider.roles.implementer && provider.preferences.enabled && provider.available && provider.authenticated !== false);
  const chosenAreaProvider = areaProvider || (areaChoices.some((item) => item.provider === proposal.agent) ? proposal.agent : "");
  const boundArea = area?.id === proposal.areaId && area?.projectId === proposal.projectId ? area : undefined;
  const folders = areaProposal ? [boundArea?.path ?? "Área indisponível"] : proposal.directoryIds.map((id) => project?.directories.find((directory) => directory.id === id)?.name ?? "pasta removida");
  const agent = proposal.agent === "auto" ? "Automático" : facts.providers.find((item) => item.provider === proposal.agent)?.label ?? (proposal.agent === "claude" ? "Claude Code" : proposal.agent);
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
        {areaProposal && <div><dt>Área</dt><dd>{boundArea?.name ?? "Área vinculada"}</dd></div>}
        <div><dt>{folders.length > 1 ? "Pastas" : "Pasta"}</dt><dd>{folders.join(", ")}</dd></div>
        <div><dt>Provedor</dt><dd>{facts.providers.find((entry) => entry.provider === recipient && imageIds.length)?.label ?? agent}</dd></div>
        {proposal.references?.filter((item) => item.kind === "profile").map((item, index) => <div key={index}><dt>Agente</dt><dd>{chatReferenceLabel(item)}</dd></div>)}
      </dl>
      {proposal.references?.length ? <ul className="chat-sent-references" aria-label="Referências que serão aplicadas na tarefa">
        {proposal.references.map((item, index) => <li className="chat-tag" key={index}>{chatReferenceLabel(item)}</li>)}
      </ul> : null}
      <details className="proposal-prompt"><summary>Instruções para o agente</summary><p className="task-request-text">{proposal.prompt}</p></details>
      {areaProposal && <>
        <p className="chat-composer-hint">A execução pode criar e editar arquivos apenas na Área. A consulta anterior não usou ferramentas.</p>
        <AutonomySummary policy={policy} error={autonomy?.error} />
        {proposal.status === "proposed" && <label>Provedor da execução<Select aria-label="Provedor da execução na Área" value={chosenAreaProvider}
          onChange={setAreaProvider} disabled={busy} options={[{ value: "", label: "Escolha um provedor" },
            ...areaChoices.map((item) => ({ value: item.provider, label: item.label }))]} /></label>}
        {proposal.status === "proposed" && (policyLoading ? <p role="status">Consultando permissões da Área…</p>
          : !areaChoices.length && <p role="alert">Nenhum provedor disponível garante as permissões desta Área.</p>)}
      </>}
      {proposal.status === "proposed" && Boolean(proposal.attachments?.length) && <fieldset className="chat-proposal-images" disabled={busy}>
        <legend>Enviar imagens à tarefa (opcional)</legend>
        <p>Por padrão, o agente recebe só as instruções. Marque as imagens que você quer enviar, inclusive se a tarefa for retomada depois.</p>
        {proposal.attachments?.map((item) => <label key={item.id}><input type="checkbox" checked={imageIds.includes(item.id)}
          onChange={(event) => setImageIds(event.target.checked ? [...imageIds, item.id] : imageIds.filter((id) => id !== item.id))} /> {item.name}</label>)}
        {imageIds.length > 0 && <label>Provedor que receberá as imagens <Select value={recipient} onChange={setRecipient}
          options={[{ value: "", label: "Escolha um provedor" }, ...recipients.map((item) => ({ value: item.provider, label: item.label }))]} /></label>}
        {imageIds.length > 0 && !recipients.length && <p>Nenhum provedor disponível para verificar. Abra Configurações → Provedores ou desmarque as imagens.</p>}
      </fieldset>}
      {proposal.status === "proposed" && (
        <div className="chat-card-actions">
          {folders.length > 1 && <small>Executar confirma as {folders.length} pastas: o agente pode alterar todas.</small>}
          <button type="button" className="text-button" disabled={busy} onClick={onDismiss}><X size={14} aria-hidden="true" /> Descartar</button>
          {!areaProposal && <button type="button" className="secondary" disabled={busy || imageIds.length > 0 || Boolean(proposal.references?.length)}
            title={proposal.references?.length ? "Para preservar o contexto, peça os ajustes no chat e revise a nova proposta." : undefined} onClick={onAdjust}>Ajustar</button>}
          <button type="button" className="primary" disabled={busy || !project || (areaProposal && (!boundArea || !chosenAreaProvider)) || (imageIds.length > 0 && !recipients.some((item) => item.provider === recipient))}
            onClick={() => areaProposal ? onExecute({ provider: chosenAreaProvider }) : imageIds.length ? onExecute({ imageIds, provider: recipient }) : onExecute()}>Executar</button>
        </div>
      )}
      {proposal.status === "executed" && (!areaProposal || !task) && (
        <div className="proposal-task">
          <span>{card ? card.fact : task ? taskStatusLabel[task.status] : "Tarefa criada"}</span>
          {proposal.taskId && !areaProposal && <a className="text-button" href={`#/tasks/${encodeURIComponent(proposal.taskId)}`}>Abrir tarefa <ArrowRight size={14} aria-hidden="true" /></a>}
        </div>
      )}
      {boundArea && client && reloadArea && task?.areaId === boundArea.id &&
        <ChatAreaTask client={client} area={boundArea} task={task} run={facts.runs.find((run) => run.taskId === task.id)} providers={facts.providers} reload={reloadArea} />}
      {permissions?.permissions.map((permission) => (
        <PermissionCard key={permission.id} permission={permission} busy={busy} onChoose={(optionId) => onPermission(permissions.run.id, permission.id, optionId)} />
      ))}
    </div>
  );
}
