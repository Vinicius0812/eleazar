import type { ProviderName } from "../core/contracts.js";
import type { ProviderRegistration } from "../core/provider-registry.js";
import { AcpAgentAdapter } from "./acp-agent-adapter.js";
import type { AcpSessionInfo } from "./acp-client.js";
import { AntigravityAcpClient, antigravityAcpLaunch, antigravityRestrictedMode } from "./antigravity-acp.js";
import { antigravityCandidates, antigravityDirectories, resolveAntigravityRuntime } from "./antigravity-runtime.js";
import { AntigravityAdapter } from "./antigravity.js";
import { ClaudeAcpClient } from "./claude-acp.js";
import { claudeAcpEntry, resolveClaudeRuntime } from "./claude-runtime.js";
import { ClaudeAdapter } from "./claude.js";
import { CodexAcpClient, codexRestrictedMode } from "./codex-acp.js";
import { codexAcpEntry, codexDesktopDirectories, resolveCodexRuntime } from "./codex-runtime.js";
import { CodexAdapter } from "./codex.js";
import { groupUnavailable } from "./group-acp.js";
import { findInstallations } from "./installations.js";

export const builtInProviderIds: readonly ProviderName[] = ["codex", "claude", "antigravity"];

/** Codex, Claude Code and Antigravity with their reviewed policies. Each uses the account already signed in to its CLI. */
export function builtInProviders(executablePath: (id: ProviderName) => string | null = () => null): ProviderRegistration[] {
  return [codex(() => executablePath("codex")), claude(() => executablePath("claude")), antigravity(() => executablePath("antigravity"))];
}

function codex(executablePath: () => string | null): ProviderRegistration {
  const resolveRuntime = () => resolveCodexRuntime(executablePath());
  const client = new CodexAcpClient({ entryPath: codexAcpEntry, resolveRuntime });
  return {
    descriptor: {
      id: "codex", label: "Codex", transport: "acp", roles: { implementer: true, reviewer: true }, automaticByDefault: true,
      restrictedExecution: { kind: "agent_mode", mode: codexRestrictedMode }, leanExecution: true, groupChat: { unavailable: groupUnavailable.codex },
      affinity: { implementation: 90, review: 86, planning: 78, research: 65, testing: 92, documentation: 78, unknown: 75 },
      loginCommand: "codex login", loginHint: "Entre com a sua conta ChatGPT no Codex.",
      executableNames: ["codex.exe", "codex"]
    },
    installations: (active) => findInstallations({ name: "codex", directories: codexDesktopDirectories(), active }),
    adapter: new AcpAgentAdapter(new CodexAdapter("default", resolveRuntime, client), {
      client, confirmsLogin: () => false, catalogPolicy: { selectableModes: ["read-only", "workspace-write"], restrictedMode: codexRestrictedMode }
    })
  };
}

function claude(executablePath: () => string | null): ProviderRegistration {
  const resolveRuntime = () => resolveClaudeRuntime(executablePath());
  const client = new ClaudeAcpClient({ entryPath: claudeAcpEntry, resolveRuntime });
  return {
    descriptor: {
      id: "claude", label: "Claude Code", transport: "acp", roles: { implementer: true, reviewer: true }, automaticByDefault: true,
      editPolicies: ["scope", "review"], areaExecution: true, supportsToolDenial: true, supportsAutonomy: true,
      restrictedExecution: { kind: "read_tools" }, groupChat: "checked_on_open",
      // No terminal is exposed to Claude, so it cannot run the tests it writes.
      affinity: { implementation: 82, review: 90, planning: 86, research: 72, testing: 60, documentation: 84, unknown: 74 },
      loginCommand: "claude auth login", loginHint: "Entre com a sua conta Claude no Claude Code.",
      executableNames: ["claude.exe", "claude"]
    },
    installations: (active) => findInstallations({ name: "claude", active }),
    adapter: new AcpAgentAdapter(new ClaudeAdapter(undefined, "default", resolveRuntime, client), {
      client, confirmsLogin: () => false, catalogPolicy: { selectableModes: ["default"], allSettings: true }
    })
  };
}

function antigravity(executablePath: () => string | null): ProviderRegistration {
  const resolveRuntime = async () => resolveAntigravityRuntime(undefined, await antigravityCandidates(executablePath()));
  const client = new AntigravityAcpClient({ launch: antigravityAcpLaunch, resolveRuntime });
  return {
    descriptor: {
      id: "antigravity", label: "Antigravity", transport: "acp", roles: { implementer: true, reviewer: true }, automaticByDefault: true,
      restrictedExecution: { kind: "agent_mode", mode: antigravityRestrictedMode }, groupChat: { unavailable: groupUnavailable.antigravity },
      affinity: { implementation: 72, review: 80, planning: 84, research: 90, testing: 70, documentation: 78, unknown: 73 },
      loginCommand: "agy", loginHint: "Abra o agy uma vez e entre com a sua conta Google.",
      executableNames: ["agy.exe", "agy"]
    },
    installations: (active) => findInstallations({ name: "agy", directories: antigravityDirectories(), active }),
    // The agy CLI has no login status command; the session answer carries the plan of the signed-in account.
    adapter: new AcpAgentAdapter(new AntigravityAdapter(resolveRuntime, client), {
      client, confirmsLogin: reportsAccountTier, catalogPolicy: { selectableModes: ["default"], restrictedMode: antigravityRestrictedMode }
    })
  };
}

/** Observed on agy 1.5.9: `_meta.antigravity.tier` names the account's plan. Only its presence is used. */
export function reportsAccountTier({ meta }: Pick<AcpSessionInfo, "meta">): boolean {
  const antigravity = meta?.antigravity as { tier?: { id?: unknown } | null } | null | undefined;
  return typeof antigravity?.tier?.id === "string" && antigravity.tier.id.length > 0;
}
