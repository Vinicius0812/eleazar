import { readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

import { commandsOnPath, nativeCodexFrom } from "./installations.js";
import { runProcess } from "./process-runner.js";
import { operationalEnvironment } from "./runtime-environment.js";

const require = createRequire(import.meta.url);
const acpEntry = require.resolve("@agentclientprotocol/codex-acp");

export interface CodexRuntime { path: string; version: string; source: "override" | "path" | "desktop" | "bundled"; }

/**
 * An explicit override is authoritative; an invalid override never silently falls back. Otherwise the CLI in PATH is used,
 * the one the operator updates; the desktop app and the bundled copy only serve who has no CLI installed.
 */
export async function resolveCodexRuntime(executablePath?: string | null): Promise<CodexRuntime> {
  // A path with spaces is often saved with the quotes a terminal needs; they are not part of the file name.
  const environment = process.env.ELEAZAR_CODEX_PATH?.trim().replace(/^"(.*)"$/, "$1");
  const override = environment || executablePath;
  if (override) {
    const origin = environment ? "ELEAZAR_CODEX_PATH" : "O caminho configurado";
    if (override.endsWith(".js")) throw new Error(`${origin} deve apontar para o executavel nativo, nao para codex.js.`);
    const runtime = await probe(override, "override");
    if (!runtime) throw new Error(`${origin} nao aponta para um Codex executavel: ${override}`);
    return runtime;
  }

  for (const { executable } of await commandsOnPath("codex")) {
    const runtime = await probe(executable, "path");
    if (runtime) return runtime;
  }

  for (const path of await desktopCandidates()) {
    const runtime = await probe(path, "desktop");
    if (runtime) return runtime;
  }

  const bundled = nativeCodexFrom(acpEntry);
  const runtime = await probe(bundled, "bundled");
  if (!runtime) throw new Error(`Runtime Codex bundled indisponivel: ${bundled}`);
  return runtime;
}

/** Where the Codex desktop app keeps its own copy of the CLI outside the protected WindowsApps folder. */
export function codexDesktopDirectories(): string[] {
  const local = process.env.LOCALAPPDATA;
  return process.platform === "win32" && local ? [join(local, "OpenAI", "Codex", "bin")] : [];
}

async function desktopCandidates(): Promise<string[]> {
  if (process.platform !== "win32") return [];
  const root = join(process.env.ProgramFiles ?? "C:\\Program Files", "WindowsApps");
  try {
    const entries = await readdir(root);
    return entries.filter((name) => /^OpenAI\.Codex_\d.*_(x64|arm64)__/.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((name) => join(root, name, "app", "resources", "codex.exe"));
  } catch { return []; }
}

async function probe(path: string, source: CodexRuntime["source"]): Promise<CodexRuntime | null> {
  try {
    const isJs = path.endsWith(".js");
    const result = await runProcess(isJs ? process.execPath : path, isJs ? [path, "--version"] : ["--version"], { timeoutMs: 5_000 });
    const version = /(?:codex(?:-cli)?\s+)?\d+\.\d+\.\d+(?:[-.][\w.]+)?/i.exec(result.stdout)?.[0];
    if (result.exitCode !== 0 || !version) return null;
    return { path, version: result.stdout.trim(), source };
  } catch { return null; }
}

/** Allow only operational environment values; do not copy credential variables to subprocesses. */
export function acpEnvironment(runtimePath: string): NodeJS.ProcessEnv {
  const env = operationalEnvironment();
  env.CODEX_PATH = runtimePath;
  env.INITIAL_AGENT_MODE = "workspace-write";
  env.CODEX_CONFIG = JSON.stringify({ sandbox_mode: "workspace-write", approval_policy: "on-request", web_search: "disabled",
    sandbox_workspace_write: { network_access: false } });
  return env;
}

/** Optional Codex features a text analysis can do without. Hooks are not here: they may be part of the operator's protections. */
export const leanCodexFeatures = ["apps", "plugins", "browser_use", "browser_use_external", "in_app_browser", "computer_use", "multi_agent", "multi_agent_v2", "memories", "js_repl"] as const;

/** Same environment with the optional features turned off. Sandbox, approval, network and any other setting keep their values. */
export function leanAcpEnvironment(runtimePath: string): NodeJS.ProcessEnv {
  const env = acpEnvironment(runtimePath);
  const config = JSON.parse(env.CODEX_CONFIG ?? "{}") as { features?: Record<string, unknown> };
  const features = { ...config.features, ...Object.fromEntries(leanCodexFeatures.map((name) => [name, false])) };
  return { ...env, CODEX_CONFIG: JSON.stringify({ ...config, features }) };
}

export const codexAcpEntry = acpEntry;
