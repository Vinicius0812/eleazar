import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { TaskWorktree } from "../core/control-room.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import { conflict, statusError } from "../core/errors.js";
import type { GitRunner, GitWorktreeProvisioner } from "../core/git-worktree-provisioner.js";
import type { GoalWorktree, GoalWorktreeChange, GoalWorktreeState, GoalWorktreeStore, GoalWorktreeView } from "../core/goal-isolation-types.js";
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

  /** The recorded checkout, proven to be the same one and with its history. */
  async intact(goalId: string, directoryId: string): Promise<GoalWorktree> {
    const worktree = this.locate(goalId, directoryId);
    if (!worktree) throw statusError("Esta meta não tem worktree nesta pasta.", 404);
    await this.#assertHistory(worktree);
    return worktree;
  }

  /** Whether it is as the goal last recorded it. Null without a record. Unlike `assertUnchanged`, it writes nothing. */
  async matchesRecord(worktree: GoalWorktree): Promise<boolean | null> {
    const trusted = this.options.store.latestGoalWorktreeState(worktree.goalId, worktree.directoryId, true);
    return trusted && trusted.digest === digestOf(await this.snapshot(worktree));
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

  /** Before going on with a goal: each checkout must be as the last send, or the operator, left it. Sends and changes nothing. */
  async assertUnchanged(goalId: string, runId: string): Promise<void> {
    for (const worktree of this.options.store.listGoalWorktrees(goalId)) this.#compare(worktree, runId, digestOf(await this.snapshot(worktree)));
  }

  /** What was seen right before or after a send becomes the reference. Before it, a change nobody accepted refuses the send. */
  observed(worktree: GoalWorktree, { runId, attemptId }: { runId: string; attemptId: string }, kind: "before_send" | "after_send", snapshot: WorktreeSnapshot): void {
    const digest = digestOf(snapshot);
    if (kind === "before_send") this.#compare(worktree, runId, digest);
    this.#record(worktree, { runId, attemptId, kind, digest });
  }

  /** Changes found and not accepted yet. */
  changes(goalId: string): GoalWorktreeChange[] {
    const { store } = this.options;
    return store.listGoalWorktrees(goalId).flatMap(({ directoryId }) => {
      const last = store.latestGoalWorktreeState(goalId, directoryId, false);
      return last?.kind === "changed" ? [{ directoryId, digest: last.digest, foundAt: last.at }] : [];
    });
  }

  /** The operator looked at exactly these changes. Anything different by the next check is another change. */
  accept(goalId: string, runId: string, changes: readonly GoalWorktreeChange[]): void {
    for (const { directoryId, digest } of changes) this.#record({ goalId, directoryId }, { runId, attemptId: null, kind: "accepted", digest });
  }

  #compare(worktree: GoalWorktree, runId: string, digest: string): void {
    const { goalId, directoryId } = worktree;
    const { store } = this.options;
    const trusted = store.latestGoalWorktreeState(goalId, directoryId, true);
    // Goals from before the checkpoints have no reference until their next send.
    if (!trusted) return;
    const last = store.latestGoalWorktreeState(goalId, directoryId, false)!;
    if (trusted.digest === digest) {
      // It went back to the reference: nothing is left to accept.
      if (last.kind === "changed") this.#record(worktree, { runId, attemptId: null, kind: "accepted", digest });
      return;
    }
    if (last.kind !== "changed" || last.digest !== digest) this.#record(worktree, { runId, attemptId: null, kind: "changed", digest });
    throw conflict("A worktree da meta mudou fora do Eleazar desde o último ponto registrado. Nada foi enviado nem desfeito. Confira os arquivos e aceite a mudança ao retomar.");
  }

  #record({ goalId, directoryId }: Pick<GoalWorktree, "goalId" | "directoryId">, state: Omit<GoalWorktreeState, "goalId" | "directoryId" | "at">): void {
    this.options.store.recordGoalWorktreeState({ goalId, directoryId, ...state, at: (this.options.now?.() ?? new Date()).toISOString() });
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

/** One value for the whole checkout, so no name of a file is stored. */
const digestOf = (snapshot: WorktreeSnapshot) => createHash("sha256").update(JSON.stringify([...snapshot].sort(([a], [b]) => a < b ? -1 : 1))).digest("hex");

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
