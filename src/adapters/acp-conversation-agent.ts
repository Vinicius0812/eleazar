import type { AgentAdapter } from "../core/contracts.js";
import type { ConversationAgent, ConversationSpace, ConversationTurn } from "../core/conversations.js";
import { isEconomicalConversationModel } from "../core/conversations.js";
import { inTemporaryDirectory } from "./temporary-directory.js";

const turnTimeoutMs = 10 * 60_000;

/**
 * The main chat answered by an ACP agent (the Claude account the operator already connected).
 * Chat turns may only read the project folders (`tools: "read"`); coordinator turns get no tools
 * at all and run in an empty temporary folder. No permission is ever granted from here.
 */
export class AcpConversationAgent implements ConversationAgent {
  constructor(private readonly adapter: () => Pick<AgentAdapter, "run" | "catalog"> | undefined, private readonly model?: () => string | null | undefined) {}

  async models(space: ConversationSpace) {
    const adapter = this.adapter();
    return inTemporaryDirectory(async (cwd) => (await adapter?.catalog?.(cwd, space === "chat" ? "deny" : undefined))?.models ?? []);
  }

  async respond(turn: ConversationTurn): ReturnType<ConversationAgent["respond"]> {
    const adapter = this.adapter();
    if (!adapter) return { text: "", error: "O provedor da conversa não está registrado neste host. Confira a tela Provedores." };
    if (turn.mode === "general" && !turn.model) return { text: "", error: "O Chat exige um modelo econômico explícito." };
    const model = turn.model ?? this.model?.() ?? undefined;
    let activeModel: string | undefined;
    const run = (cwd: string, additionalDirectories: string[], tools: "read" | "deny") => adapter.run({
      cwd, additionalDirectories, prompt: turn.prompt, tools, taskKind: "planning", signal: turn.signal, timeoutMs: turnTimeoutMs,
      ...(turn.systemPrompt ? { systemPrompt: turn.systemPrompt } : {}),
      ...(turn.mode === "general" ? { acceptModel: isEconomicalConversationModel } : {}),
      ...(turn.images?.length ? { images: turn.images } : {}),
      ...(model ? { model } : {}),
      onUpdate: (update) => {
        if (update.kind === "session_ready" && Array.isArray(update.payload.configOptions)) {
          for (const option of update.payload.configOptions) {
            if (option?.type === "select" && (option.category === "model" || option.id === "model") && typeof option.currentValue === "string") {
              activeModel = option.currentValue;
              break;
            }
          }
        }
        if (update.kind !== "agent_message_chunk") return;
        const content = update.payload.content as { type?: unknown; text?: unknown } | undefined;
        if (content?.type === "text" && typeof content.text === "string") turn.onText(content.text);
      },
      // Nothing is approved in the chat: a request for permission is a request to do more than read.
      onPermission: () => null
    });
    const result = turn.mode === "chat" && turn.workspace
      ? await run(turn.workspace.cwd, turn.workspace.additionalDirectories, "read")
      : await inTemporaryDirectory((cwd) => run(cwd, [], "deny"));
    return { text: result.response, provider: result.provider, ...(activeModel ? { model: activeModel } : {}),
      ...(result.usage ? { usage: result.usage } : {}), ...(result.status === "error" && result.error ? { error: result.error } : {}) };
  }
}
