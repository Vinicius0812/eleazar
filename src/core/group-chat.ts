export const groupProviders = [{ id: "claude", label: "Claude" }, { id: "codex", label: "Codex" }] as const;
// This describes the build, not the local account or the installed CLI version.
// A connected account must never be treated as proof of a text-only capability.
export const groupCliReadiness = {
  state: "blocked",
  providers: [
    { id: "claude", label: "Claude Code", reason: "O modo restrito ainda não passou na validação sem plugins." },
    { id: "codex", label: "Codex", reason: "O modo somente leitura ainda expõe recursos além do texto." },
    { id: "antigravity", label: "Antigravity", reason: "O CLI ainda não oferece uma sessão ACP verificada sem ferramentas." }
  ]
} as const;
export type GroupChatMode = "demo" | "live";
export type GroupProvider = typeof groupProviders[number]["id"];
export type GroupChatResponder = (input: { text: string; task: string; signal: AbortSignal; onText(text: string): void }) => Promise<void>;

export function parseGroupMessage(input: unknown): { mode: GroupChatMode; text: string; assignments: Array<{ provider: GroupProvider; task: string }> } {
  function bad(message: string): never { throw Object.assign(new Error(message), { statusCode: 400 }); }
  const plain = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (!plain(input) || Object.keys(input).some((key) => !["text", "assignments", "mode", "confirmExternal"].includes(key))) {
    bad("O chat em grupo aceita apenas texto e atribuições.");
  }
  const mode = input.mode === undefined ? "demo" : input.mode;
  if (mode === "cli") throw Object.assign(new Error("O grupo via CLI/ACP ainda não foi liberado. Nenhuma tarefa foi enviada."), { statusCode: 409 });
  if (mode !== "demo" && mode !== "live") bad("Modo de chat em grupo inválido.");
  if (mode === "live" ? input.confirmExternal !== true : Object.hasOwn(input, "confirmExternal")) {
    bad("Confirme o envio externo antes de usar as APIs.");
  }
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!text || text.length > 20_000) bad("Escreva uma mensagem de até 20.000 caracteres.");
  if (!Array.isArray(input.assignments) || input.assignments.length !== 2) bad("Distribua uma tarefa para cada participante.");
  const selected = new Set<GroupProvider>();
  const assignments = input.assignments.map((item: unknown): { provider: GroupProvider; task: string } => {
    if (!plain(item) || Object.keys(item).some((key) => key !== "provider" && key !== "task")) bad("Atribuição inválida.");
    const provider = item.provider;
    if ((provider !== "claude" && provider !== "codex") || selected.has(provider)) bad("Escolha Claude e Codex uma vez cada.");
    const task = typeof item.task === "string" ? item.task.trim() : "";
    if (!task || task.length > 2_000) bad("Cada tarefa deve ter de 1 a 2.000 caracteres.");
    selected.add(provider);
    return { provider, task };
  });
  return { mode, text, assignments };
}
