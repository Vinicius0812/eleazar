import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";

import type { InstallationMethod, ProviderInstallation } from "../core/contracts.js";
import { searchDirectories } from "./executable-path.js";
import { runProcess } from "./process-runner.js";
import { operationalEnvironment } from "./runtime-environment.js";

/** A command as the operator's terminal finds it, and the program it ends up running. */
export interface InstalledCommand { command: string; executable: string; }

export const codexTargets: Readonly<Record<string, string>> = {
  "win32-x64": "@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe",
  "win32-arm64": "@openai/codex-win32-arm64/vendor/aarch64-pc-windows-msvc/bin/codex.exe",
  "linux-x64": "@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex",
  "linux-arm64": "@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl/bin/codex",
  "darwin-x64": "@openai/codex-darwin-x64/vendor/x86_64-apple-darwin/bin/codex",
  "darwin-arm64": "@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex"
};

/** Native Codex program installed next to a package, resolved from a file of that package. */
export function nativeCodexFrom(file: string): string {
  const target = codexTargets[`${process.platform}-${process.arch}`];
  if (!target) throw new Error(`Plataforma Codex sem binario ACP: ${process.platform}-${process.arch}`);
  return createRequire(file).resolve(target);
}

/**
 * Every place where PATH has this command, in the order the terminal tries them (`where` / `which -a`).
 * npm installs a .cmd launcher on Windows, so the program it points at is returned too: launchers cannot
 * be started without a shell. `npm run` puts the project's own `node_modules/.bin` first in PATH; those copies are
 * dependencies of the Eleazar, not what the operator installed, so they are skipped.
 */
export async function commandsOnPath(name: string, searchPath?: string): Promise<InstalledCommand[]> {
  const found: InstalledCommand[] = [];
  for (const directory of searchDirectories(searchPath)) {
    if (!/[\\/]node_modules[\\/]\.bin[\\/]?$/i.test(directory)) found.push(...await commandsIn(directory, name));
  }
  return found;
}

async function commandsIn(directory: string, name: string): Promise<InstalledCommand[]> {
  const files = process.platform === "win32" ? [`${name}.exe`, `${name}.cmd`] : [name];
  const commands = await Promise.all(files.map((file) => toCommand(join(directory, file))));
  return commands.filter((item) => item !== null);
}

async function toCommand(command: string): Promise<InstalledCommand | null> {
  try {
    if (!(await withTimeout(stat(command))).isFile()) return null;
    let executable = extname(command).toLowerCase() === ".cmd" ? launcherTarget(command, await readFile(command, "utf8")) : command;
    if (!executable) return null;
    // The npm package of Codex starts a script, which only forwards to the native program beside it.
    const script = await realpath(executable);
    if (/[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/i.test(script)) executable = nativeCodexFrom(script);
    return (await stat(executable)).isFile() ? { command, executable } : null;
  } catch { return null; }
}

/** Program started by an npm launcher; the last quoted path is the target, earlier ones look for node. */
export function launcherTarget(launcher: string, content: string): string | null {
  const targets = [...content.matchAll(/"%(?:~dp0|dp0%)\\?([^"%]+\.(?:exe|js))"/gi)];
  const relative = targets.at(-1)?.[1];
  return relative ? resolve(dirname(launcher), relative) : null;
}

/**
 * Home folders of this account. On managed Windows machines HOMEDRIVE points to a network folder, where
 * Git Bash (and installers started from it) keep a separate `.local`.
 */
function homes(): string[] {
  const { HOMEDRIVE, HOMEPATH } = process.env;
  const mapped = process.platform === "win32" && HOMEDRIVE && HOMEPATH ? join(HOMEDRIVE, HOMEPATH) : null;
  return [homedir(), ...(mapped && isAbsolute(mapped) && resolve(mapped).toLowerCase() !== resolve(homedir()).toLowerCase() ? [mapped] : [])];
}

/** Folders where installers put commands even when PATH does not include them. */
export function knownDirectories(): string[] {
  const { APPDATA, LOCALAPPDATA, ProgramFiles } = process.env;
  const user = homes().map((home) => join(home, ".local", "bin"));
  if (process.platform !== "win32") return [...user, join(homedir(), ".npm-global", "bin"), "/opt/homebrew/bin", "/home/linuxbrew/.linuxbrew/bin", "/usr/local/bin", "/usr/bin"];
  return [
    ...user,
    ...(APPDATA ? [join(APPDATA, "npm")] : []),
    ...(LOCALAPPDATA ? [join(LOCALAPPDATA, "Microsoft", "WinGet", "Links")] : []),
    ...(ProgramFiles ? [join(ProgramFiles, "WinGet", "Links")] : []),
    join(homedir(), "scoop", "shims")
  ];
}

export function installationMethod(...paths: string[]): InstallationMethod {
  const text = paths.join("\n").replaceAll("\\", "/").toLowerCase();
  if (/\/(cellar|caskroom)\//.test(text)) return "homebrew";
  if (text.includes("/winget/")) return "winget";
  if (text.includes("/scoop/")) return "scoop";
  if (/\/windowsapps\/|\/openai\/codex\/bin\//.test(text)) return "desktop";
  if (text.includes("/node_modules/")) return "npm";
  if (/\/\.local\/(bin|share)\/|\/agy\/bin\//.test(text)) return "native";
  return "other";
}

export interface InstallationSearch {
  name: string;
  /** Provider-specific folders besides PATH and the common ones. */
  directories?: readonly string[];
  /** Program the Eleazar runs now, as its own diagnostics reported. */
  active: { path: string; version: string | null; source: string | null } | null;
}

/** Every copy of a CLI on this computer: the one in use first, then in PATH order. The same file is listed once. */
export async function findInstallations(search: InstallationSearch, deps: {
  runner?: typeof runProcess; searchPath?: string; known?: readonly string[];
} = {}): Promise<ProviderInstallation[]> {
  const folders = [...new Set([...(search.directories ?? []), ...(deps.known ?? knownDirectories())])];
  const commands = [
    ...await commandsOnPath(search.name, deps.searchPath),
    ...(await Promise.all(folders.map((folder) => commandsIn(folder, search.name)))).flat()
  ];
  const unique = new Map<string, InstalledCommand>();
  for (const command of commands) {
    const key = await fileIdentity(command.executable);
    if (!unique.has(key)) unique.set(key, command);
  }
  const activeKey = search.active ? await fileIdentity(search.active.path) : null;
  // A configured path or the copy bundled with the Eleazar is in none of the searched folders.
  if (search.active && activeKey && !unique.has(activeKey)) unique.set(activeKey, { command: search.active.path, executable: search.active.path });

  const installations = await Promise.all([...unique].map(async ([key, { command, executable }]): Promise<ProviderInstallation> => {
    const active = key === activeKey;
    const real = await realpath(executable).catch(() => executable);
    return {
      path: command, active,
      method: active && search.active?.source === "bundled" ? "bundled" : installationMethod(command, executable, real),
      version: (active ? versionIn(search.active?.version ?? "") : null) ?? await installedVersion(executable, search.name) ?? await readVersion(executable, deps.runner ?? runProcess)
    };
  }));
  return installations.sort((a, b) => Number(b.active) - Number(a.active));
}

/**
 * The native installer keeps `~/.local/share/<name>/versions/<version>` and copies one of them to `~/.local/bin`.
 * The identical file there names the version without loading hundreds of megabytes, which takes too long from a network home.
 */
async function installedVersion(executable: string, name: string): Promise<string | null> {
  const versions = resolve(dirname(executable), "..", "share", name, "versions");
  try {
    const current = await stat(executable);
    for (const entry of await readdir(versions)) {
      const copy = await stat(join(versions, entry));
      if (copy.isFile() && copy.size === current.size && Math.abs(copy.mtimeMs - current.mtimeMs) < 1_000) return versionIn(entry);
    }
  } catch { /* Not a native installation. */ }
  return null;
}

async function readVersion(path: string, runner: typeof runProcess): Promise<string | null> {
  try {
    const script = /\.[cm]?js$/i.test(path);
    const result = await runner(script ? process.execPath : path, script ? [path, "--version"] : ["--version"],
      { timeoutMs: 8_000, env: operationalEnvironment(), maxOutputBytes: 64 * 1024 });
    return result.exitCode === 0 && !result.timedOut ? versionIn(result.stdout) : null;
  } catch { return null; }
}

function versionIn(text: string): string | null {
  return /\d+\.\d+\.\d+(?:-[\w.]+)?/.exec(text)?.[0] ?? null;
}

/** Links, hard links and different spellings of one file share this key. */
async function fileIdentity(path: string): Promise<string> {
  try {
    const { dev, ino } = await stat(path, { bigint: true });
    if (ino) return `${dev}:${ino}`;
  } catch { /* Use the path. */ }
  return process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
}

/** A disconnected network drive can hold a file query for a long time. */
async function withTimeout<Value>(operation: Promise<Value>): Promise<Value> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), 3_000); })]);
  } finally { clearTimeout(timer); }
}
