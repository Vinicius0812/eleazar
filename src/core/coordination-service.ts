import { randomUUID } from "node:crypto";

import type { ChatReference } from "./chat-reference-types.js";
import { consumptionId } from "./consumption.js";
import type { BudgetTurn } from "./budget-admission.js";
import type { TokenUsage } from "./contracts.js";
import { conversationTitle, type Conversation, type ConversationStore } from "./conversations.js";
import {
  basicPlan, buildReport, consolidationTurn, coordinationError as failure, parseCoordinationPlan, parseParticipant, parsePlannerReply, planningTask, requestContext, subtaskTurn,
  type Coordination, type CoordinationParticipant, type CoordinationPlan, type CoordinationResult, type CoordinationRun, type CoordinationStore, type CoordinationSubtask,
  type CoordinationAreaReview, type CoordinationDecision, type CoordinationIndex, type CoordinationIsolation, type CoordinationIndexFilter, type CoordinationIndexRow, type CoordinationReviewFile,
  type CoordinationReviewStatus, type CoordinationStep, type CoordinationSummary, type CoordinationTurn, type CoordinationView, type CoordinationWriteGrant, type CoordinationWriteRecord, type IndexedCoordinationRun
} from "./coordination.js";
import { captureProblem, diffHashOf, newReview, parseReviewReply, reviewTurn, testEvidence, type ReviewCapture } from "./coordination-review.js";
import type { ControlRoomStore } from "./control-room.js";
import type { GroupAcp, GroupCliOption } from "./group-chat.js";
import type { IsolationReader, IsolationRole } from "./isolation.js";
import { memoryContext, selectMemories, suggestProjectMemories, type MemorySuggestionResult, type ProjectMemoryStore, type UsedMemory } from "./project-memory.js";

export interface CoordinationDeps {
  /** The text-only transport of the group chat. Its isolation checks decide who is eligible. */
  groupAcp?: GroupAcp;
  /**
   * Reads only what the operator selected, inside the conversation's project or Area.
   * "verify" fails when a reference changed since it was stamped; "refresh" stamps it again.
   */
  context(conversation: Conversation, references: unknown, mode: "verify" | "refresh"): Promise<{ references: ChatReference[]; context: string }>;
  /** Runs write subtasks. Without it the coordination is text-only. */
  writer?: CoordinationWriter;
  /** What each provider guarantees in a role. A participant without it blocks the plan and is never replaced. */
  isolation?: IsolationReader;
  /** Facts for the index that the coordination does not store. */
  areaName?(areaId: string): string | null;
  /** Pending questions and the usage the provider reported, if any. */
  execution?(executionId: string): Pick<CoordinationStep, "permissions" | "usage">;
  now?(): string;
  turnTimeoutMs?: number;
}

/** Host side of the write subtasks. Files, policies and providers stay behind this boundary. */
export interface CoordinationWriter {
  /** Resolves what each write subtask may touch now. This is what the operator reviews. */
  stamp(conversation: Conversation, plan: CoordinationPlan): CoordinationWriteGrant[];
  /** Fails when anything differs from the reviewed grants; otherwise their file state becomes the baseline of the run. */
  open(conversation: Conversation, runId: string, plan: CoordinationPlan, grants: readonly CoordinationWriteGrant[]): CoordinationWriteSession;
  recover(): void;
  /** Throws when the Area does not belong to the project. */
  requireArea(projectId: string, areaId: string): void;
  /** "current" only while every reviewed file still has exactly the reviewed contents. */
  reviewState(areaId: string, files: readonly CoordinationReviewFile[]): "current" | "stale";
}
export interface CoordinationWriteSession {
  overlaps(leftSubtaskId: string, rightSubtaskId: string): boolean;
  /** Settles only after the agent process ended, also when cancelled. `capture` is the subtask's own diff, when it has a reviewer. */
  run(subtask: CoordinationSubtask, context: string, record: CoordinationWriteRecord, signal: AbortSignal, onChange: () => void): Promise<WriteOutcome & { content: string }>;
}

interface Active {
  releases: Map<string, () => void>;
  serial?: boolean;
  conversationId: string;
  stop: AbortController;
  turns: Map<string, AbortController>;
  run?: CoordinationRun;
  timer?: ReturnType<typeof setTimeout> | undefined;
}
export interface Outcome { status: "done" | "failed" | "cancelled" | "conflict"; error: string | null; notStarted?: true; /** Reported by the provider for a text turn. */ usage?: TokenUsage }
type WriteOutcome = Outcome & { capture?: ReviewCapture };

const maxParallel = 3;
const progressMs = 250;
const maxIndexItems = 100;
const timedOut = Symbol("coordinationTimeout");
const cancelledBeforeSend = "Cancelado antes do envio. Nenhuma subtarefa foi iniciada.";

const withMemories = (context: string, memories: readonly UsedMemory[]) => [memoryContext(memories), context].filter(Boolean).join("\n\n");

function only(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => !keys.includes(key))) throw failure("Pedido de coordenação inválido.");
  return input as Record<string, unknown>;
}

/**
 * Plans, waits for an approval bound to one plan revision, runs the subtasks and consolidates them. Subtasks are
 * isolated text turns through `GroupAcp.respond`, except the ones the operator marked for writing, which go to
 * `CoordinationWriter`. A finished write with a reviewer sends its own diff through one more text turn; the opinion
 * and the operator's decision are only recorded. It has no other access to files, tasks or shells.
 */
export class CoordinationService {
  /** One entry per coordination that is reserving, planning or running. */
  readonly #active = new Map<string, Active>();
  /** Repeated clicks join the request already in flight. */
  readonly #pending = new Map<string, Promise<CoordinationView>>();
  readonly #jobs = new Set<Promise<void>>();
  #closed = false;

  constructor(private readonly store: CoordinationStore & ProjectMemoryStore & Pick<ControlRoomStore, "getProject" | "getArea"> &
    Pick<ConversationStore, "getConversation" | "updateConversation">, private readonly deps: CoordinationDeps) {}

  list(conversationId: string): CoordinationView[] {
    this.#conversation(conversationId);
    return this.store.listCoordinations(conversationId).map((item) => this.#view(item));
  }

  /** Coordinations of every conversation the filter allows, in one read and without answers, opinions or diffs. */
  index({ state, projectId, areaId, limit = 20 }: CoordinationIndexFilter): CoordinationIndex {
    if (state !== "active" && state !== "history") throw failure("Escolha as coordenações ativas ou o histórico.");
    if (!Number.isInteger(limit) || limit < 1 || limit > maxIndexItems) throw failure(`Informe um limite entre 1 e ${maxIndexItems}.`);
    const rows = this.store.listCoordinationIndex({ state, projectId: projectId ?? null, areaId: areaId ?? null, limit: limit + 1 });
    return { items: rows.slice(0, limit).map((row) => this.#summary(row)), more: rows.length > limit };
  }

  hasActive(): boolean { return this.#active.size > 0; }
  isActive(conversationId: string): boolean { return [...this.#active.values()].some((item) => item.conversationId === conversationId); }
  assertIdle(conversationId: string): void {
    if (this.isActive(conversationId)) throw failure("Há uma coordenação em andamento nesta conversa. Aguarde ou cancele.", 409);
  }

  async create(conversationId: string, input: unknown, localAccess: boolean): Promise<CoordinationView> {
    this.#requireLocal(localAccess);
    const body = only(input, ["id", "text", "references", "memories", "coordinator", "draft", "confirmExternal"]);
    const { id, draft } = body;
    const request = typeof body.text === "string" ? body.text.trim() : "";
    if (typeof id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw failure("Identificador da coordenação inválido.");
    if (!request || request.length > 20_000) throw failure("Escreva um pedido de até 20.000 caracteres.");
    if (draft !== "model" && draft !== "manual") throw failure("Escolha como montar o plano.");
    if (draft === "model" && body.confirmExternal !== true) throw failure("Confirme o envio do pedido e do contexto ao coordenador.");
    return this.#once(JSON.stringify(["create", conversationId, id, request]), async () => {
      const existing = this.store.getCoordination(id);
      if (existing) {
        if (existing.conversationId !== conversationId || existing.request !== request) throw failure("Este identificador já pertence a outra coordenação.", 409);
        return this.#view(existing);
      }
      const conversation = this.#conversation(conversationId);
      if (conversation.space !== "code" || !conversation.projectId) throw failure("Escolha um projeto no espaço Code para coordenar modelos.");
      this.assertIdle(conversationId);
      return this.#reserve(id, conversationId, async (active) => {
        const options = await this.#options();
        const coordinator = parseParticipant(body.coordinator, options);
        this.#requireIsolation({ coordinator, subtasks: [] });
        if (draft === "model") this.#assertBudget(conversation, [coordinator]);
        const { references, context } = await this.deps.context(conversation, body.references, "verify");
        if (active.stop.signal.aborted) throw failure(cancelledBeforeSend, 409);
        const memories = this.#memories(conversation, body.memories);
        const at = this.#now();
        const coordination: Coordination = { id, conversationId, request, references, ...(memories.length ? { memories, ...(draft === "model" ? { planningMemories: memories } : {}) } : {}),
          revision: 1, status: draft === "model" ? "planning" : "draft",
          ...(draft === "model" ? { planning: { participant: coordinator, status: "running" as const, startedAt: at, finishedAt: null } } : {}),
          plan: basicPlan(request, coordinator), notice: null, createdAt: at, updatedAt: at };
        if (!this.store.createCoordination(coordination)) throw failure("Esta coordenação já existe. Recarregue a conversa.", 409);
        this.store.updateConversation({ ...conversation, title: conversation.title === "Nova conversa" ? conversationTitle(request) : conversation.title, updatedAt: at });
        return draft === "model" ? () => this.#plan(coordination, withMemories(context, memories), options, active) : null;
      });
    });
  }

  /** Every save is a new revision, which cancels any earlier approval by definition. */
  async save(conversationId: string, id: string, input: unknown, localAccess: boolean): Promise<CoordinationView> {
    this.#requireLocal(localAccess);
    const body = only(input, ["expectedRevision", "plan", "refreshContext", "memories"]);
    if (body.refreshContext !== undefined && typeof body.refreshContext !== "boolean") throw failure("Opção de contexto inválida.");
    const current = this.#require(conversationId, id);
    if (current.status !== "draft" && current.status !== "finished") throw failure("Aguarde a etapa atual terminar antes de editar o plano.", 409);
    if (current.revision !== body.expectedRevision) throw failure("O plano mudou desde a leitura. Revise a versão atual.", 409);
    this.assertIdle(conversationId);
    return this.#reserve(id, conversationId, async () => {
      const plan = parseCoordinationPlan(body.plan, await this.#options());
      this.#requireIsolation(plan);
      const conversation = this.#conversation(conversationId);
      const references = body.refreshContext ? (await this.deps.context(conversation, current.references, "refresh")).references : current.references;
      const { grants: _previous, memories: selected, ...kept } = current;
      const memories = body.memories === undefined ? selected ?? [] : this.#memories(conversation, body.memories);
      const grants = plan.subtasks.some((item) => item.write) ? this.#writer().stamp(conversation, plan) : [];
      const next: Coordination = { ...kept, plan, ...(grants.length ? { grants } : {}), ...(memories.length ? { memories } : {}), references, revision: current.revision + 1, status: "draft", notice: null, updatedAt: this.#now() };
      if (!this.store.updateCoordination(next, current)) throw failure("O plano mudou durante a edição. Revise a versão atual.", 409);
      return null;
    });
  }

  /** Approving the same revision again returns its run. A revision is never sent twice. */
  async approve(conversationId: string, id: string, input: unknown, localAccess: boolean): Promise<CoordinationView> {
    this.#requireLocal(localAccess);
    const { revision, confirmExternal, confirmWrites, confirmReviews } = only(input, ["revision", "confirmExternal", "confirmWrites", "confirmReviews"]);
    if (typeof revision !== "number" || !Number.isSafeInteger(revision)) throw failure("Informe a revisão do plano aprovada.");
    if (confirmExternal !== true) throw failure("Confirme o envio aos participantes antes de executar.");
    return this.#once(JSON.stringify(["approve", conversationId, id, revision, confirmWrites === true, confirmReviews === true]), async () => {
      const current = this.#require(conversationId, id);
      if (this.store.listCoordinationRuns(id).some((run) => run.revision === revision)) return this.#view(current);
      if (current.revision !== revision) throw failure("A aprovação não corresponde à revisão atual do plano. Revise e aprove novamente.", 409);
      if (current.status !== "draft") throw failure("Este plano não está aguardando aprovação.", 409);
      const writes = current.plan.subtasks.some((item) => item.write);
      if (writes && confirmWrites !== true) throw failure("Este plano edita arquivos. Confirme os escopos de escrita apresentados antes de executar.");
      if (current.plan.subtasks.some((item) => item.reviewer) && confirmReviews !== true) {
        throw failure("Este plano envia o diff da Área a um revisor. Confirme esse envio antes de executar.");
      }
      this.assertIdle(conversationId);
      return this.#reserve(id, conversationId, async (active) => {
        const plan = parseCoordinationPlan(current.plan, await this.#options());
        const isolation = this.#requireIsolation(plan);
        const conversation = this.#conversation(conversationId);
        this.#assertBudget(conversation, [plan.coordinator, ...plan.subtasks.flatMap(({ participant, reviewer }) => reviewer ? [participant, reviewer] : [participant])]);
        const { references, context } = await this.deps.context(conversation, current.references, "verify");
        if (active.stop.signal.aborted) throw failure(cancelledBeforeSend, 409);
        // The operator approved these exact versions, so a later edit or removal stops the run before anything is sent.
        const memories = this.#memories(conversation, current.memories?.map(({ id: memoryId, version }) => ({ id: memoryId, version })));
        const at = this.#now();
        const runId = randomUUID();
        const cost = (participant: CoordinationParticipant, origin: BudgetTurn["origin"]): BudgetTurn =>
          ({ ...participant, origin, projectId: conversation.projectId });
        const admission = this.store.previewBudget?.([
          ...plan.subtasks.flatMap((item) => [cost(item.participant, item.write ? "coordination_write" : "coordination_text"),
            ...(item.reviewer ? [cost(item.reviewer, "coordination_review")] : [])]),
          cost(plan.coordinator, "coordination_consolidation")
        ]);
        if (admission?.refusal) throw failure(admission.refusal, 409);
        active.serial = admission?.serial ?? false;
        const session = writes ? this.#writer().open(conversation, runId, plan, current.grants ?? []) : null;
        const running: Coordination = { ...current, status: "running", notice: null, updatedAt: at };
        const run: CoordinationRun = { id: runId, coordinationId: id, revision, plan, ...(current.grants ? { grants: current.grants } : {}), ...(isolation.length ? { isolation } : {}), references, ...(memories.length ? { memories } : {}), status: "running", report: null, startedAt: at, finishedAt: null,
          results: plan.subtasks.map((item) => ({ subtaskId: item.id, status: "pending", content: "", error: null, startedAt: null, finishedAt: null,
            ...(item.reviewer ? { review: newReview(item.reviewer) } : {}) })) };
        if (!this.store.startCoordinationRun(running, run)) throw failure("O plano mudou antes da execução. Nada foi enviado.", 409);
        active.run = run;
        return () => this.#run(running, run, requestContext(current.request, withMemories(context, memories)), active, session);
      });
    });
  }

  /** Cancels everything, or one subtask. Tokens already used by the provider are not refunded. */
  cancel(conversationId: string, id: string, subtaskId?: unknown): CoordinationView {
    const current = this.#require(conversationId, id);
    const active = this.#active.get(id);
    if (subtaskId === undefined) active?.stop.abort();
    else {
      const result = active?.run?.results.find((item) => item.subtaskId === subtaskId);
      if (active && result?.status === "pending") {
        this.#finish(result, { status: "cancelled", error: null });
        this.#flush(active);
      } else if (result) active?.turns.get(result.subtaskId)?.abort();
    }
    return this.#view(current);
  }

  /** Records the operator's decision about one reviewed diff, while the files still are the reviewed ones. Nothing is published. */
  decide(conversationId: string, id: string, input: unknown, localAccess: boolean): CoordinationView {
    this.#requireLocal(localAccess);
    const { runId, subtaskId, diffHash, decision, note: rawNote } = only(input, ["runId", "subtaskId", "diffHash", "decision", "note"]);
    if (decision !== "accepted" && decision !== "changes_requested" && decision !== "rejected") throw failure("Escolha uma decisão válida.");
    if (rawNote !== undefined && (typeof rawNote !== "string" || rawNote.length > 2_000)) throw failure("A observação deve ter até 2.000 caracteres.");
    const current = this.#require(conversationId, id);
    if (this.#active.has(id)) throw failure("Aguarde a coordenação terminar antes de registrar a decisão.", 409);
    const run = this.store.listCoordinationRuns(id).find((item) => item.id === runId);
    const result = run?.results.find((item) => item.subtaskId === subtaskId);
    const review = result?.review;
    if (!run || !result?.write || !review) throw failure("Parecer não encontrado nesta coordenação.", 404);
    if (review.status !== "done" || !review.diffHash) throw failure("Só um parecer concluído pode receber uma decisão.", 409);
    if (diffHash !== review.diffHash || this.#reviewState(result.write.areaId, review.files) !== "current") {
      throw failure("Os arquivos mudaram depois da revisão. O parecer está obsoleto; prepare uma nova revisão do plano.", 409);
    }
    const note = typeof rawNote === "string" ? rawNote.trim() : "";
    const last = review.decisions.at(-1);
    if (last?.decision !== decision || last.note !== note) {
      const entry: CoordinationDecision = { decision, note, diffHash: review.diffHash, at: this.#now() };
      review.decisions = [...review.decisions.slice(-19), entry];
      this.store.saveCoordinationRun(run);
    }
    return this.#view(current);
  }

  /** Records what a finished run suggests for the project memory, always pending. Nothing is sent to a model. */
  suggestMemories(conversationId: string, id: string, input: unknown, localAccess: boolean): MemorySuggestionResult {
    this.#requireLocal(localAccess);
    const { runId } = only(input, ["runId"]);
    this.#require(conversationId, id);
    const { projectId, areaId } = this.#conversation(conversationId);
    const run = this.store.listCoordinationRuns(id).find((item) => item.id === runId);
    if (!run || !projectId) throw failure("Execução não encontrada nesta coordenação.", 404);
    if (run.status === "running" || run.status === "consolidating") throw failure("Aguarde a coordenação terminar antes de sugerir memórias.", 409);
    return suggestProjectMemories(this.store, { projectId, areaId: areaId ?? null, conversationId }, run);
  }

  /** Finished reviews of an Area for its Git view, newest run first, without the diffs. */
  areaReviews(projectId: string, areaId: string): CoordinationAreaReview[] {
    this.#writer().requireArea(projectId, areaId);
    return this.store.listAreaCoordinationRuns(areaId).flatMap(({ conversationId, run }) => run.results.flatMap((result): CoordinationAreaReview[] => {
      const subtask = run.plan.subtasks.find((item) => item.id === result.subtaskId);
      if (!subtask || result.write?.areaId !== areaId || result.review?.status !== "done") return [];
      const { patch: _patch, ...review } = result.review;
      return [{ conversationId, coordinationId: run.coordinationId, runId: run.id, subtaskId: subtask.id, title: subtask.title, executor: subtask.participant,
        review: { ...review, state: this.#reviewState(areaId, review.files) } }];
    }));
  }

  /** Runs once at startup, before any request. Nothing is sent again by itself. */
  recoverInterrupted(): void {
    const at = this.#now();
    this.deps.writer?.recover();
    for (const item of this.store.listActiveCoordinations()) {
      if (item.status === "planning") {
        this.store.updateCoordination({ ...item, status: "draft", updatedAt: at,
          planning: { participant: item.plan.coordinator, startedAt: item.createdAt, ...item.planning, status: "interrupted", finishedAt: at },
          notice: "O Eleazar foi reiniciado durante o planejamento. Um plano básico foi mantido para você editar." }, item);
        continue;
      }
      for (const run of this.store.listCoordinationRuns(item.id)) {
        if (run.status !== "running" && run.status !== "consolidating") continue;
        for (const result of run.results) {
          if (result.status === "pending" || result.status === "running") Object.assign(result, { status: "interrupted", finishedAt: at,
            ...(result.write ? { error: "O Eleazar foi reiniciado durante a escrita. A lista de arquivos pode estar incompleta; revise a Área na Central Git." } : {}) });
        }
        this.#closeReviews(run, "interrupted", "O Eleazar foi reiniciado antes do parecer. O diff não é reenviado.");
        if (run.status === "consolidating") run.consolidation = { participant: run.plan.coordinator, startedAt: null, ...run.consolidation, status: "interrupted", finishedAt: at };
        run.report = buildReport(run, null, "O Eleazar foi reiniciado antes da consolidação.");
        run.status = "interrupted";
        run.finishedAt = at;
        this.store.saveCoordinationRun(run);
      }
      this.store.updateCoordination({ ...item, status: "finished", updatedAt: at,
        notice: "O Eleazar foi reiniciado durante a execução. As respostas recebidas foram preservadas; prepare uma nova revisão para executar de novo." }, item);
    }
  }

  /**
   * Host shutdown. What was received is saved and recorded as interrupted, exactly as a restart would, before
   * anything is stopped; from then on a run in progress can no longer rewrite that record.
   */
  async closeAll(): Promise<void> {
    if (this.#closed) return;
    try {
      for (const active of this.#active.values()) this.#flush(active);
      this.#closed = true;
      this.recoverInterrupted();
    } finally {
      this.#closed = true;
      for (const active of this.#active.values()) active.stop.abort();
    }
    await Promise.allSettled([...this.#jobs]);
  }

  async #plan(coordination: Coordination, context: string, options: readonly GroupCliOption[], active: Active): Promise<void> {
    const { coordinator } = coordination.plan;
    let raw = "";
    const outcome = await this.#turn(active, "coordination_planning", consumptionId("planning", coordination.id), active.stop, coordinator, { text: requestContext(coordination.request, context), task: planningTask(options) }, (chunk) => { raw += chunk; });
    const at = this.#now();
    const planning: CoordinationTurn = { participant: coordinator, startedAt: coordination.createdAt, finishedAt: at, status: outcome.status === "cancelled" ? "cancelled" : "failed",
      ...(outcome.notStarted ? { notStarted: true } : {}),
      ...(outcome.usage ? { usage: outcome.usage } : {}) };
    let next: Coordination = { ...coordination, status: "draft", updatedAt: at, planning,
      notice: outcome.status === "cancelled" ? "Planejamento cancelado. Edite o plano básico para continuar." : `${outcome.error ?? ""} Edite o plano básico para continuar.`.trim() };
    if (outcome.status === "done") {
      try {
        const { plan, notes } = parsePlannerReply(raw, coordinator, options);
        next = { ...next, plan, revision: coordination.revision + 1, notice: notes.join(" ") || null, planning: { ...planning, status: "done" } };
      } catch (error) { next.notice = `${error instanceof Error ? error.message : "Plano inválido."} Edite o plano básico para continuar.`; }
    }
    this.store.updateCoordination(next, coordination);
  }

  async #run(coordination: Coordination, run: CoordinationRun, context: string, active: Active, session: CoordinationWriteSession | null): Promise<void> {
    const resultOf = (id: string) => run.results.find((item) => item.subtaskId === id)!;
    const inFlight = new Map<string, Promise<void>>();
    const collides = (subtask: CoordinationSubtask) => Boolean(subtask.write && session) &&
      run.plan.subtasks.some((other) => other.write && inFlight.has(other.id) && session!.overlaps(subtask.id, other.id));
    try {
      for (;;) {
        let blocked: boolean;
        do {
          blocked = false;
          for (const subtask of run.plan.subtasks) {
            const result = resultOf(subtask.id);
            if (result.status !== "pending") continue;
            if (active.stop.signal.aborted) { this.#finish(result, { status: "cancelled", error: null }); continue; }
            const dependencies = subtask.dependsOn.map(resultOf);
            const missing = dependencies.filter((item) => item.status !== "done" && item.status !== "pending" && item.status !== "running");
            if (missing.length) {
              this.#finish(result, { status: "blocked", error: `Não iniciada: sem a resposta de ${missing.map((item) => item.subtaskId).join(", ")}.` });
              blocked = true;
            } else if (inFlight.size < (active.serial ? 1 : maxParallel) && dependencies.every((item) => item.status === "done") && !collides(subtask)) {
              const controller = new AbortController();
              active.turns.set(subtask.id, controller);
              Object.assign(result, { status: "running", startedAt: this.#now() });
              const turn = subtaskTurn(run, subtask, context);
              const work: Promise<WriteOutcome> = subtask.write ? this.#write(session, AbortSignal.any([controller.signal, active.stop.signal]), subtask, turn.text, result, active)
                : this.#turn(active, "coordination_text", consumptionId("text", run.id, subtask.id), controller, subtask.participant, turn, (chunk) => {
                  result.content += chunk;
                  this.#progress(active);
                }, active.stop.signal);
              inFlight.set(subtask.id, work.then(({ status, error, capture, usage, notStarted }) => {
                this.#finish(result, { status, error });
                if (notStarted) result.notStarted = true;
                if (usage) result.usage = usage;
                this.#settleBudget(active, consumptionId("text", run.id, subtask.id));
                active.turns.delete(subtask.id);
                inFlight.delete(subtask.id);
                if (!result.review) return;
                // Takes the slot the subtask just left. The diff is already captured, so dependents do not wait for it.
                const key = `review:${subtask.id}`;
                inFlight.set(key, this.#review(run.id, subtask, result, capture ?? null, active).finally(() => {
                  this.#settleBudget(active, consumptionId("review", run.id, subtask.id));
                  inFlight.delete(key);
                }));
              }));
            }
          }
        } while (blocked);
        this.#flush(active);
        if (!inFlight.size) break;
        await Promise.race(inFlight.values());
      }
      // Only subtasks that never started still have a pending review here.
      this.#closeReviews(run, active.stop.signal.aborted ? "cancelled" : "blocked", active.stop.signal.aborted ? null : "A subtarefa não foi executada. Nada foi enviado ao revisor.");
      const done = run.results.filter((item) => item.status === "done").length;
      let raw: string | null = null;
      let error: string | null = active.stop.signal.aborted ? "Coordenação cancelada antes da consolidação." : null;
      if (done && !active.stop.signal.aborted) {
        run.status = "consolidating";
        const turn: CoordinationTurn = { participant: run.plan.coordinator, status: "running", startedAt: this.#now(), finishedAt: null };
        run.consolidation = turn;
        this.#flush(active);
        let answer = "";
        const outcome = await this.#turn(active, "coordination_consolidation", consumptionId("consolidation", run.id), active.stop, run.plan.coordinator, consolidationTurn(run, coordination.request), (chunk) => { answer += chunk; });
        if (outcome.notStarted) turn.notStarted = true;
        Object.assign(turn, { finishedAt: this.#now(), status: outcome.status === "cancelled" ? "cancelled" : "failed", ...(outcome.usage ? { usage: outcome.usage } : {}) });
        if (outcome.status === "done") raw = answer;
        else error = outcome.status === "cancelled" ? "Consolidação cancelada." : `A consolidação falhou. ${outcome.error ?? ""}`.trim();
      }
      run.report = buildReport(run, raw, error);
      if (run.consolidation && run.report.source === "model") run.consolidation.status = "done";
      run.status = active.stop.signal.aborted || run.results.every((item) => item.status === "cancelled") ? "cancelled" : !done ? "failed"
        : done === run.results.length && run.report.source === "model" && run.results.every((item) => !item.review || item.review.status === "done") ? "done" : "partial";
    } catch (error) {
      // Only host failures reach this point. Stop every turn before recording what was received.
      active.stop.abort();
      await Promise.allSettled(inFlight.values());
      for (const result of run.results) if (result.status === "pending" || result.status === "running") this.#finish(result, { status: "interrupted", error: null });
      this.#closeReviews(run, "interrupted", "A coordenação parou por uma falha local.");
      if (run.consolidation?.status === "running") Object.assign(run.consolidation, { status: "interrupted", finishedAt: this.#now() });
      run.report = buildReport(run, null, "A coordenação parou por uma falha local.");
      run.status = "interrupted";
      console.error("Falha na coordenação:", error instanceof Error ? error.message : error);
    }
    run.finishedAt = this.#now();
    this.#flush(active);
    this.store.updateCoordination({ ...coordination, status: "finished", updatedAt: run.finishedAt }, coordination);
  }

  /** One write subtask. Its record is kept whatever the outcome, because files may already have changed. */
  async #write(session: CoordinationWriteSession | null, signal: AbortSignal, subtask: CoordinationSubtask, context: string, result: CoordinationResult, active: Active): Promise<WriteOutcome> {
    const record: CoordinationWriteRecord = { areaId: subtask.write!.areaId, taskId: null, executionId: null, steps: [], files: [], conflicts: [] };
    result.write = record;
    try {
      if (!session) throw failure("A execução de escrita não está disponível.", 409);
      const { content, ...outcome } = await session.run(subtask, context, record, signal, () => this.#progress(active));
      result.content = content;
      return outcome;
    } catch (error) {
      return signal.aborted ? { status: "cancelled", error: null } : { status: "failed", error: error instanceof Error ? error.message : "A escrita não foi iniciada." };
    }
  }

  /** Reviews what one write subtask changed. A failed or blocked review is recorded and never changes the subtask. */
  async #review(runId: string, subtask: CoordinationSubtask, result: CoordinationResult, capture: ReviewCapture | null, active: Active): Promise<void> {
    const review = result.review!;
    const end = (status: CoordinationReviewStatus, error: string | null) => { Object.assign(review, { status, error, finishedAt: this.#now() }); };
    if (active.stop.signal.aborted || result.status === "cancelled") return end("cancelled", null);
    if (result.status !== "done") return end("blocked", "A escrita não terminou sem falhas. Nada foi enviado ao revisor.");
    if (capture) review.excluded = capture.excluded;
    const problem = captureProblem(capture);
    if (!capture || problem) return end("blocked", problem);
    const { files, patch } = capture;
    Object.assign(review, { status: "running", startedAt: this.#now(), files, patch, diffHash: diffHashOf(subtask.write!.areaId, subtask.id, capture), tests: testEvidence(result.content) });
    // Never throws: the run loop saves this state as soon as it wakes up.
    this.#progress(active);
    const controller = new AbortController();
    active.turns.set(subtask.id, controller);
    let raw = "";
    const outcome = await this.#turn(active, "coordination_review", consumptionId("review", runId, subtask.id), controller, review.reviewer, reviewTurn(subtask, review), (chunk) => { raw += chunk; }, active.stop.signal);
    active.turns.delete(subtask.id);
    if (outcome.notStarted) review.notStarted = true;
    if (outcome.usage) review.usage = outcome.usage;
    if (outcome.status !== "done") return end(outcome.status === "cancelled" ? "cancelled" : "failed", outcome.error);
    try {
      review.opinion = parseReviewReply(raw, review);
      end("done", null);
    } catch (error) { end("failed", error instanceof Error ? error.message : "Parecer inválido."); }
  }

  #closeReviews(run: CoordinationRun, status: CoordinationReviewStatus, error: string | null): void {
    for (const { review } of run.results) {
      if (review?.status === "pending" || review?.status === "running") Object.assign(review, { status, error, finishedAt: this.#now() });
    }
  }

  /** Usage reported after the turn was closed. The coordination keeps its result; only the consumption record is completed. */
  #lateUsage(callId: string, usage: TokenUsage): void {
    try { this.store.addConsumptionUsage?.(callId, usage); }
    catch (error) { console.error("Falha ao gravar o consumo de um turno encerrado:", error instanceof Error ? error.message : error); }
  }

  /** One isolated turn. It settles on timeout or cancellation even if the transport does not. `callId` is its consumption record. */
  async #turn(active: Active, origin: BudgetTurn["origin"], callId: string, controller: AbortController, participant: CoordinationParticipant, input: { text: string; task: string }, onText: (chunk: string) => void, parent?: AbortSignal): Promise<Outcome> {
    const signal = parent ? AbortSignal.any([controller.signal, parent]) : controller.signal;
    const limit = new AbortController();
    const current = AbortSignal.any([signal, limit.signal]);
    const startTimer = () => setTimeout(() => limit.abort(timedOut), this.deps.turnTimeoutMs ?? 120_000).unref();
    let timer = startTimer();
    let settled = false;
    // Waiting for a slot of the host does not spend the time of the answer.
    const onSlotWait = (waiting: boolean) => {
      clearTimeout(timer);
      if (!waiting && !settled) timer = startTimer();
    };
    let received = false;
    const reported: Pick<Outcome, "usage"> = {};
    let refusal: string | null = null;
    let endOnAbort!: () => void;
    const aborted = new Promise<void>((resolve) => { endOnAbort = resolve; });
    current.addEventListener("abort", endOnAbort, { once: true });
    try {
      // The turns before this one may have reached the limit after the plan was approved.
      const call = { ...participant, origin, projectId: this.store.getConversation(active.conversationId)?.projectId ?? null };
      refusal = this.store.budgetRefusal?.(call) ?? null;
      if (!current.aborted && !refusal) {
        const admission = this.store.reserveBudget?.(call);
        if (admission?.release) active.releases.set(callId, admission.release);
        refusal = admission?.refusal ?? null;
      }
      if (!current.aborted && !refusal) {
        await Promise.race([aborted, this.#acp().respond({ ...participant, ...input, signal: current, onSlotWait, onUsage: (usage) => { if (settled) this.#lateUsage(callId, usage); else reported.usage = usage; }, onText: (chunk) => {
          if (settled || current.aborted || !chunk) return;
          received ||= Boolean(chunk.trim());
          onText(chunk);
        } })]);
      }
    } catch { received = false; }
    finally {
      settled = true;
      clearTimeout(timer);
      current.removeEventListener("abort", endOnAbort);
    }
    if (signal.aborted) return { ...reported, status: "cancelled", error: null };
    if (refusal) return { status: "failed", error: refusal, notStarted: true };
    if (limit.signal.aborted) return { ...reported, status: "failed", error: "O tempo desta resposta acabou." };
    return received ? { ...reported, status: "done", error: null } : { ...reported, status: "failed", error: "A resposta deste participante não chegou." };
  }

  #finish(result: CoordinationResult, outcome: Pick<CoordinationResult, "status" | "error">): void {
    Object.assign(result, { ...outcome, finishedAt: this.#now() });
  }

  #settleBudget(active: Active, callId: string): void {
    const release = active.releases.get(callId);
    if (!release) return;
    this.#flush(active);
    release();
    active.releases.delete(callId);
  }

  #progress(active: Active): void {
    if (active.timer) return;
    active.timer = setTimeout(() => {
      // The final state is flushed separately, so a failed progress write must not take the host down.
      try { this.#flush(active); } catch { /* retried by the next change */ }
    }, progressMs);
    active.timer.unref();
  }
  #flush(active: Active): void {
    clearTimeout(active.timer);
    active.timer = undefined;
    if (active.run && !this.#closed) this.store.saveCoordinationRun(active.run);
  }

  /** Holds the conversation across async checks; the returned job, if any, keeps holding it in the background. */
  async #reserve(id: string, conversationId: string, prepare: (active: Active) => Promise<(() => Promise<void>) | null>): Promise<CoordinationView> {
    if (this.#closed) throw failure("O Eleazar está encerrando. Nada foi enviado.", 409);
    const active: Active = { conversationId, stop: new AbortController(), turns: new Map(), releases: new Map() };
    this.#active.set(id, active);
    let job: (() => Promise<void>) | null = null;
    try { job = await prepare(active); }
    finally { if (!job) this.#active.delete(id); }
    if (job) {
      const work = job().catch((error: unknown) => console.error("Falha ao registrar a coordenação:", error instanceof Error ? error.message : error))
        .finally(() => {
          for (const release of active.releases.values()) release();
          clearTimeout(active.timer);
          this.#active.delete(id);
        });
      this.#jobs.add(work);
      void work.then(() => this.#jobs.delete(work));
    }
    return this.#view(this.#require(conversationId, id));
  }

  #once(key: string, operation: () => Promise<CoordinationView>): Promise<CoordinationView> {
    const pending = this.#pending.get(key);
    if (pending) return pending;
    const started = operation().finally(() => this.#pending.delete(key));
    this.#pending.set(key, started);
    return started;
  }

  async #options(): Promise<GroupCliOption[]> {
    return this.#acp().options().catch(() => { throw failure("Não foi possível consultar as sessões ACP. Nada foi enviado.", 409); });
  }
  #acp(): GroupAcp {
    if (!this.deps.groupAcp) throw failure("CLI/ACP indisponível. Nada foi enviado.", 409);
    return this.deps.groupAcp;
  }
  /** Nothing starts when one of the participants could not finish its part. */
  #assertBudget({ projectId }: Conversation, participants: readonly CoordinationParticipant[]): void {
    for (const provider of new Set(participants.map((item) => item.provider))) {
      const refusal = this.store.budgetRefusal?.({ provider, projectId });
      if (refusal) throw failure(refusal, 409);
    }
  }

  /** Checks every participant in its own role and returns what the run records. The first one without the guarantee stops the plan. */
  #requireIsolation(plan: CoordinationPlan): CoordinationIsolation[] {
    const assess = this.deps.isolation;
    if (!assess) return []; // text only: the group transport already decided who is eligible
    const check = (role: IsolationRole, participant: CoordinationParticipant, subtaskId: string | null): CoordinationIsolation => {
      const { eligible, guarantee, osSandbox, reason } = assess(participant.provider, role);
      if (!eligible) throw failure(`${subtaskId === null ? "Coordenador" : `Subtarefa ${subtaskId}${role === "reviewer" ? ", revisor" : ""}`}: ${reason}`, 409);
      return { role, subtaskId, participant, guarantee, osSandbox };
    };
    return [check("coordinator", plan.coordinator, null), ...plan.subtasks.flatMap(({ id, participant, write, reviewer }) =>
      [check(write ? "area" : "group", participant, id), ...(reviewer ? [check("reviewer", reviewer, id)] : [])])];
  }
  #writer(): CoordinationWriter {
    if (!this.deps.writer) throw failure("Este servidor não tem um executor para escrever em Áreas.", 409);
    return this.deps.writer;
  }
  #memories(conversation: Conversation, input: unknown): UsedMemory[] {
    return selectMemories(this.store, conversation.projectId ?? "", conversation.areaId ?? null, input);
  }
  #requireLocal(localAccess: boolean): void {
    if (!localAccess) throw failure("Use a interface local direta para coordenar modelos.", 403);
  }
  #reviewState(areaId: string, files: readonly CoordinationReviewFile[]): "current" | "stale" {
    return this.deps.writer?.reviewState(areaId, files) ?? "stale";
  }
  #summary({ coordination, projectId, areaId, run, runs }: CoordinationIndexRow): CoordinationSummary {
    const { id, conversationId, request, status, revision, plan, notice, createdAt, updatedAt } = coordination;
    const areaIds = new Set([areaId, ...[...plan.subtasks, ...(run?.plan.subtasks ?? [])].map((subtask) => subtask.write?.areaId)]);
    return { id, conversationId, projectId, title: conversationTitle(request), status, revision, coordinator: plan.coordinator, notice, createdAt, updatedAt,
      areas: [...areaIds].flatMap((area) => area ? [{ id: area, name: this.deps.areaName?.(area) ?? null }] : []),
      plan: status === "draft" ? plan.subtasks.map((subtask) => this.#step(subtask)) : [],
      run: run && { id: run.id, revision: run.revision, status: run.status, startedAt: run.startedAt, finishedAt: run.finishedAt,
        steps: run.plan.subtasks.map((subtask) => this.#step(subtask, run.results.find((result) => result.subtaskId === subtask.id))) },
      runs };
  }
  #step(subtask: CoordinationSubtask, result?: IndexedCoordinationRun["results"][number]): CoordinationStep {
    const write = result?.write;
    const review = result?.review;
    const facts = write?.executionId ? this.deps.execution?.(write.executionId) : undefined;
    const last = review?.decisions.at(-1);
    return { id: subtask.id, title: subtask.title, participant: subtask.participant, dependsOn: subtask.dependsOn, areaId: subtask.write?.areaId ?? null,
      status: result?.status ?? "planned",
      // The text of a provider failure may quote its answer, so it stays in the conversation.
      reason: result && result.status !== "failed" ? result.error : null,
      files: write?.files.length ?? 0, conflicts: write?.conflicts.length ?? 0,
      permissions: result?.status === "running" ? facts?.permissions ?? [] : [], usage: facts?.usage ?? result?.usage ?? null,
      review: review ? { reviewer: review.reviewer, status: review.status, error: review.error, verdict: review.opinion?.verdict ?? null,
        decision: last ? { decision: last.decision, at: last.at } : null,
        state: write && review.status === "done" ? this.#reviewState(write.areaId, review.files) : null }
        : subtask.reviewer && !result ? { reviewer: subtask.reviewer, status: "pending", error: null, verdict: null, decision: null, state: null } : null };
  }
  #view(coordination: Coordination): CoordinationView {
    const runs = this.store.listCoordinationRuns(coordination.id);
    for (const { write, review } of runs.flatMap((run) => run.results)) {
      if (write && review?.status === "done") review.state = this.#reviewState(write.areaId, review.files);
    }
    return { ...coordination, runs };
  }
  #conversation(id: string): Conversation {
    const conversation = this.store.getConversation(id);
    if (!conversation) throw failure("Conversa não encontrada.", 404);
    return conversation;
  }
  #require(conversationId: string, id: string): Coordination {
    const coordination = this.store.getCoordination(id);
    if (!coordination || coordination.conversationId !== conversationId) throw failure("Coordenação não encontrada nesta conversa.", 404);
    return coordination;
  }
  #now(): string { return this.deps.now?.() ?? new Date().toISOString(); }
}
