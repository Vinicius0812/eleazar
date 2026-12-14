export type ShortcutAction =
  | "help" | "palette" | "new-task"
  | "go-chat" | "go-inbox" | "go-tasks" | "go-executions" | "go-projects" | "go-providers" | "go-settings"
  | "tab-conversation" | "tab-files" | "tab-publish";

/** Documented in the help dialog, in the order shown there. */
export const shortcutList: ReadonlyArray<{ keys: string[]; label: string }> = [
  { keys: ["Ctrl", "K"], label: "Buscar tarefas, projetos e telas" },
  { keys: ["/"], label: "Buscar (o mesmo que Ctrl K)" },
  { keys: ["N"], label: "Nova conversa" },
  { keys: ["G", "C"], label: "Ir para o chat" },
  { keys: ["G", "I"], label: "Ir para Precisa de você" },
  { keys: ["G", "T"], label: "Ir para tarefas" },
  { keys: ["G", "P"], label: "Ir para projetos" },
  { keys: ["G", "E"], label: "Ir para o histórico" },
  { keys: ["G", "S"], label: "Ir para configurações" },
  { keys: ["G", "V"], label: "Ir para provedores" },
  { keys: ["1"], label: "Na tarefa: aba Conversa" },
  { keys: ["2"], label: "Na tarefa: aba Arquivos" },
  { keys: ["3"], label: "Na tarefa: aba Entregar" },
  { keys: ["Ctrl", "Enter"], label: "No editor: enviar ou criar" },
  { keys: ["?"], label: "Mostrar estes atalhos" },
];

const afterG: Readonly<Record<string, ShortcutAction>> = {
  c: "go-chat", i: "go-inbox", t: "go-tasks", e: "go-executions", p: "go-projects", v: "go-providers", s: "go-settings",
  // G O led to the overview, which became the chat.
  o: "go-chat",
};
const single: Readonly<Record<string, ShortcutAction>> = {
  "?": "help", "/": "palette", n: "new-task", "1": "tab-conversation", "2": "tab-files", "3": "tab-publish",
};

export interface ShortcutKey { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; target: EventTarget | null; }

/**
 * Single keys only act outside text fields and without Ctrl, Alt or Meta, so they never steal
 * what the operator types. `G` starts a two-key sequence; `pending` carries it to the next key.
 */
export function resolveShortcut(event: ShortcutKey, pending: boolean): { action: ShortcutAction | null; pending: boolean } {
  if (event.ctrlKey || event.metaKey || event.altKey || isEditable(event.target)) return { action: null, pending: false };
  const key = event.key.length === 1 ? event.key.toLocaleLowerCase() : event.key;
  if (pending) return { action: afterG[key] ?? null, pending: false };
  if (key === "g") return { action: null, pending: true };
  return { action: single[key] ?? null, pending: false };
}

function isEditable(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== "function") return false;
  const element = target as HTMLElement;
  if (element.isContentEditable) return true;
  return Boolean(element.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], [role='combobox']"));
}
