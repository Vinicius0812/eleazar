import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, resolve as resolvePath } from "node:path";

import { gitEnvironment } from "../core/git-environment.js";
import type { GitRunner } from "../core/git-worktree-provisioner.js";
import { withoutCredentials } from "./git-publisher.js";
import { terminateProcessTree } from "./process-tree.js";

const maxStderr = 64_000;
const maxDetail = 400;

/** One Git process. `label` is the command named in a failure, when it is not the one in `args`. */
export type GitStep = (cwd: string, args: readonly string[], signal?: AbortSignal, label?: string) => Promise<string>;

const cancelled = () => new Error("Preparacao cancelada.");

/** Runs Git without a shell or a time limit: a large checkout may take minutes, and the operator can abort it. */
export const runGit: GitRunner = (cwd, args, signal) => addWorktree(runGitStep, cwd, args, signal) ?? runGitStep(cwd, args, signal);

/**
 * Runs `[-c setting]... worktree add [-b branch] target [commit]` in stages; returns null for any other command.
 *
 * The plain command writes the files in a child Git. When a cancellation ends that child first, the parent starts its
 * own cleanup, and ending it halfway leaves a folder whose record is gone, which nobody can prove to be ours.
 * Here the registration writes no project file and is never interrupted. The files are written by a separate Git that
 * removes neither the folder nor the record, whichever process ends first. The lock stays from the registration until
 * the files are complete, so every interruption leaves the same evidence: record, branch and lock.
 */
export function addWorktree(run: GitStep, cwd: string, args: readonly string[], signal?: AbortSignal): Promise<string> | null {
  let command = 0;
  while (args[command] === "-c") command += 2;
  if (args[command] !== "worktree" || args[command + 1] !== "add") return null;
  const settings = args.slice(0, command);
  const rest = args.slice(command + 2);
  const path = rest[0] === "-b" ? rest[2] : rest[0];
  if (!path || path.startsWith("-")) return null;
  return addInStages(run, cwd, settings, rest, resolvePath(cwd, path), signal);
}

async function addInStages(run: GitStep, cwd: string, settings: readonly string[], rest: readonly string[], target: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw cancelled();
  // Without the signal on purpose: it is short, and a cancellation is honoured as soon as it ends.
  const output = await run(cwd, [...settings, "worktree", "add", "--no-checkout", "--lock", ...rest]);
  if (signal?.aborted) throw cancelled();
  const common = resolvePath(cwd, (await run(cwd, ["rev-parse", "--git-common-dir"], signal, "worktree")).trim());
  const record = await ownRecord(common, target);
  // Only an early refusal: `checkout-index` is what protects a file created after this.
  if ((await readdir(target)).some((name) => name !== ".git")) throw new Error("Outro programa criou arquivos na worktree durante o preparo.");
  if (existsSync(resolvePath(record, "index"))) throw new Error("Outro programa criou o indice da worktree durante o preparo.");
  // The explicit directories keep Git from following a `.git` replaced later, or finding another repository above.
  const located = [...settings, `--git-dir=${record}`, `--work-tree=${target}`];
  await run(target, [...located, "read-tree", "--no-recurse-submodules", "HEAD"], signal, "worktree");
  await assertSameRecord(common, target, record);
  // Without `--force` Git creates each file exclusively, and fails on a path that already exists instead of replacing it.
  await run(target, [...located, "checkout-index", "--all", "--index"], signal, "worktree");
  await assertSameRecord(common, target, record);
  await run(cwd, [...settings, "worktree", "unlock", target]);
  return output;
}

/** The Git directory of `target`, only while that folder and a worktree record of the repository `common` name each other. */
async function ownRecord(common: string, target: string): Promise<string> {
  const pointer = resolvePath(target, ".git");
  try {
    // `lstat` also tells a link or a junction from a real folder.
    if ((await lstat(target)).isDirectory() && (await lstat(pointer)).isFile()) {
      const link = /^gitdir: (.+)$/m.exec(await readFile(pointer, "utf8"))?.[1]?.trim();
      const record = link && resolvePath(target, link);
      if (record && await realpath(dirname(record)) === await realpath(resolvePath(common, "worktrees"))) {
        const back = resolvePath(record, (await readFile(resolvePath(record, "gitdir"), "utf8")).trim());
        if (await realpath(back) === await realpath(pointer)) return record;
      }
    }
  } catch { /* A missing or unreadable part proves nothing. */ }
  throw new Error("A pasta da worktree nao corresponde ao registro criado neste repositorio.");
}

async function assertSameRecord(common: string, target: string, record: string): Promise<void> {
  if (await ownRecord(common, target) !== record) throw new Error("O registro da worktree mudou durante o preparo.");
}

export const runGitStep: GitStep = (cwd, args, signal, label) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(cancelled());
  const groupIsolated = process.platform !== "win32";
  const child = spawn("git", ["-C", cwd, ...args], {
    shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: groupIsolated, env: gitEnvironment()
  });
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { output += chunk; });
  // Keeps the beginning, where the first error is, and the end, where the fatal one is.
  child.stderr.on("data", (chunk: string) => {
    errors += chunk;
    if (errors.length > maxStderr) errors = `${errors.slice(0, maxStderr / 2)}\n${errors.slice(-maxStderr / 2)}`;
  });
  // Git may have started filters, and on Windows `git` may be a launcher of the real one, so the whole tree has to stop.
  // A descendant that escaped may still hold the pipes open, so the cancellation does not wait for them.
  const abort = () => {
    void terminateProcessTree(child, { groupIsolated }).catch(() => undefined).then(() => {
      child.stdout.destroy();
      child.stderr.destroy();
      reject(cancelled());
    });
  };
  signal?.addEventListener("abort", abort, { once: true });
  child.once("error", (error) => { signal?.removeEventListener("abort", abort); reject(error); });
  child.once("close", (code) => {
    signal?.removeEventListener("abort", abort);
    if (signal?.aborted) return reject(cancelled());
    if (code === 0) return resolve(output);
    const detail = gitFailureDetail(errors);
    const command = label ?? args.find((item, index) => !item.startsWith("-") && args[index - 1] !== "-c") ?? "";
    reject(new Error(`git ${command} falhou (codigo ${code ?? "desconhecido"})${detail ? `: ${detail}` : "."}`));
  });
});

/** The cause Git reported, without progress lines, repetition or credentials. */
export function gitFailureDetail(stderr: string): string {
  const lines = stderr.split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean);
  const cause = lines.find((line) => /^(error|fatal):/i.test(line)) ?? lines.at(-1) ?? "";
  const shown = withoutCredentials(cause);
  const text = shown.length > maxDetail ? `${shown.slice(0, maxDetail / 2)} … ${shown.slice(-maxDetail / 2)}` : shown;
  return /file ?name too long/i.test(stderr)
    ? `${text} O caminho passa do limite do Windows; use um caminho mais curto ou o modo direto na pasta.`
    : text;
}
