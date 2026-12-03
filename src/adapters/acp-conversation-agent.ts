import type { AgentAdapter } from "../core/contracts.js";
import type { ConversationAgent, ConversationTurn } from "../core/conversations.js";
import { inTemporaryDirectory } from "./temporary-directory.js";

const turnTimeoutMs = 10 * 60_000;

/**
 * The main chat answered by an ACP agent (the Claude account the operator already connected).
 * Chat turns may only read the project folders (`tools: "read"`); coordinator turns get no tools
 * at all and run in an empty temporary folder. No permission is ever granted from here.
 */
export class AcpConversationAgent implements ConversationAgent {
  constructor(private readonly adapter: () => Pick<AgentAdapter, "run"> | undefined, private readonly model?: () => string | null | undefined) {}

  async respond(turn: ConversationTurn): Promise<{ text: string; error?: string }> {
    const adapter = this.adapter();
    if (!adapter) return { text: "", error: "O agente da conversa não está registrado neste host. Confira a tela Agentes." };
    const model = this.model?.() ?? undefined;
    const run = (cwd: string, additionalDirectories: string[], tools: "read" | "deny") => adapter.run({
      cwd, additionalDirectories, prompt: turn.prompt, tools, taskKind: "planning", signal: turn.signal, timeoutMs: turnTimeoutMs,
      ...(turn.images?.length ? { images: turn.images } : {}),
      ...(model ? { model } : {}),
      onUpdate: (update) => {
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
    return { text: result.response, ...(result.status === "error" && result.error ? { error: result.error } : {}) };
  }
}
