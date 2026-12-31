import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import type { ProviderName } from "../core/contracts.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import { hasSecret } from "../core/coordination-review.js";
import { conflict, statusError } from "../core/errors.js";
import { analyzeGoalPlan } from "../core/goal-plan-analysis.js";
import {
  goalPlanDecisions, type GoalPlanAnalysis, type GoalPlanHistory, type GoalPlanIssue, type GoalPlanRecord, type GoalPlanStore, type GoalPlanView, type GoalSchedule,
  type GoalStep, type GoalStepRecommendation
} from "../core/goal-plan-types.js";
import { createGoalPlan, reviseGoalPlan } from "../core/goal-plan.js";
import { chargedGoal, checkGoalBudgets, goalAvailable, goalPlanBalance, scheduleGoalSteps } from "../core/goal-planning.js";
import { goalPermissions } from "../core/goal-policy.js";
import { transitionGoal } from "../core/goal-state.js";
import type { Goal, GoalStatus, GoalStore } from "../core/goal-types.js";
import { goalFields, invalid } from "../core/goal.js";
import { goalPlanContext, goalPolicyDigest, physicalScopeIssues } from "./goal-context.js";
import type { GoalPlanner, GoalPlanningResult } from "./goal-planner.js";
import type { LocalGoalService } from "./goals.js";
import { ProjectAreas } from "./project-areas.js";

const { line, version } = goalFields;
const reason = line(500).refine((value) => !hasSecret(value)).nullable().default(null);
const moveSchema = z.strictObject({ expectedRevision: version, reason });
const saveSchema = z.strictObject({ expectedRevision: version, previousVersion: version.nullable(), reason, plan: z.unknown() });
const decisionSchema = z.strictObject({
  expectedRevision: version, planVersion: version, definitionVersion: version, decision: z.enum(goalPlanDecisions), reason
}).refine((value) => value.decision === "approved" || value.reason !== null, { path: ["reason"] });
/** Leaving one of these drops a plan already presented or approved, so the history must say why. */
const needsReason: ReadonlySet<GoalStatus> = new Set(["waiting_approval", "ready", "paused", "blocked"]);

function read<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw invalid("Pedido inválido", result.error.issues);
  return result.data;
}

export interface LocalGoalPlanServiceOptions {
  goals: Pick<LocalGoalService, "details">;
  store: GoalStore & GoalPlanStore;
  service: ControlRoomService;
  /** Ids of the registered providers. Reading them must not start or query any provider. */
  providers: () => readonly ProviderName[];
  /** Without it, plans are only written by hand. */
  planner?: Pick<GoalPlanner, "plan" | "cancel" | "hasActive"> | undefined;
  now?: () => Date;
}

/**
 * Review of the plans by the operator. It receives no executor: approving only records the decision and leaves the goal
 * ready. Every check that decides something runs inside the transaction that writes.
 */
export class LocalGoalPlanService {
  readonly #areas: ProjectAreas;
  /** Joined requests share one result, which is saved once. */
  readonly #saved = new WeakSet<GoalPlanningResult>();
  constructor(private readonly options: LocalGoalPlanServiceOptions) { this.#areas = new ProjectAreas(options.service); }

  view(goalId: string): GoalPlanView {
    const { goal, referenceIssue } = this.options.goals.details(goalId);
    const record = this.options.store.getGoalPlan(goalId);
    const obsolete = record !== null && record.plan.goalDefinitionVersion !== goal.definitionVersion;
    const steps = record && !obsolete && referenceIssue === null ? record.plan.steps : null;
    return {
      goal, record, obsolete, approval: this.#policyChanged(goal) ? null : this.options.store.goalPlanApproval(goalId), planning: this.#isPlanning(goalId),
      analysis: steps && this.#analyze(goal, steps, this.#now()),
      permissions: steps && steps.map((step) => ({ stepId: step.id, scopes: goalPermissions(this.options.service.store, goal.definition, step) }))
    };
  }

  get(goalId: string, planVersion: number): GoalPlanRecord {
    this.options.goals.details(goalId);
    const record = this.options.store.getGoalPlan(goalId, planVersion);
    if (!record) throw statusError("Versão do plano não encontrada.", 404);
    return record;
  }

  history(goalId: string): GoalPlanHistory {
    this.options.goals.details(goalId);
    return { versions: this.options.store.listGoalPlans(goalId), decisions: this.options.store.listGoalPlanDecisions(goalId) };
  }

  /** To planning, to plan again, or to draft, to edit the definition. Both drop the approval. */
  move(goalId: string, to: "planning" | "draft", input: unknown): Goal {
    const request = read(moveSchema, input);
    const { goal, referenceIssue } = this.options.goals.details(goalId);
    if (needsReason.has(goal.status) && request.reason === null) throw statusError("Informe o motivo para reabrir a meta.", 400);
    if (to === "planning" && referenceIssue !== null) throw conflict(referenceIssue);
    const change = transitionGoal(goal, { to, actor: "operator", ...request }, this.#now());
    if (!this.options.store.replaceGoal(change, request.expectedRevision)) throw conflict("A meta mudou. Recarregue antes de continuar.");
    if (to === "draft") this.options.planner?.cancel(goalId);
    return change.goal;
  }

  /** A version written by the operator, without any model. It replaces the whole list of steps. */
  save(goalId: string, input: unknown): GoalPlanView {
    const { plan: proposal, ...request } = read(saveSchema, input);
    if (this.#isPlanning(goalId)) throw conflict("Esta meta está sendo planejada. Aguarde ou cancele antes de editar.");
    const { store, service } = this.options;
    const now = this.#now();
    store.saveGoalPlan({ goalId, ...request, now }, (goal, current) => {
      this.#assertReferences(goalId);
      const { definition } = goal;
      const context = this.#context(goal, now);
      const available = goalAvailable(goal, store.listGoalReservations(goalId), now);
      const charged = chargedGoal(goal, available);
      const { plan, analysis } = current ? reviseGoalPlan(current.plan, charged, proposal, current.plan.version, "operator", context)
        : createGoalPlan(charged, proposal, "operator", context);
      const physical = physicalScopeIssues(service, definition, plan.steps, context);
      const schedule = scheduleGoalSteps(plan.steps, context);
      assertNoErrors({ ...analysis, issues: [...physical, ...safeTimeIssues(analysis, goal, schedule, now)] });
      const open = plan.steps.filter(({ status }) => status !== "completed");
      const budget = checkGoalBudgets(service.store.consumptionView?.() ?? null,
        open.map(({ id, suggested, estimates }) => ({ stepId: id, provider: suggested?.provider ?? null, tokens: estimates.tokens })), definition.projectId, definition.limits.deadline);
      return { plan, review: {
        analysis: { ...analysis, issues: [...analysis.issues, ...physical] }, directoryIds: [...context.references.project!.directoryIds], schedule,
        balance: goalPlanBalance(plan.steps, available), recommendations: keptRecommendations(current, plan.steps),
        warnings: [...budget, ...schedule.readWriteRisks.map(({ message }) => message)], requestId: null, planner: null
      } };
    });
    return this.view(goalId);
  }

  /** Spends once, on an explicit request, and saves the answer for review. Repeating an identifier already saved sends nothing. */
  async generate(goalId: string, input: unknown): Promise<GoalPlanView> {
    const { planner, store, goals } = this.options;
    if (!planner) throw conflict("O planejamento automático não está disponível neste host. Escreva o plano manualmente.");
    goals.details(goalId);
    const id = input && typeof input === "object" && "requestId" in input && typeof input.requestId === "string" ? input.requestId.toLowerCase() : null;
    if (id !== null && store.listGoalPlans(goalId).some(({ requestId }) => requestId === id)) return this.view(goalId);
    const result = await planner.plan(goalId, input);
    if (!this.#saved.has(result)) {
      this.#savePlanned(result);
      this.#saved.add(result);
    }
    return this.view(goalId);
  }

  /** What was already used stays charged. False when nothing was in progress. */
  cancelPlanning(goalId: string): boolean {
    this.options.goals.details(goalId);
    return this.options.planner?.cancel(goalId) ?? false;
  }

  decide(goalId: string, input: unknown): GoalPlanView {
    const request = read(decisionSchema, input);
    const now = this.#now();
    this.options.store.decideGoalPlan({ goalId, ...request, now }, (goal, record) => { this.assertRunnable(goal, record, record.plan.steps, now); },
      ({ definition }) => goalPolicyDigest(this.options.service, definition));
    return this.view(goalId);
  }

  /** The same conditions of an approval, with the current registrations, policies and limits. Runs use it before every step. */
  assertRunnable(goal: Goal, { review }: GoalPlanRecord, steps: readonly GoalStep[], now = this.#now()): void {
    const context = this.#assertCurrent(goal, steps, now);
    if (context.references.project?.directoryIds[0] !== review.directoryIds[0]) {
      throw conflict("A pasta principal do projeto mudou depois deste plano. Salve uma nova versão antes de aprovar.");
    }
    if (this.#policyChanged(goal)) throw conflict("Uma política mudou depois da aprovação, que não vale mais. Replaneje e aprove de novo.");
  }

  /** Any change counts, even one that only restricts. Approvals from before the digest are checked by the analysis alone. */
  #policyChanged({ approval, definition }: Goal): boolean {
    return approval?.policy !== undefined && approval.policy !== goalPolicyDigest(this.options.service, definition);
  }

  #savePlanned({ plan, analysis, goalRevision, previousVersion, requestId, schedule, balance, recommendations, warnings, planner }: GoalPlanningResult): void {
    const now = this.#now();
    this.options.store.saveGoalPlan({ goalId: plan.goalId, expectedRevision: goalRevision, previousVersion, reason: null, now }, (goal) => {
      const context = this.#assertCurrent(goal, plan.steps, now);
      const physical = physicalScopeIssues(this.options.service, goal.definition, plan.steps, context);
      return { plan, review: {
        analysis: { ...analysis, issues: [...analysis.issues, ...physical] }, directoryIds: [...context.references.project!.directoryIds],
        schedule, balance, recommendations, warnings, requestId: requestId.toLowerCase(), planner
      } };
    });
  }

  /** Policies, folders and limits may have changed since the plan was made. */
  #assertCurrent(goal: Goal, steps: readonly GoalStep[], now: Date) {
    this.#assertReferences(goal.id);
    // Reviewing takes time: the ceilings of the unfinished steps must still fit in what is left until the deadline.
    assertNoErrors(this.#analyze(goal, steps, now));
    return this.#context(goal, now);
  }

  #analyze(goal: Goal, steps: readonly GoalStep[], now: Date): GoalPlanAnalysis {
    const context = this.#context(goal, now);
    const available = goalAvailable(goal, this.options.store.listGoalReservations(goal.id), now);
    // A turn that passed its ceiling leaves nothing, not less than nothing: what spends no more can still be verified.
    const analysis = analyzeGoalPlan(chargedGoal(goal, { ...available, tokens: Math.max(0, available.tokens) }), steps, context);
    return { ...analysis, issues: [...analysis.issues, ...safeTimeIssues(analysis, goal, scheduleGoalSteps(steps, context), now),
      ...physicalScopeIssues(this.options.service, goal.definition, steps, context)] };
  }

  #assertReferences(goalId: string): void {
    const { referenceIssue } = this.options.goals.details(goalId);
    if (referenceIssue !== null) throw conflict(referenceIssue);
  }

  #context(goal: Goal, now: Date) {
    return goalPlanContext(this.options.service, this.#areas, this.options.providers(), goal.definition, now);
  }
  #isPlanning(goalId: string): boolean { return this.options.planner?.hasActive(goalId) ?? false; }
  #now(): Date { return this.options.now?.() ?? new Date(); }
}

function assertNoErrors({ issues }: GoalPlanAnalysis): void {
  const errors = issues.filter(({ severity }) => severity === "error");
  if (errors.length) throw conflict(`Plano recusado. ${errors.slice(0, 5).map(({ message }) => message).join(" ")}`);
}

/** The analysis assumes full parallelism. Steps that read what another one writes run one at a time, which takes longer. */
function safeTimeIssues({ issues }: GoalPlanAnalysis, goal: Goal, { safeMinutes }: GoalSchedule, now: Date): GoalPlanIssue[] {
  const left = (Date.parse(goal.definition.limits.deadline) - now.getTime()) / 60_000;
  if (safeMinutes <= left || issues.some(({ code }) => code === "time_limit")) return [];
  return [{ code: "time_limit", severity: "error", stepIds: [],
    message: "Os tetos de tempo passam do prazo da meta, porque há etapas que leem e escrevem no mesmo local e não podem rodar ao mesmo tempo." }];
}

/** An edited step keeps the recommendation it had only while it asks for the same work from the same agent. */
function keptRecommendations(current: GoalPlanRecord | null, steps: readonly GoalStep[]): GoalStepRecommendation[] {
  const work = ({ instructions, areaIds, suggested, permissions }: GoalStep) => ({ instructions, areaIds, suggested, permissions });
  return (current?.review.recommendations ?? []).filter(({ stepId }) => {
    const before = current!.plan.steps.find(({ id }) => id === stepId);
    const after = steps.find(({ id }) => id === stepId);
    return before && after && isDeepStrictEqual(work(before), work(after));
  });
}
