import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";

import type { ProviderStatus } from "../core/control-room.js";
import { codexTargets } from "../adapters/installations.js";
import { runProcess } from "../adapters/process-runner.js";
import { operationalEnvironment } from "../adapters/runtime-environment.js";
import { isStableRelease } from "./provider-releases.js";

type Target = Pick<ProviderStatus, "provider" | "executable" | "version" | "available">;

/** Only the active copy in a standard per-user Windows installation is eligible. */
export function nativeUpdateCommand(target: Target, platform = process.platform, home = homedir(), local = process.env.LOCALAPPDATA, roaming = process.env.APPDATA): string | null {
  if (platform !== "win32" || !target.available || !target.version || !target.executable || !["user", "path"].includes(target.executable.source)) return null;
  const path = target.executable.path;
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) return null;
  if (target.provider === "codex") return codexNpmPrefix(path, roaming) ? "npm install -g @openai/codex@latest" : null;
  const expected = target.provider === "antigravity"
    ? [local, join(home, "AppData", "Local")].filter((root): root is string => Boolean(root)).map((root) => join(root, "agy", "bin", "agy.exe"))
    : target.provider === "claude" ? [
      join(home, ".local", "bin", "claude.exe"),
      ...[roaming, join(home, "AppData", "Roaming")].filter((root): root is string => Boolean(root))
        .map((root) => join(root, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"))
    ] : [];
  if (!expected.some((candidate) => path.toLowerCase() === candidate.toLowerCase())) return null;
  return target.provider === "antigravity" ? "agy update" : "claude update";
}

function codexNpmPrefix(executable: string, roaming = process.env.APPDATA): string | null {
  if (!roaming) return null;
  const prefix = join(roaming, "npm");
  const packageDir = join(prefix, "node_modules", "@openai", "codex", "node_modules");
  const matches = [codexTargets["win32-x64"]!, codexTargets["win32-arm64"]!]
    .some((target) => join(packageDir, target).toLowerCase() === executable.toLowerCase());
  return matches ? prefix : null;
}

async function unredirectedFile(path: string): Promise<string | null> {
  const [real, file] = await Promise.all([realpath(path).catch(() => null), lstat(path).catch(() => null)]);
  return real && normalize(real).toLowerCase() === normalize(path).toLowerCase() && file?.isFile() ? real : null;
}

function bundledNpmCli(node: string): Promise<string | null> {
  return unredirectedFile(join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js"));
}

export async function availableUpdateCommand(target: Target): Promise<string | null> {
  const command = nativeUpdateCommand(target);
  if (command && target.provider === "codex" &&
      (!await bundledNpmCli(process.execPath) || !await unredirectedFile(target.executable!.path))) return null;
  return command;
}

export async function updateNativeCli(target: Target & { updateVersion: string }, runner = runProcess, node = process.execPath): Promise<void> {
  const executable = target.executable?.path;
  if (!executable || !nativeUpdateCommand(target)) throw new Error("Não há um atualizador compatível para esta instalação.");
  const real = await unredirectedFile(executable);
  if (!real) {
    throw new Error("O executável foi movido ou usa um redirecionamento. Atualize pelo método de instalação.");
  }
  let command = real;
  let args = ["update"];
  if (target.provider === "codex") {
    if (!isStableRelease(target.updateVersion)) throw new Error("Confirme uma versão estável antes de atualizar.");
    const prefix = codexNpmPrefix(executable);
    const npm = await bundledNpmCli(node);
    if (!prefix || !npm) throw new Error("O npm incluído com o Node.js não foi encontrado. Atualize pelo método de instalação.");
    command = node;
    args = [npm, "install", "-g", `@openai/codex@${target.updateVersion}`, "--prefix", prefix, "--ignore-scripts"];
  }
  try {
    // npm replaces the package folder, which Windows refuses while a process works inside it.
    const result = await runner(command, args, { cwd: homedir(), env: operationalEnvironment(), timeoutMs: 120_000, maxOutputBytes: 128_000 });
    if (result.timedOut) throw new Error("timeout");
    if (result.exitCode === 0) return;
  } catch (error) {
    if (error instanceof Error && error.message === "timeout") {
      throw new Error("O atualizador excedeu o tempo de espera. Confira a versão antes de tentar novamente.");
    }
  }
  // Never expose subprocess output (including arbitrary local paths or credentials).
  throw new Error("O atualizador oficial não concluiu. Feche outras sessões do CLI e verifique a conexão antes de tentar novamente.");
}
