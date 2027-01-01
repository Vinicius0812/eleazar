import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { runProcess } from "../adapters/process-runner.js";
import { turnAutonomy } from "../core/autonomy.js";
import type { ControlRoomStore, ProjectGitHistory } from "../core/control-room.js";
import { gitEnvironment } from "../core/git-environment.js";
import { parseNameStatus, safeSegments } from "./file-explorer.js";
import type { ProjectAreas } from "./project-areas.js";

const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const blocked = () => new Error("A operação contém caminhos ou commits que não puderam ser autorizados nesta Área.");

/** Whether the operation would run a hook found in this folder. Throws when that cannot be known. */
export function hasActiveHooks(folder: string, kind: "commit" | "push"): boolean {
  const names = kind === "push" ? ["pre-push"] :
    ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "post-index-change", "reference-transaction"];
  return names.some((name) => {
    try { accessSync(resolve(folder, name), constants.X_OK); return true; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR" || (code === "EACCES" && process.platform !== "win32")) return false;
      throw blocked();
    }
  });
}

/** A Git object is always inspected from the repository root, never from a possibly nested repository. */
export class AreaGit {
  readonly fingerprint: string;
  readonly prefix: string;
  constructor(readonly repo: string, readonly projectId: string, readonly directoryId: string, readonly id: string,
    private readonly areas: ProjectAreas, private readonly store: ControlRoomStore) {
    const scope = areas.executionScope(projectId, id);
    if (scope.area.directoryId !== directoryId || realpathSync.native(resolve(repo, scope.area.path)) !== scope.path) throw blocked();
    this.prefix = scope.area.path + "/";
    this.fingerprint = JSON.stringify([id, this.prefix, scope.identity, turnAutonomy(store, projectId, "scope", id)]);
  }

  assertCurrent = () => {
    const current = new AreaGit(this.repo, this.projectId, this.directoryId, this.id, this.areas, this.store);
    if (current.fingerprint !== this.fingerprint) throw new Error("A Área ou suas permissões mudaram. Revise uma nova prévia.");
  };

  async assertPublishable(kind: "commit" | "push") {
    const hooks = (await this.git("rev-parse", "--path-format=absolute", "--git-path", "hooks")).trim();
    if (!hooks || /[\r\n]/.test(hooks)) throw blocked();
    if (hasActiveHooks(hooks, kind)) throw new Error("Há hooks Git ativos. Use a Central Git do projeto para executar as verificações obrigatórias.");
    this.assertCurrent();
  }

  private async git(...args: string[]) {
    const result = await runProcess("git", ["--git-dir=.git", "--no-replace-objects", "--literal-pathspecs", ...args], {
      cwd: this.repo, maxOutputBytes: 2_000_000, timeoutMs: 20_000,
      env: { ...gitEnvironment(), GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" }
    });
    if (result.exitCode !== 0 || result.timedOut || result.stdout.includes("\uFFFD")) throw blocked();
    return result.stdout;
  }

  paths(files: string[], reviewed: boolean) {
    this.assertCurrent();
    return files.map(file => {
      if (!file || safeSegments(file).join("/") !== file) throw blocked();
      const path = this.areas.authorizePath(this.projectId, this.id, file, "read", reviewed, true);
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (entry && !entry.isFile()) throw blocked();
      return this.prefix + file;
    });
  }

  async checkRenames(files: string[]) {
    const names = await this.git("diff", "--no-ext-diff", "--no-textconv", "--name-status", "-z", "-M", "HEAD", "--");
    if (names && !names.endsWith("\0")) throw blocked();
    const selected = new Set(files);
    if (parseNameStatus(names).some(({ path, previousPath }) => previousPath && selected.has(previousPath) !== selected.has(path))) {
      throw new Error("Renomeações exigem os dois caminhos dentro da mesma Área.");
    }
  }

  /** Inspect both sides of every change. A filtered diff alone would hide a rename across the boundary. */
  private async checkTree(commit: string, publish: boolean, parent?: string, selection?: readonly string[]) {
    if (!sha.test(commit) || (parent && !sha.test(parent))) throw blocked();
    const raw = await this.git("diff-tree", "--root", "--no-commit-id", "--no-renames", "--raw", "-r", "-z",
      ...(parent ? [parent] : []), commit, "--");
    const records = raw.split("\0");
    if (records.pop() !== "" || !records.length || records.length % 2) throw blocked();
    for (let i = 0; i < records.length; i += 2) {
      const file = records[i + 1]!;
      const match = /^:(?:000000|100644|100755) (?:000000|100644|100755) [a-f0-9]+ [a-f0-9]+ ([AMD])$/.exec(records[i]!);
      if (!match || !file.startsWith(this.prefix) || (selection && !selection.includes(file))) throw blocked();
      const relative = file.slice(this.prefix.length);
      if (safeSegments(relative).join("/") !== relative) throw blocked();
      this.areas.authorizePath(this.projectId, this.id, relative, "read", publish, true);
      if (publish) this.areas.authorizePath(this.projectId, this.id, relative, match[1] === "A" ? "create" : "edit", true, true);
    }
  }

  async validateCommit(head: string, tree: string | null, files: readonly string[]) {
    if (!tree) throw blocked();
    await this.checkTree(tree, true, head, files);
    this.assertCurrent();
  }

  async validatePush(head: string, tip: string | null, count: number) {
    if (!tip) throw new Error("O push da Área exige uma branch existente no origin.");
    if (!sha.test(tip) || !sha.test(head) || count < 1 || count > 100) throw blocked();
    const rows = (await this.git("rev-list", "--parents", "--reverse", `${tip}..${head}`)).trim().split("\n");
    if (count !== rows.length) throw blocked();
    let previous = tip;
    for (const row of rows) {
      const [commit, parent, ...extra] = row.trim().split(" ");
      if (!commit || parent !== previous || extra.length) throw blocked();
      await this.checkTree(commit, true, parent);
      previous = commit;
    }
    if (previous !== head) throw blocked();
    this.assertCurrent();
  }

  async history(): Promise<ProjectGitHistory> {
    const branch = (await this.git("branch", "--show-current")).trim() || null;
    const commits: ProjectGitHistory["commits"] = [];
    if (branch && !(await this.git("for-each-ref", "--format=%(refname)", `refs/heads/${branch}`)).trim()) {
      this.assertCurrent();
      return { branch, commits };
    }
    const log = await this.git("log", "-30", "--no-merges", "--no-show-signature", "--encoding=UTF-8", "-z",
      "--format=%H%x00%s%x00%an%x00%aI", "HEAD", "--", this.prefix);
    const fields = log.split("\0");
    if (fields.pop() !== "" || fields.length % 4) throw blocked();
    for (let i = 0; i < fields.length; i += 4) {
      const hash = fields[i]!;
      try { await this.checkTree(hash, false); } catch { continue; }
      commits.push({ hash, subject: fields[i + 1]!, author: fields[i + 2]!, date: fields[i + 3]! });
    }
    this.assertCurrent();
    return { branch, commits };
  }
}
