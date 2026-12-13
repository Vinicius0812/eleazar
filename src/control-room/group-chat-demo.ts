import { setTimeout as delay } from "node:timers/promises";
import type { GroupChatResponder, GroupProvider } from "../core/group-chat.js";

function simulated(label: string, duration: number): GroupChatResponder {
  return async ({ task, signal, onText }) => {
    await delay(duration, undefined, { signal });
    onText(`Demonstração de ${label}. Nenhum modelo foi consultado.\n\n`);
    await delay(duration, undefined, { signal });
    onText(`Tarefa recebida: ${task}`);
  };
}

/** Hard-coded responses; this module never accesses files, providers, or credentials. */
export const groupChatDemo: Record<GroupProvider, GroupChatResponder> = {
  claude: simulated("Claude", 500),
  codex: simulated("Codex", 1_100)
};
