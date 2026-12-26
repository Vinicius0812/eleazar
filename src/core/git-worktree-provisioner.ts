import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import type { ControlRoomTask, LocalProject, LocalProjectDirectory, TaskWorktree } from "./control-room.js";
import type { WorktreeProvisioner } from "./control-room-service.js";

/**
 * Creates one local worktree per scope directory, all on a branch dedicated to the task.
 * Worktrees live under `root`, outside the repositories, and are reused by later turns.
 * It never invokes push, merge, or deploy.
 */
export class GitWorktreeProvisioner implements WorktreeProvisioner {
  private readonly root: string;
  constructor(root: string, private readonly run: GitRunner) { this.root = resolve(root); }

  async prepare(_project: LocalProject, task: ControlRoomTask, directories: readonly LocalProjectDirectory[], signal?: AbortSignal): Promise<TaskWorktree[]> {
    const branch = taskBranchName(task);
    const taskRoot = join(this.root, safePathSegment(task.id));
    await mkdir(taskRoot, { recursive: true });
    const worktrees: TaskWorktree[] = [];
    for (const [index, directory] of directories.entries()) {
      const target = join(taskRoot, `${index}-${slug(directory.name, 24)}`);
      let baseCommit: string;
      try { baseCommit = (await this.run(directory.path, ["rev-parse", "HEAD"])).trim(); }
      catch { throw new Error(`O repositorio ${directory.name} ainda nao tem commits; crie um commit inicial para isolar a tarefa em uma branch.`); }
      if (!existsSync(join(target, ".git"))) {
        const branchExists = await this.run(directory.path, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
        await this.checkout(directory.path, target, branchExists ? [target, branch] : ["-b", branch, target, baseCommit],
          branchExists ? null : { branch, baseCommit }, signal);
      }
      worktrees.push({ taskId: task.id, directoryId: directory.id, path: target, branch, baseCommit, createdAt: new Date().toISOString() });
    }
    return worktrees;
  }

  /** Everything is verified before the first checkout, and a failure undoes the checkouts made here. */
  async restore(recorded: readonly TaskWorktree[], directories: readonly LocalProjectDirectory[], signal?: AbortSignal): Promise<TaskWorktree[]> {
    const plan: Array<{ item: TaskWorktree; source: string; target: string; ready: boolean }> = [];
    for (const item of recorded) {
      const directory = directories.find((candidate) => candidate.id === item.directoryId);
      if (!directory) throw new Error("Uma pasta da tarefa nao pertence mais ao projeto; a copia separada nao pode ser recriada.");
      await this.assertRestorable(directory, item);
      // Always under the managed root, whatever the stored path says.
      const target = join(this.root, safePathSegment(item.taskId), worktreeFolder(item.path));
      plan.push({ item, source: directory.path, target, ready: await this.isReady(directory.path, target, item.branch) });
    }
    const created: typeof plan = [];
    try {
      for (const entry of plan) {
        if (entry.ready) continue;
        await mkdir(resolve(entry.target, ".."), { recursive: true });
        await this.checkout(entry.source, entry.target, [entry.target, entry.item.branch], null, signal);
        created.push(entry);
      }
    } catch (error) {
      for (const entry of created) await this.discard(entry.source, entry.target, false, null);
      throw error;
    }
    return plan.map(({ item, target }) => ({ ...item, path: target, createdAt: new Date().toISOString() }));
  }

  /** The branch must still exist and still contain the commit it started from. A deleted branch is never created again. */
  private async assertRestorable(directory: LocalProjectDirectory, item: TaskWorktree): Promise<void> {
    const unsafe = (reason: string) => new Error(`A copia separada em ${directory.name} nao pode ser recriada com seguranca: ${reason} A pasta original nao foi usada; crie uma nova tarefa para continuar.`);
    if (!item.baseCommit || !/^[0-9a-f]{7,64}$/i.test(item.baseCommit)) throw unsafe("o commit de origem nao foi registrado.");
    const tip = await this.run(directory.path, ["rev-parse", "--verify", "--quiet", `refs/heads/${item.branch}^{commit}`]).then((text) => text.trim(), () => "");
    if (!tip) throw unsafe(`a branch ${item.branch} nao existe mais.`);
    try { await this.run(directory.path, ["merge-base", "--is-ancestor", item.baseCommit, tip]); }
    catch { throw unsafe(`a branch ${item.branch} foi reescrita e nao contem mais o commit de origem da tarefa.`); }
  }

  /** True for the checkout left by an interrupted attempt. Anything else in that folder is not ours to touch. */
  private async isReady(source: string, target: string, branch: string): Promise<boolean> {
    if (!existsSync(target)) return false;
    if (existsSync(join(target, ".git"))) {
      const commonDirectory = async (cwd: string) => canonical(resolve(cwd, (await this.run(cwd, ["rev-parse", "--git-common-dir"])).trim()));
      const same = await Promise.all([commonDirectory(source), commonDirectory(target), this.run(target, ["symbolic-ref", "HEAD"])])
        .then(([expected, actual, head]) => expected === actual && head.trim() === `refs/heads/${branch}`, () => false);
      if (same) return true;
    } else if (!(await readdir(target).catch(() => [""])).length) return false;
    throw new Error(`A pasta ${target} ja tem outro conteudo; mova-o antes de continuar a tarefa. Nada foi alterado.`);
  }

  private async checkout(source: string, target: string, args: readonly string[], created: { branch: string; baseCommit: string } | null, signal?: AbortSignal): Promise<void> {
    const targetExisted = existsSync(target);
    const emptyHooksDirectory = await mkdtemp(join(tmpdir(), "eleazar-empty-git-hooks-"));
    try {
      await this.run(source, ["-c", `core.hooksPath=${emptyHooksDirectory}`, "worktree", "add", ...args], signal);
    } catch (error) {
      // A partial checkout would be mistaken for a ready worktree by the next attempt.
      await this.discard(source, target, targetExisted, created);
      throw error;
    } finally {
      await rm(emptyHooksDirectory, { recursive: true, force: true });
    }
  }

  /** Undoes only what a failed attempt created. Best effort: the original error is what matters to the operator. */
  private async discard(source: string, target: string, targetExisted: boolean, created: { branch: string; baseCommit: string } | null): Promise<void> {
    const attempt = (args: readonly string[]) => this.run(source, args).catch(() => undefined);
    if (!targetExisted) {
      // Forced twice, because Git keeps a worktree locked while it is being created.
      const remove = ["worktree", "remove", "--force", "--force", target];
      await attempt(remove);
      await rm(target, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
      // Drops only this worktree's record; `prune` would also drop the user's own offline worktrees.
      await attempt(remove);
    }
    // Git deletes the branch only while it still points at the commit it was created from.
    if (created) await attempt(["update-ref", "-d", `refs/heads/${created.branch}`, created.baseCommit]);
  }

  /** Git itself refuses to remove a worktree with uncommitted changes; the branch is kept. */
  async remove(worktree: TaskWorktree, sourcePath: string): Promise<void> {
    if (!existsSync(worktree.path)) { await this.run(sourcePath, ["worktree", "prune"]); return; }
    try { await this.run(sourcePath, ["worktree", "remove", worktree.path]); }
    catch { throw new Error("A worktree tem alteracoes sem commit ou esta em uso; faca commit ou descarte as alteracoes antes de remover."); }
  }
}

export type GitRunner = (cwd: string, args: readonly string[], signal?: AbortSignal) => Promise<string>;

/** `eleazar/<titulo>-<id curto>`: readable, unique per task and always a valid ref name. */
export function taskBranchName(task: Pick<ControlRoomTask, "id" | "title">): string {
  return `eleazar/${slug(task.title, 40)}-${slug(task.id, 8)}`;
}

function slug(value: string, maxLength: number): string {
  const text = value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").slice(0, maxLength).replace(/^-+|-+$/g, "");
  return text || "tarefa";
}

function safePathSegment(value: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error("Identificador de task invalido para worktree.");
  return value;
}

function worktreeFolder(path: string): string {
  const name = basename(path);
  if (!/^\d+-[a-z0-9-]+$/.test(name)) throw new Error("O registro da copia separada desta tarefa e invalido.");
  return name;
}

function canonical(path: string): string {
  let actual: string;
  try { actual = realpathSync.native(path); } catch { actual = path; }
  return process.platform === "win32" ? actual.toLowerCase() : actual;
}
