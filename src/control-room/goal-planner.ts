import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import { inTemporaryDirectory } from "../adapters/temporary-directory.js";
import { consumptionTokens } from "../core/consumption.js";
import { runAdapterRecorded } from "../core/consumption-recorder.js";
import { isProviderName, supportsAreaExecution, type AgentAdapter, type AgentRunResult, type ProviderName, type ProviderQuotaReader } from "../core/contracts.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import { extractJson } from "../core/conversations.js";
import { hasSecret } from "../core/coordination-review.js";
import { conflict, NotStartedError, statusError } from "../core/errors.js";
import type { GoalPlan, GoalPlanContext, GoalPlannerRun, GoalPlanResult, GoalPlanReview, GoalStep, GoalStepDefinition, GoalStepRecommendation } from "../core/goal-plan-types.js";
import { createGoalPlan, reviseGoalPlan } from "../core/goal-plan.js";
import {
  allocateGoalResources, chargedGoal, checkGoalBudgets, goalAvailable, goalPlanBalance, goalPlanningPrompt, goalReviewMinutes, parseGoalDraft, scheduleGoalSteps,
  type GoalAvailable, type GoalDraft, type GoalStepForecast
} from "../core/goal-planning.js";
import { goalStatuses, type Goal, type GoalReservationResult, type GoalStore } from "../core/goal-types.js";
import { maxSelectedMemories, memoryContext, selectMemories } from "../core/project-memory.js";
import type { ProviderRegistry } from "../core/provider-registry.js";
import { quotaSpent } from "../core/router.js";
import { estimateFigure, estimateOption, minEstimateSamples } from "../core/routing-estimate.js";
import { routingSettings } from "../core/routing-intelligence.js";
import type { RoutingEstimateFigure, RoutingEstimateOption } from "../core/routing-intelligence-types.js";
import type { SqliteConsumptionStore } from "../persistence/sqlite-consumption-store.js";
import { goalPlanContext } from "./goal-context.js";
import type { LocalGoalService } from "./goals.js";
import { ProjectAreas } from "./project-areas.js";
import type { ControlRoomTaskExecutor } from "./task-executor.js";

const reservationPrefix = "goal-plan-";
const historyDays = 90;
const maxAnswer = 200_000;
const provider = z.string().refine((value) => isProviderName(value));
const model = z.string().trim().min(1).max(200);

const requestSchema = z.strictObject({
  /** Created once per click. The same id is never sent twice, not even after a restart. */
  requestId: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i),
  expectedRevision: z.number().int().min(1),
  /** Goal, policies and the selected memories go to the provider. */
  confirmExternal: z.literal(true),
  /** Accepted by the operator, not an estimate. The tokens are reserved in the goal; the time ends the turn. */
  ceiling: z.strictObject({ maxTokens: z.number().int().min(1).max(1_000_000_000), maxDurationMinutes: z.number().int().min(1).max(60) }),
  /** Who plans. Null: Automatico, with the strategy of the goal. */
  planner: z.strictObject({ provider, model: model.nullable().default(null) }).nullable().default(null),
  /** Who runs every new step. Null: a recommendation for each one. A manual choice is never replaced. */
  agent: z.strictObject({ provider, model: model.nullable().default(null) }).nullable().default(null),
  memories: z.array(z.strictObject({ id: z.string().min(1).max(200), version: z.number().int().min(1) })).max(maxSelectedMemories).default(() => []),
  /** Required to plan over a version edited by the operator. */
  replaceManualPlan: z.boolean().default(false)
});
type PlanRequest = z.infer<typeof requestSchema>;
type Agent = PlanRequest["agent"];

export interface GoalPlanningResult extends GoalPlanResult, Pick<GoalPlanReview, "schedule" | "balance" | "recommendations" | "warnings"> {
  requestId: string;
  /** After the planning was charged. Compare it when saving the plan. */
  goalRevision: number;
  /** Version this plan replaces, or null for the first one. */
  previousVersion: number | null;
  planner: GoalPlannerRun;
}

export interface GoalPlannerOptions {
  goals: Pick<LocalGoalService, "details">;
  store: GoalStore;
  service: ControlRoomService;
  registry: ProviderRegistry;
  routing: Pick<ControlRoomTaskExecutor, "previewRouting">;
  consumption: Pick<SqliteConsumptionStore, "record" | "refusal" | "list">;
  /** The same reader of the router. */
  quota: ProviderQuotaReader;
  /** The version in force. Null when the goal has no plan. */
  currentPlan: (goalId: string) => GoalPlan | null;
  now?: () => Date;
}
interface Active { key: string; stop: AbortController; work: Promise<GoalPlanningResult> }
type Planner = { adapter: AgentAdapter; provider: ProviderName; model: string; reason: string };
type Announced = Map<ProviderName, readonly string[] | null>;

/**
 * Plans a goal, only when the operator asks. One ACP turn without tools, in an empty folder, writes the steps; the host
 * chooses agents, estimates and ceilings from its own records. It never saves the plan, moves the goal or starts a step.
 */
export class GoalPlanner {
  readonly #active = new Map<string, Active>();
  readonly #areas: ProjectAreas;
  #closed = false;
  constructor(private readonly options: GoalPlannerOptions) { this.#areas = new ProjectAreas(options.service); }

  /** The same request joins the one in flight. Another one for the same goal is refused. */
  async plan(goalId: string, input: unknown): Promise<GoalPlanningResult> {
    if (this.#closed) throw conflict("O Eleazar está encerrando. Nada foi enviado.");
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success) {
      const fields = [...new Set(parsed.error.issues.map(({ path }) => path.map(String).join(".") || "formato"))].slice(0, 5);
      throw statusError(`Pedido de planejamento inválido: revise ${fields.join(", ")}.`, 400);
    }
    const key = JSON.stringify(parsed.data);
    const running = this.#active.get(goalId);
    if (running) {
      if (running.key === key) return running.work;
      throw conflict("Esta meta já está sendo planejada. Aguarde ou cancele.");
    }
    const stop = new AbortController();
    const work = this.#plan(goalId, parsed.data, stop.signal).finally(() => { this.#active.delete(goalId); });
    this.#active.set(goalId, { key, stop, work });
    return work;
  }

  hasActive(goalId?: string): boolean { return goalId === undefined ? this.#active.size > 0 : this.#active.has(goalId); }

  /** What the provider already used stays charged. False when nothing was in progress. */
  cancel(goalId: string): boolean {
    const active = this.#active.get(goalId);
    active?.stop.abort();
    return active !== undefined;
  }

  async closeAll(): Promise<void> {
    this.#closed = true;
    const active = [...this.#active.values()];
    for (const { stop } of active) stop.abort();
    await Promise.allSettled(active.map(({ work }) => work));
  }

  /** Once at startup: a planning cut by a restart may have consumed, so its ceiling stays committed. Nothing is resent. */
  recoverInterrupted(): number {
    const { store } = this.options;
    let closed = 0;
    for (const status of goalStatuses) for (const goal of store.listGoals({ statuses: [status], limit: 500 })) {
      for (const { id, state } of store.listGoalReservations(goal.id)) {
        if (state === "open" && id.startsWith(reservationPrefix) && store.closeGoalReservation(id, { sent: true, tokens: null, progressed: null }, this.#now())) closed += 1;
      }
    }
    return closed;
  }

  async #plan(goalId: string, request: PlanRequest, signal: AbortSignal): Promise<GoalPlanningResult> {
    const { store, service } = this.options;
    const { ceiling } = request;
    const live = () => { if (signal.aborted) throw conflict("Planejamento cancelado. O que já foi consumido continua registrado."); };

    const goal = this.#planning(goalId, request.expectedRevision);
    if (store.listGoalReservations(goalId).some(({ state }) => state === "open")) throw conflict("A meta já tem um envio sem resultado registrado.");
    const current = this.options.currentPlan(goalId);
    if (current?.origin === "operator" && !request.replaceManualPlan) throw conflict("O plano atual foi editado por você. Confirme a substituição antes de planejar de novo.");
    if (current?.steps.some(({ status }) => status === "running")) throw conflict("Há uma etapa em andamento. Encerre-a antes de replanejar.");
    const completed = current?.goalDefinitionVersion === goal.definitionVersion ? current.steps.filter(({ status }) => status === "completed") : [];
    const definitions = completed.map(({ status: _status, ...step }): GoalStepDefinition => step);

    const before = this.#context(goal);
    const roots: ReadonlyArray<string | null> = goal.definition.areaIds.length ? goal.definition.areaIds : [null];
    if (roots.some((areaId) => (before.autonomy.find((item) => item.areaId === areaId)?.policy.rules.read ?? "deny") === "deny")) {
      throw conflict("A política não permite a leitura do escopo da meta. Nada foi enviado.");
    }
    const memories = memoryContext(this.#memories(goal, request.memories));
    const left = this.#available(goal, before.now);
    const afterTurn = left.minutes - ceiling.maxDurationMinutes;
    const available: GoalAvailable = { tokens: left.tokens - ceiling.maxTokens, attempts: left.attempts - 1, minutes: afterTurn - goalReviewMinutes(afterTurn) };
    if (available.tokens < 1 || available.attempts < 1 || available.minutes < 1) {
      throw conflict("O planejamento não deixaria tokens, tentativas ou prazo para a sua revisão e as etapas. Reduza o teto dele ou revise os limites da meta. Nada foi enviado.");
    }
    const prompt = goalPlanningPrompt({ goal, context: before, completed: definitions, available, memories,
      directories: service.getProject(goal.definition.projectId)!.directories.map(({ id, name }) => ({ id, name })) });
    // The original texts too: the escapes of JSON would hide a quoted secret or one alone in its line.
    const { title, objective, criteria } = goal.definition;
    const texts = [prompt, title, objective, ...criteria.flatMap((item) => [item.description, ...(item.kind === "command" ? [...item.args, item.args.join(" ")] : [])])];
    if (texts.some(hasSecret)) throw statusError("A meta ou o contexto parece conter um segredo. Remova-o antes de planejar. Nada foi enviado.", 400);

    const announced: Announced = new Map();
    await this.#checkAgent(goal, request.agent, announced);
    live();
    const planner = await this.#choosePlanner(goal, request.planner);
    live();
    const history = this.#history(goal, planner, before.now);
    if (history.tokens.range && history.tokens.range.high > ceiling.maxTokens) {
      throw conflict(`Pelo histórico, planejar com este agente usa até ${history.tokens.range.high} tokens, acima do teto de ${ceiling.maxTokens}. Nada foi enviado.`);
    }
    if (history.duration.range && history.duration.range.high > ceiling.maxDurationMinutes * 60_000) {
      throw conflict("Pelo histórico, planejar com este agente leva mais tempo que o teto informado. Nada foi enviado.");
    }

    const { result, revision } = await this.#send(goal, request, planner, prompt, signal);
    live();
    const draft = parseGoalDraft(result.response.length > maxAnswer ? null : extractJson(result.response), goal.definition.projectId);
    if (draft.steps.some(({ id }) => definitions.some((step) => step.id === id))) throw statusError("O planejador repetiu uma etapa já concluída.", 400);

    const recommendations = await this.#recommend(goal, draft, request.agent, announced, signal);
    live();
    // Registrations, policies and the goal itself may have changed while the agent was answering.
    const latest = this.#planning(goalId, revision);
    if (!isDeepStrictEqual(this.options.currentPlan(goalId), current)) throw conflict("O plano mudou durante o planejamento. Revise a versão atual.");
    const context: GoalPlanContext = { ...this.#context(latest), models: Object.fromEntries([...announced].flatMap(([id, models]) => models ? [[id, models] as const] : [])) };
    const balance = this.#available(latest, context.now);
    const forecasts = new Map(recommendations.map(({ stepId, forecast }) => [stepId, forecast]));
    const steps = allocateGoalResources([...completed, ...draft.steps.map((step): GoalStep => ({ ...step, status: "pending" }))], forecasts, balance, context,
      goalReviewMinutes(balance.minutes));
    const proposal = { summary: draft.summary, steps: steps.map(({ status: _status, ...step }): GoalStepDefinition => {
      const choice = recommendations.find(({ stepId }) => stepId === step.id);
      return choice?.provider ? { ...step, suggested: { provider: choice.provider, model: choice.model } } : step;
    }) };
    // Turns that reported nothing still hold their ceiling, which the analysis of the plan only sees as usage.
    const charged = chargedGoal(latest, balance);
    const { plan, analysis } = current ? reviseGoalPlan(current, charged, proposal, current.version, "planner", context) : createGoalPlan(charged, proposal, "planner", context);
    const schedule = scheduleGoalSteps(plan.steps, context);
    const budget = checkGoalBudgets(service.store.consumptionView?.() ?? null, recommendations.map(({ stepId, provider: id, forecast }) =>
      ({ stepId, provider: id, tokens: forecast.tokens.range?.high ?? null })), goal.definition.projectId, goal.definition.limits.deadline);

    const tokens = consumptionTokens(result.usage).total;
    return {
      plan, analysis, requestId: request.requestId, goalRevision: revision, previousVersion: current?.version ?? null, schedule, recommendations,
      planner: { provider: planner.provider, model: planner.model, reason: planner.reason, history: history.tokens, ceilingTokens: ceiling.maxTokens, tokens, durationMs: result.durationMs },
      balance: goalPlanBalance(plan.steps, balance),
      warnings: [
        ...(tokens === null ? ["O provedor não informou o consumo do planejamento. O teto dele continua comprometido na meta."]
          : tokens > ceiling.maxTokens ? [`O planejamento usou ${tokens} tokens, acima do teto de ${ceiling.maxTokens}. O ACP não interrompe o turno por tokens; o excesso já saiu do saldo.`] : []),
        ...budget, ...schedule.readWriteRisks.map(({ message }) => message),
        ...recommendations.filter((item) => item.provider === null).map(({ stepId }) => `Nenhum agente pôde ser recomendado para a etapa ${stepId}.`)
      ]
    };
  }

  /** The goal, only while it can be planned and nobody changed it. */
  #planning(goalId: string, revision: number): Goal {
    const { goal, archived, limitReached, referenceIssue } = this.options.goals.details(goalId);
    if (goal.revision !== revision) throw conflict("A meta mudou. Recarregue antes de planejar.");
    if (archived || goal.status !== "planning") throw conflict("Leve a meta para planejamento antes de pedir um plano.");
    if (referenceIssue !== null) throw conflict(referenceIssue);
    if (limitReached && limitReached !== "no_progress") throw conflict(`Limite da meta atingido: ${limitReached}.`);
    return goal;
  }

  #available(goal: Goal, now: Date): GoalAvailable {
    return goalAvailable(goal, this.options.store.listGoalReservations(goal.id), now);
  }

  #context(goal: Goal): GoalPlanContext {
    return goalPlanContext(this.options.service, this.#areas, this.options.registry.ids(), goal.definition, this.#now());
  }

  /** Approved versions of the exact scope of the goal. Nothing is included without being selected. */
  #memories(goal: Goal, selected: PlanRequest["memories"]) {
    const { store } = this.options.service;
    const { projectId, areaIds } = goal.definition;
    return selected.flatMap((ref) => {
      const areaId = store.getProjectMemory(ref.id)?.areaId ?? null;
      if (areaId === null ? areaIds.length > 0 : !areaIds.includes(areaId)) throw conflict("Uma memória selecionada está fora do escopo da meta. Revise a seleção.");
      return selectMemories(store, projectId, areaId, [ref]);
    });
  }

  async #announced(id: ProviderName, cache: Announced): Promise<readonly string[] | null> {
    const known = cache.get(id);
    if (known !== undefined) return known;
    const verification = await this.options.registry.get(id)?.adapter.verify?.().catch(() => null);
    const models = verification?.connected ? verification.models.map((item) => item.id) : null;
    cache.set(id, models);
    return models;
  }

  /** Before spending anything: a manual agent that cannot run is refused, never replaced. */
  async #checkAgent({ definition }: Goal, agent: Agent, announced: Announced): Promise<void> {
    if (!agent) return;
    const registration = this.options.registry.get(agent.provider);
    if (!registration || !definition.allowedProviders.includes(agent.provider)) throw conflict("O agente escolhido não é permitido por esta meta.");
    if (!this.options.registry.preferences(agent.provider).enabled) throw conflict("O agente escolhido está desativado em Provedores.");
    if (definition.areaIds.length && !supportsAreaExecution(registration.descriptor)) throw conflict("O agente escolhido não pode trabalhar nas Áreas da meta.");
    const models = await this.#announced(agent.provider, announced);
    if (agent.model !== null && !models?.includes(agent.model)) throw conflict("O provedor não anuncia o modelo escolhido para as etapas.");
  }

  async #choosePlanner({ definition }: Goal, manual: Agent): Promise<Planner> {
    const { registry, routing, quota } = this.options;
    let choice: { provider: ProviderName; model: string | null; reason: string };
    if (manual) choice = { ...manual, reason: "Planejador escolhido por você." };
    else {
      const { selected, reason, estimate } = await routing.previewRouting({ projectId: definition.projectId, areaId: null, kind: "planning" },
        { strategy: definition.routingStrategy, providers: definition.allowedProviders, toolDenial: true });
      if (estimate.suspended || !selected) throw conflict(estimate.suspended ?? reason);
      choice = { ...selected, reason };
    }
    const registration = registry.get(choice.provider);
    if (!registration || !definition.allowedProviders.includes(choice.provider)) throw conflict("O planejador não é permitido por esta meta.");
    const { adapter, descriptor } = registration;
    const { enabled, defaultModel } = registry.preferences(choice.provider);
    if (!enabled) throw conflict("O planejador está desativado em Provedores.");
    if (descriptor.transport !== "acp" || !descriptor.supportsToolDenial || !adapter.verify || !adapter.supportedTasks.has("planning")) {
      throw conflict("O planejador exige uma sessão ACP sem ferramentas, que este provedor não oferece.");
    }
    if (quotaSpent(quota(choice.provider))) throw conflict("O planejador está sem cota ou orçamento. Nada foi enviado.");
    const verification = await adapter.verify().catch(() => null);
    if (!verification?.connected || verification.authenticated !== true) throw conflict("A conexão ACP do planejador não confirmou o login. Nada foi enviado.");
    const model = choice.model ?? defaultModel ?? verification.defaultModel;
    if (model === null || !verification.models.some(({ id }) => id === model)) throw conflict("O planejador não anuncia o modelo escolhido. Nada foi enviado.");
    return { adapter, provider: choice.provider, model, reason: choice.reason };
  }

  #history({ definition }: Goal, planner: Planner, now: Date): GoalStepForecast {
    const records = this.options.consumption.list({ provider: planner.provider, projectId: definition.projectId, since: new Date(now.getTime() - historyDays * 86_400_000).toISOString() })
      .filter(({ origin, state, model: used }) => origin === "goal_planning" && state === "completed" && used === planner.model);
    return { tokens: estimateFigure(records.flatMap(({ tokens }) => tokens.total ?? []), minEstimateSamples),
      duration: estimateFigure(records.flatMap(({ durationMs }) => durationMs ?? []), minEstimateSamples) };
  }

  /** Reserves in the goal and in the budgets, sends once and charges whatever happened, including failures. */
  async #send(goal: Goal, { requestId, ceiling }: PlanRequest, { adapter, provider: id, model: chosen }: Planner, prompt: string, signal: AbortSignal): Promise<{ result: AgentRunResult; revision: number }> {
    const { store, service, consumption } = this.options;
    const { projectId, areaIds } = goal.definition;
    const refusal = service.store.budgetRefusal?.({ provider: id, projectId });
    if (refusal) throw conflict(refusal);
    const reservation = `${reservationPrefix}${requestId.toLowerCase()}`;
    store.reserveGoalTurn({ id: reservation, goalId: goal.id, expectedRevision: goal.revision, estimatedTokens: ceiling.maxTokens, purpose: "planning" }, this.#now());
    let outcome: GoalReservationResult = { sent: false };
    let result: AgentRunResult | null = null;
    let budget: string | null = null;
    let release: (() => void) | undefined;
    try {
      const admission = service.store.reserveBudget?.({ origin: "goal_planning", provider: id, model: chosen, projectId });
      release = admission?.release;
      budget = admission?.refusal ?? null;
      if (!budget) {
        result = await inTemporaryDirectory((cwd) => runAdapterRecorded({ provider: id, run: (request) => {
          // From here on the agent may have the prompt, unless it proves otherwise.
          outcome = { sent: true, tokens: null, progressed: null };
          return adapter.run(request);
        } }, { cwd, prompt, model: chosen, taskKind: "planning", tools: "deny", timeoutMs: ceiling.maxDurationMinutes * 60_000, timeoutIncludesWait: true, signal,
          // After waiting for a slot: the deadline, the goal, the agent and the budgets may have changed.
          assertCurrentPolicy: () => {
            this.#planning(goal.id, goal.revision);
            if (!this.options.registry.preferences(id).enabled || quotaSpent(this.options.quota(id))) throw conflict("O planejador foi desativado ou está sem cota ou orçamento.");
            const spent = service.store.budgetRefusal?.({ provider: id, projectId });
            if (spent) throw conflict(spent);
          },
          acceptModel: (item) => item.id === chosen, onPermission: () => null },
        { origin: "goal_planning", projectId, areaId: areaIds.length === 1 ? areaIds[0]! : null, callId: reservation }, consumption));
        outcome = result.notStarted || (result.unprompted && !result.response && !result.usage) ? { sent: false } : { sent: true, tokens: consumptionTokens(result.usage).total, progressed: null };
      }
    } catch (error) {
      if (error instanceof NotStartedError) outcome = { sent: false };
    } finally { release?.(); }
    const closed = store.closeGoalReservation(reservation, outcome, this.#now());
    if (budget) throw conflict(budget);
    if (signal.aborted) throw conflict("Planejamento cancelado. O que já foi consumido continua registrado.");
    // The provider's own message may have paths and account details.
    if (result?.status !== "success") {
      throw statusError(outcome.sent ? "O planejador não concluiu a resposta. O consumo foi registrado na meta." : "Não foi possível iniciar o planejador. Nada foi enviado.", 502);
    }
    if (closed?.revision !== goal.revision + 1) throw conflict("A meta mudou durante o planejamento. O plano foi descartado e o consumo, registrado.");
    return { result, revision: closed.revision };
  }

  async #recommend(goal: Goal, draft: GoalDraft, agent: Agent, announced: Announced, signal: AbortSignal): Promise<GoalStepRecommendation[]> {
    const { definition } = goal;
    const options = new Map<string, RoutingEstimateOption | string>();
    const result: GoalStepRecommendation[] = [];
    const unknown = (): RoutingEstimateFigure => ({ samples: 0, needed: minEstimateSamples, range: null });
    for (const step of draft.steps) {
      if (signal.aborted) break;
      const scope = { projectId: definition.projectId, areaId: step.areaIds[0] ?? null, kind: draft.kinds.get(step.id) ?? "unknown" as const };
      const key = JSON.stringify([scope.areaId, scope.kind]);
      let option = options.get(key);
      if (option === undefined) {
        option = agent ? this.#manualOption(agent, scope) : await this.#automaticOption(definition, scope);
        options.set(key, option);
      }
      if (typeof option === "string") {
        result.push({ stepId: step.id, provider: null, model: null, manual: false, reasons: [option], forecast: { tokens: unknown(), duration: unknown() } });
        continue;
      }
      const models = await this.#announced(option.provider, announced);
      const missing = option.model !== null && models !== null && !models.includes(option.model);
      // Executions of one Area say little about a step that covers several.
      const comparable = step.areaIds.length <= 1 && !missing;
      const forecast = comparable ? { tokens: option.tokens, duration: option.duration } : { tokens: unknown(), duration: unknown() };
      const { range, samples, needed } = forecast.tokens;
      result.push({ stepId: step.id, provider: option.provider, model: missing ? null : option.model, manual: agent !== null, forecast, reasons: [
        ...option.reasons,
        ...(missing ? ["O provedor não anuncia mais o modelo do histórico; o modelo fica em aberto."] : []),
        range ? `${samples} execuções comparáveis usaram de ${range.low} a ${range.high} tokens (confiança ${{ low: "baixa", medium: "média", high: "alta" }[range.confidence]}).`
          : `Sem histórico comparável de tokens (${samples} de ${needed}): o teto é uma divisão do saldo, não uma estimativa.`
      ] });
    }
    return result;
  }

  #manualOption(agent: NonNullable<Agent>, scope: Parameters<ControlRoomTaskExecutor["previewRouting"]>[0]): RoutingEstimateOption | string {
    const { registry, service } = this.options;
    if (scope.areaId !== null && !supportsAreaExecution(registry.get(agent.provider)?.descriptor)) return "O agente escolhido por você não pode trabalhar na Área desta etapa.";
    const { minSamples, periodDays } = routingSettings(service.store, scope.projectId, scope.kind).effective;
    const since = new Date(this.#now().getTime() - periodDays * 86_400_000).toISOString();
    // Area turns do not use the saved default model.
    const chosen = agent.model ?? (scope.areaId === null ? registry.preferences(agent.provider).defaultModel : null);
    return estimateOption({ provider: agent.provider, model: chosen, reasons: ["Agente escolhido por você."] },
      scope.kind === "unknown" ? [] : service.store.listRoutingEvidence({ ...scope, since }), minSamples);
  }

  /** The engine of Automatico, or why it has nobody to recommend. */
  async #automaticOption({ routingStrategy, allowedProviders }: Goal["definition"], scope: Parameters<ControlRoomTaskExecutor["previewRouting"]>[0]): Promise<RoutingEstimateOption | string> {
    try {
      const { estimate, reason } = await this.options.routing.previewRouting(scope, { strategy: routingStrategy, providers: allowedProviders });
      return estimate.recommended ?? estimate.suspended ?? reason;
    } catch (error) {
      // Only refusals with a status were written for the operator.
      if (error instanceof Error && "statusCode" in error) return error.message;
      throw error;
    }
  }

  #now(): Date { return this.options.now?.() ?? new Date(); }
}
