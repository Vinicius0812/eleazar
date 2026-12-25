import { createHash } from "node:crypto";
import { lstatSync, readdirSync, type BigIntStats } from "node:fs";
import { isAbsolute, join, parse, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { turnAutonomy } from "../core/autonomy.js";
import { areaPathDecision, type EffectiveAutonomy } from "../core/autonomy-rules.js";
import type { AgentUpdate } from "../core/contracts.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import type { Conversation } from "../core/conversations.js";
import type { CoordinationWriter } from "../core/coordination-service.js";
import { coordinationError as failure, writePrompt, type CoordinationPlan, type CoordinationSubtask, type CoordinationWrite, type CoordinationWriteGrant, type CoordinationWriteRecord } from "../core/coordination.js";
import { scopesOverlap, type WriteScope } from "../core/write-scope.js";
import { eligible, ProjectAreas } from "./project-areas.js";
import type { ControlRoomTaskExecutor, CoordinatedTurn } from "./task-executor.js";

const maxItems = 2_000;
const maxSteps = 200;
type WriteSubtask = CoordinationSubtask & { write: CoordinationWrite };
interface FileState { path: string; stamp: string }
/** Expected files by canonical absolute path. Only approved writes change it during a run. */
type Files = Map<string, FileState>;
interface Inspection { grant: Omit<CoordinationWriteGrant, "subtaskId">; root: string; scope: WriteScope; roots: string[]; files: Files }

const fold = (path: string) => process.platform === "win32" || process.platform === "darwin" ? path.normalize("NFC").toLowerCase() : path.normalize("NFC");
const contains = (parent: string, child: string, separator: string) => child === parent || child.startsWith(parent.endsWith(separator) ? parent : parent + separator);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const inspectItem = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const stampOf = (info: BigIntStats) => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
const stampAt = (path: string) => { const info = inspectItem(path); return info ? stampOf(info) : null; };
const isWrite = (subtask: CoordinationSubtask): subtask is WriteSubtask => subtask.write !== undefined;

/** From the item itself up to the drive. */
function identityChain(absolute: string): string[] {
  let current = parse(absolute).root;
  const ids: string[] = [];
  for (const part of ["", ...absolute.slice(current.length).split(sep).filter(Boolean)]) {
    if (part) current = join(current, part);
    const info = inspectItem(current);
    ids.push(info ? `${info.dev}:${info.ino}` : `${ids.at(-1) ?? ""}/${part.normalize("NFC").toLowerCase()}`);
  }
  return ids.reverse();
}

/** Resolves a requested scope again: Area folder, current policy, canonical paths and every file an agent could touch. */
function inspect(service: ControlRoomService, projectId: string, write: CoordinationWrite): Inspection {
  const areas = new ProjectAreas(service);
  const { area, path: root, identity } = areas.executionScope(projectId, write.areaId);
  const policy = JSON.parse(JSON.stringify(turnAutonomy(service.store, projectId, write.editPolicy, write.areaId) ?? null)) as EffectiveAutonomy | null;
  const located = new Map<string, { path: string; absolute: string }>();
  for (const requested of write.paths) {
    const absolute = requested === "." ? root : areas.authorizePath(projectId, write.areaId, requested, "read", true, true);
    const path = relative(root, absolute).split(sep).join("/") || ".";
    if (areaPathDecision(policy, path, "create") === "deny" && areaPathDecision(policy, path, "edit") === "deny") {
      throw failure(`A política da Área não permite escrever em ${path}.`, 409);
    }
    located.set(fold(absolute), { path, absolute });
  }
  // A path inside another approved one adds nothing.
  const targets = [...located].filter(([key]) => ![...located.keys()].some((other) => other !== key && contains(other, key, sep)))
    .map(([, target]) => target).sort((a, b) => a.path < b.path ? -1 : 1);
  const files: Files = new Map();
  let visited = 0;
  const visit = (absolute: string, path: string) => {
    if (++visited > maxItems) throw failure(`O escopo de escrita passa de ${maxItems} itens. Escolha caminhos menores.`);
    const info = inspectItem(absolute);
    if (!info) return;
    if (!info.isDirectory()) { files.set(fold(absolute), { path, stamp: stampOf(info) }); return; }
    for (const name of readdirSync(absolute).sort()) {
      const child = path === "." ? name : `${path}/${name}`;
      // The agent cannot reach these, so they are not part of the comparison either.
      if (eligible(name) && areaPathDecision(policy, child, "read") !== "deny") visit(join(absolute, name), child);
    }
  };
  for (const target of targets) visit(target.absolute, target.path);
  return {
    root, files, roots: targets.map((target) => fold(target.absolute)),
    scope: { targets: targets.map(({ absolute }) => ({ path: absolute.split(sep).join("/").normalize("NFC").toLowerCase(), ids: identityChain(absolute) })) },
    grant: { areaId: area.id, areaName: area.name, directoryId: area.directoryId, folder: area.path, paths: targets.map((target) => target.path),
      editPolicy: write.editPolicy, policy, fileCount: files.size, identity: hash(identity), state: hash([...files.values()]) }
  };
}

/** One write turn: refuses what was not approved, follows approved writes and reports everything else as a conflict. */
class WriteTurn implements CoordinatedTurn {
  readonly scope: WriteScope;
  readonly gitPaths: readonly string[];
  readonly #pending = new Map<string, { key: string; absolute: string; path: string }>();
  #stop: (() => void) | null = null;
  #began = false;
  #finished = false;

  constructor(private readonly deps: {
    service: ControlRoomService; projectId: string; write: CoordinationWrite; approved: Inspection; expected: Files;
    record: CoordinationWriteRecord; onChange(): void;
  }, readonly context: string) {
    this.scope = deps.approved.scope;
    const { folder, paths } = deps.approved.grant;
    this.gitPaths = paths.map((path) => path === "." ? folder : `${folder}/${path}`);
  }

  created(taskId: string): void { this.deps.record.taskId = taskId; this.step("Tarefa de Área criada para esta subtarefa."); }
  started(executionId: string, stop: () => void): void { this.deps.record.executionId = executionId; this.#stop = stop; this.deps.onChange(); }

  begin(): void {
    const { approved } = this.deps;
    let current: Inspection;
    try { current = this.inspect(); }
    catch (error) { this.conflict(".", messageOf(error)); throw failure(this.problem()!, 409); }
    if (current.grant.identity !== approved.grant.identity || !isDeepStrictEqual(current.grant.policy, approved.grant.policy) ||
      !isDeepStrictEqual(current.roots, approved.roots)) {
      this.conflict(".", "A política ou a pasta da Área mudou depois da aprovação.");
    }
    for (const path of this.differences(current)) this.conflict(path, "Mudou depois da aprovação, fora das escritas autorizadas.");
    const problem = this.problem();
    if (problem) throw failure(problem, 409);
    this.#began = true;
    this.step("Política, pasta e arquivos conferidos antes do início.");
  }

  guard({ toolCallId, path: absolute }: { toolCallId: string; path: string }, stage: "check" | "approve"): string | null {
    const { approved, service, projectId, write, expected } = this.deps;
    if (!this.#began || this.#finished || this.problem()) return "A subtarefa não pode mais escrever.";
    const key = fold(absolute);
    const local = relative(approved.root, absolute);
    const path = local.split(sep).join("/");
    if (!local || isAbsolute(local) || !approved.roots.some((root) => contains(root, key, sep))) {
      this.step(`Escrita recusada fora dos caminhos aprovados: ${isAbsolute(local) || local.startsWith("..") ? "fora da Área" : path}.`);
      return "Caminho fora do escopo aprovado para esta subtarefa.";
    }
    try {
      // Resolves links, folder identity and policy again. Review questions are answered in the permission itself.
      if (fold(new ProjectAreas(service).authorizePath(projectId, write.areaId, path, stampAt(absolute) === null ? "create" : "edit", true, true)) !== key) throw new Error("Caminho ambíguo.");
      if (stampAt(absolute) !== (expected.get(key)?.stamp ?? null)) {
        // The agent may have finished an approved write whose notice has not arrived yet.
        for (const [id, item] of this.#pending) if (item.key === key) this.settle(id, true);
      }
      if (stampAt(absolute) !== (expected.get(key)?.stamp ?? null)) return this.interrupt(path, "Mudou por fora durante a execução. O arquivo foi preservado.");
    } catch (error) { return this.interrupt(path, messageOf(error)); }
    if (stage === "approve") {
      this.#pending.set(toolCallId, { key, absolute, path });
      this.step(`Escrita autorizada: ${path}.`);
    }
    return null;
  }

  update({ kind, payload }: AgentUpdate): void {
    if (kind !== "tool_call_update" || typeof payload.toolCallId !== "string") return;
    if (payload.status === "completed" || payload.status === "failed") this.settle(payload.toolCallId, payload.status === "completed");
  }

  finish(): string | null {
    if (!this.#began || this.#finished) return this.problem();
    for (const id of [...this.#pending.keys()]) this.settle(id, true);
    this.#finished = true;
    try {
      const current = this.inspect();
      if (current.grant.identity !== this.deps.approved.grant.identity) this.conflict(".", "A pasta da Área mudou durante a execução.");
      for (const path of this.differences(current)) this.conflict(path, "Mudou durante a execução sem passar pela autorização desta subtarefa.");
    } catch (error) { this.conflict(".", messageOf(error)); }
    const { files } = this.deps.record;
    this.step(files.length ? `${files.length} arquivo(s) alterado(s) por escritas autorizadas.` : "Nenhum arquivo alterado por escritas autorizadas.");
    return this.problem();
  }

  problem(): string | null {
    const { conflicts } = this.deps.record;
    return conflicts.length ? `Conflito em ${conflicts.slice(0, 5).map((item) => item.path === "." ? "toda a Área" : item.path).join(", ")}: ${conflicts[0]!.reason}` : null;
  }

  private inspect(): Inspection { return inspect(this.deps.service, this.deps.projectId, this.deps.write); }

  private differences(current: Inspection): string[] {
    const { expected, approved } = this.deps;
    const paths = [...current.files].filter(([key, file]) => expected.get(key)?.stamp !== file.stamp).map(([, file]) => file.path);
    for (const [key, file] of expected) {
      if (!current.files.has(key) && approved.roots.some((root) => contains(root, key, sep))) paths.push(file.path);
    }
    return paths;
  }

  /** Accepts the result of one approved write. A write reported as failed never explains a change. */
  private settle(toolCallId: string, written: boolean): void {
    const item = this.#pending.get(toolCallId);
    if (!item) return;
    this.#pending.delete(toolCallId);
    const { expected, record } = this.deps;
    const before = expected.get(item.key)?.stamp ?? null;
    const after = stampAt(item.absolute);
    if (!written || before === after) return;
    if (after === null) expected.delete(item.key); else expected.set(item.key, { path: item.path, stamp: after });
    const known = record.files.find((file) => file.path === item.path);
    if (!known) record.files.push({ path: item.path, kind: before === null ? "created" : after === null ? "deleted" : "modified" });
    this.deps.onChange();
  }

  private interrupt(path: string, reason: string): string {
    this.conflict(path, reason);
    this.#stop?.();
    return reason;
  }
  private conflict(path: string, reason: string): void {
    const { conflicts } = this.deps.record;
    if (conflicts.some((item) => item.path === path) || conflicts.length >= 50) return;
    conflicts.push({ path, reason });
    this.step(`Conflito em ${path === "." ? "toda a Área" : path}. ${reason}`);
  }
  private step(text: string): void {
    const { steps } = this.deps.record;
    if (steps.length < maxSteps) steps.push({ at: new Date().toISOString(), text });
    this.deps.onChange();
  }
}

/** Connects the coordinator to the Area executor. It adds no tool: agents keep Read, Edit and Write inside one Area. */
export function createAreaWriter(service: ControlRoomService, executor: Pick<ControlRoomTaskExecutor, "runCoordinated" | "registry">): CoordinationWriter {
  function resolve(conversation: Conversation, plan: CoordinationPlan): Map<string, Inspection> {
    const { projectId, areaId } = conversation;
    if (!projectId) throw failure("A escrita exige uma conversa ligada a um projeto.", 409);
    return new Map(plan.subtasks.filter(isWrite).map((subtask) => {
      const label = `Subtarefa ${subtask.id}`;
      if (areaId !== undefined && subtask.write.areaId !== areaId) throw failure(`${label}: esta conversa só pode escrever na própria Área.`);
      const provider = executor.registry.get(subtask.participant.provider)?.descriptor;
      if (provider?.transport !== "acp" || !provider.areaExecution) throw failure(`${label}: o participante não oferece escrita restrita por Área.`, 409);
      try { return [subtask.id, inspect(service, projectId, subtask.write)] as const; }
      catch (error) { throw failure(`${label}: ${messageOf(error)}`, (error as { statusCode?: number }).statusCode ?? 400); }
    }));
  }

  return {
    stamp: (conversation, plan) => [...resolve(conversation, plan)].map(([subtaskId, item]) => ({ subtaskId, ...item.grant })),

    open(conversation, runId, plan, grants) {
      const approved = resolve(conversation, plan);
      const current = [...approved].map(([subtaskId, item]) => ({ subtaskId, ...item.grant }));
      if (!isDeepStrictEqual(current, grants)) {
        throw failure("A política, a pasta ou os arquivos do escopo de escrita mudaram depois da revisão. Atualize os escopos, salve e aprove a nova revisão.", 409);
      }
      const expected: Files = new Map([...approved.values()].flatMap((item) => [...item.files]));
      return {
        overlaps: (left, right) => scopesOverlap(approved.get(left)!.scope, approved.get(right)!.scope),
        async run(subtask, context, record, signal, onChange) {
          const item = approved.get(subtask.id)!;
          const projectId = conversation.projectId!;
          const turn = new WriteTurn({ service, projectId, write: subtask.write!, approved: item, expected, record, onChange }, context);
          const outcome = await executor.runCoordinated({ runId, projectId, areaId: item.grant.areaId, title: `Coordenação: ${subtask.title}`,
            prompt: writePrompt(subtask, item.grant.paths), provider: subtask.participant.provider, model: subtask.participant.model, editPolicy: item.grant.editPolicy }, turn, signal);
          const problem = turn.problem();
          if (problem || outcome.occupied) return { status: "conflict", content: outcome.response, error: problem ?? outcome.error };
          if (signal.aborted) return { status: "cancelled", content: outcome.response, error: null };
          return { status: outcome.ok ? "done" : "failed", content: outcome.response, error: outcome.error };
        }
      };
    },

    recover() {
      // Created but never dispatched when the host stopped. The others were already failed by the store.
      for (const task of service.listTasks()) {
        if (task.coordinationRunId && task.status === "queued") service.transitionTask(task.id, "cancelled", "startup", "coordenação interrompida");
      }
    }
  };
}
