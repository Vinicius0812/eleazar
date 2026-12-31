import { goalCompatibility, type GoalCompatibility } from "../core/goal-compatibility.js";
import { statusError } from "../core/errors.js";
import type { GoalActionApprovals, GoalActionAudit, GoalActionPage, GoalActionQuery, GoalActionStore, GoalWorktreeStore } from "../core/goal-isolation-types.js";
import type { GoalPlanStore } from "../core/goal-plan-types.js";
import type { GoalRunStore } from "../core/goal-run-types.js";
import type { GoalStore } from "../core/goal-types.js";
import type { EventSource } from "./event-stream.js";
import { goalRunEvents, type GoalStreamEvent } from "./event-sources.js";
import { LocalGoalApprovals } from "./goal-approvals.js";
import { LocalGoalControls } from "./goal-controls.js";
import { LocalGoalStepDispatcher, type LocalGoalStepDispatcherOptions } from "./goal-dispatcher.js";
import { GoalExecutor, type GoalExecutorOptions } from "./goal-executor.js";
import { GoalStepMemories } from "./goal-memories.js";
import type { LocalGoalPlanService } from "./goal-plans.js";
import { GoalRunFeed } from "./goal-run-feed.js";
import { LocalGoalVerifier } from "./goal-verifier.js";
import { GoalWorktrees, type GoalWorktreesOptions } from "./goal-worktrees.js";
import type { LocalGoalService } from "./goals.js";

export interface GoalExecutionOptions extends Pick<LocalGoalStepDispatcherOptions, "service" | "registry" | "routing" | "quota" | "consumption"> {
  /** The store, as in the host, also gives the history back. Absent: nothing is audited. */
  audit?: GoalActionAudit | GoalActionStore;
  /** "operator": the decisions come from the local API, as in the host. Absent: whatever asks is refused. */
  approvals?: GoalActionApprovals | "operator";
  /** How long the operator has for each decision. */
  approvalTimeoutMs?: number;
  /** How often the deadlines are compared with the clock. */
  tickMs?: number;
  goals: LocalGoalService;
  plans: LocalGoalPlanService;
  store: GoalStore & GoalPlanStore;
  runs: GoalRunStore;
  /** Without it, steps that write are refused. */
  isolation?: Pick<GoalWorktreesOptions, "git" | "provisioner"> & { store: GoalWorktreeStore };
  onError?: GoalExecutorOptions["onError"];
  now?: () => Date;
}

export interface GoalExecution {
  executor: GoalExecutor;
  controls: LocalGoalControls;
  /** Undefined when the decisions do not come from the local API. */
  approvals: LocalGoalApprovals | undefined;
  /** Audited actions of a goal, oldest first. Undefined when they are not kept. */
  actions: ((goalId: string, query: GoalActionQuery) => GoalActionPage) | undefined;
  /** Refuses an unknown goal before the stream starts. */
  events(goalId: string): EventSource<GoalStreamEvent>;
  /** What each registered provider may do in a goal. It queries no provider. */
  compatibility(): GoalCompatibility[];
}

/** The supervised execution, assembled the same way for the host, the tests and the smoke. Creating it starts and recovers nothing. */
export function createGoalExecution({ goals, plans, store, runs, isolation, onError, now, approvals: port, approvalTimeoutMs, tickMs, audit, ...agents }: GoalExecutionOptions): GoalExecution {
  const history = typeof audit === "object" ? audit : undefined;
  const recorder = typeof audit === "object" ? (record: Parameters<GoalActionAudit>[0]) => { audit.recordGoalAction(record); } : audit;
  const { service, registry } = agents;
  const clock: { now?: () => Date } = now ? { now } : {};
  const tick: { tickMs?: number } = tickMs === undefined ? {} : { tickMs };
  const feed = new GoalRunFeed(runs);
  const memories = new GoalStepMemories({ service, plans: store });
  const worktrees = isolation && new GoalWorktrees({ service, ...isolation, ...clock });
  const operator = port !== "operator" ? undefined : new LocalGoalApprovals({ goals: store, runs: feed,
    pause: (goalId, reason) => { executor.pause(goalId, reason); }, ...(approvalTimeoutMs === undefined ? {} : { timeoutMs: approvalTimeoutMs }), ...tick, ...clock });
  const dispatcher = new LocalGoalStepDispatcher({ ...agents, audit: recorder, approvals: port === "operator" ? operator : port, plans: store, runs: feed, memories: (scope) => memories.of(scope), worktrees });
  const verifier = new LocalGoalVerifier({ service, runs: feed, worktrees, ...clock });
  const executor: GoalExecutor = new GoalExecutor({
    goals: store, runs: feed, check: (goal, record, steps) => { plans.assertRunnable(goal, record, steps); }, dispatcher, verifier, ...tick, ...clock, ...(onError ? { onError } : {})
  });
  const controls = new LocalGoalControls({ goals, plans, store, runs: feed, executor, verifier, answers: dispatcher, memories, worktrees, ...clock });
  const actions = history && ((goalId: string, query: GoalActionQuery) => {
    if (!store.getGoal(goalId)) throw statusError("Meta não encontrada.", 404);
    return history.listGoalActions(goalId, query);
  });
  return { executor, controls, approvals: operator, actions, events: (goalId) => goalRunEvents(feed, goals, goalId),
    compatibility: () => registry.ids().flatMap((id) => { const found = registry.get(id); return found ? [goalCompatibility(found.descriptor)] : []; }) };
}
