import { AcpClient, nodeAcpLaunch, type AcpSessionInfo } from "./acp-client.js";
import { claudeAcpEntry, claudeAcpEnvironment, resolveClaudeRuntime, type ClaudeRuntime } from "./claude-runtime.js";
import { claudeAreaReadDecision, claudeAutonomyDecision, claudeEditDecision, claudeProposedChange } from "./claude-edit-policy.js";

export type ClaudeAcpSessionInfo = AcpSessionInfo & { runtime: ClaudeRuntime };

/** SDK settings passed to the official CLI by the Claude ACP bridge, before session/new. */
export function groupTextSettings() {
  // Built-ins can survive safe-mode. The capability check refuses any additional loaded plugin.
  const builtins = ["agents-md", "telemetry", "privacy", "plugin-authoring", "flag-gate", "flag", "verbs"];
  return {
    enabledPlugins: Object.fromEntries(builtins.flatMap(id => [[id + "@builtin", false], ["cc-plugin-" + id + "@builtin", false]])),
    disableAllHooks: true, disableClaudeAiConnectors: true, autoMemoryEnabled: false,
    disableBundledSkills: true, disableSkillShellExecution: true
  };
}

export function groupTextOptions() {
  return {
    extraArgs: { "safe-mode": null, "disable-slash-commands": null, "no-chrome": null },
    strictMcpConfig: true, allowedTools: [], plugins: [], persistSession: false,
    promptSuggestions: false, maxTurns: 1,
    disallowedTools: ["Bash", "Read", "Write", "Edit", "NotebookEdit", "Glob", "Grep", "WebFetch", "WebSearch", "Agent", "Task", "Skill", "mcp__*"]
  };
}

/** The bridge reports the end of a tool without `name`; the tool is only in `_meta.claudeCode.toolName`. */
function claudeToolName({ _meta }: { _meta?: Record<string, unknown> | null }): string | undefined {
  const claude = _meta?.claudeCode;
  return claude && typeof claude === "object" && "toolName" in claude && typeof claude.toolName === "string" ? claude.toolName : undefined;
}

/** Claude's manual permission mode with no inherited user/project tool grants. */
export class ClaudeAcpClient extends AcpClient {
  constructor(deps: { entryPath: string | (() => string); resolveRuntime: () => Promise<ClaudeRuntime>; groupText?: boolean } = {
    entryPath: claudeAcpEntry, resolveRuntime: resolveClaudeRuntime
  }) {
    super("claude", {
      resolveRuntime: deps.resolveRuntime,
      launch: () => nodeAcpLaunch(deps.entryPath),
      requiredMode: "default",
      strictFileScope: true,
      supportsToolDenial: true,
      reportedToolName: claudeToolName,
      editDecision: claudeEditDecision,
      areaReadDecision: claudeAreaReadDecision,
      autonomyDecision: claudeAutonomyDecision,
      proposedChange: claudeProposedChange,
      environment: (runtime) => claudeAcpEnvironment(runtime.path),
      sessionMeta: (request) => {
        const scoped = Boolean(request.assertAreaScope || request.autonomy);
        // A policy that denies every write leaves nothing for the write tools to do, so the session does not get them.
        const readOnly = request.autonomy?.rules.create === "deny" && request.autonomy.rules.edit === "deny";
        const scopedTools = readOnly ? ["Read"] : ["Read", "Edit", "Write"];
        if (deps.groupText && (scoped || request.tools !== "deny" || request.sessionId || request.additionalDirectories?.length || request.images?.length)) {
          throw new Error("O grupo ACP aceita somente texto em uma sessão nova.");
        }
        return { claudeCode: { options: {
        allowDangerouslySkipPermissions: false,
        settingSources: [],
        ...(request.autonomy ? { strictMcpConfig: true, allowedTools: [], plugins: [], persistSession: false } : {}),
        settings: { disableClaudeAiConnectors: true, ...(scoped ? { autoMemoryEnabled: false } : {}),
          ...(deps.groupText ? groupTextSettings() : {}), permissions: {
          defaultMode: "default", disableBypassPermissionsMode: "disable", disableAutoMode: "disable",
          blockReadsOutsideWorkingDirectories: true,
          blockWritesOutsideWorkingDirectories: true,
          ask: scoped ? scopedTools : ["Edit", "Write"]
        } },
        tools: scoped ? scopedTools : request.tools === "deny" ? [] : request.tools === "read" ? ["Read", "Glob", "Grep"] : ["Read", "Glob", "Grep", "Edit", "Write"],
        mcpServers: {},
        disallowedTools: scoped ? [...(readOnly ? ["Edit", "Write"] : []), "Glob", "Grep", "NotebookEdit", "Bash", "WebFetch", "WebSearch", "Agent", "Task", "Skill", "mcp__*"] : request.tools === "read" ? ["Edit", "Write", "NotebookEdit", "Bash", "WebFetch", "WebSearch", "mcp__*"] : ["Bash", "WebFetch", "WebSearch", "mcp__*"],
        ...(deps.groupText ? groupTextOptions() : {})
        } } };
      }
    });
  }
}
