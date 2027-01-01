import type { GoalApprovalDecision, GoalApprovalView } from "../../../../src/core/goal-approval-types.js";
import type { GoalCompatibility } from "../../../../src/core/goal-compatibility.js";
import type { GoalAttention, GoalDeliveryConfirmation, GoalDeliveryDiff, GoalDeliveryPreview, GoalDeliveryReport, GoalDeliveryRequest, GoalDeliveryResult } from "../../../../src/core/goal-delivery-types.js";
import type { GoalActionDecision, GoalActionPage } from "../../../../src/core/goal-isolation-types.js";
import type { GoalPlanHistory, GoalPlanProposal, GoalPlanRecord, GoalPlanView } from "../../../../src/core/goal-plan-types.js";
import type { GoalAnswerView, GoalCheckpoint, GoalCriterionSource, GoalRun, GoalRunEvent, GoalRunView } from "../../../../src/core/goal-run-types.js";
import type { Goal, GoalDefinition, GoalDetails, GoalHistory, GoalStatus, GoalValidation } from "../../../../src/core/goal-types.js";

/** Typed client of the goals (10.1 to 10.5). It mirrors the routes in `src/control-room/routes/goal*.ts`. */

export type GoalDefinitionInput = Omit<GoalDefinition, "outbound">;
export interface GoalListFilter { projectId?: string; statuses?: readonly GoalStatus[]; archived?: boolean; limit?: number }
export interface GoalAgent { provider: string; model: string | null }
/** Versions on screen. The host refuses the request when any of them is no longer the current one. */
export interface GoalVersions { expectedRevision: number; planVersion: number; definitionVersion: number }
export interface GoalGenerateInput {
  requestId: string; expectedRevision: number; confirmExternal: true;
  ceiling: { maxTokens: number; maxDurationMinutes: number };
  planner?: GoalAgent; agent?: GoalAgent; replaceManualPlan?: true;
}
/** One approved version the operator chose for one step. */
export interface GoalStepMemory { stepId: string; id: string; version: number }
export interface GoalStartInput extends GoalVersions {
  requestId: string; confirmExternal: true; /** Only in the night profile. */ confirmAttended?: true;
  /** Valid only for this start. Without it, no memory is sent. */ memories?: GoalStepMemory[];
}
export interface GoalResumeInput extends GoalStartInput { confirmResume: true; /** Digests of the changes seen on screen. */ acceptChanges?: string[] }
export interface GoalReviewInput { requestId: string; expectedRevision: number; attemptId: string | null; source: GoalCriterionSource; criterionId: string; accepted: boolean; reason?: string }
export interface GoalApprovalInput { requestId: string; fingerprint: string; decision: GoalApprovalDecision; reason?: string }
export interface GoalQuotaResume {
  goalId: string; state: "none" | "waiting" | "resumed" | "ended"; provider: string | null; expiresAt: string | null; nextCheckAt: string | null; reason: string | null; runId: string | null;
}
export interface GoalQuotaResumeInput extends GoalVersions { expiresAt: string; confirmExternal: true; confirmAttended: true; confirmQuotaResume: true }
export interface GoalStreamEvent extends Omit<GoalRunEvent, "goalId" | "type"> { id: string; kind: GoalRunEvent["type"] }
export interface GoalStreamOptions { afterId?: string | undefined; signal: AbortSignal; /** The host accepted the connection. */ onOpen?(): void; onEvent(event: GoalStreamEvent): void }
export interface GoalCheckpointPage { items: GoalCheckpoint[]; next: number | null }

export interface GoalClient {
  list(filter?: GoalListFilter): Promise<Goal[]>;
  get(id: string): Promise<GoalDetails>;
  history(id: string): Promise<GoalHistory>;
  /** Checks a definition without saving it. */
  validate(definition: GoalDefinitionInput): Promise<GoalValidation>;
  create(definition: GoalDefinitionInput): Promise<Goal>;
  update(id: string, expectedRevision: number, definition: GoalDefinitionInput): Promise<Goal>;
  /** For goals that are not running. */
  cancel(id: string, expectedRevision: number, reason?: string): Promise<Goal>;
  archive(id: string, expectedRevision: number): Promise<Goal>;
  move(id: string, to: "planning" | "draft", expectedRevision: number, reason?: string): Promise<Goal>;
  plan(id: string): Promise<GoalPlanView>;
  planHistory(id: string): Promise<GoalPlanHistory>;
  planVersion(id: string, version: number): Promise<GoalPlanRecord>;
  savePlan(id: string, input: { expectedRevision: number; previousVersion: number | null; reason?: string; plan: GoalPlanProposal }): Promise<GoalPlanView>;
  /** Sends one prompt to a provider. */
  generatePlan(id: string, input: GoalGenerateInput): Promise<GoalPlanView>;
  cancelPlanning(id: string): Promise<{ cancelled: boolean }>;
  decidePlan(id: string, input: GoalVersions & { decision: "approved" | "rejected"; reason?: string }): Promise<GoalPlanView>;
  compatibility(): Promise<GoalCompatibility[]>;
  run(id: string): Promise<GoalRunView>;
  /** `start`, `resume` and `retry` may send steps to a provider. */
  start(id: string, input: GoalStartInput): Promise<GoalRun>;
  resume(id: string, input: GoalResumeInput): Promise<GoalRun>;
  retry(id: string, input: GoalResumeInput & { retryAttemptId: string }): Promise<GoalRun>;
  pause(id: string): Promise<GoalRunView>;
  cancelRun(id: string, reason?: string): Promise<GoalRunView>;
  replan(id: string, expectedRevision: number, reason: string): Promise<Goal>;
  review(id: string, input: GoalReviewInput): Promise<GoalRunView>;
  answer(id: string, attemptId: string): Promise<GoalAnswerView>;
  approvals(id: string): Promise<GoalApprovalView[]>;
  decideApproval(id: string, approvalId: string, input: GoalApprovalInput): Promise<GoalApprovalView>;
  actions(id: string, query?: { after?: number; limit?: number; decision?: GoalActionDecision; attemptId?: string }): Promise<GoalActionPage>;
  checkpoints(id: string, query?: { after?: number; limit?: number }): Promise<GoalCheckpointPage>;
  quotaResume(id: string): Promise<GoalQuotaResume>;
  grantQuotaResume(id: string, input: GoalQuotaResumeInput): Promise<GoalQuotaResume>;
  revokeQuotaResume(id: string): Promise<GoalQuotaResume>;
  /** Goals of every project waiting for the operator. */
  attention(): Promise<GoalAttention[]>;
  delivery(id: string): Promise<GoalDeliveryReport>;
  deliveryDiff(id: string, query: { directoryId: string; path: string; scope: "pending" | "committed" }): Promise<GoalDeliveryDiff>;
  /** Writes nothing. */
  previewDelivery(id: string, input: GoalDeliveryRequest): Promise<GoalDeliveryPreview>;
  /** Commits or pushes exactly what the preview showed. */
  confirmDelivery(id: string, input: GoalDeliveryConfirmation): Promise<GoalDeliveryResult>;
  /** Resolves when the host closes the stream; rejects on a network or HTTP failure, or when aborted. */
  streamEvents(id: string, options: GoalStreamOptions): Promise<void>;
}

export function isGoalStreamEvent(item: unknown): item is GoalStreamEvent {
  const event = item as Partial<GoalStreamEvent> | null;
  return Boolean(event && typeof event.id === "string" && typeof event.kind === "string" && typeof event.sequence === "number");
}

export interface GoalTransport {
  request<T>(path: string, init?: RequestInit, capability?: string): Promise<T>;
  stream(path: string, options: GoalStreamOptions): Promise<void>;
}

export function createGoalClient({ request, stream }: GoalTransport): GoalClient {
  const goal = (id: string) => `/goals/${encodeURIComponent(id)}`;
  const execution = (id: string, path = "") => `${goal(id)}/execution${path}`;
  const read = <T>(path: string) => request<T>(path, { cache: "no-store" });
  const send = <T>(path: string, input: object = {}) => request<T>(path, { method: "POST", body: JSON.stringify(input) }, "goals");
  const query = (values: object) => {
    const text = new URLSearchParams(Object.entries(values).filter(([, value]) => value !== undefined).map(([name, value]) => [name, String(value)])).toString();
    return text && `?${text}`;
  };
  return {
    list({ statuses = [], ...filter } = {}) {
      const params = new URLSearchParams(query(filter));
      for (const status of statuses) params.append("status", status);
      return read(`/goals${params.size ? `?${params}` : ""}`);
    },
    get: (id) => read(goal(id)),
    history: (id) => read(`${goal(id)}/history`),
    validate: (definition) => send("/goals/validate", definition),
    create: (definition) => send("/goals", definition),
    update: (id, expectedRevision, definition) => send(goal(id), { ...definition, expectedRevision }),
    cancel: (id, expectedRevision, reason) => send(`${goal(id)}/cancel`, { expectedRevision, reason }),
    archive: (id, expectedRevision) => send(`${goal(id)}/archive`, { expectedRevision }),
    move: (id, to, expectedRevision, reason) => send(`${goal(id)}/${to}`, { expectedRevision, reason }),
    plan: (id) => read(`${goal(id)}/plans`),
    planHistory: (id) => read(`${goal(id)}/plans/history`),
    planVersion: (id, version) => read(`${goal(id)}/plans/${version}`),
    savePlan: (id, input) => send(`${goal(id)}/plans`, input),
    generatePlan: (id, input) => send(`${goal(id)}/plans/generate`, input),
    cancelPlanning: (id) => send(`${goal(id)}/plans/cancel`),
    decidePlan: (id, input) => send(`${goal(id)}/plans/decision`, input),
    compatibility: () => read("/goals/execution/compatibility"),
    run: (id) => read(execution(id)),
    start: (id, input) => send(execution(id, "/start"), input),
    resume: (id, input) => send(execution(id, "/resume"), input),
    retry: (id, input) => send(execution(id, "/retry"), input),
    pause: (id) => send(execution(id, "/pause")),
    cancelRun: (id, reason) => send(execution(id, "/cancel"), { reason }),
    replan: (id, expectedRevision, reason) => send(execution(id, "/replan"), { expectedRevision, reason }),
    review: (id, input) => send(execution(id, "/review"), input),
    answer: (id, attemptId) => read(execution(id, `/answers/${encodeURIComponent(attemptId)}`)),
    approvals: (id) => read(execution(id, "/approvals")),
    decideApproval: (id, approvalId, input) => send(execution(id, `/approvals/${encodeURIComponent(approvalId)}`), input),
    actions: (id, page = {}) => read(execution(id, `/actions${query(page)}`)),
    checkpoints: (id, page = {}) => read(execution(id, `/checkpoints${query(page)}`)),
    quotaResume: (id) => read(execution(id, "/quota-resume")),
    grantQuotaResume: (id, input) => send(execution(id, "/quota-resume"), input),
    revokeQuotaResume: (id) => send(execution(id, "/quota-resume/revoke")),
    attention: () => read("/goals/delivery/attention"),
    delivery: (id) => read(`${goal(id)}/delivery`),
    deliveryDiff: (id, file) => read(`${goal(id)}/delivery/diff${query(file)}`),
    previewDelivery: (id, input) => send(`${goal(id)}/delivery/preview`, input),
    confirmDelivery: (id, input) => send(`${goal(id)}/delivery/confirm`, input),
    streamEvents: (id, options) => stream(execution(id, "/events"), options)
  };
}
