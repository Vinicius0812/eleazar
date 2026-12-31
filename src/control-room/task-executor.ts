import { consumptionId } from "../core/consumption.js";
import { supportsAreaExecution, type AgentRunRequest, type AgentRunResult, type AgentUpdate, type EditPolicy, type ProviderConfig, type ProviderName, type RouteCandidate, type RouteDecision, type RouteRequest } from "../core/contracts.js";
import { budgetApplies, budgetRefusal } from "../core/consumption-budget.js";
import { conflict, NotStartedError } from "../core/errors.js";
import { blockedBudgetReason, classifyTask } from "../core/router.js";
import { comparablePath } from "../core/paths.js";
import { realpathSync } from "node:fs";
import { prepareAreaTurn } from "./area-turn.js";
import { ProjectAreas } from "./project-areas.js";
import { editPolicyUpdate, makeRunRequest, targetDirectory, taskDirectories } from "./run-request.js";
import { sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { turnAutonomy } from "../core/autonomy.js";
import { executionSettings, restrictedConflict, thoughtLevelFor, type EffectiveExecutionSettings } from "../core/execution-settings.js";
import type { Orchestrator, OrchestratorRun } from "../core/orchestrator.js";
import type { ProviderRegistry } from "../core/provider-registry.js";
import { resolvePurpose, validatePurposeChoice } from "../core/purpose-defaults.js";
import { ControlRoomService, UnrecordedFailure } from "../core/control-room-service.js";
import { describeError, PendingWrites } from "../core/pending-writes.js";
import { defaultProviderExecutionLimit, type ControlRoomTask, type DelegationCandidate, type ExecutionLimits, type ExecutionPermission, type LocalProjectDirectory, type NewTask, type TaskImageInput } from "../core/control-room.js";
import type { AgentImage } from "../core/conversation-attachments.js";

export interface ComparisonStart {
  comparisonId: string;
  tasks: ControlRoomTask[];
  /** One entry per attempt that could not start; that task stays in the queue. */
  errors: Array<{ taskId: string; provider: ProviderName; error: string }>;
}

/** An omitted provider inherits the purpose choice. An explicit "auto" requests normal routing. */
export interface CreateAndStartOptions {
  provider?: ProviderName;
  model?: string;
  editPolicy?: EditPolicy;
  /** Only server-resolved images explicitly approved for this proposal and provider. */
  images?: readonly AgentImage[];
}
export interface CreateAndStartResult {
  task: ControlRoomTask;
  /** Why the execution did not start; the task was created and stays in the queue. */
  executionError?: string;
}
import { GitChangeCollector, type GitChangeSnapshot } from "./git-change-collector.js";
import { buildResumeMessage } from "../core/resume-context.js";
import { SkillCatalog } from "../core/skill-catalog.js";
import type { WriteScope } from "../core/write-scope.js";
import type { RoutingFallback, RoutingFallbackStage, RoutingPreview, RoutingScope, RoutingSimulation, RoutingSimulationInput, RoutingTarget } from "../core/routing-intelligence-types.js";
import type { RoutingStrategy } from "../core/routing-intelligence-types.js";
import { routingSettings } from "../core/routing-intelligence.js";
import { RoutingSelector, type RoutingHost } from "./routing-selector.js";
import { simulateRouting } from "./routing-simulator.js";

/** What a goal imposes on the choice: its own strategy and only the providers it allows. */
export interface RoutingRestriction { strategy: RoutingStrategy; providers: readonly ProviderName[]; toolDenial?: true }

/** Host control over one approved write subtask. The executor calls it; the coordination owns the expected file state. */
export interface CoordinatedTurn {
  readonly scope: WriteScope;
  /** Approved paths relative to the project directory, for the Git summary of this task only. */
  readonly gitPaths: readonly string[];
  /** Sent to the agent, never stored with the task. */
  readonly context: string;
  created(taskId: string): void;
  /** `stop` ends the agent when a conflict appears. */
  started(executionId: string, stop: () => void): void;
  /** Throws when policy, folder or files are no longer the approved ones. */
  begin(): void;
  guard: NonNullable<AgentRunRequest["guardWrite"]>;
  update(update: AgentUpdate): void;
  /** Final comparison, after the process ended. Returns the conflict, if any. */
  finish(): string | null;
}
export interface CoordinatedRunInput {
  runId: string;
  projectId: string;
  areaId: string;
  title: string;
  prompt: string;
  provider: ProviderName;
  model: string;
  editPolicy: EditPolicy;
}
export interface CoordinatedOutcome {
  ok: boolean;
  response: string;
  error: string | null;
  /** Another writer holds the folder; nothing was started. */
  occupied?: true;
}
/** Host control over a run nobody is watching, such as a scheduled automation. */
export interface UnattendedTurn {
  /** Why this provider may not consume now, or null. Asked while choosing it and again right before the prompt. */
  admit(provider: ProviderName, stage: "route" | "run"): Promise<string | null>;
  permissionTimeoutMs: number;
  permissionExpired(title: string): void;
  /** The automation behind the turn, whose local budget also applies. */
  automationId?: string;
  minQuotaPercent?: number;
  budgetDenied?(reason: string): void;
  /** Smaller context, for this turn only. A provider that does not offer it is refused. */
  lean?: true;
}
/** No provider was admitted by the unattended turn; nothing was reserved or sent. */
export class AdmissionRefused extends Error { readonly statusCode = 409; }

interface CoordinatedEntry {
  turn: CoordinatedTurn; end(): void; result: AgentRunResult | null;
  /** The agent process did not confirm its end; settles when it exits. */
  lingering?: Promise<void>;
}
/** A provider already checked for this turn, with what it will receive. */
interface PreparedTurn { provider: ProviderName; model: string | undefined; request: AgentRunRequest; isAcp: boolean }
/** How to choose another provider. It only exists when nobody chose one: explicit choices, agents, defaults, images and sessions have none. */
interface FallbackPlan {
  scope: RoutingScope;
  directoryId: string;
  unattended: UnattendedTurn | undefined;
  /** Providers that already had their chance in this execution. None comes back, so the chain always ends. */
  tried: Set<ProviderName>;
  route(): Promise<RouteDecision>;
  /** Throws when the provider cannot run this turn now. */
  prepare(provider: ProviderName, model: string | undefined): Promise<PreparedTurn>;
}
/** Current provider of one execution, which can only change before the prompt. */
interface LiveTurn { turn: PreparedTurn; readonly plan: FallbackPlan | null; releaseBudget?: () => void }
interface QueueEntry {
  task: ControlRoomTask;
  live: LiveTurn;
  /** Another provider is being chosen; it keeps its place meanwhile. */
  replacing?: boolean;
  admit: () => void;
  reject: (error: Error) => void;
}
type Collected = Awaited<ReturnType<GitChangeSnapshot["collect"]>>;
/** Updates that only show the progress of a turn. */
const progressUpdates: ReadonlySet<string> = new Set(["agent_message_chunk", "user_message_chunk", "agent_thought_chunk", "plan", "tool_call", "tool_call_update", "usage_update"]);

/** Minimal boundary for the live provider runner; tests can use a deterministic substitute. */
export interface ControlRoomTaskRunner {
  readonly router: Pick<Orchestrator["router"], "route"> & Partial<Pick<Orchestrator["router"], "quotaExhausted" | "quota" | "simulate">>;
  run(request: AgentRunRequest, preferredProvider?: ProviderName): Promise<OrchestratorRun>;
}

/** Starts only user-requested tasks and persists their final provider outcome. */
export class ControlRoomTaskExecutor {
  private readonly slots = new Map<ProviderName, number>();
  private readonly queue = new Map<string, QueueEntry>();
  private directoryRetry?: ReturnType<typeof setTimeout>;
  private drainFailing = false;
  /** Outcomes of finished turns that the database has not accepted yet. */
  private readonly unsaved = new PendingWrites();
  private readonly active = new Map<string, AbortController>();
  /** Write subtasks of a coordination, by task id, while their run is in progress. */
  private readonly coordinated = new Map<string, CoordinatedEntry>();
  /** Runs without an operator, by task id, from the request until the turn ends. */
  private readonly unattended = new Map<string, UnattendedTurn>();
  private readonly pendingPermissions = new Map<string, { executionId: string; resolve: (optionId: string | null) => void }>();
  private readonly configCache = new Map<string, { expires: number; value: ProviderConfig }>();
  private readonly catalog: SkillCatalog;
  private readonly selector: RoutingSelector;
  isActive(executionId: string): boolean { return this.active.has(executionId); }
  hasActiveRuns(): boolean { return this.active.size > 0 || this.queue.size > 0; }
  /** Preparations and turns in progress; each one settles only after its agent process ended. */
  private readonly work = new Set<Promise<unknown>>();
  private closing = false;

  private track(work: Promise<unknown>): void {
    const done: Promise<void> = work.then(() => undefined, () => undefined).then(() => { this.work.delete(done); });
    this.work.add(done);
  }

  /**
   * Host shutdown. The interruption is recorded first, so it stays on record even if an agent takes too long
   * to end; the turn's own result then finds no lease and changes nothing.
   */
  async closeAll(reason: string): Promise<void> {
    this.closing = true;
    clearTimeout(this.directoryRetry);
    this.unsaved.flush(); // a turn that already ended keeps its own outcome instead of the interruption
    let failure: unknown;
    try { this.service.interruptExecutions(reason); }
    catch (error) { failure = error; }
    for (const [executionId, controller] of [...this.active]) {
      controller.abort();
      this.releasePermissions(executionId);
    }
    while (this.work.size) await Promise.all([...this.work]);
    this.unsaved.close();
    if (failure) throw failure;
  }

  private assertOpen(): void {
    if (this.closing) throw conflict("O Eleazar está encerrando; nenhuma tarefa nova pode ser iniciada.");
  }

  hasTask(taskId: string): boolean { return this.service.getTask(taskId) !== null; }
  constructor(
    private readonly service: ControlRoomService,
    private readonly runner: ControlRoomTaskRunner,
    readonly registry: ProviderRegistry,
    private readonly changes = new GitChangeCollector()
  ) {
    this.catalog = new SkillCatalog(service.store);
    this.selector = new RoutingSelector(service.store, registry);
  }

  /** The choice Automatico would make now for a new task of this scope, with its estimate. No prompt is sent and nothing is recorded. */
  async previewRouting(scope: RoutingScope, limits?: RoutingRestriction): Promise<RoutingPreview> {
    const { request, directoryId } = this.routingRequest(scope);
    const route = await this.runner.router.route(limits?.toolDenial ? { ...request, requireToolDenial: true } : request);
    const host = this.routingHost(scope, directoryId);
    if (!limits) return this.selector.preview(scope, route, host);
    const candidates = route.candidates.filter(({ provider }) => limits.providers.includes(provider));
    const settings = { ...routingSettings(this.service.store, scope.projectId, scope.kind).effective, strategy: limits.strategy };
    return this.selector.preview(scope, { ...route, candidates, selected: candidates.find(({ eligible }) => eligible)?.provider ?? null }, host, { settings, now: new Date() });
  }

  /** A hypothetical task: only local readings, without refreshing a quota, opening a provider or recording anything. */
  async simulateRouting(asked: RoutingScope, input: RoutingSimulationInput, now = new Date()): Promise<RoutingSimulation> {
    const scope: RoutingScope = { ...asked, kind: input.prompt ? classifyTask(input.prompt) : asked.kind };
    const { request, directoryId } = this.routingRequest(scope);
    const { router } = this.runner;
    if (!router.simulate) throw conflict("O simulador de roteamento não está disponível neste host.");
    const view = this.service.store.consumptionView?.();
    return simulateRouting(scope, input, {
      selector: this.selector, registry: this.registry, facts: this.routingHost(scope, directoryId),
      // `store.budgetRefusal` would record an alert, and a simulation leaves no trace.
      refusal: (provider) => view?.stage === "budget" ? budgetRefusal(view.budgets, { provider, projectId: scope.projectId, automationId: null }, view.budget.blockPercent) : null,
      route: (health, quota) => router.simulate!(request, health, quota)
    }, now);
  }

  private routingRequest(scope: RoutingScope): { request: RouteRequest; directoryId: string } {
    const project = this.service.getProject(scope.projectId);
    if (!project) throw Object.assign(new Error("Projeto não encontrado."), { statusCode: 404 });
    const area = scope.areaId === null ? undefined : new ProjectAreas(this.service).require(scope.projectId, scope.areaId);
    const autonomy = turnAutonomy(this.service.store, scope.projectId, "scope", area?.id);
    const restricted = this.turnSettings(scope.projectId).mode === "restricted";
    const refused = restricted ? restrictedConflict({ area: area !== undefined, autonomy: autonomy !== undefined }) : null;
    if (refused) throw conflict(refused);
    return { directoryId: area?.directoryId ?? project.directories[0]!.id, request: {
      prompt: "", taskKind: scope.kind,
      ...(area ? { requireAreaExecution: true } : {}),
      ...(autonomy ? { requireAutonomy: true } : {}),
      ...(restricted ? { requireRestricted: true } : {})
    } };
  }

  private routingHost(scope: RoutingScope, directoryId: string, automationId: string | null = null): RoutingHost {
    const limits = this.executionLimits();
    const view = this.service.store.consumptionView?.();
    return {
      quota: (provider) => this.runner.router.quota?.(provider) ?? null,
      // Before the "budget" stage the unified budgets are only a preview.
      budgets: (provider) => ({ blockPercent: view?.budget.blockPercent ?? 100,
        items: view?.stage === "budget" ? view.budgets.filter((item) => budgetApplies(item, { provider, projectId: scope.projectId, automationId })) : [] }),
      blocked: (candidate) => this.blockedReason(candidate),
      suspension: (route) => this.sharedRefusal(scope.projectId, automationId) ?? (route.selected ? null : this.unavailableReason(route)),
      load: (provider) => ({ limit: providerLimit(limits, provider),
        reserved: (this.slots.get(provider) ?? 0) + [...this.queue.values()].filter((entry) => entry.live.turn.provider === provider).length }),
      // An Area never opens a catalog session in the project folder; the verification uses a temporary one.
      models: async (provider) => (scope.areaId === null ? (await this.providerConfig(provider, directoryId)).models
        : (await this.registry.get(provider)?.adapter.verify?.())?.models ?? []).map(({ id }) => id)
    };
  }

  executionLimits(): ExecutionLimits { return this.service.store.getExecutionLimits(); }

  setExecutionLimits(global: unknown, providers: unknown): ExecutionLimits {
    if (!validLimit(global) || !providers || typeof providers !== "object" || Array.isArray(providers)) {
      throw new Error("Informe limites inteiros entre 1 e 100.");
    }
    const entries = Object.entries(providers);
    const saved = this.executionLimits().providers;
    if (entries.some(([provider, limit]) => (!this.registry.get(provider) && !Object.hasOwn(saved, provider)) || !validLimit(limit))) {
      throw new Error("Informe provedores registrados e limites inteiros entre 1 e 100.");
    }
    const limits: ExecutionLimits = { global, providers: Object.fromEntries(entries) };
    this.service.store.saveExecutionLimits(limits);
    this.drain();
    return limits;
  }

  private hasSlot(provider: ProviderName, limits = this.executionLimits()): boolean {
    const total = [...this.slots.values()].reduce((sum, count) => sum + count, 0);
    return total < limits.global && (this.slots.get(provider) ?? 0) < providerLimit(limits, provider);
  }

  private occupy(provider: ProviderName): void {
    this.slots.set(provider, (this.slots.get(provider) ?? 0) + 1);
  }

  private releaseSlot(provider: ProviderName): void {
    const count = this.slots.get(provider)!;
    if (count === 1) this.slots.delete(provider);
    else this.slots.set(provider, count - 1);
    this.drain();
  }

  /**
   * Admits, from the oldest to the newest, every waiting task that can run now. One that cannot is passed over but
   * keeps its place: nothing newer takes its folder, and it is the first considered when its provider or folder frees up.
   * It never throws, because it also runs from timers and at the end of a turn.
   */
  private drain(): void {
    clearTimeout(this.directoryRetry);
    if (this.closing || !this.queue.size) return;
    let retry = false;
    try {
      const limits = this.executionLimits();
      const passedOver: ControlRoomTask[] = [];
      for (const [id, entry] of [...this.queue]) {
        if ([...this.slots.values()].reduce((sum, count) => sum + count, 0) >= limits.global) break;
        const { provider } = entry.live.turn;
        if (entry.replacing || !this.hasSlot(provider, limits) || passedOver.some((older) => this.disputesFolder(entry.task, older))) {
          passedOver.push(entry.task);
          continue;
        }
        const refusal = this.consumptionRefusal(entry.task, provider);
        if (refusal && entry.live.plan) {
          entry.replacing = true;
          passedOver.push(entry.task);
          this.track(this.replaceQueued(id, entry, entry.live.plan, refusal));
          continue;
        }
        if (refusal) {
          this.queue.delete(id);
          entry.reject(conflict(refusal));
          continue;
        }
        if (!this.service.store.admitDispatch(entry.task.id, entry.task.dispatchLease!)) {
          // A direct folder can also be held by a publication outside the executor, which announces nothing.
          retry = true;
          passedOver.push(entry.task);
          continue;
        }
        this.queue.delete(id);
        this.occupy(provider);
        entry.admit();
      }
      this.drainFailing = false;
    } catch (error) {
      retry = true;
      if (!this.drainFailing) console.error("Falha ao avancar a fila de execucoes; nova tentativa em instantes:", describeError(error));
      this.drainFailing = true;
    }
    if (retry) {
      this.directoryRetry = setTimeout(() => this.drain(), 500);
      this.directoryRetry.unref();
    }
  }

  /**
   * Chooses another provider with the same router, ranking and checks of the first choice, all read again. At "start"
   * the returned provider already has a slot, which belongs to the caller.
   */
  private async replace(plan: FallbackPlan, stage: RoutingFallbackStage, from: { provider: ProviderName; model: string | undefined }, reason: string): Promise<{ turn: PreparedTurn | null; step: RoutingFallback }> {
    const { scope, tried, unattended } = plan;
    const automationId = unattended?.automationId ?? null;
    const skipped = new Map<ProviderName, string>();
    const target = ({ provider, model }: { provider: ProviderName; model: string | undefined }): RoutingTarget => ({ provider, model: model ?? null });
    const done = (turn: PreparedTurn | null, choice: string) => ({ turn, step: { at: new Date().toISOString(), stage, from: target(from), to: turn && target(turn),
      reason: reason.slice(0, 1_000), choice: choice.slice(0, 1_000), skipped: [...skipped].map(([provider, why]) => ({ provider, reason: why.slice(0, 1_000) })) } });
    tried.add(from.provider);
    for (;;) {
      if (this.closing) return done(null, "O Eleazar está encerrando.");
      // A budget of everyone is not avoided by changing provider.
      const shared = this.sharedRefusal(scope.projectId, automationId);
      if (shared) return done(null, shared);
      const full = await plan.route();
      const candidates = full.candidates.filter((candidate) => {
        const { provider } = candidate;
        if (tried.has(provider)) return false;
        const blocked = !candidate.eligible ? this.blockedReason(candidate)
          : stage === "start" && !this.hasProviderSlot(provider) ? `${this.registry.label(provider)}: sem vaga livre agora.` : null;
        if (blocked) skipped.set(provider, blocked);
        return !blocked;
      });
      if (!candidates.length) return done(null, "Nenhum outro provedor está apto agora.");
      let route: RouteDecision = { ...full, candidates, selected: candidates[0]!.provider };
      if (unattended) {
        try { route = await this.admittedRoute(route, unattended); }
        catch (error) {
          if (error instanceof AdmissionRefused) return done(null, error.message);
          throw error;
        }
      }
      const routing = await this.selector.decide(scope, route, this.routingHost(scope, plan.directoryId, automationId));
      const next = routing.selected;
      if (!next) return done(null, routing.reason);
      tried.add(next.provider);
      let turn: PreparedTurn;
      try { turn = await plan.prepare(next.provider, next.model ?? undefined); }
      catch (error) { skipped.set(next.provider, describeError(error)); continue; }
      if (stage === "start") {
        // Nothing is awaited between this check and the reservation.
        if (!this.hasProviderSlot(turn.provider)) { skipped.set(turn.provider, `${this.registry.label(turn.provider)}: sem vaga livre agora.`); continue; }
        this.occupy(turn.provider);
      }
      return done(turn, routing.reason);
    }
  }

  private hasProviderSlot(provider: ProviderName): boolean {
    return (this.slots.get(provider) ?? 0) < providerLimit(this.executionLimits(), provider);
  }

  /** A waiting task whose provider can no longer consume. Nothing was prepared yet, so it changes provider in its place. */
  private async replaceQueued(executionId: string, entry: QueueEntry, plan: FallbackPlan, refusal: string): Promise<void> {
    let message = refusal;
    try {
      const { turn, step } = await this.replace(plan, "queue", entry.live.turn, refusal);
      if (!this.queue.has(executionId)) return; // cancelled meanwhile
      const recorded = this.service.reassignExecution(executionId, entry.task.dispatchLease!, step, this.transportOf((turn ?? entry.live.turn).provider));
      if (turn && recorded) {
        entry.live.turn = turn;
        entry.replacing = false;
        this.drain();
        return;
      }
      if (!turn) message = `${refusal} ${step.choice}`;
    } catch (error) { console.error(`Falha ao trocar o provedor da execucao ${executionId}:`, describeError(error)); }
    if (this.queue.delete(executionId)) {
      entry.reject(conflict(message));
      this.drain();
    }
  }

  /**
   * Hands a reserved execution to another provider, in the same task, lease and folders. Only called with proof that the
   * prompt was not sent. Returns null when it changed, or why the turn ends here.
   */
  private async switchProvider(task: ControlRoomTask, executionId: string, live: LiveTurn, plan: FallbackPlan, request: AgentRunRequest, reason: string): Promise<string | null> {
    try {
      // What the host refuses is not a problem of the provider, and another one would not solve it.
      request.assertCurrentPolicy?.();
      request.assertAreaScope?.();
      this.assertCurrentSettings(task, live.turn.provider, request);
      const { turn, step } = await this.replace(plan, "start", live.turn, reason);
      if (!turn) {
        this.service.reassignExecution(executionId, task.dispatchLease!, step, this.transportOf(live.turn.provider));
        return step.choice;
      }
      let moved = false;
      try { moved = !request.signal?.aborted && this.service.reassignExecution(executionId, task.dispatchLease!, step, this.transportOf(turn.provider)); }
      finally { if (!moved) this.releaseSlot(turn.provider); }
      if (!moved) return "A execução foi encerrada durante a troca de provedor.";
      const previous = live.turn.provider;
      live.turn = turn;
      this.releaseSlot(previous);
      return null;
    } catch (error) { return describeError(error); }
  }

  private transportOf(provider: ProviderName): "acp" | "legacy" { return this.usesAcp(provider) ? "acp" : "legacy"; }

  /** Tasks in worktrees never dispute a folder. */
  private disputesFolder(task: ControlRoomTask, other: ControlRoomTask): boolean {
    return !task.usesWorktree && !other.usesWorktree && this.service.store.sharesDirectories(task.id, other.id);
  }

  /** A new task waits when it has no slot or when a direct folder it needs is wanted by an older waiting task. */
  private mustWait(task: ControlRoomTask, provider: ProviderName, isolates: boolean): boolean {
    if (!this.hasSlot(provider)) return true;
    if (isolates || !this.queue.size) return false;
    const direct = { ...task, usesWorktree: false };
    return [...this.queue.values()].some((entry) => this.disputesFolder(direct, entry.task)) ||
      this.service.store.hasActiveDispatchForDirectories(task.directoryIds, task.id);
  }

  /** Local budgets of the whole scope of the task, and then the quota of the provider. Null when the turn may consume. */
  private consumptionRefusal(task: Pick<ControlRoomTask, "id" | "projectId">, provider: ProviderName): string | null {
    const automationId = this.unattended.get(task.id)?.automationId ?? null;
    return this.service.store.budgetRefusal?.({ provider, projectId: task.projectId, automationId }) ??
      (this.runner.router.quotaExhausted?.(provider) ? this.quotaMessage(provider) : null);
  }

  private quotaMessage(provider: ProviderName): string {
    const budget = this.service.store.budgetRefusal?.({ provider, projectId: null });
    if (budget) return `${this.registry.label(provider)}: ${budget}`;
    const signal = this.runner.router.quota?.(provider);
    return this.registry.label(provider) + ": cota esgotada. Aguarde a renovacao da cota ou revise o orcamento em Configuracoes." + (signal?.source === "account" && signal.resetAt
      ? ` Renovação informada para ${new Date(signal.resetAt).toLocaleString("pt-BR")}; o saldo só volta a valer depois de uma nova leitura.` : "");
  }

  /** A local budget no choice of provider can avoid: global, of the project or of the automation. */
  private sharedRefusal(projectId: string, automationId: string | null): string | null {
    const refusal = this.service.store.budgetRefusal?.({ provider: null, projectId, automationId });
    return refusal ? `Automático suspenso. ${refusal}` : null;
  }

  private heldByQuota(provider: ProviderName): boolean {
    return this.runner.router.quotaExhausted?.(provider) === true || this.runner.router.quota?.(provider)?.unconfirmed === true;
  }

  /** Why Automatico passes over a candidate. Null when it may run. */
  private blockedReason(candidate: RouteCandidate): string | null {
    const { provider, eligible, health } = candidate;
    if (eligible) return null;
    const label = this.registry.label(provider);
    if (this.runner.router.quotaExhausted?.(provider)) return this.quotaMessage(provider);
    if (this.heldByQuota(provider)) return `${label}: a cota estava esgotada e a renovação ainda não foi confirmada por uma nova leitura.`;
    if (!health.available) return `${label}: indisponível. ${health.detail}`;
    return health.authenticated === true ? `${label}: não atende a esta finalidade.` : `${label}: autenticação não confirmada.`;
  }

  async providerConfig(provider: ProviderName, directoryId: string): Promise<ProviderConfig> {
    const directory = this.service.store.listProjects().flatMap((project) => project.directories).find((item) => item.id === directoryId);
    if (!directory) throw new Error(`Diretorio nao encontrado para catalogo ${provider}.`);
    const adapter = this.registry.get(provider)?.adapter;
    if (!adapter?.catalog) throw Object.assign(new Error(`Provedor sem catalogo ACP: ${provider}`), { statusCode: 404 });
    const key = [provider, this.registry.preferences(provider).executablePath ?? "", directory.path].join("\0");
    const cached = this.configCache.get(key);
    if (cached && cached.expires > Date.now()) return cached.value;
    let value: ProviderConfig;
    try { value = { provider, directoryId, ...await adapter.catalog(directory.path) }; }
    catch (error) { throw Object.assign(new Error(`Catalogo ${provider} ACP indisponivel: ${error instanceof Error ? error.message : String(error)}`), { statusCode: 503 }); }
    this.configCache.set(key, { expires: Date.now() + 30_000, value });
    return value;
  }

  cancel(executionId: string): void {
    this.service.cancelExecution(executionId);
    this.active.get(executionId)?.abort();
    this.releasePermissions(executionId);
  }

  respondPermission(executionId: string, permissionId: string, optionId: string): void {
    const pending = this.pendingPermissions.get(permissionId);
    if (!pending || pending.executionId !== executionId) {
      const permission = this.service.store.getExecutionPermission(permissionId);
      const execution = this.service.store.getExecution(executionId);
      const task = execution ? this.service.getTask(execution.taskId) : null;
      if (permission?.executionId === executionId && permission.status === "selected" && permission.selectedOptionId === optionId
        && execution?.status === "running" && task?.dispatchLease === permission.leaseId) return;
      throw conflict("Permissao nao esta ativa nesta execucao.");
    }
    this.service.decideAgentPermission(permissionId, optionId);
    this.pendingPermissions.delete(permissionId);
    pending.resolve(optionId);
  }

  /**
   * Runs the same request with two (or more) agents, each in its own task, branch and worktree.
   * The attempts start one after the other because each one first creates its worktree.
   */
  async startComparison(input: Omit<NewTask, "comparisonId">, providers: readonly ProviderName[]): Promise<ComparisonStart> {
    for (const provider of providers) if (!this.registry.get(provider)) throw new Error(`Provedor nao registrado neste host: ${provider}`);
    const created = this.service.createComparison(input, providers.map((provider) => this.registry.label(provider)));
    const errors: ComparisonStart["errors"] = [];
    for (const [index, task] of created.entries()) {
      const provider = providers[index]!;
      try { await this.start(task.id, provider); }
      catch (error) { errors.push({ taskId: task.id, provider, error: error instanceof Error ? error.message : String(error) }); }
    }
    return { comparisonId: created[0]!.comparisonId!, tasks: created.map((task) => this.service.getTask(task.id) ?? task), errors };
  }

  /**
   * Creates a task and starts it in the same request ("Criar e executar"). It answers as soon as
   * the host has claimed the task, so preparing a worktree never holds the request; a failure
   * before that point (no provider, signed out) comes back as `executionError` and the task stays
   * in the queue. A task whose scope still needs approval is created and not started.
   */
  async createAndStart(input: NewTask, options: CreateAndStartOptions = {}): Promise<CreateAndStartResult> {
    let imageInput: TaskImageInput | undefined;
    if (input.areaId !== undefined && options.images?.length) throw conflict("Tarefas de Área não aceitam imagens no piloto.");
    if (options.images?.length) {
      if (!options.provider || !this.usesAcp(options.provider)) {
        throw conflict("Para enviar imagens à tarefa, escolha explicitamente um provedor ACP com suporte a imagens.");
      }
      const project = this.service.getProject(input.projectId);
      const directory = input.targetDirectoryId ? project?.directories.find((item) => item.id === input.targetDirectoryId) : project?.directories[0];
      if (!directory) throw conflict("Selecione uma pasta válida antes de enviar imagens à tarefa.");
      await this.requireImageSupport(options.provider, directory.id);
      imageInput = { provider: options.provider, images: options.images };
    }
    const created = this.service.createTask(input, imageInput);
    if (created.status !== "queued") return { task: created };
    const editPolicy = options.editPolicy ?? "scope";
    let settled = false;
    const started = this.start(created.id, options.provider, options.model, undefined, undefined, editPolicy)
      .then((task): CreateAndStartResult => ({ task }), (error: unknown): CreateAndStartResult => ({
        task: this.service.getTask(created.id) ?? created,
        executionError: error instanceof Error ? error.message : String(error)
      }))
      .finally(() => { settled = true; });
    const claimed = (async (): Promise<CreateAndStartResult | null> => {
      while (!settled) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const task = this.service.getTask(created.id);
        if (!settled && task && task.status !== "queued") return { task };
      }
      return null;
    })();
    return (await Promise.race([started, claimed.then((result) => result ?? started)]));
  }

  /**
   * Sends another message to a task whose last turn finished. The turn reuses the task's
   * worktree (or folder) and resumes the previous ACP session when the agent supports it.
   */
  async continueTask(taskId: string, message: string, preferredProvider?: ProviderName, model?: string, editPolicy: EditPolicy = "scope"): Promise<ControlRoomTask> {
    if (!message.trim()) throw new Error("Escreva a mensagem para o agente.");
    const provider = preferredProvider ?? this.lastProvider(taskId);
    const sessionId = await this.resumableSession(taskId, provider);
    return this.start(taskId, provider, model, sessionId, message.trim(), editPolicy);
  }

  /**
   * Continues a turn that died: same provider and, when the agent can reload it, the same ACP
   * session. Without the session, the message carries what was recorded of the lost turn.
   */
  async resume(taskId: string, editPolicy: EditPolicy = "scope"): Promise<ControlRoomTask> {
    const task = this.service.getTask(taskId);
    if (!task) throw new Error("Tarefa nao encontrada.");
    if (task.status !== "failed") throw conflict("So e possivel retomar uma tarefa cuja execucao falhou ou foi interrompida.");
    const lost = this.service.store.listExecutions(taskId)[0];
    if (!lost?.provider) throw conflict("A ultima tentativa nao chegou a um provedor; execute a tarefa novamente.");
    const sessionId = await this.resumableSession(taskId, lost.provider);
    const events = this.service.store.listExecutionEvents(lost.id);
    const isolated = turnAutonomy(this.service.store, task.projectId, editPolicy, task.areaId) ||
      events.some((event) => event.kind === "edit_policy" && event.payload.autonomy);
    return this.start(taskId, lost.provider, undefined, sessionId, task.areaId !== undefined
      ? "Retome o pedido original a partir dos arquivos atuais desta Área."
      : isolated ? "Retome o pedido original verificando os arquivos permitidos pela política atual."
        : buildResumeMessage(lost, events, sessionId !== undefined), editPolicy);
  }

  private lastProvider(taskId: string): ProviderName | undefined {
    return this.service.store.listExecutions(taskId).find((execution) => execution.provider && execution.startedAt)?.provider ?? undefined;
  }

  /** The newest finished ACP session of this provider in the task, if the agent announces session reload. */
  private async resumableSession(taskId: string, provider: ProviderName | undefined): Promise<string | undefined> {
    const task = this.service.getTask(taskId);
    // Never load a provider session in the pilot; each turn reapplies the restricted policy.
    if (task?.areaId !== undefined || (task && turnAutonomy(this.service.store, task.projectId, "scope"))) return undefined;
    const resumable = this.service.store.listExecutions(taskId).find((execution) => execution.provider === provider && execution.startedAt && execution.transport === "acp" &&
      execution.sessionId && (execution.status === "completed" || execution.status === "failed"));
    if (!task?.targetDirectoryId || !resumable?.sessionId || !provider || !this.usesAcp(provider)) return undefined;
    const canLoad = await this.providerConfig(provider, task.targetDirectoryId).then((config) => config.capabilities?.loadSession === true, () => false);
    return canLoad && this.authorizedSession(task, provider, resumable.sessionId) ? resumable.sessionId : undefined;
  }

  /**
   * Runs one approved write subtask as an Area task and settles only after its process ended. It works in the
   * Area folder itself, without a worktree, so dependent subtasks and the Area's Git view see the same files.
   */
  async runCoordinated(input: CoordinatedRunInput, turn: CoordinatedTurn, signal: AbortSignal): Promise<CoordinatedOutcome> {
    signal.throwIfAborted();
    const { store } = this.service;
    const task = this.service.createTask({ projectId: input.projectId, areaId: input.areaId, title: input.title, prompt: input.prompt,
      kind: "implementation", coordinationRunId: input.runId });
    let end!: () => void;
    const ended = new Promise<void>((resolve) => { end = resolve; });
    const entry: CoordinatedEntry = { turn, end, result: null };
    const cancel = () => {
      const execution = store.listExecutions(task.id)[0];
      if (execution?.status !== "planned" && execution?.status !== "running") return;
      try { this.cancel(execution.id); } catch { /* it ended in the meantime */ }
    };
    this.coordinated.set(task.id, entry);
    store.reserveWriteScope(task.id, turn.scope);
    signal.addEventListener("abort", cancel);
    try {
      turn.created(task.id);
      if (store.hasActiveDispatchForDirectories(task.directoryIds, task.id) || store.hasActivePublicationForDirectories(task.directoryIds)) {
        return { ok: false, response: "", error: "Outra tarefa ou publicação ocupa a pasta desta Área. Nada foi escrito.", occupied: true };
      }
      await this.start(task.id, input.provider, input.model, undefined, undefined, input.editPolicy, entry);
      // The abort may have come before there was an execution to cancel.
      if (signal.aborted) cancel();
      await ended;
      const ok = entry.result?.status === "success";
      return { ok, response: entry.result?.response ?? "",
        error: ok ? null : entry.result?.error ?? store.listExecutions(task.id)[0]?.summary ?? "A execução não terminou." };
    } finally {
      signal.removeEventListener("abort", cancel);
      this.coordinated.delete(task.id);
      this.releaseScope(task.id, entry);
      if (this.service.getTask(task.id)?.status === "queued") this.service.transitionTask(task.id, "cancelled", "coordination", "subtarefa não iniciada");
    }
  }

  /** The folder goes to the next writer only after the agent process ended, however long it resists. */
  private releaseScope(taskId: string, { lingering }: CoordinatedEntry): void {
    const release = () => this.service.store.releaseWriteScope(taskId);
    if (lingering) void lingering.then(release);
    else release();
  }

  /** Starts a queued task without an operator: always restricted, in the common queue, and only on a provider `turn` admits. */
  async startUnattended(taskId: string, provider: ProviderName, model: string | undefined, turn: UnattendedTurn): Promise<ControlRoomTask> {
    if (this.unattended.has(taskId)) throw conflict("Esta tarefa já está sendo iniciada.");
    this.unattended.set(taskId, turn);
    try { return await this.start(taskId, provider, model); }
    catch (error) { this.unattended.delete(taskId); throw error; }
  }

  private forcesRestricted(taskId: string): boolean {
    return this.unattended.has(taskId) || this.service.store.isAutomationTask?.(taskId) === true;
  }

  /** Leaves in the decision only the providers the turn admits, in the order of the router. */
  private async admittedRoute(route: RouteDecision, turn: UnattendedTurn): Promise<RouteDecision> {
    const candidates: RouteDecision["candidates"] = [];
    const refusals: string[] = [];
    for (const candidate of route.candidates) {
      if (!candidate.eligible && candidate.provider !== route.selected) continue;
      const refusal = await turn.admit(candidate.provider, "route");
      if (refusal) refusals.push(refusal);
      else candidates.push(candidate);
    }
    if (!candidates.length && refusals.length) throw new AdmissionRefused(refusals.join(" "));
    return candidates.length ? { ...route, selected: candidates[0]!.provider, candidates } : route;
  }

  /** Nobody answered in time: refuses only this request, or ends the turn when the agent offers no refusal. */
  private expirePermission(executionId: string, permission: ExecutionPermission, turn: UnattendedTurn): void {
    if (!this.pendingPermissions.has(permission.id)) return;
    try { turn.permissionExpired(permission.title); }
    catch (error) { console.error("Falha ao registrar a permissao expirada:", describeError(error)); }
    const reject = permission.options.find((option) => option.kind === "reject_once");
    try {
      if (reject) this.respondPermission(executionId, permission.id, reject.id);
      else this.cancel(executionId);
    } catch (error) {
      console.error(`Falha ao recusar a permissao expirada da execucao ${executionId}:`, describeError(error));
      this.active.get(executionId)?.abort();
      this.releasePermissions(executionId);
    }
  }

  async start(taskId: string, preferredProvider?: ProviderName, model?: string, sessionId?: string, followUp?: string, editPolicy: EditPolicy = "scope", coordinated?: CoordinatedEntry): Promise<ControlRoomTask> {
    if (editPolicy !== "scope" && editPolicy !== "review") throw new Error("Política de edição inválida.");
    const task = this.requireStartableTask(taskId, followUp !== undefined);
    if (task.coordinationRunId && !coordinated) {
      throw conflict("Esta tarefa pertence a uma coordenação aprovada. Prepare uma nova revisão do plano para continuar o trabalho.");
    }
    const autonomy = turnAutonomy(this.service.store, task.projectId, editPolicy, task.areaId);
    if (autonomy && sessionId) throw conflict("O perfil de autonomia exige uma sessão nova.");
    const checkPolicy = () => {
      if (!isDeepStrictEqual(autonomy, turnAutonomy(this.service.store, task.projectId, editPolicy, task.areaId))) {
        throw conflict("A política de autonomia mudou durante a preparação. Revise e execute novamente.");
      }
    };
    const execution = this.turnSettings(task.projectId);
    const unattended = this.unattended.get(task.id);
    const analysisOnly = this.forcesRestricted(task.id);
    const restricted = analysisOnly || execution.mode === "restricted";
    const refused = restricted ? restrictedConflict({ area: task.areaId !== undefined, autonomy: autonomy !== undefined }) : null;
    if (refused) throw conflict(refused);
    const automatic = preferredProvider === "auto";
    if (automatic) preferredProvider = undefined;
    if (model && !preferredProvider) throw new Error("Selecione o provedor do modelo antes de executar.");
    const directory = targetDirectory(this.service, task);
    const area = task.areaId === undefined ? undefined : new ProjectAreas(this.service).executionScope(task.projectId, task.areaId);
    const supportsArea = (id: string) => supportsAreaExecution(this.registry.get(id)?.descriptor);
    if (area) {
      if (sessionId || (preferredProvider && !supportsArea(preferredProvider))) {
        throw conflict("A Área exige um provedor ACP compatível e uma sessão nova por turno.");
      }
      if (task.directoryIds.length !== 1 || task.targetDirectoryId !== area.area.directoryId || task.directoryIds[0] !== area.area.directoryId) {
        throw conflict("Escopo de Área da tarefa inválido.");
      }
      if (task.usesWorktree && !this.service.store.listTaskWorktrees(task.id).length) {
        throw conflict("A worktree da tarefa não está mais disponível; crie uma nova tarefa de Área.");
      }
    }
    // Decided before anything is reserved: it throws when an isolated task has no safe worktree to go back to.
    // An automation only reads: a branch and a worktree per run would be a write to the repository.
    const isolates = !coordinated && !analysisOnly && this.service.isolatesTask(task.id);
    const imageInput = this.service.store.getTaskImageInput(task.id);
    if (area && (imageInput || task.agentProfileId || task.skillIds?.length)) throw conflict("Contexto adicional indisponível em tarefas de Área.");
    if (imageInput) {
      if (preferredProvider && preferredProvider !== imageInput.provider) {
        throw conflict("As imagens desta tarefa foram aprovadas apenas para o provedor original.");
      }
      if (!this.usesAcp(imageInput.provider)) throw conflict("O provedor autorizado para as imagens não está disponível via ACP.");
      preferredProvider = imageInput.provider;
    }
    // A normal task's profile supplies defaults; a chat mention controls guidance only, never routing.
    const profile = this.catalog.agentFor(task);
    if (!automatic && !preferredProvider && !task.profileGuidanceOnly && profile?.provider && this.registry.get(profile.provider)) {
      preferredProvider = profile.provider;
      if (!model && !sessionId && profile.model) model = profile.model;
    }
    if (!automatic && !preferredProvider && !sessionId && task.kind !== "unknown") {
      const choice = resolvePurpose(this.service.store, task.projectId, task.kind);
      if (choice && choice.provider !== "auto") {
        validatePurposeChoice(task.kind, choice, this.registry);
        preferredProvider = choice.provider;
        model = choice.model ?? undefined;
      }
    }
    const supportsAutonomy = (id: string) => this.usesAcp(id) && this.registry.get(id)?.descriptor.supportsAutonomy === true;
    if (autonomy && preferredProvider && !supportsAutonomy(preferredProvider)) throw conflict("O provedor escolhido não oferece suporte ao perfil de autonomia.");
    if (restricted && preferredProvider && this.registry.get(preferredProvider)) this.requireRestrictedPolicy(preferredProvider);
    if (autonomy?.paths.length && !area) assertSeparateRoots(taskDirectories(this.service, task));
    const briefing = area ? "" : this.catalog.briefing(task);
    const baseRequest: AgentRunRequest = { ...makeRunRequest(task, area ? { ...directory, path: area.path } : directory, null, followUp, Boolean(sessionId), briefing),
      ...(autonomy ? { autonomy } : {}), assertCurrentPolicy: checkPolicy };
    const chooseRoute = () => this.runner.router.route({
      prompt: baseRequest.prompt,
      taskKind: task.kind,
      ...(area ? { requireAreaExecution: true } : {}),
      ...(autonomy ? { requireAutonomy: true } : {}),
      ...(restricted ? { requireRestricted: true } : {}),
      ...(preferredProvider ? { preferredProvider } : {})
    });
    let route = await chooseRoute();
    if (unattended) route = await this.admittedRoute(route, unattended);
    if (autonomy && (!route.selected || !supportsAutonomy(route.selected) || (preferredProvider && preferredProvider !== route.selected))) {
      throw conflict("Nenhum provedor compatível com a autonomia está disponível para esta escolha.");
    }
    if (!route.selected) {
      const reason = (preferredProvider ? null : this.sharedRefusal(task.projectId, unattended?.automationId ?? null)) ?? this.unavailableReason(route, preferredProvider);
      // Without quota an automation is skipped, which does not count as a failure.
      throw unattended && route.candidates.some(({ provider }) => this.heldByQuota(provider)) ? new AdmissionRefused(reason) : new Error(reason);
    }
    if (model && route.selected !== preferredProvider) throw conflict("O modelo selecionado pertence a outro provedor.");
    // Only a choice nobody made is open to the history. It picks among the candidates the router accepted.
    const scope: RoutingScope = { projectId: task.projectId, areaId: task.areaId ?? null, kind: task.kind };
    const routing = preferredProvider || sessionId ? undefined
      : await this.selector.decide(scope, route, this.routingHost(scope, directory.id, unattended?.automationId ?? null));
    // Without enough history the affinity still moves on when the remaining budget of the first is reserved.
    const chosen = routing && (routing.mode === "history" || routing.selected?.provider !== route.selected) ? routing.selected : null;
    // Everything that depends on the provider, so an alternative goes through exactly the same checks.
    const prepare = async (provider: ProviderName, wanted: string | undefined): Promise<PreparedTurn> => {
      let model = wanted;
      if (imageInput && provider !== imageInput.provider) throw conflict("O roteador não selecionou o provedor autorizado para as imagens.");
      if (area && !supportsArea(provider)) throw conflict("Nenhum provedor ACP compatível pode executar esta Área.");
      if (autonomy && !supportsAutonomy(provider)) throw conflict("O provedor escolhido não oferece suporte ao perfil de autonomia.");
      const isAcp = this.usesAcp(provider);
      if (restricted) this.requireRestrictedPolicy(provider);
      if (unattended?.lean && !this.registry.get(provider)?.descriptor.leanExecution) throw conflict(`${this.registry.label(provider)} não oferece contexto reduzido.`);
      const thoughtLevel = thoughtLevelFor(execution, provider);
      if (thoughtLevel && !isAcp) throw conflict(`${this.registry.label(provider)} não usa ACP e não aceita o nível de raciocínio configurado.`);
      const request: AgentRunRequest = { ...baseRequest, ...(restricted ? { restricted: true as const } : {}), ...(unattended?.lean ? { lean: true as const } : {}), ...(thoughtLevel ? { thoughtLevel } : {}) };
      if ((model || sessionId) && !isAcp) throw new Error("Modelo e sessao requerem um provedor ACP.");
      if (sessionId && !this.authorizedSession(task, provider, sessionId)) throw new Error("Sessao ACP nao pertence ao provedor e escopo desta tarefa, ou nao possui registro das raizes atuais. Inicie uma sessao nova.");
      if (imageInput) await this.requireImageSupport(provider, directory.id);
      if (model && !area) {
        const config = await this.providerConfig(provider, directory.id);
        if (!config.models.some((item) => item.id === model)) throw new Error(`Modelo ${provider} nao anunciado: ${model}`);
      }
      // The saved default only applies to new sessions, and only while the provider still announces it.
      const preferredModel = !area && isAcp && !model && !sessionId ? this.registry.preferences(provider).defaultModel : null;
      if (preferredModel) {
        const config = await this.providerConfig(provider, directory.id).catch(() => null);
        if (config?.models.some((item) => item.id === preferredModel)) model = preferredModel;
      }
      if (sessionId && !(await this.providerConfig(provider, directory.id)).capabilities?.loadSession) throw new Error("O provedor ACP não anuncia retomada de sessão.");
      if (!area) await this.requireAnnouncedSettings(provider, directory.id, request, model, Boolean(sessionId));
      const noQuota = this.consumptionRefusal(task, provider);
      if (noQuota) throw conflict(noQuota);
      return { provider, model, request, isAcp };
    };
    const plan: FallbackPlan | null = routing ? { scope, directoryId: directory.id, unattended, tried: new Set(), route: chooseRoute, prepare } : null;
    const first = { provider: chosen?.provider ?? route.selected, model: chosen?.model ?? model };
    let selected: PreparedTurn;
    let fallback: RoutingFallback | null = null;
    try { selected = await prepare(first.provider, first.model); }
    catch (error) {
      if (!plan) throw error;
      const replaced = await this.replace(plan, "selection", first, describeError(error));
      // Nothing was reserved: the task stays in the queue with the reason of the first choice.
      if (!replaced.turn) throw error;
      selected = replaced.turn;
      fallback = replaced.step;
    }
    const { provider } = selected;
    const live: LiveTurn = { turn: selected, plan };

    checkPolicy();
    this.assertCurrentSettings(task, provider, selected.request);
    this.assertOpen();
    const noQuota = this.consumptionRefusal(task, provider);
    if (noQuota) throw conflict(noQuota);
    // Nobody is there to try again when the folder is free, so an unattended run waits for it in the queue.
    const queued = this.mustWait(task, provider, isolates) ||
      (unattended !== undefined && this.service.store.hasActiveDispatchForDirectories(task.directoryIds, task.id));
    let occupied = !queued;
    if (occupied) this.occupy(provider);
    let waiting: ControlRoomTask | undefined;
    const preparation = this.service.dispatch(task.id, {
      selectedProvider: provider,
      descriptor: this.registry.get(provider)?.descriptor,
      reason: fallback ? fallback.choice : chosen && routing ? routing.reason : routeReason(route),
      ...(routing ? { routing: { ...routing, selected: { provider, model: selected.model ?? null }, ...(fallback ? { fallbacks: [fallback] } : {}) } } : {}),
      candidates: route.candidates.map(toDelegationCandidate),
      requestedActions: isolates ?["read_project", "create_worktree"] : ["read_project"],
      ...(followUp !== undefined ? { fromStatus: task.status as "completed" | "failed", prompt: followUp } : {})
    }, queued ? (planned, executionId, signal) => new Promise<void>((resolve, reject) => {
      waiting = planned;
      this.queue.set(executionId, { task: planned, live, reject, admit: () => { occupied = true; resolve(); } });
      signal.addEventListener("abort", () => {
        if (this.queue.delete(executionId)) {
          reject(conflict("A execucao foi cancelada na fila."));
          this.drain();
        }
      }, { once: true });
    }) : undefined);
    const launch = preparation.then((dispatched) => {
      try { return this.launch(dispatched, task, live, directory, briefing, editPolicy, imageInput, sessionId, followUp); }
      catch (error) {
        // Already recorded as running, but no agent started: without this it would stay so until the next restart.
        if (dispatched.status === "running" && dispatched.dispatchLease) {
          this.record(dispatched, { provider: live.turn.provider, status: "error", response: "", durationMs: 0, error: describeError(error) });
        }
        throw error;
      }
    }).catch((error: unknown) => {
      this.unattended.delete(task.id);
      if (error instanceof UnrecordedFailure) this.unsaved.record(`execucao ${error.executionId}`, [error.retry]);
      if (occupied) this.releaseSlot(live.turn.provider);
      throw error;
    });
    this.track(launch);
    if (waiting) {
      // Dispatch records preparation failures before this background promise settles.
      void launch.catch(() => coordinated?.end());
      this.drain(); // it may wait only for a folder, and nothing else would announce that it is free
      return waiting;
    }
    return launch;
  }

  private launch(dispatched: ControlRoomTask, task: ControlRoomTask, live: LiveTurn, directory: LocalProjectDirectory, briefing: string, editPolicy: EditPolicy,
    imageInput: TaskImageInput | null | undefined, sessionId?: string, followUp?: string): ControlRoomTask {
    if (dispatched.status !== "running" || !dispatched.dispatchLease) {
      if (dispatched.status === "cancelled") throw conflict("A execucao foi cancelada durante a preparacao.");
      const reason = dispatched.status === "failed" ? this.service.store.listExecutions(task.id)[0]?.summary : null;
      throw new Error(reason ? `A execucao nao foi preparada: ${reason}` : "A tarefa nao foi iniciada; releia o estado antes de tentar novamente.");
    }

    // In worktree mode the agent works in the task's isolated checkouts, never in the user's folders.
    const worktrees = dispatched.usesWorktree ? this.service.store.listTaskWorktrees(task.id) : [];
    const located = (item: LocalProjectDirectory): LocalProjectDirectory => {
      const worktree = worktrees.find((candidate) => candidate.directoryId === item.id);
      return worktree ? { ...item, path: worktree.path } : item;
    };
    const directories = taskDirectories(this.service, dispatched).map(located);
    const execution = this.service.store.listExecutions(task.id).find((item) => item.leaseId === dispatched.dispatchLease);
    if (!execution) throw new Error("Execucao reservada nao encontrada.");
    const controller = new AbortController();
    const coordinated = this.coordinated.get(task.id);
    const unattended = this.unattended.get(task.id);
    coordinated?.turn.started(execution.id, () => controller.abort());
    this.service.setExecutionMetadata(execution.id, dispatched.dispatchLease, live.turn.isAcp ? "acp" : "legacy", live.turn.model ?? null, sessionId);
    let progressLost = false;
    // Same prompt, folders and policy whoever the provider is; only its model and level change.
    const requestFor = ({ request, model, isAcp }: PreparedTurn): AgentRunRequest => ({ ...request,
      ...(worktrees.length ? makeRunRequest(task, located(directory), worktrees[0]!.branch, followUp, Boolean(sessionId), briefing) : {}), signal: controller.signal,
      editPolicy,
      ...(imageInput && (!sessionId || task.status === "failed") ? { images: imageInput.images } : {}),
      ...(worktrees.length ? { managedWorktreeRoots: worktrees.map((item) => item.path) } : {}),
      ...(model ? { model } : {}), ...(sessionId ? { sessionId } : {}),
      ...(isAcp ? { additionalDirectories: directories.filter((item) => item.id !== directory.id).map((item) => item.path),
        ...(coordinated ? { guardWrite: (write, stage) => coordinated.turn.guard(write, stage),
          onProcessUnended: (ended) => { coordinated.lingering = ended; } } : {}),
        onUpdate: (update) => {
          coordinated?.turn.update(update);
          try { this.service.recordAgentUpdate(execution.id, dispatched.dispatchLease!, update); }
          catch (error) {
            // Progress can be lost, since the final result carries the text. The audit of an approval cannot.
            if (!progressUpdates.has(update.kind)) throw error;
            if (!progressLost) console.error(`Falha ao gravar o andamento da execucao ${execution.id}:`, describeError(error));
            progressLost = true;
          }
        },
        onPermission: async (permissionRequest) => {
          const permission = this.service.requestAgentPermission(execution.id, dispatched.dispatchLease!, permissionRequest);
          if (!permission) return null;
          return new Promise<string | null>((resolve) => {
            const timer = unattended && setTimeout(() => this.expirePermission(execution.id, permission, unattended), unattended.permissionTimeoutMs);
            timer?.unref();
            this.pendingPermissions.set(permission.id, { executionId: execution.id, resolve: (optionId) => { clearTimeout(timer); resolve(optionId); } });
          });
        } } : {}) });
    let announced = false;
    /** Request of the current provider, with its policy and settings on record. */
    const open = (): AgentRunRequest => {
      const { provider } = live.turn;
      const request = requestFor(live.turn);
      if (task.areaId === undefined && (request.autonomy || this.registry.get(provider)?.descriptor.editPolicies?.includes(editPolicy))) {
        this.service.recordAgentUpdate(execution.id, dispatched.dispatchLease!, editPolicyUpdate(request, directories.map((item) => canonicalRoot(item.path)), sessionId));
      }
      // What was requested for this turn; turns without a choice keep the history they always had.
      if (request.restricted || request.thoughtLevel || announced) this.service.recordAgentUpdate(execution.id, dispatched.dispatchLease!, {
        sessionId: sessionId ?? "", kind: "execution_settings", payload: { mode: request.restricted ? "restricted" : "standard", thoughtLevel: request.thoughtLevel ?? null,
          ...(request.lean ? { lean: true } : {}) }
      });
      announced ||= Boolean(request.restricted || request.thoughtLevel);
      return request;
    };
    const firstRequest = open();
    // Nothing below can throw: from here on the turn always ends through `runAndPersist`.
    this.active.set(execution.id, controller);
    if (coordinated) this.service.store.holdWriteScope(task.id);
    const run = this.runAndPersist(dispatched, firstRequest, live, open, directories, execution.id, followUp)
      .catch((error: unknown) => console.error(`Falha ao encerrar a execucao ${execution.id}:`, describeError(error)))
      .finally(() => {
        live.releaseBudget?.();
        if (coordinated) { this.releaseScope(task.id, coordinated); coordinated.end(); }
        this.unattended.delete(task.id);
        this.releaseSlot(live.turn.provider);
      });
    this.track(run);
    return dispatched;
  }

  private async runAndPersist(task: ControlRoomTask, firstRequest: AgentRunRequest, live: LiveTurn, open: () => AgentRunRequest, directories: LocalProjectDirectory[] | null, executionId: string, followUp?: string): Promise<void> {
    const startedAt = Date.now();
    const { plan } = live;
    const unattended = this.unattended.get(task.id);
    const coordinated = this.coordinated.get(task.id);
    const reportDenial = (reason: string) => {
      try { unattended?.budgetDenied?.(reason); }
      catch (error) { console.error("Falha ao registrar a recusa da automacao:", describeError(error)); }
    };
    let snapshot: Awaited<ReturnType<GitChangeCollector["capture"]>> | null = null;
    const collect = async (): Promise<Collected> => {
      // An interrupted turn no longer owns its record, and reading Git would only delay the shutdown.
      if (!snapshot || this.closing) return { files: [], warnings: [] };
      try { return await snapshot.collect(executionId); }
      catch (error) { return { files: [], warnings: [`Nao foi possivel coletar os arquivos afetados: ${describeError(error)}`] }; }
    };
    // Running and recording are separate steps: a failure to record never turns a finished turn into a failed one.
    let result: AgentRunResult;
    // What the provider reported, kept when a check after the turn turns it into a failure.
    let usage: AgentRunResult["usage"];
    // Each pass is another provider of the plan, and only follows a pass that provably sent nothing.
    for (let next: AgentRunRequest | null = firstRequest; ; next = null) {
      const selectedProvider = live.turn.provider;
      let request = next ?? firstRequest;
      let notStarted = false;
      let admissionRefused = false;
      let budgetDenied: string | null = null;
      try {
        request = next ?? open();
        request.assertCurrentPolicy?.();
        if (request.autonomy?.paths.length && directories) assertSeparateRoots(directories);
        if (task.areaId !== undefined) {
          const area = await prepareAreaTurn({ service: this.service, task, areaId: task.areaId, executionId, request, followUp,
            descriptor: this.registry.get(selectedProvider)?.descriptor, context: coordinated?.turn.context });
          request = area.request;
          snapshot ??= directories ? await this.changes.capture(directories, coordinated?.turn.gitPaths ?? area.path) : null;
          area.assertScope();
          coordinated?.turn.begin();
        } else {
          snapshot ??= directories ? await this.changes.capture(directories) : null;
        }
        // The run may have waited in the queue since the provider was admitted. The "run" stage marks the automation as
        // refused, so with alternatives it is only used after all of them failed.
        const refusal = await unattended?.admit(selectedProvider, plan ? "route" : "run");
        if (refusal) { admissionRefused = true; throw new NotStartedError(refusal); }
        request.signal?.throwIfAborted();
        request.assertCurrentPolicy?.();
        this.assertCurrentSettings(task, selectedProvider, request);
        const noQuota = this.consumptionRefusal(task, selectedProvider);
        if (noQuota) throw new NotStartedError(noQuota);
        const admission = this.service.store.reserveBudget?.({
          origin: coordinated ? "coordination_write" : unattended ? "automation" : "task",
          provider: selectedProvider, projectId: task.projectId, model: request.model ?? null,
          automationId: unattended?.automationId ?? null, minQuotaPercent: unattended?.minQuotaPercent ?? 0
        });
        if (admission?.refusal) {
          budgetDenied = admission.refusal;
          throw new NotStartedError(budgetDenied);
        }
        if (admission?.release) live.releaseBudget = admission.release;
        const outcome = await this.runner.run(request, selectedProvider);
        usage = outcome.result.usage;
        notStarted = outcome.result.status === "error" && outcome.result.notStarted === true && !outcome.result.response && !usage;
        try { request.assertAreaScope?.(); } catch (error) { snapshot = null; throw error; }
        const problem = coordinated?.turn.finish() ??
          (coordinated?.lingering ? "O agente não confirmou o encerramento. A pasta continua reservada até o processo terminar." : null);
        result = problem ? { ...outcome.result, status: "error", error: problem } : outcome.result;
      } catch (error) {
        notStarted = error instanceof NotStartedError;
        let detail: string | null | undefined;
        try { detail = coordinated?.turn.finish(); } catch { /* the first error is the one that ended the turn */ }
        result = {
          provider: selectedProvider,
          status: "error",
          response: "",
          error: detail ?? describeError(error),
          durationMs: Date.now() - startedAt,
          ...(usage ? { usage } : {})
        };
      }
      if (!notStarted || !plan || request.signal?.aborted || this.closing) {
        if (budgetDenied) reportDenial(budgetDenied);
        break;
      }
      live.releaseBudget?.();
      delete live.releaseBudget;
      const reason = result.error ?? "O provedor não iniciou o turno.";
      const ended = await this.switchProvider(task, executionId, live, plan, request, reason);
      if (ended === null) continue;
      if (budgetDenied) reportDenial(budgetDenied);
      result = { ...result, error: `${reason} Nenhuma alternativa assumiu: ${ended}` };
      if (admissionRefused) {
        try { await unattended?.admit(selectedProvider, "run"); }
        catch (error) { console.error("Falha ao registrar a recusa da automacao:", describeError(error)); }
      }
      break;
    }
    if (coordinated) coordinated.result = result;
    const collected = await collect();
    this.record(task, result, collected, executionId);
    live.releaseBudget?.();
    delete live.releaseBudget;
    this.active.delete(executionId);
    this.releasePermissions(executionId);
  }

  /** Records how a turn ended. Never throws: what the database refuses is simplified, reported and tried again later. */
  private record(task: ControlRoomTask, result: AgentRunResult, { files, warnings }: Collected = { files: [], warnings: [] }, executionId?: string): void {
    const save = (value: AgentRunResult, savedFiles: Collected["files"], savedWarnings: string[]) => {
      if (this.service.getTask(task.id)) this.service.finishProviderRun(task.id, task.dispatchLease!, value, savedFiles, savedWarnings);
      // The task was removed while its cancelled turn was ending: only the consumption record is left to complete.
      else if (executionId && value.usage) this.service.store.addConsumptionUsage?.(consumptionId("execution", executionId), value.usage);
    };
    const complete = () => save(result, files, warnings);
    this.unsaved.record(`tarefa ${task.id}, reserva ${task.dispatchLease}`, [
      complete,
      complete,
      (problem) => save(result, [], [...warnings, `Os arquivos afetados nao puderam ser gravados: ${describeError(problem)}`]),
      (problem) => save({ provider: result.provider, status: "error", response: "", durationMs: result.durationMs, ...(result.usage ? { usage: result.usage } : {}),
        error: `O agente terminou, mas o resultado nao pode ser gravado: ${describeError(problem)}` }, [], warnings)
    ]);
  }

  private usesAcp(provider: ProviderName): boolean {
    return this.registry.get(provider)?.descriptor.transport === "acp";
  }

  private turnSettings(projectId: string): EffectiveExecutionSettings {
    return executionSettings(this.service.store, projectId).effective;
  }

  private requireRestrictedPolicy(provider: ProviderName): void {
    if (this.usesAcp(provider) && this.registry.get(provider)?.descriptor.restrictedExecution) return;
    throw conflict(`${this.registry.label(provider)} não oferece um modo restrito. Escolha outro provedor ou o modo padrão nas configurações de execução.`);
  }

  /** A turn that waited must not start with settings the operator has already replaced. A running turn keeps its own. */
  private assertCurrentSettings(task: ControlRoomTask, provider: ProviderName, request: AgentRunRequest): void {
    const current = this.turnSettings(task.projectId);
    if ((this.forcesRestricted(task.id) || current.mode === "restricted") !== (request.restricted === true) || thoughtLevelFor(current, provider) !== request.thoughtLevel) {
      throw conflict("As configurações de execução mudaram durante a preparação. Revise e execute novamente.");
    }
  }

  /**
   * Refuses early what the provider is known not to announce. Without an answer, or with a model whose levels were not
   * listed, the session of the turn decides: it confirms mode and level, or fails, before the prompt.
   */
  private async requireAnnouncedSettings(provider: ProviderName, directoryId: string, { restricted, thoughtLevel }: AgentRunRequest,
    model: string | undefined, resumed: boolean): Promise<void> {
    const policy = this.registry.get(provider)?.descriptor.restrictedExecution;
    const agentMode = restricted && policy?.kind === "agent_mode" ? policy.mode : null;
    if (!agentMode && (!thoughtLevel || resumed)) return;
    const config = await this.providerConfig(provider, directoryId).catch(() => null);
    if (!config?.execution) return;
    if (agentMode && config.execution.restrictedMode === false) {
      throw conflict(`${this.registry.label(provider)} não anunciou o modo ${agentMode}, exigido pelo modo restrito. Nada foi enviado.`);
    }
    if (!thoughtLevel || resumed || (model && model !== config.defaultModel)) return;
    const levels = config.execution.thoughtLevel?.options.map(({ id }) => id) ?? [];
    if (!levels.includes(thoughtLevel)) {
      throw conflict(`${this.registry.label(provider)} não anunciou o nível de raciocínio ${thoughtLevel}. Disponíveis: ${levels.join(", ") || "nenhum"}. Nada foi enviado.`);
    }
  }

  private async requireImageSupport(provider: ProviderName, directoryId: string): Promise<void> {
    if ((await this.providerConfig(provider, directoryId)).capabilities?.promptImage !== true) {
      throw conflict("O provedor escolhido não anunciou suporte a imagens. Nada foi enviado sem os anexos.");
    }
  }

  private unavailableReason(route: RouteDecision, preferredProvider?: ProviderName): string {
    const exhausted = route.candidates.filter((candidate) => this.runner.router.quotaExhausted?.(candidate.provider));
    if (preferredProvider && exhausted.length) return this.quotaMessage(preferredProvider);
    if (!preferredProvider && route.candidates.some(({ provider }) => this.heldByQuota(provider))) {
      return `Automático suspenso: nenhum provedor está apto agora. ${route.candidates.flatMap((candidate) => this.blockedReason(candidate) ?? []).join(" ")} Nenhum prompt foi enviado; a tarefa pode ser executada quando houver cota ou com outro provedor.`;
    }
    if (preferredProvider) {
      const health = route.candidates.find((candidate) => candidate.provider === preferredProvider)?.health;
      const detail = health ? (health.available && health.authenticated === false ? `sem autenticacao. ${health.detail}` : health.detail) : "provedor nao registrado neste host.";
      return `${this.registry.label(preferredProvider)} nao pode executar esta tarefa: ${detail} Consulte a tela Provedores.`;
    }
    return "Nenhum provedor ativo no modo Automatico esta instalado e com autenticacao confirmada. Consulte a tela Provedores.";
  }

  private releasePermissions(executionId: string): void {
    for (const [id, pending] of this.pendingPermissions) {
      if (pending.executionId === executionId) { this.pendingPermissions.delete(id); pending.resolve(null); }
    }
  }

  private requireStartableTask(taskId: string, followUp: boolean): ControlRoomTask {
    const task = this.service.getTask(taskId);
    if (!task) throw new Error("Tarefa nao encontrada.");
    if (followUp) {
      if (task.status !== "completed" && task.status !== "failed") throw conflict("So e possivel enviar uma nova mensagem depois que o turno anterior terminar.");
      return task;
    }
    if (task.status === "waiting_approval") throw new Error("Esta tarefa precisa ser aprovada antes de ser executada.");
    if (task.status !== "queued") throw new Error("Apenas tarefas na fila podem ser executadas.");
    return task;
  }

  private authorizedSession(task: ControlRoomTask, provider: ProviderName, sessionId: string): boolean {
    return this.service.listTasks(task.projectId).some((previous) =>
      previous.areaId === undefined && task.areaId === undefined &&
      previous.targetDirectoryId === task.targetDirectoryId &&
      previous.directoryIds.join("\0") === task.directoryIds.join("\0") &&
      previous.usesWorktree === task.usesWorktree && (!task.usesWorktree || previous.id === task.id) &&
      this.service.store.listExecutions(previous.id).some((execution) => execution.provider === provider &&
        execution.transport === "acp" && execution.sessionId === sessionId &&
        ["completed", "failed"].includes(execution.status) && this.sameRecordedRoots(execution.id, task, provider)) &&
      // A direct-folder session can normally carry over to another task in the same scope.
      // Image approval, however, names one task, so those sessions must stay with that task.
      (previous.id === task.id || (!this.service.store.getTaskImageInput(previous.id) && !this.service.store.getTaskImageInput(task.id))));
  }
  private sameRecordedRoots(executionId: string, task: ControlRoomTask, provider: ProviderName): boolean {
    const recorded = this.service.store.listExecutionEvents(executionId).find((event) => event.kind === "edit_policy");
    if (recorded?.payload.autonomy) return false;
    if (!this.registry.get(provider)?.descriptor.editPolicies) return true;
    if (!Array.isArray(recorded?.payload.roots) || !recorded.payload.roots.every((root): root is string => typeof root === "string")) return false;
    const worktrees = this.service.store.listTaskWorktrees(task.id);
    const roots = taskDirectories(this.service, task).map((directory) => canonicalRoot(worktrees.find((item) => item.directoryId === directory.id)?.path ?? directory.path)).sort();
    return [...recorded.payload.roots].map((root) => comparablePath(root)).sort().join("\0") === roots.join("\0");
  }
}

function assertSeparateRoots(directories: LocalProjectDirectory[]): void {
  const roots = directories.map((directory) => comparablePath(realpathSync.native(directory.path)));
  if (roots.some((root, i) => roots.some((other, j) => i !== j && (other === root || other.startsWith(root.endsWith(sep) ? root : root + sep))))) {
    throw conflict("As restrições por caminho exigem diretórios sem sobreposição.");
  }
}

function canonicalRoot(path: string): string { try { return comparablePath(realpathSync.native(path)); } catch { return comparablePath(path); } }

function providerLimit(limits: ExecutionLimits, provider: ProviderName): number {
  return Object.hasOwn(limits.providers, provider) ? limits.providers[provider]! : defaultProviderExecutionLimit;
}
function validLimit(value: unknown): value is number { return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100; }

function toDelegationCandidate(candidate: RouteDecision["candidates"][number]): DelegationCandidate {
  return { provider: candidate.provider, score: candidate.score, reasons: candidate.reasons };
}

function routeReason(route: RouteDecision): string {
  const selected = route.candidates.find((candidate) => candidate.provider === route.selected);
  // Automatico may pass over a provider without budget, but the decision always says so.
  const blocked = route.candidates.filter(({ provider, reasons }) => provider !== route.selected && reasons.includes(blockedBudgetReason)).map(({ provider }) => provider);
  return [selected ? selected.reasons.join("; ") : "provedor selecionado pelo roteador", ...(blocked.length ? [`fora por orcamento local bloqueado: ${blocked.join(", ")}`] : [])].join("; ");
}
