import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { commandsOnPath } from "./installations.js";
import { runProcess } from "./process-runner.js";
import { operationalEnvironment } from "./runtime-environment.js";

export interface AntigravityRuntime { path: string; version: string; source: "override" | "user" | "path"; }

/** Oldest agy line accepted for ACP: 1.2.x has no ACP server and 1.5.9 was verified. */
export const minimumAntigravityVersion = "1.5.0";

/** Resolve the CLI already installed; runtime detection never installs or updates it. */
export async function resolveAntigravityRuntime(
  runner: typeof runProcess = runProcess,
  candidates?: ReadonlyArray<Pick<AntigravityRuntime, "path" | "source">>
): Promise<AntigravityRuntime> {
  let outdated: string | undefined;
  for (const candidate of candidates ?? await antigravityCandidates()) {
    try {
      if (candidate.source !== "path") await access(candidate.path);
      const result = await runner(candidate.path, ["--version"], { timeoutMs: 5_000, env: antigravityAcpEnvironment() });
      const version = /\d+\.\d+\.\d+/.exec(result.stdout)?.[0];
      if (result.exitCode !== 0 || result.timedOut || !version) continue;
      if (isSupported(version)) return { ...candidate, version };
      outdated ??= version;
    } catch { /* Try the next installed path. */ }
  }
  throw new Error(outdated
    ? `Antigravity CLI ${outdated} nao e suportado via ACP; instale a versao ${minimumAntigravityVersion} ou superior.`
    : "Antigravity CLI (`agy`) nao foi encontrado.");
}

/** Operational environment only. Never forward API keys or token variables. */
export function antigravityAcpEnvironment(): NodeJS.ProcessEnv {
  return operationalEnvironment();
}

/** Folders used by the official installer. */
export function antigravityDirectories(): string[] {
  return process.platform === "win32"
    ? [...new Set([process.env.LOCALAPPDATA, join(homedir(), "AppData", "Local")].filter((path): path is string => Boolean(path)))]
      .map((root) => join(root, "agy", "bin"))
    : [join(homedir(), ".local", "bin")];
}

/** A configured path is authoritative: no other installation is tried. Otherwise PATH comes first, like in the terminal. */
export async function antigravityCandidates(executablePath?: string | null): Promise<Array<Pick<AntigravityRuntime, "path" | "source">>> {
  if (executablePath) return [{ path: executablePath, source: "override" }];
  const inPath = (await commandsOnPath("agy")).map(({ executable }) => executable);
  const installed = antigravityDirectories().map((directory) => join(directory, process.platform === "win32" ? "agy.exe" : "agy"));
  return [...inPath.map((path) => ({ path, source: "path" as const })), ...installed.filter((path) => !inPath.includes(path)).map((path) => ({ path, source: "user" as const }))];
}

function isSupported(version: string): boolean {
  return version.localeCompare(minimumAntigravityVersion, undefined, { numeric: true }) >= 0;
}
