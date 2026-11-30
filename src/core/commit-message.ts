export const commitTypes = [
  { id: "feat", emoji: "✨", label: "Nova funcionalidade" },
  { id: "fix", emoji: "🐛", label: "Correção de bug" },
  { id: "docs", emoji: "📝", label: "Alterações na documentação" },
  { id: "style", emoji: "🎨", label: "Ajustes visuais ou formatação" },
  { id: "refactor", emoji: "♻️", label: "Refatoração sem alterar comportamento" },
  { id: "test", emoji: "🧪", label: "Criação ou ajuste de testes" },
  { id: "chore", emoji: "🔧", label: "Manutenção, build ou configuração" },
  { id: "perf", emoji: "🚀", label: "Melhoria de performance" },
  { id: "wip", emoji: "🚧", label: "Trabalho em progresso" },
  { id: "misc", emoji: "📌", label: "Commit geral" }
] as const;

export interface CommitDraft { type: string; scope: string; summary: string; details: string[]; }
export interface CommitSuggestion { draft: CommitDraft; provider: string; }

export function validateCommitDraft(value: unknown): CommitDraft {
  if (!value || typeof value !== "object") throw new Error("Sugestão inválida. Continue manualmente.");
  const item = value as Record<string, unknown>;
  const line = (text: unknown, max: number, optional = false): text is string => typeof text === "string" &&
    (optional || text.trim().length > 0) && text.length <= max && !/[\r\n\x00-\x1f\x7f]/.test(text);
  if (!commitTypes.some((type) => type.id === item.type) || !line(item.scope, 80, true) || /[()]/.test(item.scope) ||
    !line(item.summary, 160) || !Array.isArray(item.details) || item.details.length > 12 || !item.details.every((detail) => line(detail, 300))) {
    throw new Error("Sugestão inválida ou acima dos limites. Continue manualmente.");
  }
  return { type: item.type as string, scope: item.scope.trim(), summary: item.summary.trim(), details: (item.details as string[]).map((detail) => detail.trim()) };
}

export function formatCommitMessage(draft: CommitDraft, branch: string, date = new Date()): { title: string; body: string } {
  const valid = validateCommitDraft(draft);
  const type = commitTypes.find((item) => item.id === valid.type)!;
  const pad = (value: number) => String(value).padStart(2, "0");
  const timestamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return { title: `${type.emoji} ${type.id}${valid.scope ? `(${valid.scope})` : ""}: ${valid.summary}`,
    body: [...(valid.details.length ? [valid.details.map((detail) => `- ${detail}`).join("\n"), ""] : []), `[${timestamp}] Branch: ${branch}`].join("\n") };
}
