import { copyFile, link, mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveClaudeRuntime } from "../src/adapters/claude-runtime.js";
import { commandsOnPath, findInstallations, installationMethod, launcherTarget } from "../src/adapters/installations.js";
import type { runProcess } from "../src/adapters/process-runner.js";

const windows = process.platform === "win32";
const temporaryDirectories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function folder(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "eleazar-installations-"));
  temporaryDirectories.push(path);
  return path;
}

async function program(...segments: string[]): Promise<string> {
  const path = join(...segments);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, path, { mode: 0o755 });
  return path;
}

const file = windows ? "claude.exe" : "claude";
const runnerFor = (versions: Record<string, string>) => vi.fn<typeof runProcess>(async (command) => ({
  stdout: versions[command] ? `${versions[command]} (Claude Code)\n` : "", stderr: "", exitCode: versions[command] ? 0 : 1, durationMs: 1, timedOut: false
}));

describe("instalações dos provedores", () => {
  it("lista as cópias na ordem do PATH, marca a ativa e não repete o mesmo arquivo", async () => {
    const root = await folder();
    const first = await program(root, "a", "node_modules", "bin", file);
    const second = await program(root, "home", ".local", "bin", file);
    await mkdir(join(root, "copia"));
    await link(second, join(root, "copia", file));
    const runner = runnerFor({ [first]: "9.9.9", [second]: "2.1.332" });

    const found = await findInstallations({ name: "claude", active: { path: first, version: "2.1.341", source: "path" } }, {
      runner, searchPath: [join(second, ".."), join(first, ".."), join(root, "copia")].join(delimiter), known: [join(first, "..")]
    });
    expect(found).toEqual([
      { path: first, method: "npm", version: "2.1.341", active: true },
      { path: second, method: "native", version: "2.1.332", active: false }
    ]);
    // The version of the active copy comes from the diagnostics that chose it.
    expect(runner).toHaveBeenCalledExactlyOnceWith(second, ["--version"], expect.anything());
  });

  it("inclui a cópia ativa fora das pastas pesquisadas e mantém a que não informa versão", async () => {
    const root = await folder();
    const silent = await program(root, "ferramentas", file);
    const bundled = await program(root, "eleazar", "node_modules", file);
    const search = { runner: runnerFor({}), searchPath: join(silent, ".."), known: [] };
    expect(await findInstallations({ name: "claude", active: { path: bundled, version: "codex-cli 0.166.0", source: "bundled" } }, search)).toEqual([
      { path: bundled, method: "bundled", version: "0.166.0", active: true },
      { path: silent, method: "other", version: null, active: false }
    ]);
    expect(await findInstallations({ name: "claude", active: null }, search)).toEqual([{ path: silent, method: "other", version: null, active: false }]);
  });

  it("lê a versão da instalação nativa pela cópia idêntica, sem executar o programa", async () => {
    const root = await folder();
    const current = await program(root, ".local", "bin", file);
    const versions = join(root, ".local", "share", "claude", "versions");
    await mkdir(versions, { recursive: true });
    await writeFile(join(versions, "2.1.322"), "versão antiga, de outro tamanho");
    const { mtime } = await stat(current);
    await copyFile(current, join(versions, "2.1.345"));
    await utimes(join(versions, "2.1.345"), mtime, mtime);
    const runner = runnerFor({ [current]: "1.0.0" });
    const search = { runner, searchPath: join(current, ".."), known: [] };
    expect(await findInstallations({ name: "claude", active: null }, search)).toMatchObject([{ version: "2.1.345" }]);
    expect(runner).not.toHaveBeenCalled();
    await rm(join(versions, "2.1.345"));
    expect(await findInstallations({ name: "claude", active: null }, search)).toMatchObject([{ version: "1.0.0" }]);
  });

  it("ignora node_modules/.bin, que o npm run coloca no PATH", async () => {
    const root = await folder();
    const own = await program(root, "node_modules", ".bin", file);
    const installed = await program(root, "npm", file);
    expect(await commandsOnPath("claude", [join(own, ".."), join(installed, "..")].join(delimiter))).toEqual([{ command: installed, executable: installed }]);
  });

  it.skipIf(!windows)("troca o lançador .cmd do npm pelo programa, na ordem do PATH", async () => {
    const root = await folder();
    const native = await program(root, "local", "claude.exe");
    const target = await program(root, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    const launcher = join(root, "npm", "claude.cmd");
    await writeFile(launcher, '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n');
    const path = [join(root, "npm"), join(root, "local")].join(delimiter);
    expect(await commandsOnPath("claude", path)).toEqual([{ command: launcher, executable: target }, { command: native, executable: native }]);
  });

  it("usa no Claude o executável que o PATH resolve primeiro", async () => {
    const root = await folder();
    // A renamed Node answers --version like a CLI would, without calling any model.
    const path = join(root, file);
    await link(process.execPath, path).catch(() => copyFile(process.execPath, path));
    vi.stubEnv("PATH", root);
    expect(await resolveClaudeRuntime()).toEqual({ path, source: "path", version: process.versions.node });
  });

  it("lê o alvo dos dois formatos de lançador e reconhece o método pelo caminho", () => {
    const codex = 'IF EXIST "%dp0%\\node.exe" (\n  SET "_prog=%dp0%\\node.exe"\n)\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*';
    if (windows) {
      expect(launcherTarget("C:\\npm\\codex.cmd", codex)).toBe("C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js");
      expect(launcherTarget("C:\\npm\\x.cmd", '"%~dp0\\node_modules\\x\\x.exe" %*')).toBe("C:\\npm\\node_modules\\x\\x.exe");
    }
    expect(launcherTarget(join(tmpdir(), "x.cmd"), "echo oi")).toBeNull();
    expect(installationMethod("C:\\Users\\p\\AppData\\Roaming\\npm\\node_modules\\x\\x.exe")).toBe("npm");
    expect(installationMethod("C:\\Users\\p\\.local\\bin\\claude.exe")).toBe("native");
    expect(installationMethod("C:\\Users\\p\\AppData\\Local\\agy\\bin\\agy.exe")).toBe("native");
    expect(installationMethod("C:\\Users\\p\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe")).toBe("winget");
    expect(installationMethod("C:\\Users\\p\\scoop\\shims\\claude.exe")).toBe("scoop");
    expect(installationMethod("C:\\Users\\p\\AppData\\Local\\OpenAI\\Codex\\bin\\codex.exe")).toBe("desktop");
    expect(installationMethod("/usr/local/bin/codex", "/usr/local/Cellar/codex/1/bin/codex")).toBe("homebrew");
    expect(installationMethod("/opt/x/claude")).toBe("other");
  });
});
