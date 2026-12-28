import type { GroupCliProvider, GroupCliProviderOption } from "./contracts.js";

/** One participant of a CLI group message, as chosen in the composer. */
export type CliPick = { provider: GroupCliProvider | ""; model: string; task: string };
export const emptyPick: CliPick = { provider: "", model: "", task: "" };
export const maxCliPicks = 3;
export const cliNames: Record<GroupCliProvider, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity" };

const cliReply = /^(claude|codex|antigravity)-(cli|acp)$/;
const cliMention = /(^|[^\w@])@(claude|codex|antigravity)(?![\w-])/gi;
const otherGroupReplies: ReadonlySet<string> = new Set(["claude-demo", "codex-demo", "claude-api", "codex-api"]);

/** The CLI that wrote a group reply, if a CLI did. */
export function cliReplyProvider(provider = ""): GroupCliProvider | undefined {
  return cliReply.exec(provider)?.[1] as GroupCliProvider | undefined;
}
export function isGroupReply(provider = ""): boolean {
  return otherGroupReplies.has(provider) || cliReplyProvider(provider) !== undefined;
}

function cliMentions(text: string): GroupCliProvider[] {
  const found = new Set<GroupCliProvider>();
  for (const match of text.matchAll(cliMention)) found.add(match[2]!.toLowerCase() as GroupCliProvider);
  return [...found];
}

/** The default task of a participant: the message without the mentions. */
export function cliTask(text: string, mentioned: boolean): string {
  const stripped = mentioned ? text.replace(cliMention, "$1").replace(/[ \t]{2,}/g, " ").trim() : text.trim();
  const task = stripped || text.trim();
  return task.length > 2_000 ? "Responda à mensagem atual." : task;
}

/** Who receives the message and what still prevents sending it. `enabled` has only providers that can be used now. */
export function cliSelection(picks: readonly CliPick[], enabled: readonly GroupCliProviderOption[], text: string) {
  const mentioned = cliMentions(text);
  const optionOf = (pick: CliPick) => enabled.find((provider) => provider.id === pick.provider);
  const modelOf = (pick: CliPick) => optionOf(pick)?.models?.find((model) => model.id === pick.model);
  const isValid = (pick: CliPick) => modelOf(pick) !== undefined;
  const label = (pick: CliPick) => `${optionOf(pick)?.label ?? pick.provider} · ${modelOf(pick)?.name ?? pick.model}`;
  const duplicate = new Set(picks.map((pick) => `${pick.provider}\u0000${pick.model}`)).size !== picks.length;
  // @menções filtram todos os participantes selecionados do provedor mencionado.
  const targets = mentioned.length ? picks.filter((pick) => pick.provider && mentioned.includes(pick.provider)) : picks;
  const unknownTarget = mentioned.some((id) => !enabled.some((provider) => provider.id === id));
  const unselectedMention = !unknownTarget && mentioned.some((id) => !targets.some((pick) => pick.provider === id));
  const ready = picks.length >= 1 && picks.length <= maxCliPicks && picks.every(isValid) && !duplicate &&
    !unknownTarget && !unselectedMention && targets.length >= 1;
  return { mentioned, targets, duplicate, unknownTarget, unselectedMention, ready, isValid, label };
}
