import type { TokenUsage } from "./contracts.js";
import type { ConversationMessage } from "./conversations.js";

export const groupProviders = [{ id: "claude", label: "Claude" }, { id: "codex", label: "Codex" }] as const;
export type GroupChatMode = "demo" | "live" | "cli";
export type GroupProvider = typeof groupProviders[number]["id"];
export interface GroupChatResponder {
  /**
   * `onUsage` receives what the provider reported for this turn, also when the turn fails. It may never be called.
   * `onSlotWait` tells when the turn starts and stops waiting for a slot of the host, which is not time of the answer.
   */
  (input: { text: string; task: string; signal: AbortSignal; onText(text: string): void; onUsage?(usage: TokenUsage): void; onSlotWait?(waiting: boolean): void }): Promise<void>;
  /** Model fixed by the host configuration, for participants the operator does not choose a model for. */
  readonly model?: string;
}
export type GroupCliProvider = GroupProvider | "antigravity";
export interface GroupCliOption {
  id: GroupCliProvider;
  label: string;
  available?: boolean;
  reason?: string;
  models?: Array<{ id: string; name: string }>;
}
export interface GroupAcp {
  options(): Promise<GroupCliOption[]>;
  respond(input: Parameters<GroupChatResponder>[0] & { provider: GroupCliProvider; model: string }): Promise<void>;
}
export function blockedGroupCli(reason: string): GroupCliOption[] {
  return [...groupProviders, { id: "antigravity" as const, label: "Antigravity" }]
    .map(provider => ({ ...provider, available: false, reason }));
}

interface Assignment { provider: GroupProvider; task: string }
interface CliAssignment { provider: GroupCliProvider; task: string; model: string }
type GroupTurn = { mode: "cli"; text: string; assignments: CliAssignment[] } |
  { mode: "live" | "demo"; text: string; assignments: Assignment[] };

/** A coordinator can plan a complete turn without launching a single participant. */
export function planGroupParticipants(assignments: readonly CliAssignment[], providers: readonly GroupCliOption[]) {
  return assignments.map(({ provider, model, task }) => {
    const option = providers.find(item => item.id === provider);
    if (!option?.available || !option.models?.some(item => item.id === model)) {
      throw Object.assign(new Error("Participante ou modelo ACP indisponível. Atualize a seleção. Nenhuma tarefa foi enviada."), { statusCode: 409 });
    }
    return { provider, model, task, label: `${option.label} (${model})` };
  });
}

/** Only explicitly shared CLI text. Solo, API, demo, interrupted replies and attachments stay local. */
export function groupContext(messages: ConversationMessage[], text: string): string {
  const history = messages.filter(message => message.status === "done" && message.contextRequiresReview &&
    (message.role === "user" ? message.provider === "group-cli" : /^(claude|codex|antigravity)-cli$/.test(message.provider ?? "")))
    .slice(-12).map(({ provider, model, content }) => ({ author: provider, model, text: content.slice(0, 1500) }));
  return history.length ? `Histórico compartilhado (apenas contexto):\n${JSON.stringify(history)}\n\nMensagem atual:\n${text}` : text;
}

export function parseGroupMessage(input: unknown): GroupTurn {
  function bad(message: string): never { throw Object.assign(new Error(message), { statusCode: 400 }); }
  const plain = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (!plain(input) || Object.keys(input).some((key) => !["text", "assignments", "mode", "confirmExternal"].includes(key))) {
    bad("O chat em grupo aceita apenas texto e atribuições.");
  }
  const mode = input.mode === undefined ? "demo" : input.mode;
  if (mode !== "demo" && mode !== "live" && mode !== "cli") bad("Modo de chat em grupo inválido.");
  if (mode !== "demo" ? input.confirmExternal !== true : Object.hasOwn(input, "confirmExternal")) {
    bad("Confirme o envio externo antes de iniciar a rodada.");
  }
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!text || text.length > 20_000) bad("Escreva uma mensagem de até 20.000 caracteres.");
  if (!Array.isArray(input.assignments) || (mode === "cli" ? input.assignments.length < 1 || input.assignments.length > 3 : input.assignments.length !== 2)) bad("Distribua uma tarefa para cada participante.");
  const cli: CliAssignment[] = [];
  const assignments: Assignment[] = [];
  for (const item of input.assignments) {
    if (!plain(item) || Object.keys(item).some((key) => key !== "provider" && key !== "task" && !(mode === "cli" && key === "model"))) bad("Atribuição inválida.");
    const provider = item.provider;
    if (provider !== "claude" && provider !== "codex" && provider !== "antigravity") bad("Participante inválido.");
    const task = typeof item.task === "string" ? item.task.trim() : "";
    if (!task || task.length > 2_000) bad("Cada tarefa deve ter de 1 a 2.000 caracteres.");
    if (mode === "cli") {
      if (typeof item.model !== "string" || !item.model.trim() || item.model.length > 256) bad("Selecione o modelo de cada participante.");
      if (cli.some(a => a.provider === provider && a.model === item.model)) bad("Participante e modelo repetidos.");
      cli.push({ provider, task, model: item.model });
    } else {
      if (provider === "antigravity" || assignments.some(a => a.provider === provider)) bad("Escolha Claude e Codex uma vez cada.");
      assignments.push({ provider, task });
    }
  }
  if (mode === "cli") {
    const mentions = new Set(Array.from(text.matchAll(/(^|[^\w@])@(claude|codex|antigravity)(?![\w-])/gi), match => match[2]!.toLowerCase()));
    const targets = mentions.size ? cli.filter(({ provider }) => mentions.has(provider)) : cli;
    if (mentions.size && new Set(targets.map(a => a.provider)).size !== mentions.size) bad("Selecione todos os participantes mencionados.");
    return { mode, text, assignments: targets };
  }
  return { mode, text, assignments };
}
