import { randomUUID } from "node:crypto";

import {
  outboundActionKinds,
  type CommitFileGroup,
  type ControlRoomStore,
  type OutboundActionKind,
  type OutboundActionTarget,
  type RepositoryPublisher,
  type TaskOutboundAction,
  type TaskWorktree,
  type DirectPublishingDirectory
} from "./control-room.js";

export interface OutboundActionInput {
  kind: OutboundActionKind;
  title?: string;
  body?: string;
  directoryId?: string;
  files?: string[];
  filesByDirectory?: Record<string, string[]>;
  expectedBranch?: string;
}

/**
 * Explicit approval layer for anything that leaves the task's worktree: commit, push and
 * pull request. A request only records what would happen; nothing runs until the operator
 * approves that exact record. Merge and deploy are not offered at all.
 */
export class OutboundActionService {
  constructor(private readonly store: ControlRoomStore, private readonly publisher: RepositoryPublisher) {}

  list(taskId: string): TaskOutboundAction[] { return this.store.listOutboundActions(taskId); }

  async worktreeCommitFiles(taskId: string): Promise<CommitFileGroup[]> {
    const names = this.directoryNames(taskId);
    return Promise.all(this.idleWorktrees(taskId).map(async (worktree) =>
      ({ directoryId: worktree.directoryId, directoryName: names.get(worktree.directoryId) ?? worktree.directoryId,
        files: (await this.publisher.inspect(worktree)).files })));
  }

  async directDirectories(taskId: string): Promise<DirectPublishingDirectory[]> {
    const { task, directories } = this.directScope(taskId);
    if (task.usesWorktree || !this.publisher.direct) return [];
    return Promise.all(directories.map(async (directory) => {
      try { return { ...await this.publisher.direct!.inspect(directory.path), directoryId: directory.id, directoryName: directory.name }; }
      catch (error) { return { directoryId: directory.id, directoryName: directory.name, path: directory.path, branch: "", remote: null, files: [], error: error instanceof Error ? error.message : String(error) }; }
    }));
  }

  async request(taskId: string, input: OutboundActionInput, requestedBy = "local-operator"): Promise<TaskOutboundAction> {
    if (!outboundActionKinds.includes(input.kind)) throw new Error("Acao de saida invalida.");
    const title = input.title?.trim() || null;
    const body = input.body?.trim() || null;
    if (input.kind !== "push" && !title) throw new Error(input.kind === "commit" ? "Informe a mensagem do commit." : "Informe o titulo do pull request.");
    if (!this.store.getTask(taskId)?.usesWorktree) return this.requestDirect(taskId, input, title, body, requestedBy);
    const worktrees = this.idleWorktrees(taskId);
    if (this.store.listOutboundActions(taskId).some((action) => action.status === "pending" || action.status === "running")) {
      throw conflict("Ja existe uma acao aguardando decisao nesta tarefa.");
    }
    const names = this.directoryNames(taskId);
    const selection = input.kind === "commit" ? input.filesByDirectory : undefined;
    if (selection && Object.keys(selection).some((id) => !worktrees.some((worktree) => worktree.directoryId === id))) {
      throw conflict("A pasta da tarefa mudou. Revise os arquivos selecionados.");
    }
    const inspected: OutboundActionTarget[] = [];
    for (const worktree of worktrees) {
      const state = await this.publisher.inspect(worktree);
      const files = selection ? (Object.hasOwn(selection, worktree.directoryId) ? selection[worktree.directoryId]! : []) : state.files.slice(0, 50);
      if (selection && (new Set(files).size !== files.length || files.some((file) => !state.files.includes(file)))) {
        throw conflict("Os arquivos selecionados mudaram. Atualize a lista e revise a entrega.");
      }
      inspected.push({ directoryId: worktree.directoryId, directoryName: names.get(worktree.directoryId) ?? worktree.directoryId, branch: worktree.branch, ...state, files,
        ...(selection ? { changedFiles: files.length, selectedFiles: true } : {}) });
    }
    const targets = inspected.filter((target) => input.kind === "commit" ? target.changedFiles > 0 : target.commitsAhead > 0 && target.remote !== null);
    if (!targets.length) throw conflict(emptyReason(input.kind, inspected));
    const action: TaskOutboundAction = { id: randomUUID(), taskId, kind: input.kind, status: "pending", title, body, targets,
      result: null, requestedBy, createdAt: now(), decidedAt: null, finishedAt: null };
    this.store.createOutboundAction(action);
    return action;
  }

  /**
   * An action the operator asked for from a review screen that already showed what it does: it is
   * recorded (same audit trail as a request) and approved in the same step, with no second click.
   */
  async requestAndRun(taskId: string, input: OutboundActionInput, requestedBy = "local-operator"): Promise<TaskOutboundAction> {
    const action = await this.request(taskId, input, requestedBy);
    return this.decide(action.id, "approve");
  }

  async decide(actionId: string, decision: "approve" | "reject"): Promise<TaskOutboundAction> {
    const action = this.store.getOutboundAction(actionId);
    if (!action) throw Object.assign(new Error("Acao nao encontrada."), { statusCode: 404 });
    if (decision === "reject") {
      const rejected = this.store.updateOutboundAction(actionId, "pending", { status: "rejected", decidedAt: now(), finishedAt: now() });
      if (!rejected) throw conflict("A acao ja foi decidida.");
      return rejected;
    }
    const direct = action.targets.some((target) => target.direct);
    const worktrees = direct ? [] : this.idleWorktrees(action.taskId);
    if (direct) this.assertDirectIdle(action.taskId, action.targets.map((target) => target.directoryId), action.id);
    const running = this.store.updateOutboundAction(actionId, "pending", { status: "running", decidedAt: now() });
    if (!running) throw conflict("A acao ja foi decidida.");
    const lines: string[] = [];
    try {
      for (const target of action.targets) {
        if (target.direct) {
          const directory = this.directScope(action.taskId).directories.find((item) => item.id === target.directoryId);
          if (!directory || (await this.publisher.direct!.inspect(directory.path)).snapshot.root !== target.direct.root) throw new Error("A pasta da tarefa mudou. Revise uma nova acao.");
          if (action.kind === "commit") {
            target.direct.commit = await this.publisher.direct!.commit(target, [action.title, action.body].filter(Boolean).join("\n\n"));
            lines.push(`${target.directoryName}: commit ${target.direct.commit} em ${target.branch}`);
          } else if (action.kind === "push") lines.push(`${target.directoryName}: ${await this.publisher.direct!.push(target)}`);
          else throw new Error("Pull request direto nao esta disponivel.");
          continue;
        }
        const worktree = worktrees.find((item) => item.directoryId === target.directoryId);
        if (!worktree) throw new Error(`Worktree de ${target.directoryName} nao existe mais.`);
        lines.push(`${target.directoryName}: ${await this.run(action, worktree, target)}`);
      }
      return this.store.updateOutboundAction(actionId, "running", { status: "completed", targets: action.targets, result: lines.join("\n"), finishedAt: now() }) ?? running;
    } catch (error) {
      lines.push(`Falhou: ${error instanceof Error ? error.message : String(error)}`);
      return this.store.updateOutboundAction(actionId, "running", { status: "failed", result: lines.join("\n"), finishedAt: now() }) ?? running;
    }
  }

  private directScope(taskId: string) {
    const task = this.store.getTask(taskId);
    if (!task) throw Object.assign(new Error("Tarefa nao encontrada."), { statusCode: 404 });
    const project = this.store.getProject(task.projectId);
    const primaryId = task.targetDirectoryId ?? task.directoryIds[0] ?? project?.directories[0]?.id;
    const primary = project?.directories.find((directory) => directory.id === primaryId);
    if (!primary || (task.directoryIds.length > 0 && !task.directoryIds.includes(primary.id))) throw conflict("A pasta principal da tarefa nao esta mais cadastrada no projeto.");
    return { task, directories: [primary] };
  }

  private assertDirectIdle(taskId: string, ids: string[], actionId?: string) {
    const { task } = this.directScope(taskId);
    if (task.status !== "completed" && task.status !== "failed") throw conflict("Conclua a execucao da tarefa antes de publicar direto na pasta.");
    if (task.usesWorktree || task.dispatchLease || this.store.hasActiveDispatchForDirectories(ids)) throw conflict("Uma tarefa ocupa esta pasta. Aguarde o agente terminar.");
    if (this.store.hasActivePublicationForDirectories(ids, actionId)) throw conflict("Uma publicacao ocupa esta pasta. Conclua ou rejeite a aprovacao pendente.");
  }

  private async requestDirect(taskId: string, input: OutboundActionInput, title: string | null, body: string | null, requestedBy: string) {
    const publisher = this.publisher.direct;
    if (!publisher) throw conflict("Publicacao direta nao configurada neste host.");
    if (input.kind === "pull_request") throw conflict("Pull request direto nao esta disponivel.");
    const { task, directories } = this.directScope(taskId);
    const directory = directories[0]!;
    if (input.directoryId !== undefined && input.directoryId !== directory.id) throw conflict("A publicacao direta usa somente a pasta principal cadastrada na tarefa.");
    this.assertDirectIdle(task.id, [directory.id]);
    const state = await publisher.inspect(directory.path, input.kind === "commit" ? input.files ?? [] : undefined);
    if (input.expectedBranch !== state.branch) throw conflict("A branch mudou. Atualize a pasta e revise a mensagem novamente.");
    const previous = this.list(taskId).find((action) => action.kind === "commit" && action.status === "completed" && action.targets.some((target) => target.directoryId === directory.id && target.branch === state.branch && target.direct?.commit === state.snapshot.head));
    if (input.kind === "push" && !previous) throw conflict("Push direto exige o ultimo commit aprovado desta tarefa, sem commits posteriores. Envie os demais commits manualmente.");
    const target: OutboundActionTarget = { directoryId: directory.id, directoryName: directory.name, branch: state.branch, remote: state.remote, files: input.kind === "commit" ? input.files! : [], changedFiles: input.kind === "commit" ? input.files!.length : 0, commitsAhead: input.kind === "push" ? 1 : 0, direct: { ...state.snapshot, ...(input.kind === "push" ? { commit: state.snapshot.head } : {}) } };
    if (input.kind === "push" && !target.remote) throw conflict("O repositorio nao tem um unico remoto origin para push.");
    this.assertDirectIdle(task.id, [directory.id]);
    if (this.list(taskId).some((action) => action.status === "pending" || action.status === "running")) throw conflict("Ja existe uma acao aguardando decisao nesta tarefa.");
    const action: TaskOutboundAction = { id: randomUUID(), taskId, kind: input.kind, status: "pending", title, body, targets: [target], result: null, requestedBy, createdAt: now(), decidedAt: null, finishedAt: null };
    this.store.createOutboundAction(action);
    return action;
  }

  /** Marks actions left running by a previous host process as failed; their real outcome is unknown. */
  recoverInterrupted(): number {
    const interrupted = this.store.listActiveOutboundActions().filter((action) => action.status === "running");
    for (const action of interrupted) {
      this.store.updateOutboundAction(action.id, "running", { status: "failed", finishedAt: now(),
        result: "Host local reiniciado durante a acao; confira o estado do repositorio antes de repetir." });
    }
    return interrupted.length;
  }

  private run(action: TaskOutboundAction, worktree: TaskWorktree, target: OutboundActionTarget): Promise<string> {
    if (action.kind === "commit") {
      const message = [action.title, action.body].filter(Boolean).join("\n\n");
      return target.selectedFiles ? this.publisher.commit(worktree, message, target.files) : this.publisher.commit(worktree, message);
    }
    if (action.kind === "push") return this.publisher.push(worktree);
    return this.publisher.openPullRequest(worktree, action.title ?? worktree.branch, action.body ?? "");
  }

  private idleWorktrees(taskId: string): TaskWorktree[] {
    const task = this.store.getTask(taskId);
    if (!task) throw Object.assign(new Error("Tarefa nao encontrada."), { statusCode: 404 });
    if (task.dispatchLease) throw conflict("A tarefa esta em execucao; aguarde o agente terminar o turno.");
    const worktrees = this.store.listTaskWorktrees(taskId);
    if (!worktrees.length) throw conflict("Esta tarefa roda direto na pasta, sem branch propria. Commit, push e pull request exigem um repositorio Git isolado em worktree.");
    return worktrees;
  }

  private directoryNames(taskId: string): Map<string, string> {
    const task = this.store.getTask(taskId);
    const project = task ? this.store.getProject(task.projectId) : null;
    return new Map((project?.directories ?? []).map((directory) => [directory.id, directory.name]));
  }
}

function emptyReason(kind: OutboundActionKind, inspected: readonly OutboundActionTarget[]): string {
  if (kind === "commit") return "Nao ha alteracoes para commit.";
  if (inspected.every((target) => target.remote === null)) return "O repositorio nao tem o remoto origin configurado.";
  return "Nao ha commits novos na branch da tarefa; faca o commit primeiro.";
}
function now(): string { return new Date().toISOString(); }
function conflict(message: string): Error { return Object.assign(new Error(message), { statusCode: 409 }); }
