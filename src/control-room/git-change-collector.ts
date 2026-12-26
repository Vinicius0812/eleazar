import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";

import { runProcess } from "../adapters/process-runner.js";
import { gitEnvironment } from "../core/git-environment.js";
import type { ExecutionFileChange, LocalProjectDirectory } from "../core/control-room.js";
import { emptyTree, parseNumstat, parseStatus } from "./git-output.js";

type CapturedDirectory = {
  directory: LocalProjectDirectory;
  tracked: boolean;
  pathspec: string[];
  preexisting: Set<string>;
};

type CollectedChanges = {
  files: ExecutionFileChange[];
  warnings: string[];
};

/** Captures Git state around an agent run without ever changing the repository. */
export class GitChangeCollector {
  async capture(directories: readonly LocalProjectDirectory[], areaPath?: string | readonly string[]): Promise<GitChangeSnapshot> {
    const pathspec = (typeof areaPath === "string" ? [areaPath] : areaPath ?? []).filter(Boolean).map((path) => `:(top,literal)${path}`);
    const captured = await Promise.all(directories.map(async (directory) => {
      const status = await readStatus(directory.path, pathspec);
      if (!status) return { directory, pathspec, tracked: false, preexisting: new Set<string>() } satisfies CapturedDirectory;
      return { directory, pathspec, tracked: true, preexisting: new Set(status.keys()) } satisfies CapturedDirectory;
    }));
    return new GitChangeSnapshot(captured);
  }
}

export class GitChangeSnapshot {
  constructor(private readonly directories: readonly CapturedDirectory[]) {}

  async collect(executionId: string): Promise<CollectedChanges> {
    const groups = await Promise.all(this.directories.map((captured) => this.collectDirectory(captured, executionId)));
    return { files: groups.flatMap((group) => group.files), warnings: groups.flatMap((group) => group.warnings) };
  }

  private async collectDirectory(captured: CapturedDirectory, executionId: string): Promise<CollectedChanges> {
    if (!captured.tracked) {
      return { files: [], warnings: [`Nao foi possivel coletar mudancas Git em ${captured.directory.name}; o diretorio nao e um repositorio Git acessivel.`] };
    }
    const cwd = captured.directory.path;
    const status = await readStatus(cwd, captured.pathspec);
    // A repository without commits has no HEAD; everything in its index is new.
    const base = (await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).ok ? "HEAD" : emptyTree;
    const diffResult = await git(cwd, ["diff", "--numstat", "-z", "--no-renames", base, "--", ...captured.pathspec]);
    if (!status || !diffResult.ok) {
      return { files: [], warnings: [`Nao foi possivel coletar o diff Git de ${captured.directory.name}; a execucao foi concluida sem atribuir arquivos.`] };
    }

    const changes = new Map<string, Omit<ExecutionFileChange, "id" | "executionId">>();
    for (const [path, { additions, deletions }] of parseNumstat(diffResult.stdout)) {
      if (captured.preexisting.has(path)) {
        changes.set(path, change(captured.directory.id, path, "preexisting", null, null));
        continue;
      }
      const code = status.get(path) ?? "";
      const kind = code.includes("D") ? "deleted" : code.includes("A") ? "added" : "modified";
      changes.set(path, change(captured.directory.id, path, kind, additions, deletions));
    }
    for (const [path, code] of status) {
      if (code !== "??") continue;
      if (captured.preexisting.has(path)) {
        changes.set(path, change(captured.directory.id, path, "preexisting", null, null));
      } else {
        changes.set(path, change(captured.directory.id, path, "untracked", captured.pathspec.length ? null : await lineCount(cwd, path), 0));
      }
    }
    for (const path of captured.preexisting) {
      if (status.has(path) && !changes.has(path)) changes.set(path, change(captured.directory.id, path, "preexisting", null, null));
    }
    return { files: [...changes.values()].map((item) => ({ ...item, id: randomUUID(), executionId })), warnings: [] };
  }
}

/** Renames are read as a removal plus an addition, so each side is attributed on its own and always with its real path. */
async function readStatus(cwd: string, pathspec: readonly string[]): Promise<Map<string, string> | null> {
  const status = await git(cwd, ["status", "--porcelain=v1", "-z", "--no-renames", "--", ...pathspec]);
  return status.ok ? parseStatus(status.stdout) : null;
}
function change(directoryId: string, path: string, kind: ExecutionFileChange["kind"], additions: number | null, deletions: number | null): Omit<ExecutionFileChange, "id" | "executionId"> {
  return { directoryId, path, kind, additions, deletions };
}
async function lineCount(directory: string, path: string): Promise<number | null> {
  try {
    const contents = await readFile(`${directory}/${path}`);
    if (contents.includes(0)) return null;
    if (!contents.length) return 0;
    return contents.toString("utf8").split(/\r?\n/).length - (contents.toString("utf8").endsWith("\n") ? 1 : 0);
  } catch { return null; }
}
async function git(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  try {
    const result = await runProcess("git", args, { cwd, timeoutMs: 60_000, env: gitEnvironment() });
    return { ok: result.exitCode === 0 && !result.timedOut, stdout: result.stdout };
  } catch { return { ok: false, stdout: "" }; }
}
