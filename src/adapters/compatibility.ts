import { createRequire } from "node:module";

import type { ProviderName } from "../core/contracts.js";
import { minimumAntigravityVersion } from "./antigravity-runtime.js";

const require = createRequire(import.meta.url);

/** `reference`: the version Eleazar was written against. Another one may work, but nobody recorded it. */
export type VersionCoverage = "reference" | "newer" | "older" | "unsupported" | "unknown";

interface Compatibility {
  reference: string;
  /** Older versions are refused by the adapter. */
  minimum?: string;
  /** Bridge package that speaks ACP for a CLI without its own server. */
  bridge?: string;
}

/**
 * Codex: the CLI line declared by the installed bridge. Claude Code: the version of the last recorded real ACP round
 * (docs/chat-em-grupo-cli.md). Antigravity: the version whose `agy acp` was observed (docs/control-room.md).
 */
const compatibility: Readonly<Record<ProviderName, Compatibility>> = {
  codex: { reference: "0.166.0", bridge: "@agentclientprotocol/codex-acp" },
  claude: { reference: "2.1.358", bridge: "@agentclientprotocol/claude-agent-acp" },
  antigravity: { reference: "1.5.9", minimum: minimumAntigravityVersion }
};

export interface ProviderCompatibility {
  coverage: VersionCoverage;
  referenceVersion: string | null;
  minimumVersion: string | null;
  bridge: { name: string; version: string | null } | null;
}

/** Plain version number inside a CLI answer such as "codex-cli 0.166.0". */
export function versionNumber(text: string | undefined): string | null {
  return /\d+\.\d+\.\d+/.exec(text ?? "")?.[0] ?? null;
}

export function providerCompatibility(provider: ProviderName, version: string | null): ProviderCompatibility {
  const known = compatibility[provider];
  return {
    coverage: known ? coverage(known, version) : "unknown",
    referenceVersion: known?.reference ?? null,
    minimumVersion: known?.minimum ?? null,
    bridge: known?.bridge ? { name: known.bridge, version: packageVersion(known.bridge) } : null
  };
}

function coverage({ reference, minimum }: Compatibility, version: string | null): VersionCoverage {
  if (!version) return "unknown";
  const compare = (other: string) => version.localeCompare(other, undefined, { numeric: true });
  if (minimum && compare(minimum) < 0) return "unsupported";
  const order = compare(reference);
  return order === 0 ? "reference" : order > 0 ? "newer" : "older";
}

function packageVersion(name: string): string | null {
  try { return versionNumber((require(`${name}/package.json`) as { version?: string }).version); } catch { return null; }
}
