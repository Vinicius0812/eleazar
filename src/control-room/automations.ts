import { randomUUID } from "node:crypto";

import { nextOccurrence, occurrences, startOfLocalDay } from "../core/automation-schedule.js";
import {
  assessQuota, parseAutomation,
  type Automation, type AutomationDefinition, type AutomationReasonCode, type AutomationRun, type AutomationRunPatch, type AutomationState, type AutomationStore, type AutomationView, type ProviderQuotaReading
} from "../core/automations.js";
import type { ProviderName } from "../core/contracts.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import { conflict, statusError } from "../core/errors.js";
import { describeError } from "../core/pending-writes.js";
import { AdmissionRefused, type ControlRoomTaskExecutor, type UnattendedTurn } from "./task-executor.js";

const tickMs = 15_000;
/** A time seen later than this was missed: the computer slept or the host was in maintenance. */
export const lateToleranceMs = 60_000;
/** A quota reading older than this is taken again before the prompt. */
const quotaFreshMs = 60_000;

export interface AutomationDeps {
  store: AutomationStore;
  service: ControlRoomService;
  executor: Pick<ControlRoomTaskExecutor, "startUnattended" | "registry">;
  /** Fresh account reading; it must never come from an old cache. */
  quota(provider: ProviderName, scope: { projectId: string; automationId: string }): Promise<ProviderQuotaReading>;
  /** True during maintenance and shutdown: nothing starts and nothing is written. */
  blocked(): boolean;
  now?(): Date;
  report?(message: string, error: unknown): void;
}

/** Automations of this host. They only run while it is open, one run at a time each, always as a restricted analysis. */
export class AutomationService {
  readonly #deps: AutomationDeps;
  readonly #dispatching = new Set<string>();
  readonly #work = new Set<Promise<void>>();
  #startedAt = Infinity;
  #timer: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  constructor(deps: AutomationDeps) { this.#deps = deps; }

  /** Times before this moment are recorded as missed, never run. `everyMs` 0 leaves the ticks to the caller. */
  start(everyMs = tickMs): void {
    if (this.#closed || this.#startedAt !== Infinity) return;
    this.#startedAt = this.#now().getTime();
    this.tick();
    if (everyMs > 0) {
      this.#timer = setInterval(() => this.tick(), everyMs);
      this.#timer.unref();
    }
  }

  /** Stops the clock at once and waits for the preparations in progress. The executor ends the turns. */
  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#timer);
    await Promise.all([...this.#work]);
  }

  /** A run is being prepared, before the executor knows about it. */
  hasActive(): boolean { return this.#dispatching.size > 0; }

  /** Records what ended and starts what is due. Never throws: one broken automation must not stop the others. */
  tick(): void {
    if (this.#closed || this.#deps.blocked()) return;
    try {
      this.#settleOpenRuns();
      const now = this.#now();
      for (const automation of this.#deps.store.list()) {
        if (automation.status !== "active" || !automation.nextRunAt || Date.parse(automation.nextRunAt) > now.getTime()) continue;
        try { this.#fire(automation, now); }
        catch (error) { this.#report(`Falha ao processar a automação ${automation.id}:`, error); }
      }
    } catch (error) { this.#report("Falha no agendador de automações:", error); }
  }

  list(projectId?: string): AutomationView[] { return this.#deps.store.list(projectId).map((automation) => this.#view(automation)); }
  get(id: string): AutomationView { return this.#view(this.#require(id)); }
  runs(id: string, limit = 50, before?: string): AutomationRun[] {
    this.#require(id);
    return this.#deps.store.listRuns(id, limit, before);
  }

  /** Always created disabled. */
  create(input: unknown): AutomationView {
    const definition = parseAutomation(input);
    this.#assertRunnable(definition);
    const at = this.#now().toISOString();
    const automation: Automation = { ...definition, id: randomUUID(), status: "disabled", statusReason: null, nextRunAt: null, consecutiveFailures: 0,
      revision: 1, createdAt: at, updatedAt: at };
    this.#deps.store.create(automation);
    return this.#view(automation);
  }

  /** Applies to the next runs. An active automation stays active, with its next time computed again from now. */
  update(id: string, input: unknown, revision: number): AutomationView {
    const current = this.#require(id);
    if (current.revision !== revision) throw conflict("A automação foi alterada em outro lugar. Atualize e revise antes de salvar.");
    const definition = parseAutomation(input, current);
    this.#assertRunnable(definition);
    const now = this.#now();
    const nextRunAt = current.status === "active" ? this.#nextOrRefuse(definition, now) : null;
    const next: Automation = { ...current, ...definition, nextRunAt, revision: revision + 1, updatedAt: now.toISOString() };
    if (!this.#deps.store.save(next, revision)) throw conflict("A automação foi alterada em outro lugar. Atualize e revise antes de salvar.");
    return this.#view(next);
  }

  activate(id: string): AutomationView {
    const automation = this.#require(id);
    if (automation.status === "active") return this.#view(automation);
    this.#assertRunnable(automation);
    const now = this.#now();
    this.#deps.store.setState(id, { status: "active", statusReason: null, nextRunAt: this.#nextOrRefuse(automation, now), consecutiveFailures: 0 }, now.toISOString());
    return this.get(id);
  }

  /** Stops the next times. A run in progress goes on; it is cancelled through its execution. */
  pause(id: string): AutomationView {
    const automation = this.#require(id);
    if (automation.status !== "active") throw conflict("Só uma automação ativa pode ser pausada.");
    this.#deps.store.setState(id, { ...stateOf(automation), status: "paused", statusReason: "Pausada pelo operador.", nextRunAt: null }, this.#now().toISOString());
    return this.get(id);
  }

  /** Explicit run, in any state and without moving the schedule. The same limits and protections apply. */
  runNow(id: string): AutomationRun {
    if (this.#closed || this.#deps.blocked()) throw conflict("O servidor local está em manutenção ou encerrando.");
    this.#settleOpenRuns();
    const automation = this.#require(id);
    this.#assertRunnable(automation);
    const now = this.#now();
    const refusal = this.#gate(automation, now);
    if (refusal) throw conflict(refusal.reason);
    const run = this.#newRun(automation, now, { trigger: "manual" });
    this.#deps.store.claim(id, null, [run], run.createdAt);
    this.#launch(automation, run);
    return run;
  }

  #fire(automation: Automation, now: Date): void {
    const { store } = this.#deps;
    const due = new Date(automation.nextRunAt!);
    const found = occurrences(automation.schedule, new Date(due.getTime() - 1), now);
    // The time zone data may have changed since it was computed: the promised time still counts.
    const times = found.length ? found : [due];
    const last = times.at(-1)!;
    const onTime = last.getTime() >= this.#startedAt && now.getTime() - last.getTime() <= lateToleranceMs;
    const missed = onTime ? times.slice(0, -1) : times;
    const next = nextOccurrence(automation.schedule, now);
    const state: AutomationState = next ? { ...stateOf(automation), nextRunAt: next.toISOString() }
      : { ...stateOf(automation), status: "disabled", statusReason: "O horário único já passou.", nextRunAt: null };
    const runs: AutomationRun[] = [];
    if (missed.length) runs.push(this.#newRun(automation, now, { scheduledAt: missed[0]!.toISOString(), missedCount: missed.length, status: "missed", reasonCode: "missed",
      reason: `${missed.length === 1 ? "Horário perdido" : `${missed.length} horários perdidos`}: o Eleazar estava fechado, suspenso ou em manutenção. Nada foi recuperado.` }));
    const refusal = onTime ? this.#gate(automation, now) : null;
    const run = onTime ? this.#newRun(automation, now, { scheduledAt: last.toISOString(), ...(refusal ? { status: "skipped" as const, reasonCode: refusal.code, reason: refusal.reason } : {}) }) : null;
    if (run) runs.push(run);
    // The time is spent in this transaction, before anything starts: a crash from here on never repeats it.
    const claimed = store.claim(automation.id, state, runs, now.toISOString());
    if (run && !refusal && claimed.includes(run.id)) this.#launch(automation, run);
  }

  /** Checks that need no provider. */
  #gate(automation: Automation, now: Date): { code: AutomationReasonCode; reason: string } | null {
    const { store } = this.#deps;
    if (store.listOpenRuns(automation.id).length) return { code: "overlap", reason: "A execução anterior desta automação ainda não terminou." };
    const { maxRunsPerDay } = automation.limits;
    if (store.countRuns(automation.id, startOfLocalDay(now, automation.schedule.timeZone).toISOString()) >= maxRunsPerDay) {
      return { code: "daily_limit", reason: `O limite de ${maxRunsPerDay} execuções por dia desta automação foi atingido.` };
    }
    return null;
  }

  #launch(automation: Automation, run: AutomationRun): void {
    this.#dispatching.add(run.id);
    const work: Promise<void> = this.#dispatch(automation, run)
      .catch((error: unknown) => this.#report(`Falha ao registrar a execução ${run.id} de uma automação:`, error))
      .finally(() => { this.#dispatching.delete(run.id); this.#work.delete(work); });
    this.#work.add(work);
  }

  async #dispatch(automation: Automation, run: AutomationRun): Promise<void> {
    const { store, service, executor } = this.#deps;
    let taskId: string | null = null;
    try {
      this.#assertRunnable(automation);
      const turn = this.#turn(automation, run);
      // Asked before the task exists, so a day without quota does not fill the list with cancelled tasks.
      const refusals: Array<{ code: AutomationReasonCode; reason: string }> = [];
      const providers = this.#providers(automation);
      for (const provider of providers) {
        const refusal = await turn.check(provider);
        if (refusal) refusals.push(refusal);
      }
      if (refusals.length && refusals.length === providers.length) {
        const code = refusals.some((refusal) => refusal.code === "quota") ? "quota" : "quota_unverified";
        return this.#finish(run.id, { status: "skipped", reasonCode: code, reason: refusals.map(({ reason }) => reason).join(" ") });
      }
      if (this.#closed || this.#deps.blocked()) return this.#finish(run.id, { status: "interrupted", reason: "O Eleazar foi encerrado antes do início." });
      if (run.trigger === "schedule" && store.get(automation.id)?.status === "paused") {
        return this.#finish(run.id, { status: "skipped", reasonCode: "paused", reason: "A automação foi pausada antes do início." });
      }
      if (service.store.hasActivePublicationForDirectories([automation.directoryId])) {
        return this.#finish(run.id, { status: "skipped", reasonCode: "overlap", reason: "Há uma publicação em andamento nesta pasta." });
      }
      const task = service.createTask({ projectId: automation.projectId, targetDirectoryId: automation.directoryId, directoryIds: [automation.directoryId],
        title: automation.name, prompt: automation.prompt, kind: "research" });
      taskId = task.id;
      store.updateRun(run.id, { taskId });
      await executor.startUnattended(taskId, automation.provider, automation.model ?? undefined, turn);
      const execution = service.store.listExecutions(taskId).at(-1);
      store.updateRun(run.id, { status: "running", executionId: execution?.id ?? null, provider: execution?.provider ?? null, model: execution?.model ?? automation.model });
    } catch (error) {
      const reason = describeError(error).slice(0, 1_000);
      if (taskId) this.#cancelQueued(taskId, reason);
      if (error instanceof AdmissionRefused) this.#finish(run.id, { status: "skipped", reasonCode: "quota", reason });
      else if (this.#closed || this.#deps.blocked()) this.#finish(run.id, { status: "interrupted", reason });
      else this.#finish(run.id, { status: "failed", reason });
    }
  }

  #turn(automation: Automation, run: AutomationRun): UnattendedTurn & { check(provider: ProviderName): Promise<{ code: "quota" | "quota_unverified"; reason: string } | null> } {
    const { store, service, executor, quota } = this.#deps;
    const { limits } = automation;
    const scope = { projectId: automation.projectId, automationId: automation.id };
    const readings = new Map<ProviderName, { at: number; reading: ProviderQuotaReading }>();
    const check = async (provider: ProviderName) => {
      let known = readings.get(provider);
      if (!known || Math.abs(this.#now().getTime() - known.at) > quotaFreshMs) {
        // A reading that failed is an unknown quota, never a free one.
        const reading = await quota(provider, scope).catch((): ProviderQuotaReading => ({ windows: null, budgetUsedPercent: null }));
        known = { at: this.#now().getTime(), reading };
        readings.set(provider, known);
      }
      const { reading } = known;
      store.updateRun(run.id, { quota: { provider, verified: Boolean(reading.windows?.length), windows: reading.windows ?? [], budgetUsedPercent: reading.budgetUsedPercent } });
      // The block of the budget and the reserve of the automation both apply, so the stricter one always wins.
      const refusal = service.store.budgetRefusal?.({ provider, ...scope }) ??
        (automation.provider === "auto" ? null : service.store.previewBudget?.([{
          provider, ...scope, model: automation.model, origin: "automation", minQuotaPercent: limits.minQuotaPercent
        }]).refusal);
      return refusal ? { code: "quota" as const, reason: refusal } : assessQuota(executor.registry.label(provider), reading, limits);
    };
    return {
      check,
      automationId: automation.id,
      minQuotaPercent: limits.minQuotaPercent,
      budgetDenied: (reason) => store.updateRun(run.id, { reasonCode: "quota", reason }),
      ...(automation.lean ? { lean: true as const } : {}),
      permissionTimeoutMs: limits.permissionTimeoutMinutes * 60_000,
      admit: async (provider, stage) => {
        const refusal = await check(provider);
        // From the queue on, the execution ends as failed; this record is what tells a refusal from a failure.
        if (refusal && stage === "run") store.updateRun(run.id, { reasonCode: refusal.code, reason: refusal.reason });
        return refusal?.reason ?? null;
      },
      permissionExpired: (title) => store.updateRun(run.id, { reasonCode: "permission_expired",
        reason: `Permissão recusada após ${limits.permissionTimeoutMinutes} min sem resposta: ${title.slice(0, 200)}` })
    };
  }

  /** Reads the end of each open run from its execution, which also covers the ones a restart interrupted. */
  #settleOpenRuns(): void {
    for (const run of this.#deps.store.listOpenRuns()) {
      if (this.#dispatching.has(run.id)) continue;
      try { this.#settle(run); }
      catch (error) { this.#report(`Falha ao concluir o registro da execução ${run.id}:`, error); }
    }
  }

  #settle(run: AutomationRun): void {
    const { store } = this.#deps.service;
    const execution = run.executionId ? store.getExecution(run.executionId) : run.taskId ? store.listExecutions(run.taskId).at(-1) ?? null : null;
    if (!execution) {
      if (run.executionId) return this.#finish(run.id, { status: "cancelled", reason: "A tarefa foi excluída antes do registro do resultado." });
      const reason = "O Eleazar foi encerrado antes do início.";
      if (run.taskId) this.#cancelQueued(run.taskId, reason);
      return this.#finish(run.id, { status: "interrupted", reason });
    }
    if (execution.status === "planned" || execution.status === "running") return;
    const facts: AutomationRunPatch = { executionId: execution.id, provider: execution.provider, model: execution.model ?? run.model, usage: execution.usage ?? null };
    const expired = run.reasonCode === "permission_expired";
    if (execution.status === "completed") return this.#finish(run.id, { ...facts, status: "completed" });
    if (execution.status === "cancelled") return this.#finish(run.id, { ...facts, status: expired ? "failed" : "cancelled", reason: expired ? run.reason : execution.summary });
    if (run.reasonCode === "quota" || run.reasonCode === "quota_unverified") return this.#finish(run.id, { ...facts, status: "skipped" });
    const interrupted = store.listExecutionEvents(execution.id).at(-1)?.kind === "interrupted";
    const summary = execution.summary?.slice(0, 1_000) ?? "A execução falhou.";
    this.#finish(run.id, { ...facts, status: interrupted ? "interrupted" : "failed", reason: expired ? `${run.reason} ${summary}` : summary });
  }

  /** Only a failure counts towards the pause, and only a success clears the count. */
  #finish(runId: string, patch: AutomationRunPatch & Pick<AutomationRun, "status">): void {
    const { store } = this.#deps;
    const at = this.#now().toISOString();
    store.updateRun(runId, { ...patch, finishedAt: at });
    if (patch.status !== "completed" && patch.status !== "failed") return;
    const run = store.getRun(runId);
    const automation = run && store.get(run.automationId);
    if (!automation) return;
    const consecutiveFailures = patch.status === "completed" ? 0 : automation.consecutiveFailures + 1;
    const stop = automation.status === "active" && consecutiveFailures >= automation.limits.maxConsecutiveFailures;
    store.setState(automation.id, { ...stateOf(automation), consecutiveFailures, ...(stop ? { status: "paused" as const, nextRunAt: null,
      statusReason: `Pausada após ${consecutiveFailures} ${consecutiveFailures === 1 ? "falha" : "falhas seguidas"}. Revise o histórico antes de ativar.` } : {}) }, at);
  }

  #cancelQueued(taskId: string, reason: string): void {
    const { service } = this.#deps;
    if (service.getTask(taskId)?.status === "queued") service.transitionTask(taskId, "cancelled", "automation", reason);
  }

  /** The providers this automation could use now, before the router compares them. */
  #providers({ provider }: AutomationDefinition): ProviderName[] {
    if (provider !== "auto") return [provider];
    const { registry } = this.#deps.executor;
    return registry.list().filter(({ descriptor }) => {
      const preferences = registry.preferences(descriptor.id);
      return descriptor.transport === "acp" && descriptor.restrictedExecution !== undefined && descriptor.roles.implementer && preferences.enabled && preferences.automatic;
    }).map(({ descriptor }) => descriptor.id);
  }

  #assertRunnable(definition: AutomationDefinition): void {
    const project = this.#deps.service.getProject(definition.projectId);
    if (!project) throw statusError("Projeto não encontrado.", 404);
    if (!project.directories.some(({ id }) => id === definition.directoryId)) throw new Error("Selecione um diretório deste projeto.");
    if (definition.provider === "auto") {
      if (definition.lean) throw new Error("O contexto reduzido exige escolher um provedor compatível, não o Automático.");
      return;
    }
    const { registry } = this.#deps.executor;
    const descriptor = registry.get(definition.provider)?.descriptor;
    if (!descriptor || !registry.preferences(definition.provider).enabled) throw new Error("Provedor não registrado ou desabilitado.");
    if (descriptor.transport !== "acp" || !descriptor.restrictedExecution) throw conflict(`${descriptor.label} não oferece um modo restrito, obrigatório em automações.`);
    if (definition.lean && !descriptor.leanExecution) throw conflict(`${descriptor.label} não oferece contexto reduzido.`);
  }

  #nextOrRefuse({ schedule }: AutomationDefinition, now: Date): string {
    const next = nextOccurrence(schedule, now);
    if (!next) throw conflict("O horário único já passou. Escolha uma data futura.");
    return next.toISOString();
  }

  #newRun(automation: Automation, now: Date, fields: Partial<AutomationRun>): AutomationRun {
    const closed = fields.status === "skipped" || fields.status === "missed";
    return { id: randomUUID(), automationId: automation.id, trigger: "schedule", scheduledAt: null, missedCount: 0, status: "dispatching", reasonCode: null, reason: null,
      taskId: null, executionId: null, provider: null, model: null, usage: null, quota: null, createdAt: now.toISOString(), finishedAt: closed ? now.toISOString() : null, ...fields };
  }

  #require(id: string): Automation {
    const automation = this.#deps.store.get(id);
    if (!automation) throw statusError("Automação não encontrada.", 404);
    return automation;
  }
  #view(automation: Automation): AutomationView { return { ...automation, lastRun: this.#deps.store.listRuns(automation.id, 1)[0] ?? null }; }
  #now(): Date { return this.#deps.now?.() ?? new Date(); }
  #report(message: string, error: unknown): void {
    if (this.#deps.report) this.#deps.report(message, error);
    else console.error(message, describeError(error));
  }
}

function stateOf({ status, statusReason, nextRunAt, consecutiveFailures }: Automation): AutomationState {
  return { status, statusReason, nextRunAt, consecutiveFailures };
}
