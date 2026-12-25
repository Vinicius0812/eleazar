import { lstat, open, readdir, realpath, unlink } from "node:fs/promises";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, renameSync, type Stats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import { runProcess } from "../adapters/process-runner.js";
import { gitEnvironment } from "../core/git-environment.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import type { ExplorerSaveInput, LocalProjectDirectory, ProjectGitHistory } from "../core/control-room.js";
import { turnAutonomy } from "../core/autonomy.js";
import { areaPathDecision } from "../core/autonomy-rules.js";
import { ProjectAreas } from "./project-areas.js";

/** Git's well-known empty tree: the base of a repository that has no commit yet. */
const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/** Larger repositories (thousands of files) need more than the few seconds a status usually takes. */
const gitTimeoutMs = 60_000;
const maxGitOutputBytes = 16 * 1024 * 1024;
export const maxExplorerEntries = 2_000;
export const maxPreviewBytes = 512 * 1024;
export const maxDiffChars = 400_000;

export type ExplorerChangeKind = "added" | "modified" | "deleted" | "renamed" | "untracked";

export interface ExplorerRoot {
  areaId?: string;
  gitRoot?: string;
  directoryId: string;
  name: string;
  /** Folder the agent works in: the task's worktree, or the project folder when it runs in place. */
  path: string;
  mode: "worktree" | "direct";
  branch: string | null;
  isGitRepository: boolean;
  /** What the diff compares against: the commit the task branch started from, or HEAD in place. */
  base: string | null;
}

export interface ExplorerEntry {
  name: string;
  /** Relative to the root, always with `/`. */
  path: string;
  type: "file" | "directory" | "symlink" | "other";
  size: number | null;
  change: ExplorerChangeKind | null;
  /** For a directory: how many changed files are below it. */
  changedBelow: number;
}

export interface ExplorerListing { root: ExplorerRoot; path: string; entries: ExplorerEntry[]; truncated: boolean; }

export interface ExplorerChange {
  path: string;
  previousPath: string | null;
  kind: ExplorerChangeKind;
  additions: number | null;
  deletions: number | null;
  /** Already changed before the task's first run (the folder is shared with the user in direct mode). */
  preexisting?: boolean;
}

export interface ExplorerSearch { root: ExplorerRoot; query: string; paths: string[]; truncated: boolean; }
export const maxSearchResults = 200;
const maxWalkedEntries = 50_000;
/** Folders a walk of a plain folder skips: dependencies and build output are rarely what one looks for. */
const skippedFolders = new Set([".git", "node_modules", "dist", "build", ".next", "target", "bin", "obj", ".venv", "__pycache__"]);

/** A task id, or the project itself: its own folders, as they are on disk. */
export type ExplorerScope = string | { projectId: string; areaId?: string; reviewed?: boolean };

export interface ExplorerChanges { root: ExplorerRoot; changes: ExplorerChange[]; warnings: string[]; }

export interface ExplorerFile {
  revision: string | null;
  editUnavailable: string | null;
  root: ExplorerRoot;
  path: string;
  exists: boolean;
  size: number | null;
  binary: boolean;
  /** Text of the file, or null for binary, missing or too large files. */
  content: string | null;
  tooLarge: boolean;
  change: ExplorerChange | null;
  /** Unified diff against the base, or null when the file did not change. */
  diff: string | null;
  diffTruncated: boolean;
}

/**
 * Scoped file access. Edits replace existing UTF-8 text atomically after optimistic validation.
 * Git metadata and symbolic links are never editable; no operation writes to Git.
 */
export class TaskFileExplorer {
  /** A tree expansion asks for the same status many times in a row; a short cache keeps large repositories responsive. */
  readonly #cache = new Map<string, { expires: number; value: Promise<ExplorerChanges> }>();
  readonly #saving = new Set<string>();

  constructor(private readonly service: ControlRoomService, private readonly cacheMs = 2_000) {}

  private authorize(scope: ExplorerScope, path: string, action: "read" | "create" | "edit", allowMissing = false): void {
    if (typeof scope === "string" || !scope.areaId) return;
    new ProjectAreas(this.service).authorizePath(scope.projectId, scope.areaId, path, action, scope.reviewed === true, allowMissing);
  }

  private readable(scope: ExplorerScope, path: string, allowMissing = false): boolean {
    try { this.authorize(scope, path, "read", allowMissing); return true; } catch { return false; }
  }

  /** The project's own folders, compared with their HEAD, independently of any task. */
  projectRoots(projectId: string): ExplorerRoot[] {
    const project = this.service.getProject(projectId);
    if (!project) throw notFound("Projeto local nao encontrado.");
    return project.directories.map((directory) => ({ directoryId: directory.id, name: directory.name, path: directory.path, mode: "direct" as const,
      branch: null, isGitRepository: directory.isGitRepository, base: directory.isGitRepository ? "HEAD" : null }));
  }

  areaRoots(projectId: string, areaId: string): ExplorerRoot[] {
    const area = new ProjectAreas(this.service).executionScope(projectId, areaId);
    const directory = this.service.getProject(projectId)?.directories.find(item => item.id === area.area.directoryId);
    if (!directory) throw notFound("Pasta cadastrada da Área não encontrada.");
    const root: ExplorerRoot = { areaId, directoryId: directory.id, name: area.area.name, path: area.path, mode: "direct",
      branch: null, isGitRepository: directory.isGitRepository, base: directory.isGitRepository ? "HEAD" : null };
    // The repository root is needed by Git, but must not expand the Area root returned to the browser.
    Object.defineProperty(root, "gitRoot", { value: directory.path });
    return [root];
  }

  roots(taskId: string): ExplorerRoot[] {
    const task = this.service.getTask(taskId);
    if (!task) throw notFound("Tarefa nao encontrada.");
    const project = this.service.getProject(task.projectId);
    if (!project) throw notFound("Projeto local nao encontrado.");
    const worktrees = this.service.store.listTaskWorktrees(taskId);
    return task.directoryIds
      .map((id) => project.directories.find((directory) => directory.id === id))
      .filter((directory): directory is LocalProjectDirectory => Boolean(directory))
      .map((directory) => {
        const worktree = worktrees.find((item) => item.directoryId === directory.id);
        return worktree
          ? { directoryId: directory.id, name: directory.name, path: worktree.path, mode: "worktree" as const, branch: worktree.branch, isGitRepository: true, base: worktree.baseCommit ?? "HEAD" }
          : { directoryId: directory.id, name: directory.name, path: directory.path, mode: "direct" as const, branch: null, isGitRepository: directory.isGitRepository, base: directory.isGitRepository ? "HEAD" : null };
      });
  }

  async list(taskId: ExplorerScope, directoryId: string, path = ""): Promise<ExplorerListing> {
    const root = this.root(taskId, directoryId);
    const segments = safeSegments(path);
    if (segments.length) this.authorize(taskId, segments.join("/"), "read");
    const absolute = await insideRoot(root.path, segments, true);
    const info = await lstat(absolute).catch(() => null);
    if (!info?.isDirectory()) throw notFound("Pasta nao encontrada.");
    const changes = (root.isGitRepository ? (await this.collect(root)).changes : [])
      .filter(change => this.readable(taskId, change.path, change.kind === "deleted"));
    const prefix = segments.length ? `${segments.join("/")}/` : "";
    const dirents = (await readdir(absolute, { withFileTypes: true }))
      .filter((item) => item.name.toLowerCase() !== ".git" && this.readable(taskId, `${segments.length ? `${segments.join("/")}/` : ""}${item.name}`));
    dirents.sort((left, right) => Number(right.isDirectory()) - Number(left.isDirectory()) || left.name.localeCompare(right.name, "pt-BR", { sensitivity: "base" }));
    const truncated = dirents.length > maxExplorerEntries;
    const entries = await Promise.all(dirents.slice(0, maxExplorerEntries).map(async (item): Promise<ExplorerEntry> => {
      const relativePath = `${prefix}${item.name}`;
      const type = item.isDirectory() ? "directory" : item.isFile() ? "file" : item.isSymbolicLink() ? "symlink" : "other";
      const size = type === "file" ? await lstat(join(absolute, item.name)).then((stat) => stat.size, () => null) : null;
      const change = changes.find((candidate) => candidate.path === relativePath)?.kind ?? null;
      const changedBelow = type === "directory" ? changes.filter((candidate) => candidate.path.startsWith(`${relativePath}/`)).length : 0;
      return { name: item.name, path: relativePath, type, size, change, changedBelow };
    }));
    // Deleted files no longer exist on disk; list them so the diff stays reachable from the tree.
    const present = new Set(entries.map((entry) => entry.name));
    for (const change of changes) {
      if (change.kind !== "deleted" || !change.path.startsWith(prefix)) continue;
      const rest = change.path.slice(prefix.length);
      if (rest.includes("/") || present.has(rest)) continue;
      entries.push({ name: rest, path: change.path, type: "file", size: null, change: "deleted", changedBelow: 0 });
    }
    const isDirectory = (entry: ExplorerEntry) => Number(entry.type === "directory");
    entries.sort((left, right) => isDirectory(right) - isDirectory(left) || left.name.localeCompare(right.name, "pt-BR", { sensitivity: "base" }));
    return { root, path: segments.join("/"), entries, truncated };
  }

  async changes(taskId: ExplorerScope, directoryId: string): Promise<ExplorerChanges> {
    const root = this.root(taskId, directoryId);
    if (!root.isGitRepository) {
      return { root, changes: [], warnings: [`${root.name} nao e um repositorio Git; o explorador mostra os arquivos, mas nao ha diff para comparar.`] };
    }
    const unfiltered = await this.collect(root);
    const collected = root.areaId ? { ...unfiltered, changes: unfiltered.changes.filter(change =>
      this.readable(taskId, change.path, change.kind === "deleted") &&
      (!change.previousPath || this.readable(taskId, change.previousPath, true))) } : unfiltered;
    if (root.mode !== "direct" || typeof taskId !== "string") return collected;
    // In place, the diff against HEAD also shows what the user had already changed: mark it.
    const first = this.service.store.listExecutions(taskId).filter((execution) => execution.startedAt !== null)
      .sort((left, right) => (left.startedAt ?? "").localeCompare(right.startedAt ?? ""))[0];
    if (!first) return collected;
    const before = new Set(this.service.store.listExecutionFiles(first.id).filter((file) => file.directoryId === directoryId && file.kind === "preexisting").map((file) => file.path));
    if (!before.size) return collected;
    return { ...collected, changes: collected.changes.map((change) => before.has(change.path) ? { ...change, preexisting: true } : change) };
  }

  /** Finds files by name or path fragment across the whole folder, not only the expanded part of the tree. */
  async search(taskId: ExplorerScope, directoryId: string, query: string): Promise<ExplorerSearch> {
    const root = this.root(taskId, directoryId);
    const term = query.trim().toLowerCase().replaceAll("\\", "/");
    if (!term) return { root, query, paths: [], truncated: false };
    let all: string[] | null = null;
    if (root.isGitRepository) {
      const listed = await git(root.path, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], root.gitRoot);
      if (listed.ok) all = [...new Set(listed.stdout.split("\0").filter(Boolean))];
    }
    all ??= await walk(root.path);
    const matches = all.filter((path) => path.toLowerCase().includes(term) && this.readable(taskId, path));
    // Name matches first, then shorter paths.
    matches.sort((left, right) => Number(!baseName(left).toLowerCase().includes(term)) - Number(!baseName(right).toLowerCase().includes(term)) || left.length - right.length || left.localeCompare(right));
    return { root, query, paths: matches.slice(0, maxSearchResults), truncated: matches.length > maxSearchResults };
  }

  /** Validates an explicit project chat reference without opening any file or listing folder contents. */
  async chatReference(projectId: string, directoryId: string, path: string, kind: "file" | "folder"): Promise<{ root: ExplorerRoot; path: string; revision?: string }> {
    const root = this.root({ projectId }, directoryId);
    const segments = safeSegments(path);
    if (kind === "file" && !segments.length) throw notFound("Arquivo não encontrado.");
    const realRoot = await realpath(root.path);
    let current = realRoot;
    for (const [index, segment] of segments.entries()) {
      current = join(current, segment);
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new Error("Links simbólicos e junctions não podem ser referenciados.");
      if (index < segments.length - 1 && !info.isDirectory()) throw notFound("Caminho não encontrado.");
    }
    const resolved = await realpath(current);
    if (!within(realRoot, resolved)) throw new Error("Caminho fora da pasta cadastrada.");
    // On Windows an 8.3 alias can name the same file; check the canonical relative path too.
    const normalized = safeSegments(relative(realRoot, resolved)).join("/");
    const info = await lstat(current);
    if (kind === "file" ? !info.isFile() : !info.isDirectory()) throw notFound("A referência não tem o tipo selecionado.");
    const revision = kind === "file" ? JSON.stringify([info.dev, info.ino, info.size, info.mtimeMs]) : JSON.stringify([info.dev, info.ino, info.birthtimeMs]);
    return { root, path: normalized, revision };
  }

  async file(taskId: ExplorerScope, directoryId: string, path: string): Promise<ExplorerFile> {
    const root = this.root(taskId, directoryId);
    const segments = safeSegments(path);
    if (!segments.length) throw new Error("Informe o caminho do arquivo.");
    const relativePath = segments.join("/");
    this.authorize(taskId, relativePath, "read", true);
    const absolute = await insideRoot(root.path, segments, false);
    const info = await lstat(absolute).catch(() => null);
    if (info && !info.isFile()) throw new Error("O caminho informado nao e um arquivo.");
    const collected = root.isGitRepository ? root.areaId ? await this.changes(taskId, directoryId) : await this.collect(root) : null;
    const change = collected?.changes.find((item) => item.path === relativePath) ?? null;
    if (!info && !change) throw notFound("Arquivo nao encontrado.");

    let content: string | null = null;
    let revision: string | null = null;
    let editUnavailable: string | null = null;
    let binary = false;
    const tooLarge = Boolean(info && info.size > maxPreviewBytes);
    if (info && !tooLarge) {
      const bytes = await readHead(absolute, maxPreviewBytes);
      binary = looksBinary(bytes);
      if (!binary) {
        try { content = decodeUtf8(bytes); }
        catch { editUnavailable = "Codificação não UTF-8; abra este arquivo no editor externo."; content = bytes.toString("utf8"); }
        if (!editUnavailable) {
          try {
            const snapshot = readEditable(root.path, segments);
            content = snapshot.content;
            revision = snapshot.revision;
            editUnavailable = mixedEndings(content) ? "Quebras de linha mistas; edição indisponível para preservar o formato original." : null;
            if (editUnavailable) revision = null;
          } catch (error) { editUnavailable = error instanceof Error ? error.message : "Arquivo indisponível para edição."; }
        }
      }
    } else if (info) {
      binary = looksBinary(await readHead(absolute, 8_000));
    }

    let diff: string | null = null;
    let diffTruncated = false;
    if (change) {
      if (change.kind === "untracked") {
        diff = binary ? null : content !== null ? addedFileDiff(relativePath, content) : null;
      } else {
        const result = await git(root.path, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", ...(root.areaId ? ["--relative", "--no-renames"] : ["-M"]),
          collected?.root.base ?? "HEAD", "--", ...(change.previousPath ? [`:(literal)${change.previousPath}`] : []), `:(literal)${relativePath}`], root.gitRoot);
        diff = result.ok ? result.stdout : null;
      }
      if (diff !== null && diff.length > maxDiffChars) { diff = diff.slice(0, maxDiffChars); diffTruncated = true; }
    }
    if (root.areaId && areaPathDecision(turnAutonomy(this.service.store, (taskId as { projectId: string }).projectId, "scope", root.areaId),
      relativePath, info ? "edit" : "create") === "deny") editUnavailable = "A política da Área permite somente leitura deste arquivo.";
    return { root, path: relativePath, exists: Boolean(info), size: info?.size ?? null, binary, content, tooLarge, change, diff, diffTruncated, revision, editUnavailable };
  }

  assertEditableSelection(scope: ExplorerScope, directoryId: string, path: string, revision: string, selection: string): void {
    const root = this.root(scope, directoryId);
    const segments = safeSegments(path);
    if (!segments.length || !/^[a-f0-9]{64}$/.test(revision)) throw new Error("Informe o caminho e a revisão do arquivo.");
    this.authorize(scope, segments.join("/"), "read");
    this.authorize(scope, segments.join("/"), "edit");
    const current = readEditable(root.path, segments);
    if (current.revision !== revision) throw conflict("O arquivo mudou. Recarregue-o antes de solicitar uma nova sugestão.");
    if (mixedEndings(current.content)) throw new Error("Quebras de linha mistas impedem a edição.");
    if (!current.content.replace(/\r\n/g, "\n").includes(selection.replace(/\r\n/g, "\n"))) {
      throw conflict("A seleção não pertence à revisão salva. Salve o rascunho ou selecione um trecho já salvo.");
    }
  }

  async save(scope: ExplorerScope, directoryId: string, path: string, input: ExplorerSaveInput): Promise<ExplorerFile> {
    if (typeof input.content !== "string" || input.revision !== null &&
      (typeof input.revision !== "string" || !/^[a-f0-9]{64}$/.test(input.revision))) throw new Error("Informe o conteúdo e a revisão original do arquivo.");
    if (Buffer.byteLength(input.content, "utf8") > maxPreviewBytes || input.content.includes("\0") || decodeUtf8(Buffer.from(input.content, "utf8")) !== input.content) throw new Error("Conteúdo inválido ou acima do limite de edição (512 KB).");
    const root = this.root(scope, directoryId);
    const segments = safeSegments(path);
    if (!segments.length) throw new Error("Informe o caminho do arquivo.");
    this.authorize(scope, segments.join("/"), "read", true);
    if (input.revision === null) {
      if (typeof scope === "string" || !scope.areaId) throw new Error("Criação de arquivo disponível apenas no editor da Área.");
      this.authorize(scope, segments.join("/"), "create", true);
      this.assertIdle(root);
      const parent = checkedPath(root.path, segments.slice(0, -1)).absolute;
      if (!lstatSync(parent).isDirectory()) throw notFound("Pasta de destino não encontrada.");
      const target = join(parent, segments.at(-1)!);
      const handle = await open(target, "wx", 0o666).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw conflict("O arquivo já existe. Recarregue antes de salvar.");
        throw error;
      });
      try { await handle.writeFile(input.content, "utf8"); await handle.sync(); }
      catch (error) { await handle.close(); await unlink(target).catch(() => undefined); throw error; }
      await handle.close();
      this.#cache.clear();
      return this.file(scope, directoryId, path);
    }
    this.authorize(scope, segments.join("/"), "edit");
    const absolute = resolve(root.path, ...segments);
    const key = process.platform === "win32" ? absolute.toLowerCase() : absolute;
    if (this.#saving.has(key)) throw conflict("Este arquivo já está sendo salvo. Aguarde e tente novamente.");
    this.#saving.add(key);
    let temporary: string | null = null;
    try {
      this.assertIdle(root);
      const before = readEditable(root.path, segments);
      if (before.revision !== input.revision) throw conflict("O arquivo ou a pasta mudou desde a leitura. Copie seu rascunho e recarregue o arquivo antes de tentar novamente.");
      if (mixedEndings(before.content)) throw new Error("Quebras de linha mistas não podem ser editadas aqui.");
      const eol = before.content.includes("\r\n") ? "\r\n" : "\n";
      const content = (before.content.startsWith("\uFEFF") ? "\uFEFF" : "") + input.content.replace(/^\uFEFF/, "").replace(/\r\n|\r|\n/g, eol);
      const bytes = Buffer.from(content, "utf8");
      if (bytes.length > maxPreviewBytes) throw new Error("Conteúdo acima do limite de edição (512 KB).");
      temporary = join(dirname(before.absolute), `.eleazar-edit-${randomUUID()}.tmp`);
      const handle = await open(temporary, "wx", before.mode & 0o777);
      try { await handle.writeFile(bytes); await handle.chmod(before.mode & 0o777); await handle.sync(); } finally { await handle.close(); }
      // Keep the final check and replacement in one host turn: dispatch cannot acquire a lease between them.
      this.assertIdle(root);
      const staged = readEditable(root.path, [...segments.slice(0, -1), parse(temporary).base]);
      if (staged.content !== content || (staged.mode & 0o777) !== (before.mode & 0o777)) throw conflict("O arquivo temporário mudou. O arquivo original foi preservado.");
      if (this.root(scope, directoryId).path !== root.path || readEditable(root.path, segments).revision !== input.revision) throw conflict("O arquivo ou a pasta mudou durante a edição. Seu rascunho foi mantido; copie-o e recarregue.");
      renameSync(temporary, before.absolute);
      temporary = null;
      this.#cache.clear();
      return await this.file(scope, directoryId, path);
    } finally {
      if (temporary) await unlink(temporary).catch(() => undefined);
      this.#saving.delete(key);
    }
  }

  clearChanges(): void { this.#cache.clear(); }

  private assertIdle(directory: ExplorerRoot): void {
    if (directory.mode === "direct" && this.service.store.hasActivePublicationForDirectories([directory.directoryId])) {
      throw conflict("Uma publicação ocupa esta pasta. Aguarde a conclusão antes de salvar.");
    }
    const target = realpathSync.native(directory.path);
    // A cancelled coordinated writer keeps the folder until its process ends.
    const held = this.service.store.heldWriteTaskIds();
    for (const task of this.service.listTasks().filter((item) => item.dispatchLease || held.includes(item.id))) {
      for (const root of this.roots(task.id)) {
        let active: string;
        try { active = realpathSync.native(root.path); } catch { active = resolve(root.path); }
        if (within(target, active) || within(active, target)) throw conflict("Um agente está trabalhando neste diretório. Aguarde o turno terminar antes de salvar.");
      }
    }
  }

  async gitHistory(projectId: string, directoryId: string): Promise<ProjectGitHistory> {
    const root = this.root({ projectId }, directoryId);
    if (!root.isGitRepository) throw new Error("A pasta selecionada não é um repositório Git.");
    const ref = await git(root.path, ["symbolic-ref", "--quiet", "HEAD"]);
    if (!ref.ok && ref.exitCode !== 1) throw new Error("Não foi possível identificar a branch Git.");
    const branch = ref.ok ? ref.stdout.trim().replace(/^refs\/heads\//, "") : null;
    const log = await git(root.path, ["log", "-30", "--no-show-signature", "--encoding=UTF-8", "-z", "--format=%H%x00%s%x00%an%x00%aI", "HEAD", "--"]);
    if (!log.ok) {
      // A newly initialized repository has a symbolic HEAD but no corresponding ref yet.
      if (branch && (await git(root.path, ["show-ref", "--verify", "--quiet", ref.stdout.trim()])).exitCode === 1) {
        return { branch, commits: [] };
      }
      throw new Error("Não foi possível ler o histórico Git local.");
    }
    const fields = log.stdout.split("\0");
    const commits: ProjectGitHistory["commits"] = [];
    for (let i = 0; i + 3 < fields.length; i += 4) {
      commits.push({ hash: fields[i]!, subject: fields[i + 1]!, author: fields[i + 2]!, date: fields[i + 3]! });
    }
    return { branch, commits };
  }

  private root(scope: ExplorerScope, directoryId: string): ExplorerRoot {
    const roots = typeof scope === "string" ? this.roots(scope) : scope.areaId
      ? this.areaRoots(scope.projectId, scope.areaId) : this.projectRoots(scope.projectId);
    const root = roots.find((item) => item.directoryId === directoryId);
    if (!root) throw notFound(typeof scope === "string" ? "Diretorio fora do escopo da tarefa." : "Diretorio nao pertence ao projeto.");
    return root;
  }

  private collect(root: ExplorerRoot): Promise<ExplorerChanges> {
    const key = `${root.areaId ?? ""}\0${root.path}\0${root.base ?? ""}`;
    const cached = this.#cache.get(key);
    if (cached && cached.expires > Date.now()) return cached.value;
    const value = this.readChanges(root);
    this.#cache.set(key, { expires: Date.now() + this.cacheMs, value });
    if (this.#cache.size > 50) for (const [stale, entry] of this.#cache) if (entry.expires <= Date.now()) this.#cache.delete(stale);
    return value;
  }

  private async readChanges(root: ExplorerRoot): Promise<ExplorerChanges> {
    let base = root.base ?? "HEAD";
    if (!(await git(root.path, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`], root.gitRoot)).ok) {
      if (base !== "HEAD") return { root, changes: [], warnings: [`O commit base ${base.slice(0, 12)} nao existe mais em ${root.name}.`] };
      base = emptyTree;
    }
    const [names, numbers, untracked] = await Promise.all([
      git(root.path, ["diff", "--name-status", "-z", "--no-textconv", ...(root.areaId ? ["--relative", "--no-renames"] : ["-M"]), base, "--", ...(root.areaId ? ["."] : [])], root.gitRoot),
      git(root.path, ["diff", "--numstat", "-z", "--no-textconv", ...(root.areaId ? ["--relative", "--no-renames"] : ["-M"]), base, "--", ...(root.areaId ? ["."] : [])], root.gitRoot),
      git(root.path, ["ls-files", "--others", "--exclude-standard", "-z"], root.gitRoot)
    ]);
    if (!names.ok || !numbers.ok || !untracked.ok) {
      return { root, changes: [], warnings: [`Nao foi possivel ler as alteracoes Git de ${root.name}${[names, numbers, untracked].some((item) => item.timedOut) ? " (tempo esgotado)" : ""}.`] };
    }
    const counts = parseNumstat(numbers.stdout);
    const changes = parseNameStatus(names.stdout).map((item) => ({ ...item, ...(counts.get(item.path) ?? { additions: null, deletions: null }) }));
    for (const path of untracked.stdout.split("\0").filter(Boolean)) {
      changes.push({ path, previousPath: null, kind: "untracked", additions: null, deletions: null });
    }
    changes.sort((left, right) => left.path.localeCompare(right.path));
    return { root: { ...root, base }, changes, warnings: [] };
  }
}

function baseName(path: string): string { return path.slice(path.lastIndexOf("/") + 1); }

async function walk(rootPath: string): Promise<string[]> {
  const found: string[] = [];
  const pending: string[] = [""];
  let visited = 0;
  while (pending.length && visited < maxWalkedEntries) {
    const current = pending.shift()!;
    const items = await readdir(current ? join(rootPath, ...current.split("/")) : rootPath, { withFileTypes: true }).catch(() => []);
    for (const item of items) {
      visited += 1;
      const path = current ? `${current}/${item.name}` : item.name;
      if (item.isDirectory()) { if (!skippedFolders.has(item.name)) pending.push(path); }
      else if (item.isFile()) found.push(path);
    }
  }
  return found;
}

/** Splits a client path (with `/` or `\`) and refuses anything that could leave the root. */
export function safeSegments(path: string): string[] {
  if (typeof path !== "string" || path.includes("\0") || path.length > 4_096) throw new Error("Caminho invalido.");
  if (isAbsolute(path) || /^[a-zA-Z]:/.test(path) || path.startsWith("\\\\")) throw new Error("Use um caminho relativo a pasta da tarefa.");
  const segments = path.split(/[\\/]+/).filter((segment) => segment && segment !== ".");
  if (segments.some((segment) => segment === "..")) throw new Error("Caminho fora da pasta da tarefa.");
  if (segments.some((segment) => segment.replace(/[. ]+$/, "").toLowerCase() === ".git" || segment.toLowerCase() === ".git")) throw new Error("Os metadados do Git nao sao exibidos pelo explorador.");
  if (segments.some((segment) => /[:\x00-\x1f<>"|?*]/.test(segment) || /[. ]$/.test(segment) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))) throw new Error("Caminho invalido: aliases do Windows e fluxos alternativos não são permitidos.");
  return segments;
}

/** Resolves inside the root and checks the real path, so a symbolic link cannot point outside it. */
async function insideRoot(rootPath: string, segments: string[], mustExist: boolean): Promise<string> {
  const absolute = resolve(rootPath, ...segments);
  const realRoot = await realpath(rootPath).catch(() => { throw notFound("A pasta da tarefa nao esta acessivel."); });
  const real = await realpath(absolute).catch(() => null);
  if (!real && mustExist) throw notFound("Caminho nao encontrado.");
  const checked = real ?? resolve(realRoot, ...segments);
  if (!within(realRoot, checked)) throw new Error("Caminho fora da pasta da tarefa.");
  return absolute;
}

function within(parent: string, child: string): boolean {
  const rest = relative(parent, child);
  return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}
function identity(info: Stats): string { return `${info.dev}:${info.ino}:${info.birthtimeMs}`; }
function fileIdentity(info: Stats): string { return `${identity(info)}:${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.mode}`; }

/** Check every component, including parents of a registered root, to refuse links and junctions. */
export function checkedPath(rootPath: string, segments: string[]): { absolute: string; rootIdentity: string } {
  const root = resolve(rootPath);
  const drive = parse(root).root;
  const rootParts = root.slice(drive.length).split(sep).filter(Boolean);
  safeSegments(rootParts.join("/"));
  const parts = [...rootParts, ...segments];
  const identities: string[] = [identity(lstatSync(drive))];
  let current = drive;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]!);
    const info = lstatSync(current);
    if (info.isSymbolicLink()) throw new Error("Links simbólicos e junctions não são permitidos no explorador.");
    if (index < parts.length - 1 && !info.isDirectory()) throw new Error("Um componente do caminho não é uma pasta.");
    if (index < rootParts.length) identities.push(identity(info));
  }
  const realRoot = realpathSync.native(root);
  safeSegments(realRoot.slice(parse(realRoot).root.length).split(sep).join("/"));
  const absolute = resolve(root, ...segments);
  let real: string | null;
  try { real = realpathSync.native(absolute); } catch { real = null; }
  if (real) safeSegments(real.slice(parse(real).root.length).split(sep).join("/"));
  if (real && !within(realRoot, real)) throw new Error("Caminho fora da pasta da tarefa.");
  return { absolute: real ?? absolute, rootIdentity: `${realRoot}\0${identities.join("/")}` };
}

function decodeUtf8(bytes: Uint8Array): string { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
function mixedEndings(content: string): boolean { return /\r(?!\n)/.test(content) || content.includes("\r\n") && /(?<!\r)\n/.test(content); }

export function readEditable(rootPath: string, segments: string[], limits = { maxBytes: maxPreviewBytes, singleLink: false }): { absolute: string; content: string; revision: string; mode: number } {
  const checked = checkedPath(rootPath, segments);
  const before = lstatSync(checked.absolute);
  if (!before.isFile() || before.size > limits.maxBytes || (limits.singleLink && before.nlink !== 1)) throw new Error("Somente arquivos de texto existentes de até 512 KB podem ser editados.");
  const handle = openSync(checked.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(handle);
    if (!info.isFile() || fileIdentity(info) !== fileIdentity(before)) throw conflict("O arquivo mudou durante a leitura. Recarregue-o.");
    const buffer = Buffer.alloc(limits.maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const bytesRead = readSync(handle, buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = fstatSync(handle);
    const rechecked = checkedPath(rootPath, segments);
    if (length > limits.maxBytes || length !== info.size || (limits.singleLink && after.nlink !== 1) || fileIdentity(info) !== fileIdentity(after) || fileIdentity(info) !== fileIdentity(lstatSync(checked.absolute)) || checked.rootIdentity !== rechecked.rootIdentity) throw conflict("O arquivo ou a pasta mudou durante a leitura. Recarregue-o.");
    const bytes = buffer.subarray(0, length);
    if (bytes.includes(0)) throw new Error("Arquivos binários não podem ser editados.");
    const content = decodeUtf8(bytes);
    return { absolute: checked.absolute, content, mode: info.mode, revision: createHash("sha256").update(checked.rootIdentity).update("\0" + segments.join("/") + "\0" + fileIdentity(info) + "\0").update(bytes).digest("hex") };
  } finally { closeSync(handle); }
}

async function readHead(path: string, bytes: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}
function looksBinary(bytes: Buffer): boolean { return bytes.subarray(0, 8_000).includes(0); }

export function addedFileDiff(path: string, content: string): string {
  const lines = content ? content.split(/\r?\n/) : [];
  if (content.endsWith("\n")) lines.pop();
  const header = `diff --git a/${path} b/${path}\nnew file\n--- /dev/null\n+++ b/${path}\n`;
  if (!lines.length) return header;
  return `${header}@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}\n`;
}

export function parseNameStatus(stdout: string): Array<{ path: string; previousPath: string | null; kind: ExplorerChangeKind }> {
  const parts = stdout.split("\0");
  const result: Array<{ path: string; previousPath: string | null; kind: ExplorerChangeKind }> = [];
  for (let index = 0; index < parts.length; index += 1) {
    const code = parts[index];
    if (!code) continue;
    const letter = code[0];
    if (letter === "R" || letter === "C") {
      const previousPath = parts[index + 1] ?? ""; const path = parts[index + 2] ?? "";
      index += 2;
      if (path) result.push({ path, previousPath: letter === "R" ? previousPath : null, kind: letter === "R" ? "renamed" : "added" });
      continue;
    }
    const path = parts[index + 1] ?? "";
    index += 1;
    if (!path) continue;
    result.push({ path, previousPath: null, kind: letter === "A" ? "added" : letter === "D" ? "deleted" : "modified" });
  }
  return result;
}

/** `--numstat -z`: `added\tremoved\tpath\0`, or `added\tremoved\t\0old\0new\0` for a rename. */
export function parseNumstat(stdout: string): Map<string, { additions: number | null; deletions: number | null }> {
  const parts = stdout.split("\0");
  const counts = new Map<string, { additions: number | null; deletions: number | null }>();
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index];
    if (!entry) continue;
    const [added, removed, path] = entry.split("\t");
    let target = path ?? "";
    if (!target) { target = parts[index + 2] ?? ""; index += 2; }
    if (!target) continue;
    counts.set(target, { additions: count(added), deletions: count(removed) });
  }
  return counts;
}
function count(value: string | undefined): number | null { return value && /^\d+$/.test(value) ? Number(value) : null; }

async function git(cwd: string, args: string[], gitRoot?: string) {
  try {
    const env = { ...gitEnvironment(), GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
    // Never discover an enclosing repository if this checkout's .git disappears.
    const rootArgs = gitRoot ? [`--git-dir=${join(gitRoot, ".git")}`, `--work-tree=${gitRoot}`] : ["--git-dir=.git"];
    const result = await runProcess("git", [...rootArgs, "-c", "core.quotepath=off", ...args], { cwd, timeoutMs: gitTimeoutMs, env, maxOutputBytes: maxGitOutputBytes });
    return { ok: result.exitCode === 0 && !result.timedOut, exitCode: result.exitCode, stdout: result.stdout, timedOut: result.timedOut };
  } catch { return { ok: false, exitCode: null, stdout: "", timedOut: false }; }
}

function notFound(message: string): Error {
  const error = new Error(message) as Error & { statusCode?: number };
  error.statusCode = 404;
  return error;
}
function conflict(message: string): Error { return Object.assign(new Error(message), { statusCode: 409 }); }
