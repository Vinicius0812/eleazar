import { AcpClient, nodeAcpLaunch, type AcpSessionInfo } from "./acp-client.js";
import { acpEnvironment, codexAcpEntry, leanAcpEnvironment, resolveCodexRuntime, type CodexRuntime } from "./codex-runtime.js";

export type CodexAcpSessionInfo = AcpSessionInfo & { runtime: CodexRuntime };

export const codexRestrictedMode = "read-only";

/** Codex policy: workspace write with explicit approval and no network. */
export class CodexAcpClient extends AcpClient {
  constructor(deps: { entryPath: string; resolveRuntime: () => Promise<CodexRuntime> } = {
    entryPath: codexAcpEntry, resolveRuntime: resolveCodexRuntime
  }) {
    super("codex", {
      resolveRuntime: deps.resolveRuntime,
      launch: () => nodeAcpLaunch(deps.entryPath),
      requiredMode: "workspace-write",
      // The bridge sends this mode's sandbox with every turn. Commands and skills stay available, so it is not `tools`.
      restrictedMode: codexRestrictedMode,
      environment: (runtime) => acpEnvironment(runtime.path),
      leanEnvironment: (runtime) => leanAcpEnvironment(runtime.path)
    });
  }
}
