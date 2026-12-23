import { AcpClient, nodeAcpLaunch, type AcpSessionInfo } from "./acp-client.js";
import { claudeAcpEntry, claudeAcpEnvironment, resolveClaudeRuntime, type ClaudeRuntime } from "./claude-runtime.js";
import { claudeAreaReadDecision, claudeAutonomyDecision, claudeEditDecision } from "./claude-edit-policy.js";

export type ClaudeAcpSessionInfo = AcpSessionInfo & { runtime: ClaudeRuntime };

/** Claude's manual permission mode with no inherited user/project tool grants. */
export class ClaudeAcpClient extends AcpClient {
  constructor(deps: { entryPath: string | (() => string); resolveRuntime: () => Promise<ClaudeRuntime> } = {
    entryPath: claudeAcpEntry, resolveRuntime: resolveClaudeRuntime
  }) {
    super("claude", {
      resolveRuntime: deps.resolveRuntime,
      launch: () => nodeAcpLaunch(deps.entryPath),
      requiredMode: "default",
      strictFileScope: true,
      supportsToolDenial: true,
      editDecision: claudeEditDecision,
      areaReadDecision: claudeAreaReadDecision,
      autonomyDecision: claudeAutonomyDecision,
      environment: (runtime) => claudeAcpEnvironment(runtime.path),
      sessionMeta: (request) => {
        const scoped = Boolean(request.assertAreaScope || request.autonomy);
        return { claudeCode: { options: {
        allowDangerouslySkipPermissions: false,
        settingSources: [],
        ...(request.autonomy ? { strictMcpConfig: true, allowedTools: [], plugins: [], persistSession: false } : {}),
        settings: { disableClaudeAiConnectors: true, ...(scoped ? { autoMemoryEnabled: false } : {}), permissions: {
          defaultMode: "default", disableBypassPermissionsMode: "disable", disableAutoMode: "disable",
          blockReadsOutsideWorkingDirectories: true,
          blockWritesOutsideWorkingDirectories: true,
          ask: scoped ? ["Read", "Edit", "Write"] : ["Edit", "Write"]
        } },
        tools: scoped ? ["Read", "Edit", "Write"] : request.tools === "deny" ? [] : request.tools === "read" ? ["Read", "Glob", "Grep"] : ["Read", "Glob", "Grep", "Edit", "Write"],
        mcpServers: {},
        disallowedTools: scoped ? ["Glob", "Grep", "NotebookEdit", "Bash", "WebFetch", "WebSearch", "Agent", "Task", "Skill", "mcp__*"] : request.tools === "read" ? ["Edit", "Write", "NotebookEdit", "Bash", "WebFetch", "WebSearch", "mcp__*"] : ["Bash", "WebFetch", "WebSearch", "mcp__*"]
        } } };
      }
    });
  }
}
