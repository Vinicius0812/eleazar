import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { TaskWorktree } from "../core/control-room.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import { conflict } from "../core/errors.js";
import type { GitRunner, GitWorktreeProvisioner } from "../core/git-worktree-provisioner.js";
import type { GoalWorktree, GoalWorktreeStore, GoalWorktreeView } from "../core/goal-isolation-types.js";
import type { Goal } from "../core/goal-types.js";
import { checkedPath } from "./file-explorer.js";

export interface GoalWorktreesOptions {
  service: ControlRoomService;
  store: GoalWorktreeStore;
  git: GitRunner;
  /** Its root must belong only to goals. Absent: no checkout is created, but the recorded ones are still required. */
  provisioner?: Pick<GitWorktreeProvisioner, "prepare" | "release">;
  now?: () => Date;
}

/** State of every changed, new or ignored file, and of the commit, at one moment. */
export type WorktreeSnapshot = ReadonlyMap<string, string>;

/** The recorded checkout can no longer be trusted. Apart from other refusals, because it also ends the turn. */
export class GoalIsolationError extends Error { readonly statusCode = 409; }

const lost = () => new GoalIsolationError("O isolamento da meta foi perdido: a worktree registrada sumiu, foi trocada, bloqueada ou saiu da branch dela. Nada foi enviado nem recriado, e a pasta original não será usada. Guarde o trabalho parcial da branch e crie outra meta para continuar.");
// Neither the hooks of the repository nor its index are touched by a reading.
const status = ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain", "-z"];

/**
 * One checkout for each goal and registered folder, kept between the steps, the pauses and the restarts. It never removes,
 * cleans, resets or recreates a recorded checkout.
 */
export class GoalWorktrees {
  constructor(private readonly options: GoalWorktreesOptions) {}

  /** Creates it from the current commit, or checks the recorded one. The changes not committed by the operator stay where they are. */
  async ensure({ id: goalId, definition }: Goal, directoryId: string, signal: AbortSignal): Promise<GoalWorktree> {
    const { service, store, provisioner, git } = this.options;
    const known = this.locate(goalId, directoryId);
    if (known) {
      await this.#assertHistory(known, signal);
      return known;
    }
    const project = service.getProject(definition.projectId);
    const directory = project?.directories.find(({ id }) => id === directoryId);
    if (!provisioner) throw conflict("As worktrees estão desligadas neste host, e uma meta nunca escreve na pasta original.");
    if (!project || !directory?.isGitRepository) throw conflict("Etapas com escrita exigem uma pasta cadastrada que seja um repositório Git.");
    let prepared: TaskWorktree[] | null = null;
    try {
      if ((await git(directory.path, ["rev-parse", "--show-prefix"], signal)).trim()) throw conflict("A pasta cadastrada precisa ser a raiz do repositório Git.");
      const sourceDirty = (await git(directory.path, [...status, "--untracked-files=normal"], signal)) !== "";
      prepared = await provisioner.prepare(project, { id: goalId, title: `meta ${definition.title}` }, [directory], signal);
      const { path, branch, baseCommit } = prepared[0]!;
      const found = inspect(path);
      if (!baseCommit || found.head !== `ref: refs/heads/${branch}`) throw lost();
      const worktree: GoalWorktree = { goalId, directoryId, path: found.path, branch, baseCommit, repository: found.repository, identity: found.identity,
        sourceDirty, createdAt: (this.options.now?.() ?? new Date()).toISOString() };
      store.recordGoalWorktree(worktree);
      return worktree;
    } catch (error) {
      // Only what this call created and nobody used. Whatever cannot be proven to be so is kept.
      if (prepared) await provisioner.release(prepared).catch(() => undefined);
      if (error instanceof Error && "statusCode" in error) throw error;
      // Git and the provisioner quote absolute paths.
      throw conflict("Não foi possível preparar a worktree da meta, e nada foi enviado. Confira se o repositório tem um commit e se a branch e a pasta da meta não estão em uso.");
    }
  }

  /** Null when the goal never had one. Synchronous, so that it can run before each action. Throws when it is not the recorded one. */
  locate(goalId: string, directoryId: string): GoalWorktree | null {
    const worktree = this.options.store.getGoalWorktree(goalId, directoryId);
    if (worktree) assertPhysical(worktree);
    return worktree;
  }

  /** Every checkout of the goal, with its history. */
  async assertIntact(goalId: string, signal?: AbortSignal): Promise<void> {
    for (const worktree of this.options.store.listGoalWorktrees(goalId)) {
      assertPhysical(worktree);
      await this.#assertHistory(worktree, signal);
    }
  }

  view(goalId: string): GoalWorktreeView[] {
    return this.options.store.listGoalWorktrees(goalId).map((worktree) => {
      const { directoryId, path, branch, baseCommit, sourceDirty, createdAt } = worktree;
      let issue: string | null = null;
      try { assertPhysical(worktree); } catch (error) { issue = (error as Error).message; }
      return { directoryId, path, branch, baseCommit, sourceDirty, createdAt, issue };
    });
  }

  async snapshot(worktree: GoalWorktree): Promise<WorktreeSnapshot> {
    const { git } = this.options;
    assertPhysical(worktree);
    const found = new Map([["", (await git(worktree.path, ["rev-parse", "HEAD"])).trim()]]);
    const listed = await git(worktree.path, [...status, "--no-renames", "--ignored", "--untracked-files=all", "--ignore-submodules=none"]);
    for (const entry of listed.split("\0")) {
      const path = entry.slice(3);
      if (path) found.set(path, stampOf(join(worktree.path, path)));
    }
    // Git must have answered about this checkout, and not about one that replaced it meanwhile.
    assertPhysical(worktree);
    return found;
  }

  async #assertHistory({ path, baseCommit }: GoalWorktree, signal?: AbortSignal): Promise<void> {
    try { await this.options.git(path, ["merge-base", "--is-ancestor", baseCommit, "HEAD"], signal); }
    catch { throw lost(); }
  }
}

/** Paths whose state differs. The empty one is the commit. */
export function changedPaths(before: WorktreeSnapshot, after: WorktreeSnapshot): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path));
}

function assertPhysical({ path, branch, repository, identity }: GoalWorktree): void {
  let found: ReturnType<typeof inspect>;
  try { found = inspect(path); } catch { throw lost(); }
  if (found.identity !== identity || found.repository !== repository || found.head !== `ref: refs/heads/${branch}`) throw lost();
}

/** Reads the links between the folder and its repository without running Git. Both sides must name each other. */
function inspect(folder: string): { path: string; identity: string; repository: string; head: string } {
  const { absolute, rootIdentity } = checkedPath(folder, []);
  const pointer = join(absolute, ".git");
  const info = lstatSync(pointer);
  if (!info.isFile() || info.nlink !== 1) throw new Error("Ponteiro do Git inválido.");
  const real = (path: string) => realpathSync.native(path);
  const text = (path: string) => readFileSync(path, "utf8").trim();
  const link = /^gitdir: (.+)$/.exec(text(pointer))?.[1];
  if (!link) throw new Error("Ponteiro do Git inválido.");
  const record = real(resolve(absolute, link));
  const repository = real(resolve(record, text(join(record, "commondir"))));
  if (real(resolve(record, text(join(record, "gitdir")))) !== real(pointer) || dirname(record) !== real(join(repository, "worktrees")) || existsSync(join(record, "locked"))) {
    throw new Error("Registro da worktree inválido.");
  }
  return { path: absolute, identity: rootIdentity, repository, head: text(join(record, "HEAD")) };
}

function stampOf(path: string): string {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return info ? [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(":") : "ausente";
}
