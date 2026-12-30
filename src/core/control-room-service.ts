import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { classifyTask } from "./router.js";
import { recordedAutonomy } from "./autonomy.js";
import { providerOutput, summarizeProviderResult } from "./provider-result.js";
import {
  assertSafeTaskActions,
  assertValidTransition,
  type ControlRoomStore,
  type ExecutionDetail,
  type ExecutionFileChange,
  type ExecutionEvent,
  type ExecutionPermission,
  type TaskExecution,
  type ControlRoomTask,
  type DelegationCandidate,
  type DelegationDecision,
  type DispatchAttempt,
  type LocalProject,
  type LocalProjectDirectory,
  type NewProject,
  type NewTask,
  type NewTaskTemplate,
  type TaskTemplate,
  type ProjectIsolation,
  type ProjectUpdate,
  projectIsolations,
  type TaskAction,
  type TaskWorktree,
  type TaskPriority,
  type TaskStatus,
  taskPriorities
} from "./control-room.js";
import { supportsAreaExecution, taskKinds, type AgentPermissionRequest, type AgentRunResult, type AgentUpdate, type AreaCapability, type ProviderName } from "./contracts.js";
import { conflict } from "./errors.js";
import { comparablePath } from "./paths.js";
import { feedbackRatings, type ExecutionFeedback, type RoutingFallback, type RoutingRecord } from "./routing-intelligence-types.js";

export interface WorktreeProvisioner {
  /**
   * One worktree per scope directory, on a branch dedicated to the task. Must be idempotent per task,
   * and stop when `signal` aborts, because the operator cancelled the preparation.
   */
  prepare(project: LocalProject, task: ControlRoomTask, directories: readonly LocalProjectDirectory[], signal?: AbortSignal): Promise<TaskWorktree[]>;
  /**
   * Undoes the checkouts that the call returning `prepared` created, because the host could not record them.
   * Rejects when one had to be kept, because its content could not be proven to be only what was checked out.
   */
  release?(prepared: readonly TaskWorktree[]): Promise<void>;
  /** False when the recorded checkout is no longer on disk. */
  exists?(worktree: TaskWorktree): boolean;
  /** Rejects when `remove` would refuse; it changes nothing, so every folder can be checked before the first removal. */
  checkRemovable?(worktree: TaskWorktree, sourcePath: string): Promise<void>;
  remove?(worktree: TaskWorktree, sourcePath: string): Promise<void>;
  /**
   * Checks out the task's existing branches again after its worktrees were removed, keeping each recorded base.
   * Must reject, leaving nothing behind, when a branch or its base is gone, rewritten or in use elsewhere.
   */
  restore?(recorded: readonly TaskWorktree[], directories: readonly LocalProjectDirectory[], signal?: AbortSignal): Promise<TaskWorktree[]>;
}

export interface DispatchRequest {
  selectedProvider: ProviderName | null;
  /** Registered descriptor of `selectedProvider`, supplied by the host and never by an API caller. Area tasks require it. */
  descriptor?: AreaCapability | undefined;
  reason: string;
  candidates: readonly DelegationCandidate[];
  requestedActions: readonly TaskAction[];
  /** Status the task is claimed from. A follow-up turn starts from a finished one. */
  fromStatus?: "queued" | "completed" | "failed";
  /** Follow-up message for this turn; omitted when the turn runs the task's own prompt. */
  prompt?: string;
  /** Audit record of a choice made by Automatico. */
  routing?: RoutingRecord;
}

/** A failed preparation left a folder on disk that the operator has to inspect: the message says which and why. */
export class PreservedCheckoutError extends Error {}

/** A preparation failed and the database refused to record it: the task still looks reserved until `retry` succeeds. */
export class UnrecordedFailure extends Error {
  constructor(message: string, readonly executionId: string, readonly retry: () => void) { super(message); }
}

/** When disabled, dispatches run in the selected directory and are protected by its lease. */
export interface ControlRoomDispatchOptions { useWorktrees?: boolean; }

export class ControlRoomService {
  private readonly useWorktrees: boolean;
  private readonly preparing = new Map<string, AbortController>();
  /** Last checkout operation of each task: creating, undoing and removing its worktrees never overlap. */
  private readonly checkoutWork = new Map<string, Promise<void>>();
  private readonly eventListeners = new Map<string, Set<(event: ExecutionEvent) => void>>();

  constructor(
    readonly store: ControlRoomStore,
    private readonly worktrees?: WorktreeProvisioner,
    options: ControlRoomDispatchOptions = {}
  ) { this.useWorktrees = options.useWorktrees ?? true; }

  registerProject(input: NewProject): LocalProject {
    if (!input.name.trim()) throw new Error("O nome do projeto e obrigatorio.");
    const suppliedDirectories = input.directories ?? (input.path ? [{ path: input.path }] : []);
    if (!suppliedDirectories.length) throw new Error("Informe ao menos um diretorio local.");
    const isolation = input.isolation ?? "worktree";
    assertProjectIsolation(isolation);
    const paths = new Set<string>();
    const directories: LocalProjectDirectory[] = suppliedDirectories.map((directory) => {
      if (!isAbsolute(directory.path)) throw new Error("O caminho do diretorio deve ser absoluto.");
      const path = resolve(directory.path);
      if (!existsSync(path) || !statSync(path).isDirectory()) throw new Error(`O caminho nao existe ou nao e um diretorio: ${path}`);
      const normalized = comparablePath(path);
      if (paths.has(normalized)) throw new Error("Um projeto nao pode conter diretorios duplicados.");
      paths.add(normalized);
      return {
        id: randomUUID(),
        name: directory.name?.trim() || defaultDirectoryName(path),
        path,
        createdAt: now(),
        isGitRepository: isGitRepository(path)
      };
    });
    if (directories.some((directory) => !directory.name)) throw new Error("O rotulo do diretorio e obrigatorio.");
    this.assertPrimaryPathFree(directories[0]!.path);
    const project: LocalProject = {
      id: randomUUID(),
      name: input.name.trim(),
      path: directories[0]!.path,
      directories,
      isolation,
      createdAt: now()
    };
    this.store.createProject(project);
    return project;
  }

  /**
   * Renames the project and its directory labels, reorders them, adds new folders and removes the
   * ones no task uses. A kept directory never changes path: tasks and worktrees refer to it.
   */
  updateProject(projectId: string, input: ProjectUpdate): LocalProject {
    const current = this.requireProject(projectId);
    const name = input.name.trim();
    if (!name) throw new Error("O nome do projeto e obrigatorio.");
    if (!input.directories.length) throw new Error("Informe ao menos um diretorio local.");
    const isolation = input.isolation ?? current.isolation;
    assertProjectIsolation(isolation);
    const kept = new Set<string>();
    const paths = new Set<string>();
    const directories: LocalProjectDirectory[] = input.directories.map((item) => {
      if (item.id) {
        const existing = current.directories.find((directory) => directory.id === item.id);
        if (!existing) throw new Error("Diretorio nao pertence ao projeto.");
        if (kept.has(existing.id)) throw new Error("Um projeto nao pode conter diretorios duplicados.");
        if (item.path !== undefined && comparablePath(item.path) !== comparablePath(existing.path)) {
          throw new Error(`O caminho de ${existing.name} nao pode mudar; remova o diretorio e adicione o novo caminho.`);
        }
        kept.add(existing.id);
        paths.add(comparablePath(existing.path));
        return { ...existing, name: item.name?.trim() || existing.name };
      }
      if (!item.path || !isAbsolute(item.path)) throw new Error("O caminho do diretorio deve ser absoluto.");
      const path = resolve(item.path);
      if (!existsSync(path) || !statSync(path).isDirectory()) throw new Error(`O caminho nao existe ou nao e um diretorio: ${path}`);
      return { id: randomUUID(), name: item.name?.trim() || defaultDirectoryName(path), path, createdAt: now(), isGitRepository: isGitRepository(path) };
    });
    for (const directory of directories.filter((item) => !kept.has(item.id))) {
      const normalized = comparablePath(directory.path);
      if (paths.has(normalized)) throw new Error("Um projeto nao pode conter diretorios duplicados.");
      paths.add(normalized);
    }
    const areas = this.store.listAreas(projectId).filter((area) => !area.archivedAt);
    for (const removed of current.directories.filter((directory) => !kept.has(directory.id))) {
      const bound = areas.filter((area) => area.directoryId === removed.id).map((area) => area.name);
      if (bound.length) throw conflict(`${removed.name} contem Areas deste projeto (${bound.join(", ")}); arquive essas Areas antes de remover o diretorio.`);
      if (this.store.isDirectoryInUse(removed.id)) throw conflict(`${removed.name} e usado por tarefas deste projeto; exclua essas tarefas antes de remover o diretorio.`);
    }
    if (comparablePath(directories[0]!.path) !== comparablePath(current.path)) this.assertPrimaryPathFree(directories[0]!.path, projectId);
    const updated = this.store.updateProject({ ...current, name, isolation, path: directories[0]!.path, directories });
    if (!updated) throw Object.assign(new Error("Projeto nao encontrado."), { statusCode: 404 });
    return updated;
  }

  /** "Delegar sem perguntar" for the coordinator's proposals in this project. */
  setProjectAutoDelegate(projectId: string, autoDelegate: boolean): LocalProject {
    const project = this.store.setProjectAutoDelegate(projectId, autoDelegate);
    if (!project) throw Object.assign(new Error("Projeto nao encontrado."), { statusCode: 404 });
    return project;
  }

  /** Applies to the next runs. A task that already owns a worktree keeps working in it. */
  setProjectIsolation(projectId: string, isolation: ProjectIsolation): LocalProject {
    assertProjectIsolation(isolation);
    const project = this.store.setProjectIsolation(projectId, isolation);
    if (!project) throw Object.assign(new Error("Projeto nao encontrado."), { statusCode: 404 });
    return project;
  }

  createTask(input: NewTask, imageInput?: import("./control-room.js").TaskImageInput): ControlRoomTask {
    const project = this.requireProject(input.projectId);
    if (!input.title.trim()) throw new Error("O titulo da tarefa e obrigatorio.");
    if (!input.prompt.trim()) throw new Error("O prompt da tarefa e obrigatorio.");
    if (input.priority && !taskPriorities.includes(input.priority)) throw new Error("Prioridade invalida.");
    if (input.kind && !taskKinds.includes(input.kind)) throw new Error("Tipo de tarefa invalido.");
    const area = input.areaId === undefined ? undefined : this.store.getArea(input.areaId);
    if (input.areaId !== undefined && (!area || area.projectId !== project.id)) {
      throw Object.assign(new Error("Área não encontrada neste projeto."), { statusCode: 404 });
    }
    if (area?.archivedAt) throw conflict("Esta Área está arquivada. Religue-a antes de criar tarefas.");
    if (area && ((input.targetDirectoryId !== undefined && input.targetDirectoryId !== area.directoryId) ||
      (input.directoryIds !== undefined && (input.directoryIds.length !== 1 || input.directoryIds[0] !== area.directoryId)) ||
      input.comparisonId || input.agentProfileId || input.skillIds?.length || imageInput)) {
      throw conflict("A tarefa de Área não aceita outras pastas, comparação, anexos, agentes ou skills.");
    }
    const targetDirectoryId = area?.directoryId ?? input.targetDirectoryId ?? project.directories[0]?.id;
    if (!targetDirectoryId || !project.directories.some((directory) => directory.id === targetDirectoryId)) {
      throw new Error("Selecione um diretorio valido para a tarefa.");
    }
    const requestedDirectoryIds = [...(input.directoryIds ?? [targetDirectoryId])];
    if (!requestedDirectoryIds.includes(targetDirectoryId)) throw new Error("O diretorio-alvo deve fazer parte do escopo da tarefa.");
    if (new Set(requestedDirectoryIds).size !== requestedDirectoryIds.length) throw new Error("O escopo da tarefa nao pode conter diretorios duplicados.");
    if (!requestedDirectoryIds.every((directoryId) => project.directories.some((directory) => directory.id === directoryId))) {
      throw new Error("Todos os diretorios do escopo devem pertencer ao projeto.");
    }
    const directoryIds = [targetDirectoryId, ...requestedDirectoryIds.filter((directoryId) => directoryId !== targetDirectoryId)];
    const createdAt = now();
    const task: ControlRoomTask = {
      id: randomUUID(),
      projectId: input.projectId,
      ...(area ? { areaId: area.id } : {}),
      ...(input.coordinationRunId ? { coordinationRunId: input.coordinationRunId } : {}),
      title: input.title.trim(),
      prompt: input.prompt.trim(),
      priority: input.priority ?? "normal",
      kind: input.kind ?? classifyTask(input.prompt),
      targetDirectoryId,
      directoryIds,
      usesWorktree: false,
      status: directoryIds.length > 1 && !input.scopeConfirmed ? "waiting_approval" : "queued",
      worktreePath: null,
      dispatchLease: null,
      ...(input.comparisonId ? { comparisonId: input.comparisonId } : {}),
      ...this.taskGuidance(input),
      createdAt,
      updatedAt: createdAt
    };
    this.store.createTask(task, imageInput);
    return task;
  }

  pinTask(taskId: string, pinned: boolean): ControlRoomTask {
    const task = this.store.setTaskPinned(taskId, pinned ? now() : null);
    if (!task) throw Object.assign(new Error("Tarefa nao encontrada."), { statusCode: 404 });
    return task;
  }

  /**
   * Deletes a task with its history. Refused while an agent works on it, while a publication is
   * pending, or while it still owns a worktree: the operator removes the worktree first, so no
   * uncommitted work is lost silently. The task branch is never touched.
   */
  deleteTask(taskId: string): void {
    const task = this.requireTask(taskId);
    if (task.dispatchLease || task.status === "planning" || task.status === "running") throw conflict("A tarefa esta em execucao; cancele antes de excluir.");
    if (this.store.listOutboundActions(taskId).some((action) => action.status === "pending" || action.status === "running")) {
      throw conflict("Ha um commit, push ou pull request pendente nesta tarefa; decida antes de excluir.");
    }
    if (this.store.listTaskWorktrees(taskId).length) throw conflict("Remova a worktree da tarefa (na aba Publicacao) antes de excluir; a branch continua no repositorio.");
    if (!this.store.deleteTask(taskId)) throw Object.assign(new Error("Tarefa nao encontrada."), { statusCode: 404 });
  }

  createTemplate(input: NewTaskTemplate): TaskTemplate {
    const name = input.name.trim();
    const prompt = input.prompt.trim();
    if (!name || name.length > 100) throw new Error("Informe um nome de ate 100 caracteres para o modelo.");
    if (!prompt || prompt.length > 20_000) throw new Error("O modelo precisa de um prompt de ate 20000 caracteres.");
    if (input.priority && !taskPriorities.includes(input.priority)) throw new Error("Prioridade invalida.");
    if (input.kind && !taskKinds.includes(input.kind)) throw new Error("Tipo de tarefa invalido.");
    if (input.projectId) this.requireProject(input.projectId);
    if (this.store.listTaskTemplates().some((template) => template.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      throw conflict("Ja existe um modelo com este nome.");
    }
    const template: TaskTemplate = { id: randomUUID(), name, title: input.title?.trim().slice(0, 160) ?? "", prompt, kind: input.kind ?? null,
      priority: input.priority ?? "normal", projectId: input.projectId ?? null, createdAt: now() };
    this.store.createTaskTemplate(template);
    return template;
  }

  listTemplates(): TaskTemplate[] { return this.store.listTaskTemplates(); }

  deleteTemplate(id: string): void {
    if (!this.store.deleteTaskTemplate(id)) throw Object.assign(new Error("Modelo nao encontrado."), { statusCode: 404 });
  }

  /** Validates the agent profile and skills a new task asks for. */
  private taskGuidance(input: NewTask): Pick<ControlRoomTask, "agentProfileId" | "profileGuidanceOnly" | "skillIds"> {
    if (input.agentProfileId && !this.store.getAgentProfile(input.agentProfileId)) throw new Error("Agente nao encontrado.");
    const skillIds = [...new Set(input.skillIds ?? [])];
    if (skillIds.length > 20) throw new Error("Escolha no maximo 20 skills por tarefa.");
    if (skillIds.some((id) => !this.store.getSkill(id))) throw new Error("Skill nao encontrada.");
    return {
      ...(input.agentProfileId ? { agentProfileId: input.agentProfileId, ...(input.profileGuidanceOnly ? { profileGuidanceOnly: true as const } : {}) } : {}),
      ...(skillIds.length ? { skillIds } : {})
    };
  }

  /**
   * One task per attempt, each on its own branch and worktree, so two agents can work on the
   * same request at the same time without touching each other's files.
   */
  createComparison(input: Omit<NewTask, "comparisonId">, labels: readonly string[]): ControlRoomTask[] {
    if (labels.length < 2) throw new Error("Escolha ao menos dois provedores para comparar.");
    if (new Set(labels).size !== labels.length) throw new Error("Escolha provedores diferentes para comparar.");
    const project = this.requireProject(input.projectId);
    const directoryIds = input.directoryIds ?? (input.targetDirectoryId ? [input.targetDirectoryId] : project.directories.slice(0, 1).map((item) => item.id));
    if (directoryIds.length > 1) throw new Error("A comparacao trabalha em um diretorio por vez.");
    const directory = project.directories.find((item) => item.id === directoryIds[0]);
    if (!this.useWorktrees || !this.worktrees || project.isolation === "direct" || !directory?.isGitRepository) {
      throw new Error("A comparacao exige um repositorio Git com worktree por tarefa, para que cada provedor trabalhe na propria branch.");
    }
    const comparisonId = randomUUID();
    return labels.map((label) => this.createTask({ ...input, directoryIds, title: `${input.title.trim()} · ${label}`, comparisonId }));
  }

  /** Keeps one attempt of a comparison and sets the finished others aside. Their branches stay. */
  chooseComparisonAttempt(taskId: string): ControlRoomTask[] {
    const chosen = this.requireTask(taskId);
    if (!chosen.comparisonId) throw new Error("Esta tarefa nao faz parte de uma comparacao.");
    const others = this.store.listTasks(chosen.projectId).filter((task) => task.comparisonId === chosen.comparisonId && task.id !== chosen.id);
    if (others.some((task) => task.dispatchLease)) throw conflict("Aguarde a outra execução terminar ou cancele-a antes de escolher.");
    return others.filter((task) => task.status !== "cancelled")
      .map((task) => this.transitionTask(task.id, "cancelled", "local-operator", `outra versao escolhida na comparacao: ${chosen.title}`));
  }

  listComparison(comparisonId: string): ControlRoomTask[] {
    return this.store.listTasks().filter((task) => task.comparisonId === comparisonId).reverse();
  }

  transitionTask(taskId: string, toStatus: TaskStatus, actor = "control-room", reason?: string): ControlRoomTask {
    const task = this.requireTask(taskId);
    if (task.waitingForSlot) {
      if (toStatus !== "cancelled") throw conflict("A tarefa aguarda vaga para executar.");
      this.cancelExecution(this.requireExecutionId(taskId, task.dispatchLease!));
      return this.requireTask(taskId);
    }
    if (task.status === "waiting_approval" && task.dispatchLease) throw new Error("Permissao ACP ativa exige resposta pela rota da execucao.");
    assertValidTransition(task.status, toStatus);
    const updated = {
      ...task,
      status: toStatus,
      // A queued task will receive a fresh dispatch lease. Keeping the old
      // worktree here lets a later dispatch without create_worktree reuse an
      // artifact that belongs to the previous attempt.
      worktreePath: toStatus === "queued" ? null : task.worktreePath,
      dispatchLease: retainsLease(toStatus) ? task.dispatchLease : null,
      updatedAt: now()
    };
    const transitioned = this.store.transitionTask(updated, {
      id: randomUUID(), taskId, fromStatus: task.status, fromDispatchLease: task.dispatchLease, toStatus, actor,
      reason: reason?.trim() || null, createdAt: updated.updatedAt
    });
    if (!transitioned) throw new Error("A tarefa mudou de estado; releia antes de transicionar novamente.");
    return transitioned;
  }

  async dispatch(taskId: string, request: DispatchRequest, waitForSlot?: (task: ControlRoomTask, executionId: string, signal: AbortSignal) => Promise<void>): Promise<ControlRoomTask> {
    const original = this.requireTask(taskId);
    // Fails closed: without the descriptor of exactly the selected provider, the Area is never handed over.
    if (original.areaId !== undefined && (!request.descriptor || request.descriptor.id !== request.selectedProvider || !supportsAreaExecution(request.descriptor))) {
      throw conflict("Tarefas de Área exigem um provedor ACP que declare execução em Áreas.");
    }
    assertSafeTaskActions(request.requestedActions);
    if (!this.useWorktrees && request.requestedActions.includes("create_worktree")) {
      throw new Error("O modo sem worktrees nao permite criar worktree.");
    }
    const claimedAt = now();
    const leaseId = randomUUID();
    const execution = { id: randomUUID(), taskId, leaseId, provider: request.selectedProvider, status: "planned" as const, startedAt: null, finishedAt: null, summary: null, prompt: request.prompt?.trim() || null };
    const decision: DelegationDecision = { id: randomUUID(), taskId, selectedProvider: request.selectedProvider, reason: request.reason.trim(), candidates: request.candidates, requestedActions: request.requestedActions, createdAt: claimedAt,
      ...(request.routing ? { routing: { ...request.routing, executionId: execution.id } } : {}) };
    const attempt: DispatchAttempt = {
      ...(waitForSlot ? { waitingForSlot: true } : {}),
      leaseId,
      usesWorktree: this.useWorktrees && request.requestedActions.includes("create_worktree"),
      transition: { id: randomUUID(), taskId, fromStatus: request.fromStatus ?? "queued", fromDispatchLease: null, toStatus: "planning", actor: "dispatcher",
        reason: request.prompt ? "nova mensagem na mesma sessao" : "preparando despacho", createdAt: claimedAt },
      decision,
      execution
    };
    let task = this.store.claimDispatch(taskId, attempt);
    if (!task) throw new Error("A tarefa nao esta pronta para despacho ou ja foi reservada.");

    if (!request.selectedProvider) {
      return this.transitionTask(taskId, "waiting_approval", "dispatcher", "nenhum provedor selecionado");
    }
    const preparation = new AbortController();
    this.preparing.set(execution.id, preparation);
    try {
      if (waitForSlot) await waitForSlot(task, execution.id, preparation.signal);
      if (preparation.signal.aborted) return this.requireTask(taskId);
      const complete = (worktrees: readonly TaskWorktree[] | null) => this.store.completeDispatchPreparation(taskId, leaseId, worktrees, {
        id: randomUUID(), taskId, fromStatus: "planning", fromDispatchLease: leaseId, toStatus: "running", actor: "dispatcher",
        reason: "despacho preparado; execucao do provedor e externa", createdAt: now()
      }, now());
      const completed = attempt.usesWorktree ? await this.withCheckouts(task, preparation.signal, complete) : complete(null);
      if (completed) this.publishLatest(execution.id, "started");
      return completed ?? this.requireTask(taskId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const record = () => {
        const failed = this.store.failDispatchAttempt(taskId, leaseId, {
          id: randomUUID(), taskId, fromStatus: "planning", fromDispatchLease: leaseId, toStatus: "failed", actor: "dispatcher",
          reason: "falha ao preparar despacho", createdAt: now()
        }, message, { id: randomUUID(), executionId: execution.id, level: "error", message, createdAt: now() });
        if (failed) this.publishLatest(execution.id, "failed");
        return failed;
      };
      let failed: ControlRoomTask | null;
      try { failed = record(); }
      catch { throw new UnrecordedFailure(message, execution.id, record); }
      // Already cancelled or claimed again: the attempt cannot fail any more, but the kept folder must still be reported.
      if (!failed && error instanceof PreservedCheckoutError) {
        this.store.appendLog({ id: randomUUID(), executionId: execution.id, level: "error", message, createdAt: now() });
      }
      return failed ?? this.requireTask(taskId);
    } finally {
      this.preparing.delete(execution.id);
    }
  }

  /** Gives the task its checkouts and records them in one step; when they cannot be recorded, the ones made here are undone. */
  private withCheckouts(task: ControlRoomTask, signal: AbortSignal, complete: (worktrees: readonly TaskWorktree[]) => ControlRoomTask | null): Promise<ControlRoomTask | null> {
    return this.exclusively(task.id, async () => {
      if (signal.aborted) return null;
      const { worktrees, made } = await this.taskCheckouts(task, signal);
      let completed: ControlRoomTask | null;
      try {
        // A folder without its own checkout would be edited in place.
        if (task.directoryIds.some((id) => !worktrees.some((item) => item.directoryId === id))) throw missingCheckout();
        completed = complete(worktrees);
      } catch (error) {
        await this.releaseCheckouts(made, error);
        throw error;
      }
      if (!completed) await this.releaseCheckouts(made);
      return completed;
    });
  }

  /** A folder that could not be undone is reported together with the reason the preparation stopped. */
  private async releaseCheckouts(made: readonly TaskWorktree[] | null, cause?: unknown): Promise<void> {
    if (!made) return;
    try { await this.worktrees?.release?.(made); }
    catch (error) {
      throw new PreservedCheckoutError([cause, error].filter((item) => item !== undefined)
        .map((item) => item instanceof Error ? item.message : String(item)).join(" "));
    }
  }

  /** The worktree belongs to the task, not to the attempt: later turns keep working in it, and only a missing one is made. */
  private async taskCheckouts(task: ControlRoomTask, signal: AbortSignal): Promise<{ worktrees: readonly TaskWorktree[]; made: readonly TaskWorktree[] | null }> {
    const current = this.store.listTaskWorktrees(task.id).filter((item) => this.worktrees?.exists?.(item) ?? true);
    const missing = task.directoryIds.filter((id) => !current.some((item) => item.directoryId === id));
    if (current.length && !missing.length) return { worktrees: current, made: null };
    if (!this.worktrees) throw new Error("Provisionador de worktree nao configurado.");
    const project = this.requireProject(task.projectId);
    const directories = this.scopeDirectories(project, task);
    const isolations = this.store.listTaskIsolations(task.id);
    if (!isolations.length && !current.length) {
      this.assertNoUnrecordedIsolation(task.id);
      const made = await this.worktrees.prepare(project, task, directories, signal);
      return { worktrees: made, made };
    }
    const recorded = isolations.filter((item) => missing.includes(item.directoryId));
    if (recorded.length !== missing.length) throw missingCheckout();
    if (!this.worktrees.restore) throw new Error("Este host nao recria a copia separada da tarefa.");
    const made = await this.worktrees.restore(recorded, directories, signal);
    return { worktrees: [...current, ...made], made };
  }

  private async exclusively<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    const work = (this.checkoutWork.get(taskId) ?? Promise.resolve()).then(operation);
    const settled = work.then(() => undefined, () => undefined);
    this.checkoutWork.set(taskId, settled);
    try { return await work; }
    finally { if (this.checkoutWork.get(taskId) === settled) this.checkoutWork.delete(taskId); }
  }

  /**
   * True when the task should run in its own branch and worktree: the host supports it,
   * every scope directory is a Git repository and the task did not already run directly.
   * Plain folders and projects set to work directly always run in place.
   * A task that was isolated once never runs in place again, even after its worktree was removed: this
   * throws when the host cannot give it a worktree.
   */
  isolatesTask(taskId: string): boolean {
    const task = this.requireTask(taskId);
    if (this.store.listTaskIsolations(taskId).length) {
      if (!this.useWorktrees || !this.worktrees) {
        throw conflict("Esta tarefa trabalha em uma copia separada, e este host esta com as worktrees desligadas. Ligue-as para continuar ou crie uma nova tarefa.");
      }
      return true;
    }
    this.assertNoUnrecordedIsolation(taskId);
    if (!this.useWorktrees || !this.worktrees) return false;
    const project = this.requireProject(task.projectId);
    const directories = this.scopeDirectories(project, task);
    if (!directories.length || !directories.every((directory) => directory.isGitRepository)) return false;
    if (project.isolation === "direct") return false;
    return !this.store.listExecutions(taskId).some((execution) => execution.startedAt !== null);
  }

  /**
   * Before `task_isolations`, removing a worktree erased its branch and base. The dispatch decisions still
   * tell that a turn ran isolated; without the base there is no safe checkout to recreate, so it is refused.
   */
  private assertNoUnrecordedIsolation(taskId: string): void {
    const started = this.store.listExecutions(taskId).filter((execution) => execution.startedAt !== null);
    if (!started.length) return;
    const decisions = this.store.listDelegations(taskId);
    // A task has one dispatch at a time, so a turn belongs to the last decision made before it started.
    if (started.some((execution) => decisions.filter((decision) => decision.createdAt <= execution.startedAt!).at(-1)?.requestedActions.includes("create_worktree"))) {
      throw conflict("A copia separada desta tarefa foi removida por uma versao anterior, que nao guardava o commit de origem. A branch continua no repositorio; crie uma nova tarefa para continuar. A pasta original nao foi usada.");
    }
  }

  /**
   * Removes the task's worktrees and keeps its branch, which the next turn checks out again. Uncommitted work in any
   * folder refuses the whole removal; a later failure keeps on record exactly the folders still on disk.
   */
  removeTaskWorktrees(taskId: string): Promise<ControlRoomTask> {
    return this.exclusively(taskId, async () => {
      const task = this.requireTask(taskId);
      if (task.dispatchLease) throw conflict("A tarefa esta em execucao; aguarde ou cancele antes de remover a worktree.");
      const worktrees = this.store.listTaskWorktrees(taskId);
      if (!worktrees.length) throw conflict("Esta tarefa nao possui worktree.");
      const provisioner = this.worktrees;
      if (!provisioner?.remove) throw new Error("Provisionador de worktree nao configurado.");
      const project = this.requireProject(task.projectId);
      const targets = worktrees.map((worktree) => {
        const source = project.directories.find((directory) => directory.id === worktree.directoryId);
        if (!source) throw conflict(`A pasta original de ${worktree.path} nao pertence mais ao projeto; nada foi removido.`);
        return { worktree, source: source.path };
      });
      for (const { worktree, source } of targets) await provisioner.checkRemovable?.(worktree, source);
      for (const { worktree, source } of targets) {
        await provisioner.remove(worktree, source);
        this.store.deleteTaskWorktree(taskId, worktree.directoryId);
      }
      return this.requireTask(taskId);
    });
  }

  private scopeDirectories(project: LocalProject, task: ControlRoomTask): LocalProjectDirectory[] {
    return task.directoryIds.map((id) => project.directories.find((directory) => directory.id === id))
      .filter((directory): directory is LocalProjectDirectory => Boolean(directory));
  }

  listTasks(projectId?: string): ControlRoomTask[] { return this.store.listTasks(projectId); }
  getTask(id: string): ControlRoomTask | null { return this.store.getTask(id); }
  getProject(id: string): LocalProject | null { return this.store.getProject(id); }

  executionDetail(executionId: string): ExecutionDetail | null {
    const execution = this.store.getExecution(executionId);
    if (!execution) return null;
    const task = this.requireTask(execution.taskId);
    const project = this.requireProject(task.projectId);
    const feedback = this.store.getExecutionFeedback(execution.id);
    return { execution, task, project, logs: this.store.listLogs(execution.id), files: this.store.listExecutionFiles(execution.id), history: this.store.listExecutions(task.id),
      events: this.store.listExecutionEvents(execution.id), permissions: this.store.listExecutionPermissions(execution.id), ...(feedback ? { feedback } : {}) };
  }

  /** The operator's opinion of one finished turn; null removes it. */
  rateExecution(executionId: string, rating: unknown): ExecutionFeedback | null {
    const execution = this.store.getExecution(executionId);
    if (!execution) throw Object.assign(new Error("Execução não encontrada."), { statusCode: 404 });
    const known = feedbackRatings.find((item) => item === rating);
    if (rating !== null && !known) throw new Error("Avaliação inválida.");
    if (!execution.startedAt || (execution.status !== "completed" && execution.status !== "failed")) {
      throw conflict("Só é possível avaliar uma execução que começou e terminou.");
    }
    const feedback = known ? { rating: known, updatedAt: now() } : null;
    this.store.saveExecutionFeedback(executionId, feedback);
    return feedback;
  }

  onExecutionEvent(executionId: string, listener: (event: ExecutionEvent) => void): () => void {
    const listeners = this.eventListeners.get(executionId) ?? new Set();
    listeners.add(listener);
    this.eventListeners.set(executionId, listeners);
    return () => { listeners.delete(listener); if (!listeners.size) this.eventListeners.delete(executionId); };
  }
  listExecutionEvents(executionId: string, afterSequence = 0, limit?: number): ExecutionEvent[] {
    return this.store.listExecutionEvents(executionId, afterSequence, limit);
  }
  setExecutionMetadata(executionId: string, leaseId: string, transport: "acp" | "legacy", model: string | null, sessionId?: string): boolean {
    return this.store.setExecutionMetadata(executionId, leaseId, transport, model, sessionId);
  }
  /** False when the execution is no longer the one described by `step`; nothing changed then. */
  reassignExecution(executionId: string, leaseId: string, step: RoutingFallback, transport: "acp" | "legacy"): boolean {
    const event = this.store.reassignExecution(executionId, leaseId, step, transport);
    if (event) this.publish(event);
    return event !== null;
  }
  recordAgentUpdate(executionId: string, leaseId: string, update: AgentUpdate): void {
    if (update.kind === "session_ready") {
      const options = update.payload.configOptions;
      const model = Array.isArray(options) ? options.find((item: unknown) => item && typeof item === "object" &&
        "id" in item && (item.id === "model" || ("category" in item && item.category === "model"))) as { currentValue?: unknown } | undefined : undefined;
      this.store.setExecutionMetadata(executionId, leaseId, "acp", typeof model?.currentValue === "string" ? model.currentValue : null, update.sessionId);
    }
    const payload = visibleAgentPayload(update);
    if (!payload) return;
    const event = this.store.appendExecutionEvent(executionId, leaseId, update.kind, payload);
    if (event) this.publish(event);
  }
  requestAgentPermission(executionId: string, leaseId: string, request: AgentPermissionRequest): ExecutionPermission | null {
    const permission: ExecutionPermission = { id: randomUUID(), executionId, leaseId, toolCallId: request.toolCallId,
      title: request.title, toolKind: request.toolKind ?? null, toolName: request.toolName ?? null,
      locations: request.locations ?? [], requiresElevation: request.requiresElevation ?? false,
      options: request.options, status: "pending", selectedOptionId: null,
      createdAt: now(), resolvedAt: null };
    const event = this.store.requestExecutionPermission(permission);
    if (!event) return null;
    this.publish(event);
    return permission;
  }
  decideAgentPermission(permissionId: string, optionId: string): ExecutionPermission {
    const requested = this.store.getExecutionPermission(permissionId);
    const selected = requested?.options.find((option) => option.id === optionId);
    if (selected?.kind === "allow_always" || (selected?.kind === "allow_once" && requested?.requiresElevation)) {
      throw conflict("Elevacao de escopo ou permissao persistente nao pode ser aprovada neste fluxo.");
    }
    const decision = this.store.decideExecutionPermission(permissionId, optionId);
    if (!decision) throw conflict("Permissao ausente, opcao invalida ou execucao encerrada.");
    this.publish(decision.event);
    return decision.permission;
  }
  cancelExecution(executionId: string): TaskExecution {
    const result = this.store.cancelActiveExecution(executionId, "Cancelada pelo operador.");
    if (!result) throw conflict("Execucao nao esta ativa para cancelamento.");
    this.publish(result.event);
    this.preparing.get(executionId)?.abort();
    return result.execution;
  }

  /** Host shutdown: records every active or waiting execution as interrupted and stops the preparations in progress. */
  interruptExecutions(reason: string): void {
    try { this.store.recoverInterruptedExecutions(reason, "shutdown"); }
    finally { for (const preparation of this.preparing.values()) preparation.abort(); }
  }

  /** The event is already on record, so a client that cannot receive it never affects the execution. */
  private publish(event: ExecutionEvent): void {
    for (const listener of [...this.eventListeners.get(event.executionId) ?? []]) {
      try { listener(event); } catch (error) { console.error("Falha ao transmitir um evento da execucao:", error instanceof Error ? error.message : error); }
    }
  }

  /** Announces an event the store wrote together with a state change, which stands even if this read fails. */
  private publishLatest(executionId: string, kind: string): void {
    let event: ExecutionEvent | undefined;
    try { event = this.store.listExecutionEvents(executionId).at(-1); }
    catch (error) { console.error("Falha ao ler o evento da execucao:", error instanceof Error ? error.message : error); }
    if (event?.kind === kind) this.publish(event);
  }

  finishProviderRun(taskId: string, leaseId: string, result: AgentRunResult, files: readonly ExecutionFileChange[] = [], warnings: readonly string[] = []): ControlRoomTask {
    const finishedAt = now();
    const succeeded = result.status === "success";
    const status = succeeded ? "completed" as const : "failed" as const;
    const summary = summarizeProviderResult(result);
    const current = this.requireTask(taskId);
    const completed = this.store.finishExecution(taskId, leaseId, result.provider, status, {
      id: randomUUID(),
      taskId,
      fromStatus: current.status,
      fromDispatchLease: leaseId,
      toStatus: status,
      actor: "provider",
      reason: succeeded ? "execucao concluida pelo provedor" : "execucao falhou no provedor",
      createdAt: finishedAt
    }, summary, providerOutput(result), files, {
      id: randomUUID(),
      executionId: this.requireExecutionId(taskId, leaseId),
      level: succeeded ? "info" : "error",
      message: [formatProviderLog(result), ...(result.warnings ?? []).map((warning) => `[aviso] ${warning}`), ...warnings.map((warning) => `[aviso Git] ${warning}`)].join("\n"),
      createdAt: finishedAt
    }, result.usage);
    if (completed) this.publishLatest(this.requireExecutionId(taskId, leaseId), status);
    return completed ?? this.requireTask(taskId);
  }

  snapshot(excludeAreaTasks = false): import("./control-room.js").ControlRoomSnapshot {
    return this.store.readSnapshot(excludeAreaTasks);
  }

  /** Two projects may share other folders, but each main folder belongs to one project. */
  private assertPrimaryPathFree(path: string, projectId?: string): void {
    const wanted = comparablePath(path);
    const owner = this.store.listProjects().find((project) => project.id !== projectId && comparablePath(project.path) === wanted);
    if (owner) throw conflict(`Esta pasta já é a principal do projeto ${owner.name}. Abra esse projeto ou escolha outra pasta principal.`);
  }

  private requireTask(id: string): ControlRoomTask {
    const task = this.store.getTask(id);
    if (!task) throw new Error("Tarefa nao encontrada.");
    return task;
  }

  private requireProject(id: string): LocalProject {
    const project = this.store.getProject(id);
    if (!project) throw new Error("Projeto local nao encontrado.");
    return project;
  }

  private requireExecutionId(taskId: string, leaseId: string): string {
    const execution = this.store.listExecutions(taskId).find((item) => item.leaseId === leaseId);
    if (!execution) throw new Error("Execucao reservada nao encontrada.");
    return execution.id;
  }

}

function now(): string { return new Date().toISOString(); }
function missingCheckout(): Error {
  return new Error("Falta a copia separada de uma das pastas da tarefa; nada foi executado na pasta original.");
}
function visibleAgentPayload(update: AgentUpdate): Record<string, unknown> | null {
  const value = update.payload;
  if (update.kind === "area_scope" && typeof value.areaId === "string" && typeof value.identity === "string") {
    const count = (item: unknown) => typeof item === "number" && Number.isSafeInteger(item) && item >= 0 ? item : null;
    return { areaId: value.areaId, identity: value.identity,
      // Who limited the agent and what the link check covered. Records older than these fields do not have them.
      ...(value.guarantee === "cooperative" ? { guarantee: value.guarantee, osSandbox: false,
        itemsChecked: count(value.itemsChecked), itemsSkipped: count(value.itemsSkipped) } : {}) };
  }
  if (update.kind === "execution_settings") {
    if (value.mode !== "standard" && value.mode !== "restricted") return null;
    return { mode: value.mode, thoughtLevel: typeof value.thoughtLevel === "string" ? value.thoughtLevel.slice(0, 100) : null,
      ...(value.lean === true ? { lean: true } : {}) };
  }
  if (update.kind === "edit_policy" || update.kind === "permission_auto_decision") {
    if (value.mode !== "scope" && value.mode !== "review") return null;
    const paths = (raw: unknown) => Array.isArray(raw) ? raw.slice(0, 20).filter((path): path is string => typeof path === "string" && path.length <= 500) : [];
    if (update.kind === "edit_policy") {
      const autonomy = recordedAutonomy(value.autonomy);
      return { mode: value.mode, roots: Array.isArray(value.roots) ? value.roots.filter((root): root is string => typeof root === "string" && root.length <= 4_096) : [],
        scopeExpansion: false, ...(autonomy ? { autonomy } : {}) };
    }
    if (value.decision !== "approved" && value.decision !== "denied") return null;
    return { mode: value.mode, decision: value.decision, locations: paths(value.locations),
      toolCallId: typeof value.toolCallId === "string" ? value.toolCallId.slice(0, 200) : "",
      toolName: value.toolName === "Edit" || value.toolName === "Write" || value.toolName === "Read" ? value.toolName : "Ferramenta não elegível",
      optionId: value.decision === "approved" && typeof value.optionId === "string" ? value.optionId.slice(0, 200) : null,
      reason: typeof value.reason === "string" ? value.reason.slice(0, 300) : "Decisão de política do turno." };
  }
  if (update.kind === "agent_message_chunk" || update.kind === "user_message_chunk") {
    const content = value.content;
    if (content && typeof content === "object" && "type" in content && content.type === "text" && "text" in content && typeof content.text === "string") {
      // The id only tells where one message ends and the next begins.
      return { text: content.text, ...(typeof value.messageId === "string" ? { messageId: value.messageId.slice(0, 200) } : {}) };
    }
    return null;
  }
  if (update.kind === "plan") {
    if (!Array.isArray(value.entries)) return null;
    return { entries: value.entries.slice(0, 50).flatMap((item) => {
      const entry = item as { content?: unknown; status?: unknown } | null;
      return entry && typeof entry.content === "string" && entry.content.trim()
        ? [{ content: entry.content.slice(0, 500), status: typeof entry.status === "string" ? entry.status.slice(0, 40) : "pending" }] : [];
    }) };
  }
  if (update.kind === "tool_call" || update.kind === "tool_call_update") {
    return { toolCallId: typeof value.toolCallId === "string" ? value.toolCallId : "",
      title: typeof value.title === "string" ? value.title : null,
      name: typeof value.name === "string" ? value.name : null,
      toolKind: typeof value.kind === "string" ? value.kind : null,
      status: typeof value.status === "string" ? value.status : null,
      locations: Array.isArray(value.locations) ? value.locations.slice(0, 20)
        .flatMap((item) => item && typeof item === "object" && "path" in item && typeof item.path === "string"
          ? [item.path.slice(0, 500)] : []) : [] };
  }
  if (update.kind === "session_ready") {
    return { sessionId: update.sessionId, protocolVersion: value.protocolVersion,
      agentName: value.agentName, runtimeVersion: value.runtimeVersion };
  }
  if (update.kind === "usage_update") {
    return Object.fromEntries(Object.entries(value).filter(([, item]) => typeof item === "number" && Number.isFinite(item)));
  }
  return null;
}
function retainsLease(status: TaskStatus): boolean { return status === "planning" || status === "running"; }

function formatProviderLog(result: AgentRunResult): string {
  const usage = result.usage?.total ? `; ${result.usage.total} tokens` : "";
  const outcome = result.status === "success" ? "concluiu" : "falhou";
  const detail = result.status === "success" ? "" : ` Motivo: ${summarizeProviderResult(result)}`;
  return `${result.provider} ${outcome} em ${result.durationMs} ms${usage}.${detail}`;
}

function defaultDirectoryName(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts.at(-1) || path;
}

function isGitRepository(path: string): boolean {
  try {
    const metadata = statSync(join(path, ".git"));
    return metadata.isDirectory() || metadata.isFile();
  } catch { return false; }
}

function assertProjectIsolation(value: string): asserts value is ProjectIsolation {
  if (!(projectIsolations as readonly string[]).includes(value)) throw new Error("Modo de trabalho do projeto invalido.");
}
export function isTaskPriority(value: string): value is TaskPriority {
  return value === "low" || value === "normal" || value === "high" || value === "critical";
}
