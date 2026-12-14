import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";

import type { ProviderStatus } from "../core/control-room.js";
import { runProcess } from "../adapters/process-runner.js";
import { operationalEnvironment } from "../adapters/runtime-environment.js";

type Target = Pick<ProviderStatus, "provider" | "executable" | "version" | "available">;

/**
 * Per-user Windows installations in their standard folder only: native ones and, for Claude Code, the npm package,
 * which `claude update` also updates. The path decides; a configured path is never updated.
 */
export function nativeUpdateCommand(target: Target, platform = process.platform, home = homedir(), local = process.env.LOCALAPPDATA, roaming = process.env.APPDATA): string | null {
  if (platform !== "win32" || !target.available || !target.version || !target.executable || !["user", "path"].includes(target.executable.source)) return null;
  const path = target.executable.path;
  const expected = target.provider === "antigravity"
    ? [local, join(home, "AppData", "Local")].filter((root): root is string => Boolean(root)).map((root) => join(root, "agy", "bin", "agy.exe"))
    : target.provider === "claude" ? [
      join(home, ".local", "bin", "claude.exe"),
      ...[roaming, join(home, "AppData", "Roaming")].filter((root): root is string => Boolean(root))
        .map((root) => join(root, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"))
    ] : [];
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path) || !expected.some((candidate) => path.toLowerCase() === candidate.toLowerCase())) return null;
  return target.provider === "antigravity" ? "agy update" : "claude update";
}

export async function updateNativeCli(target: Target, runner = runProcess): Promise<void> {
  const executable = target.executable?.path;
  if (!executable || !nativeUpdateCommand(target)) throw new Error("Não há um atualizador compatível para esta instalação.");
  const real = await realpath(executable).catch(() => null);
  const file = await lstat(executable).catch(() => null);
  if (!real || normalize(real).toLowerCase() !== normalize(executable).toLowerCase() || !file?.isFile() || file.isSymbolicLink()) {
    throw new Error("O executável foi movido ou usa um redirecionamento. Atualize pelo método de instalação.");
  }
  try {
    // npm replaces the package folder, which Windows refuses while a process works inside it.
    const result = await runner(real, ["update"], { cwd: homedir(), env: operationalEnvironment(), timeoutMs: 120_000, maxOutputBytes: 128_000 });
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
