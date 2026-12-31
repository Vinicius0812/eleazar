import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { ControlRoomTask, LocalProject, LocalProjectDirectory, TaskWorktree } from "./control-room.js";
import { PreservedCheckoutError, type WorktreeProvisioner } from "./control-room-service.js";

/**
 * Creates one local worktree per scope directory, all on a branch dedicated to the task.
 * Worktrees live under `root`, outside the repositories, and are reused by later turns.
 * It never invokes push, merge, or deploy.
 */
export class GitWorktreeProvisioner implements WorktreeProvisioner {
  private readonly root: string;
  /** What each returned list had to create, so that `release` undoes that and nothing older. */
  private readonly made = new WeakMap<readonly TaskWorktree[], Checkout[]>();
  constructor(root: string, private readonly run: GitRunner) { this.root = resolve(root); }

  /** Every folder is verified before the first checkout, and a failure undoes the checkouts made here. */
  async prepare(_project: LocalProject, task: Pick<ControlRoomTask, "id" | "title">, directories: readonly LocalProjectDirectory[], signal?: AbortSignal): Promise<TaskWorktree[]> {
    const branch = taskBranchName(task);
    const taskRoot = join(this.root, safePathSegment(task.id));
    const plan: Array<PlannedCheckout & { directoryId: string; baseCommit: string }> = [];
    for (const [index, directory] of directories.entries()) {
      const target = join(taskRoot, `${index}-${slug(directory.name, 24)}`);
      let head: string;
      try { head = (await this.run(directory.path, ["rev-parse", "HEAD"])).trim(); }
      catch { throw new Error(`O repositorio ${directory.name} ainda nao tem commits; crie um commit inicial para isolar a tarefa em uma branch.`); }
      const tip = await this.run(directory.path, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then((text) => text.trim(), () => null);
      const branchExists = tip !== null;
      // The user's HEAD may have moved since an interrupted attempt created this branch: its base is where both meet.
      const baseCommit = branchExists ? await this.commonBase(directory, branch) : head;
      plan.push({ directoryId: directory.id, baseCommit, source: directory.path, target, branch, head: tip ?? head,
        ready: await this.isReady(directory.path, target, branch),
        args: branchExists ? [target, branch] : ["-b", branch, target, baseCommit],
        createdBranch: !branchExists });
    }
    const made = await this.checkoutAll(plan, signal);
    const worktrees = plan.map(({ directoryId, target, baseCommit }): TaskWorktree =>
      ({ taskId: task.id, directoryId, path: target, branch, baseCommit, createdAt: new Date().toISOString() }));
    this.made.set(worktrees, made);
    return worktrees;
  }

  private async commonBase(directory: LocalProjectDirectory, branch: string): Promise<string> {
    try { return (await this.run(directory.path, ["merge-base", "HEAD", `refs/heads/${branch}`])).trim(); }
    catch { throw new Error(`A branch ${branch} ja existe em ${directory.name} sem historico em comum com a pasta atual. Nada foi alterado; renomeie essa branch ou crie uma nova tarefa.`); }
  }

  /**
   * Undoes the checkouts one `prepare` or `restore` call created, when they could not be recorded. No agent ran in
   * them, but another program may have written there: such a folder is kept, and the rejection names it.
   */
  async release(prepared: readonly TaskWorktree[]): Promise<void> {
    const made = this.made.get(prepared) ?? [];
    this.made.delete(prepared);
    const kept = await this.undo(made);
    if (kept.length) throw new PreservedCheckoutError(kept.join(" "));
  }

  private async checkoutAll(plan: readonly PlannedCheckout[], signal?: AbortSignal): Promise<Checkout[]> {
    const made: Checkout[] = [];
    try {
      for (const entry of plan) {
        if (entry.ready) continue;
        if (signal?.aborted) throw new Error("Preparacao cancelada.");
        await mkdir(resolve(entry.target, ".."), { recursive: true });
        await this.checkout(entry, signal);
        made.push(entry);
      }
      return made;
    } catch (error) {
      throw withKept(error, await this.undo(made));
    }
  }

  /** Tries every folder and returns one message for each that had to be kept. */
  private async undo(made: readonly Checkout[], interrupted = false): Promise<string[]> {
    const kept: string[] = [];
    for (const entry of [...made].reverse()) {
      try { await this.discard(entry, interrupted); }
      catch (error) {
        kept.push(`A pasta ${entry.target} precisa de recuperacao manual: ${error instanceof Error ? error.message : String(error)} O conteudo incerto foi mantido; confira-o, guarde o que precisar e remova essa worktree antes de tentar de novo.`);
      }
    }
    return kept;
  }

  exists(worktree: TaskWorktree): boolean { return existsSync(worktree.path); }

  /** Everything is verified before the first checkout, and a failure undoes the checkouts made here. */
  async restore(recorded: readonly TaskWorktree[], directories: readonly LocalProjectDirectory[], signal?: AbortSignal): Promise<TaskWorktree[]> {
    const plan: Array<PlannedCheckout & { item: TaskWorktree }> = [];
    for (const item of recorded) {
      const directory = directories.find((candidate) => candidate.id === item.directoryId);
      if (!directory) throw new Error("Uma pasta da tarefa nao pertence mais ao projeto; a copia separada nao pode ser recriada.");
      const head = await this.restorableTip(directory, item);
      // Always under the managed root, whatever the stored path says.
      const target = join(this.root, safePathSegment(item.taskId), worktreeFolder(item.path));
      plan.push({ item, source: directory.path, target, branch: item.branch, head, ready: await this.isReady(directory.path, target, item.branch),
        args: [target, item.branch], createdBranch: false });
    }
    const made = await this.checkoutAll(plan, signal);
    const worktrees = plan.map(({ item, target }): TaskWorktree => ({ ...item, path: target, createdAt: new Date().toISOString() }));
    this.made.set(worktrees, made);
    return worktrees;
  }

  /** The branch must still exist and still contain the commit it started from. A deleted branch is never created again. */
  private async restorableTip(directory: LocalProjectDirectory, item: TaskWorktree): Promise<string> {
    const unsafe = (reason: string) => new Error(`A copia separada em ${directory.name} nao pode ser recriada com seguranca: ${reason} A pasta original nao foi usada; crie uma nova tarefa para continuar.`);
    if (!item.baseCommit || !/^[0-9a-f]{7,64}$/i.test(item.baseCommit)) throw unsafe("o commit de origem nao foi registrado.");
    const tip = await this.run(directory.path, ["rev-parse", "--verify", "--quiet", `refs/heads/${item.branch}^{commit}`]).then((text) => text.trim(), () => "");
    if (!tip) throw unsafe(`a branch ${item.branch} nao existe mais.`);
    try { await this.run(directory.path, ["merge-base", "--is-ancestor", item.baseCommit, tip]); }
    catch { throw unsafe(`a branch ${item.branch} foi reescrita e nao contem mais o commit de origem da tarefa.`); }
    return tip;
  }

  /** True for the checkout left by an interrupted attempt. Anything else in that folder is not ours to touch. */
  private async isReady(source: string, target: string, branch: string): Promise<boolean> {
    if (!existsSync(target)) return false;
    if (existsSync(join(target, ".git"))) {
      const same = await Promise.all([this.commonDirectory(source), this.commonDirectory(target), this.run(target, ["symbolic-ref", "HEAD"])])
        .then(([expected, actual, head]) => expected === actual && head.trim() === `refs/heads/${branch}`, () => false);
      if (same) {
        // Git locks a worktree while creating it, and `clear` while deleting its files: the content may be incomplete.
        const gitDirectory = resolve(target, (await this.run(target, ["rev-parse", "--git-dir"])).trim());
        if (existsSync(join(gitDirectory, "locked"))) {
          throw new Error(`A worktree ${target} esta bloqueada ou incompleta. Confira o conteudo, guarde o que precisar e remova essa worktree antes de continuar a tarefa. Nada foi alterado.`);
        }
        return true;
      }
    } else if (!(await readdir(target).catch(() => [""])).length) return false;
    throw new Error(`A pasta ${target} ja tem outro conteudo; mova-o antes de continuar a tarefa. Nada foi alterado.`);
  }

  private async commonDirectory(cwd: string): Promise<string> {
    return canonical(resolve(cwd, (await this.run(cwd, ["rev-parse", "--git-common-dir"])).trim()));
  }

  private async checkout(entry: PlannedCheckout, signal?: AbortSignal): Promise<void> {
    const emptyHooksDirectory = await mkdtemp(join(tmpdir(), "eleazar-empty-git-hooks-"));
    try {
      await this.run(entry.source, ["-c", `core.hooksPath=${emptyHooksDirectory}`, "worktree", "add", ...entry.args], signal);
    } catch (error) {
      throw withKept(error, await this.undo([entry], true));
    } finally {
      await rmdir(emptyHooksDirectory).catch(() => undefined);
    }
  }

  /**
   * Undoes what an attempt created. The folder was absent or empty before it, but another program may have written
   * there since, so nothing is deleted before `clear` proves that the content came from the checkout.
   * `interrupted` means `git worktree add` itself did not finish.
   */
  private async discard(entry: Checkout, interrupted: boolean): Promise<void> {
    const { source, target, branch, head, createdBranch } = entry;
    const expected = canonical(target);
    const records = await this.records(source);
    const record = records.find((item) => item.path === expected);
    const present = existsSync(target);
    if (present) {
      if ((await readdir(target)).length) await this.clear(entry, record, interrupted);
      else await patiently(() => rmdir(target));
    }
    // Drops only this worktree's record; `prune` would also drop the user's own offline worktrees. With the folder
    // gone Git has no file to delete, and it refuses if one appeared again. A lock is overridden only on a folder removed here.
    if (record && belongsTo(record, branch, head)) {
      await this.run(source, ["worktree", "remove", "--force", ...(present ? ["--force"] : []), target]);
    }
    // Git deletes the branch only while it still points at the commit it was created from.
    if (createdBranch && !records.some((item) => item !== record && item.branch === `refs/heads/${branch}`)) {
      await this.run(source, ["update-ref", "-d", `refs/heads/${branch}`, head]).catch(() => undefined);
    }
  }

  /**
   * Deletes a checkout file by file, after proving that it is the one made here and holds nothing else. Folders are
   * only removed when empty, so a file created meanwhile stops the removal instead of being lost.
   */
  private async clear({ source, target, branch, head }: Checkout, record: WorktreeRecord | undefined, interrupted: boolean): Promise<void> {
    const gitDirectory = await this.linkedGitDirectory(source, target);
    if (!record || !gitDirectory) throw new Error("ela nao e uma worktree criada por esta tentativa.");
    // Git holds this lock until the checkout is complete. Any other combination is someone else's worktree or lock.
    if (existsSync(join(gitDirectory, "locked")) !== interrupted) throw new Error("o bloqueio da worktree nao corresponde ao desta tentativa.");
    const settled = record.branch !== null && record.head === head;
    if (!belongsTo(record, branch, head) || !(settled || interrupted)) throw new Error("a branch ou o commit da worktree mudou.");
    // An interrupted checkout may have no index yet, so its files are compared with the commit below instead.
    if (!interrupted && await this.run(target, ["status", "--porcelain", "--ignored", "--untracked-files=all", "--ignore-submodules=none"])) {
      throw new Error("ela tem arquivos alterados, novos ou ignorados pelo Git.");
    }
    const { files, folders } = await this.checkedOutContent(source, target, head);
    if (interrupted) await this.assertUnchanged(target, files);
    // From here the content is incomplete: the lock keeps a later attempt from reusing it if a deletion fails.
    if (!interrupted) await this.run(source, ["worktree", "lock", "--reason", "eleazar: remocao em andamento", target]);
    for (const { path } of files) await patiently(() => unlink(join(target, path)));
    for (const path of folders) await patiently(() => rmdir(join(target, path)));
    if ((await readdir(target)).some((name) => name !== ".git")) throw new Error("outro programa criou arquivos nela durante a remocao.");
    await patiently(() => unlink(join(target, ".git")));
    await patiently(() => rmdir(target));
  }

  /** Files and folders on disk, deepest folders first. Rejects when one of them is not part of the commit. */
  private async checkedOutContent(source: string, target: string, head: string): Promise<{ files: TrackedFile[]; folders: string[] }> {
    const tracked = new Map<string, string>();
    const expectedFolders = new Set<string>();
    for (const line of (await this.run(source, ["ls-tree", "-r", "-z", "--full-tree", head])).split("\0")) {
      const match = /^\d+ (\w+) ([0-9a-f]+)\t([\s\S]+)$/.exec(line);
      if (!match) continue;
      const [, type, hash, path] = match as unknown as [string, string, string, string];
      // A submodule is checked out as an empty folder.
      if (type === "commit") expectedFolders.add(path); else tracked.set(path, hash);
      for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) expectedFolders.add(path.slice(0, end));
    }
    const files: TrackedFile[] = [];
    const folders: string[] = [];
    const visit = async (parent: string): Promise<void> => {
      for (const item of await readdir(join(target, parent), { withFileTypes: true })) {
        const path = parent ? `${parent}/${item.name}` : item.name;
        if (path === ".git") continue;
        const hash = tracked.get(path);
        if (item.isDirectory() && expectedFolders.has(path)) { await visit(path); folders.push(path); }
        else if (!item.isDirectory() && hash) files.push({ path, hash });
        else throw new Error(`${path} nao faz parte do commit da tarefa.`);
      }
    };
    await visit("");
    return { files, folders };
  }

  /** Compares each file with the commit, applying the repository's own conversions (line endings, filters). */
  private async assertUnchanged(target: string, files: readonly TrackedFile[]): Promise<void> {
    for (let start = 0; start < files.length;) {
      // Small batches, because Windows limits the length of a command line.
      let end = start;
      for (let length = 0; end < files.length && (end === start || length + files[end]!.path.length < 8_000); end += 1) length += files[end]!.path.length + 3;
      const batch = files.slice(start, end);
      const hashes = (await this.run(target, ["hash-object", "--", ...batch.map((file) => file.path)])).trim().split(/\r?\n/);
      const changed = batch.find((file, index) => file.hash !== hashes[index]);
      if (changed) throw new Error(`${changed.path} esta incompleto ou foi alterado.`);
      start = end;
    }
  }

  /** The Git directory of `target`, only when it is a linked worktree of `source`. */
  private async linkedGitDirectory(source: string, target: string): Promise<string | null> {
    const link = /^gitdir: (.+)$/m.exec(await readFile(join(target, ".git"), "utf8").catch(() => ""))?.[1]?.trim();
    if (!link) return null;
    const gitDirectory = resolve(target, link);
    return canonical(dirname(dirname(gitDirectory))) === await this.commonDirectory(source) ? gitDirectory : null;
  }

  /** Rejects, without changing anything, when `remove` would refuse this worktree. */
  async checkRemovable(worktree: TaskWorktree, sourcePath: string): Promise<void> {
    if (!existsSync(worktree.path)) return;
    if (!await this.isRegistered(sourcePath, worktree.path)) {
      throw new Error(`A pasta ${worktree.path} nao e mais uma worktree deste repositorio. Confira o conteudo e apague a pasta para concluir a remocao.`);
    }
    const gitDirectory = resolve(worktree.path, (await this.run(worktree.path, ["rev-parse", "--git-dir"])).trim());
    const entries = (await this.run(worktree.path, ["status", "--porcelain", "-z", "--ignored", "--untracked-files=normal", "--ignore-submodules=none"]))
      .split("\0").filter(Boolean);
    const ignored = entries.filter((entry) => entry.startsWith("!! ")).map((entry) => entry.slice(3));
    if (entries.length > ignored.length || existsSync(join(gitDirectory, "locked"))) throw new Error(removalRefused);
    // Git would delete these without asking, and they exist nowhere else.
    if (ignored.length) {
      const more = ignored.length > 3 ? ` e mais ${ignored.length - 3}` : "";
      throw new Error(`A worktree ${worktree.path} tem arquivos ignorados pelo Git (${ignored.slice(0, 3).join(", ")}${more}), que seriam perdidos. Guarde o que precisar e apague-os antes de remover.`);
    }
  }

  /** Git itself refuses to remove a worktree with uncommitted changes; the branch is kept. */
  async remove(worktree: TaskWorktree, sourcePath: string): Promise<void> {
    if (!existsSync(worktree.path)) { await this.run(sourcePath, ["worktree", "prune"]); return; }
    await this.checkRemovable(worktree, sourcePath);
    try { await this.run(sourcePath, ["worktree", "remove", worktree.path]); }
    catch {
      if (await this.isRegistered(sourcePath, worktree.path).catch(() => true)) throw new Error(removalRefused);
      // Git already dropped the worktree, but a program held one of its files or created another. Only empty folders go.
      try { await removeEmptyFolders(worktree.path); }
      catch { throw new Error(`A worktree foi removida do Git, mas a pasta ${worktree.path} ainda tem arquivos ou esta em uso. Feche os programas que a usam, confira o conteudo, apague a pasta e tente de novo.`); }
    }
  }

  private async isRegistered(source: string, target: string): Promise<boolean> {
    const expected = canonical(target);
    return (await this.records(source)).some((record) => record.path === expected);
  }

  private async records(source: string): Promise<WorktreeRecord[]> {
    return (await this.run(source, ["worktree", "list", "--porcelain"])).split(/\r?\n\r?\n/).flatMap((block) => {
      const lines = block.split(/\r?\n/);
      const field = (name: string) => lines.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1);
      const path = field("worktree");
      return path ? [{ path: canonical(path), head: field("HEAD") ?? "", branch: field("branch") ?? null }] : [];
    });
  }
}

/** One worktree as the repository records it; `path` is canonical. */
interface WorktreeRecord { path: string; head: string; branch: string | null }
interface TrackedFile { path: string; hash: string }

/** On the task's branch, or still without a branch because Git stopped before setting it. */
function belongsTo(record: WorktreeRecord, branch: string, head: string): boolean {
  return record.branch === null ? record.head === head || /^0*$/.test(record.head) : record.branch === `refs/heads/${branch}`;
}

function withKept(error: unknown, kept: readonly string[]): unknown {
  return kept.length ? new PreservedCheckoutError([error instanceof Error ? error.message : String(error), ...kept].join(" ")) : error;
}

/** Windows may hold a file for a moment after the program using it ended. */
async function patiently(operation: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try { return await operation(); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (code === "ENOENT") return;
      if (attempt > 5 || !["EBUSY", "EPERM", "EACCES"].includes(code)) throw error;
      await delay(attempt * 100);
    }
  }
}

async function removeEmptyFolders(path: string): Promise<void> {
  if (!existsSync(path)) return;
  for (const item of await readdir(path, { withFileTypes: true })) if (item.isDirectory()) await removeEmptyFolders(join(path, item.name));
  await patiently(() => rmdir(path));
}

/** One folder checked out by an attempt: `head` is the commit it starts at, and `createdBranch` tells if the attempt made the branch. */
interface Checkout { source: string; target: string; branch: string; head: string; createdBranch: boolean }
/** `ready` marks the valid checkout of an earlier attempt, which is reused and never undone. */
interface PlannedCheckout extends Checkout { args: readonly string[]; ready: boolean }

const removalRefused = "A worktree tem alteracoes sem commit ou esta em uso; faca commit ou descarte as alteracoes antes de remover.";

/**
 * Runs one Git command. A `worktree add` stopped by `signal` must keep the record and the lock of what it created:
 * they are the evidence `discard` needs, and without them the folder is kept for manual recovery.
 */
export type GitRunner =(cwd: string, args: readonly string[], signal?: AbortSignal) => Promise<string>;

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
  try { actual = realpathSync.native(path); }
  // A missing folder is compared through its nearest existing parent, which may be a link or a short Windows name.
  catch { actual = dirname(path) === path ? path : join(canonical(dirname(path)), basename(path)); }
  return process.platform === "win32" ? actual.toLowerCase() : actual;
}
