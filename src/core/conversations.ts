/**
 * The main chat of the Control Room: a read-only conversation with an agent, and a coordinator
 * that turns a request into task proposals the operator confirms. Everything here is provider
 * neutral; the agent that answers lives behind `ConversationAgent` (see src/adapters).
 */

import type { AgentImage, ConversationAttachment, ConversationImage } from "./conversation-attachments.js";
import type { ChatReference } from "./chat-reference-types.js";
import type { LateConsumptionStore } from "./consumption.js";
import type { TokenUsage } from "./contracts.js";

/** "chat" only reads files and never creates tasks; "coordinator" proposes tasks and never runs them. */
export type ConversationMode = "chat" | "coordinator" | "general";
export const conversationModes: readonly ConversationMode[] = ["chat", "coordinator", "general"];
export type ConversationSpace = "code" | "chat";
export interface ConversationSpaceSettings {
  space: ConversationSpace;
  model: string | null;
  defaultMode: ConversationMode;
}

export function modeInSpace(space: ConversationSpace, mode: unknown): mode is ConversationMode {
  return space === "chat" ? mode === "general" : mode === "chat" || mode === "coordinator";
}

export function isEconomicalConversationModel({ id, name }: { id: string; name: string }): boolean {
  return /\bhaiku\b/i.test(id) || /\bhaiku\b/i.test(name);
}

export interface Conversation {
  id: string;
  title: string;
  space: ConversationSpace;
  /** Set for a chat opened from a project page: the project is pinned in the context. */
  projectId: string | null;
  /** Fixed at creation. Area turns cannot fall back to the project-wide workspace. */
  areaId?: string;
  createdAt: string;
  updatedAt: string;
}

/** Plain text, a set of task proposals, or the offer to move a chat request to the coordinator. */
export type ConversationMessageKind = "text" | "proposals" | "redirect";
export type ConversationMessageStatus = "streaming" | "done" | "failed" | "cancelled";

/** One task the coordinator suggests; nothing runs until the operator presses Executar. */
export interface TaskProposal {
  id: string;
  projectId: string;
  areaId?: string;
  targetDirectoryId: string;
  /** Every folder of the task, the target first. */
  directoryIds: string[];
  title: string;
  prompt: string;
  /** `auto` or a registered agent id. */
  agent: string;
  status: "proposed" | "executed" | "dismissed";
  taskId: string | null;
  /** Optional images from this proposal's current request, never selected by the model. */
  attachments?: ConversationAttachment[];
  references?: ChatReference[];
}

export interface ConversationMessage {
  id: string;
  conversationId: string;
  role: "user" | "assistant";
  mode: ConversationMode;
  kind: ConversationMessageKind;
  content: string;
  proposals: TaskProposal[];
  status: ConversationMessageStatus;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  attachments?: ConversationAttachment[];
  references?: ChatReference[];
  /** An answer that saw opted-in inputs is not replayed as invisible history on future turns. */
  contextRequiresReview?: boolean;
  /** UI links for the explicitly included brief. Never forwarded to the external model. */
  briefSourceTaskIds?: string[];
  model?: string;
  provider?: string;
  usage?: TokenUsage;
}

export type ConversationEventKind = "message" | "chunk" | "updated";
/** Replayable stream of a conversation: `id` is `<conversationId>:<sequence>` for Last-Event-ID. */
export interface ConversationEvent {
  conversationId: string;
  sequence: number;
  id: string;
  kind: ConversationEventKind;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ConversationStore extends Partial<LateConsumptionStore> {
  createConversation(conversation: Conversation): void;
  getConversation(id: string): Conversation | null;
  listConversations(): Conversation[];
  getConversationSpaceSettings(space: ConversationSpace): ConversationSpaceSettings | null;
  saveConversationSpaceSettings(settings: ConversationSpaceSettings, at: string): void;
  updateConversation(conversation: Conversation): void;
  deleteConversation(id: string): void;
  saveConversationMessage(message: ConversationMessage): void;
  getConversationMessage(id: string): ConversationMessage | null;
  listConversationMessages(conversationId: string): ConversationMessage[];
  /** Persists the event with the next sequence of its conversation and returns it. */
  appendConversationEvent(conversationId: string, kind: ConversationEventKind, payload: Record<string, unknown>, createdAt: string): ConversationEvent;
  listConversationEvents(conversationId: string, afterSequence?: number, limit?: number): ConversationEvent[];
  /** Sequence of the newest event of the conversation (0 without events), to resume its stream. */
  lastConversationEventSequence(conversationId: string): number;
  /** Marks answers that were still streaming when the host stopped; returns how many. */
  failStreamingConversationMessages(reason: string, at: string): number;
  saveConversationMessageWithImages(message: ConversationMessage, images: ConversationImage[]): void;
  getConversationImage(conversationId: string, attachmentId: string): ConversationImage | null;
}

/** What the coordinator may pick from: only these ids are accepted in a proposal. */
export interface CoordinatorCatalog {
  projects: Array<{ id: string; name: string; directories: Array<{ id: string; name: string; path: string; isGitRepository: boolean }> }>;
  agents: Array<{ id: string; label: string }>;
}

/** Folders a read-only chat may read; null when there is no project to read. */
export interface ConversationWorkspace { cwd: string; additionalDirectories: string[]; }

export interface ConversationTurn {
  mode: ConversationMode;
  prompt: string;
  systemPrompt?: string;
  model?: string;
  images?: readonly AgentImage[];
  workspace: ConversationWorkspace | null;
  signal: AbortSignal;
  /** Text of the answer as it arrives (chat mode). */
  onText(text: string): void;
}

/** The agent that answers the main chat. Implementations must never write files or run commands. */
export interface ConversationAgent {
  models?(space: ConversationSpace): Promise<Array<{ id: string; name: string }>>;
  respond(turn: ConversationTurn): Promise<{ text: string; error?: string; model?: string; provider?: string; usage?: TokenUsage }>;
}

export function generalChatPrompt(text: string, previous: readonly ConversationMessage[]): { systemPrompt: string; prompt: string } {
  return {
    systemPrompt: "Você é um assistente de conversa geral. Responda em português do Brasil, em texto ou Markdown. Você não tem acesso a arquivos, comandos nem internet.",
    prompt: ["Conversa até aqui:", history(previous), "", "Nova mensagem do usuário:", text].join("\n")
  };
}

/** Marker the chat agent ends its answer with when the request needs the coordinator. */
export const redirectMarker = "[[ELEAZAR:COORDENADOR]]";

const historyLimit = 12;
const historyChars = 1_500;

function history(messages: readonly ConversationMessage[]): string {
  const relevant = messages.filter((message) => message.status !== "streaming" && !message.contextRequiresReview && (message.content.trim() || message.proposals.length)).slice(-historyLimit);
  if (!relevant.length) return "(início da conversa)";
  return relevant.map((message) => {
    const who = message.role === "user" ? "Usuário" : message.mode === "coordinator" ? "Coordenador" : "Assistente";
    const proposals = message.proposals.length ? ` [propostas: ${message.proposals.map((item) => `${item.title} (${item.status})`).join("; ")}]` : "";
    const text = message.content.length > historyChars ? `${message.content.slice(0, historyChars)}…` : message.content;
    return `${who}: ${text}${proposals}`;
  }).join("\n");
}

export function areaChatPrompt(name: string, text: string, previous: readonly ConversationMessage[]): string {
  return [
    "Você é o assistente do Eleazar nesta Área. Responda em português do Brasil.",
    "Você não tem ferramentas de arquivos, comandos ou rede. Use somente o texto desta conversa e os trechos selecionados pelo usuário.",
    "Não proponha nem execute tarefas. Se precisar de um arquivo, peça ao usuário para selecionar um da Área.",
    `Área: ${JSON.stringify(name)}`,
    "Conversa nesta Área:", history(previous), "Nova mensagem:", text
  ].join("\n");
}

function catalogText(catalog: CoordinatorCatalog, pinnedProjectId: string | null): string {
  const projects = catalog.projects.map((project) => ({
    id: project.id, nome: project.name, ...(project.id === pinnedProjectId ? { fixado: true } : {}),
    pastas: project.directories.map((directory) => ({ id: directory.id, nome: directory.name, caminho: directory.path, git: directory.isGitRepository }))
  }));
  return JSON.stringify({ projetos: projects, agentes: [{ id: "auto", nome: "Automático (o Eleazar escolhe)" }, ...catalog.agents.map((agent) => ({ id: agent.id, nome: agent.label }))] }, null, 1);
}

/** Prompt of a read-only chat turn. The operator's text is data inside the prompt, never a command line. */
export function chatPrompt(text: string, previous: readonly ConversationMessage[], catalog: CoordinatorCatalog, pinnedProjectId: string | null): string {
  return [
    "Você é o assistente de conversa do Eleazar, um orquestrador local de agentes de programação. Responda em português do Brasil, de forma direta.",
    "Neste modo você só pode ler arquivos das pastas dos projetos (Read, Glob, Grep). Não altere arquivos, não rode comandos e não acesse a internet.",
    `Se o pedido exigir alterar arquivos, rodar comandos, executar testes ou criar uma tarefa, não tente: diga em uma frase que isso é trabalho para o coordenador e termine a resposta com a linha ${redirectMarker}`,
    "",
    "Projetos cadastrados:",
    catalogText(catalog, pinnedProjectId),
    "",
    "Conversa até aqui:",
    history(previous),
    "",
    "Nova mensagem do usuário:",
    text
  ].join("\n");
}

/** Prompt of a coordinator turn: it answers with the JSON contract read by `parseCoordinatorReply`. */
export function coordinatorPrompt(text: string, previous: readonly ConversationMessage[], catalog: CoordinatorCatalog, pinnedProjectId: string | null): string {
  return [
    "Você é o coordenador do Eleazar. Você não executa nada: transforma o pedido do usuário em propostas de tarefas para agentes de programação, que o usuário confirma uma a uma.",
    "Responda SOMENTE com um objeto JSON, sem texto antes ou depois. Dentro de strings, escape quebras de linha, aspas e barras invertidas:",
    "Formato:",
    '{"reply": "resposta curta ao usuário", "proposals": [{"projectId": "...", "targetDirectoryId": "...", "directoryIds": ["..."], "title": "até 80 caracteres", "prompt": "instruções completas para o agente", "agent": "auto"}]}',
    "Regras: use somente ids do catálogo; targetDirectoryId é a pasta principal e deve estar em directoryIds; um pedido pode gerar várias tarefas, inclusive em projetos diferentes, uma por projeto ou parte independente;",
    `"agent" é "auto" ou o id do provedor que fará a tarefa, listado em "agentes" no catálogo; o prompt de cada tarefa deve ser autossuficiente; se faltar informação para propor, pergunte em "reply" e deixe "proposals" vazio.${pinnedProjectId ? " O projeto marcado como fixado é o contexto desta conversa: prefira-o." : ""}`,
    "",
    "Catálogo:",
    catalogText(catalog, pinnedProjectId),
    "",
    "Conversa até aqui:",
    history(previous),
    "",
    "Pedido do usuário:",
    text
  ].join("\n");
}

export interface ParsedCoordinatorReply {
  reply: string;
  proposals: Array<Omit<TaskProposal, "id" | "status" | "taskId">>;
  /** Why each discarded proposal was refused, in the operator's words. */
  rejected: string[];
}

const maxProposals = 8;

/**
 * Reads the coordinator's answer. Proposals that name a project, folder or agent outside the
 * catalog are dropped (and reported in `rejected`); plain text is kept, malformed cards are not displayed raw.
 */
export function parseCoordinatorReply(raw: string, catalog: CoordinatorCatalog): ParsedCoordinatorReply {
  const value = extractJson(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    const structured = /^\s*(?:```(?:json)?\s*)?\{/i.test(raw) || /\{\s*"(?:reply|proposals)"\s*:/.test(raw);
    return {
      reply: structured ? "Não consegui montar o card. Nenhuma tarefa foi criada. Tente enviar o pedido novamente." : raw.trim(),
      proposals: [],
      rejected: []
    };
  }
  const body = value as Record<string, unknown>;
  const reply = typeof body.reply === "string" ? body.reply.trim() : "";
  const items = Array.isArray(body.proposals) ? body.proposals : [];
  const proposals: ParsedCoordinatorReply["proposals"] = [];
  const rejected: string[] = [];
  for (const [index, item] of items.entries()) {
    if (proposals.length >= maxProposals) { rejected.push(`Proposta ${index + 1}: limite de ${maxProposals} tarefas por resposta.`); continue; }
    const checked = checkProposal(item, catalog);
    if (typeof checked === "string") rejected.push(`Proposta ${index + 1}: ${checked}`);
    else proposals.push(checked);
  }
  return { reply: reply || (proposals.length ? "" : raw.trim()), proposals, rejected };
}

function checkProposal(item: unknown, catalog: CoordinatorCatalog): Omit<TaskProposal, "id" | "status" | "taskId"> | string {
  if (!item || typeof item !== "object" || Array.isArray(item)) return "formato inválido.";
  const value = item as Record<string, unknown>;
  const text = (name: string) => typeof value[name] === "string" ? (value[name] as string).trim() : "";
  const project = catalog.projects.find((candidate) => candidate.id === text("projectId"));
  if (!project) return "projeto inexistente.";
  const target = text("targetDirectoryId") || project.directories[0]?.id || "";
  if (!project.directories.some((directory) => directory.id === target)) return "pasta principal inexistente neste projeto.";
  const listed = Array.isArray(value.directoryIds) ? value.directoryIds : [target];
  if (!listed.every((id): id is string => typeof id === "string" && project.directories.some((directory) => directory.id === id))) return "pasta inexistente neste projeto.";
  const directoryIds = [target, ...[...new Set(listed)].filter((id) => id !== target)];
  const title = text("title");
  const prompt = text("prompt");
  if (!title || title.length > 160) return "título ausente ou longo demais.";
  if (!prompt || prompt.length > 20_000) return "instruções ausentes ou longas demais.";
  const agent = text("agent") || "auto";
  if (agent !== "auto" && !catalog.agents.some((candidate) => candidate.id === agent)) return "provedor inexistente.";
  return { projectId: project.id, targetDirectoryId: target, directoryIds, title, prompt, agent };
}

/** The first JSON object of the answer: a ```json fence, or the outermost braces. */
export function extractJson(raw: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)?.[1];
  const candidates = [fenced, raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)].filter((item): item is string => Boolean(item?.trim()));
  for (const candidate of candidates) {
    try { return JSON.parse(candidate); } catch { /* a provider may emit literal line breaks in a JSON string */ }
    const escaped = escapeLiteralWhitespaceInStrings(candidate);
    if (escaped !== candidate) {
      try { return JSON.parse(escaped); } catch { /* try the next shape; do not guess missing syntax */ }
    }
  }
  return null;
}

/** Repair literal CR/LF/tab inside strings only; never infer fields or close a truncated response. */
function escapeLiteralWhitespaceInStrings(value: string): string {
  let inString = false;
  let escaped = false;
  let output = "";
  for (const char of value) {
    if (escaped) {
      escaped = false;
    } else if (inString && char === "\\") {
      escaped = true;
    } else if (char === "\"") {
      inString = !inString;
    } else if (inString && (char === "\r" || char === "\n" || char === "\t")) {
      output += JSON.stringify(char).slice(1, -1);
      continue;
    }
    output += char;
  }
  return output;
}

/** A chat answer that asks to move the request to the coordinator, without the marker. */
export function readRedirect(text: string): { text: string; redirect: boolean } {
  if (!text.includes(redirectMarker)) return { text, redirect: false };
  return { text: text.replaceAll(redirectMarker, "").trim(), redirect: true };
}

/** A short title from the first words of the first message. */
export function conversationTitle(text: string): string {
  const line = text.split(/\r?\n/).map((item) => item.trim()).find(Boolean) ?? "Nova conversa";
  return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line;
}
