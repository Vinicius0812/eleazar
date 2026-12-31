import type { GoalPlanStore } from "../core/goal-plan-types.js";
import type { GoalRunStore } from "../core/goal-run-types.js";
import type { GoalStore } from "../core/goal-types.js";
import type { EventSource } from "./event-stream.js";
import { goalRunEvents, type GoalStreamEvent } from "./event-sources.js";
import { LocalGoalControls } from "./goal-controls.js";
import { LocalGoalStepDispatcher, type LocalGoalStepDispatcherOptions } from "./goal-dispatcher.js";
import { GoalExecutor, type GoalExecutorOptions } from "./goal-executor.js";
import { GoalStepMemories } from "./goal-memories.js";
import type { LocalGoalPlanService } from "./goal-plans.js";
import { GoalRunFeed } from "./goal-run-feed.js";
import { LocalGoalVerifier } from "./goal-verifier.js";
import type { LocalGoalService } from "./goals.js";

export interface GoalExecutionOptions extends Pick<LocalGoalStepDispatcherOptions, "service" | "registry" | "routing" | "quota" | "consumption"> {
  goals: LocalGoalService;
  plans: LocalGoalPlanService;
  store: GoalStore & GoalPlanStore;
  runs: GoalRunStore;
  onError?: GoalExecutorOptions["onError"];
  now?: () => Date;
}

export interface GoalExecution {
  executor: GoalExecutor;
  controls: LocalGoalControls;
  /** Refuses an unknown goal before the stream starts. */
  events(goalId: string): EventSource<GoalStreamEvent>;
}

/** The supervised execution, assembled the same way for the host, the tests and the smoke. Creating it starts and recovers nothing. */
export function createGoalExecution({ goals, plans, store, runs, onError, now, ...agents }: GoalExecutionOptions): GoalExecution {
  const { service } = agents;
  const clock: { now?: () => Date } = now ? { now } : {};
  const feed = new GoalRunFeed(runs);
  const memories = new GoalStepMemories({ service, plans: store });
  const dispatcher = new LocalGoalStepDispatcher({ ...agents, plans: store, runs: feed, memories: (scope) => memories.of(scope) });
  const verifier = new LocalGoalVerifier({ service, runs: feed, ...clock });
  const executor = new GoalExecutor({
    goals: store, runs: feed, check: (goal, record, steps) => { plans.assertRunnable(goal, record, steps); }, dispatcher, verifier, ...clock, ...(onError ? { onError } : {})
  });
  const controls = new LocalGoalControls({ goals, plans, store, runs: feed, executor, verifier, answers: dispatcher, memories, ...clock });
  return { executor, controls, events: (goalId) => goalRunEvents(feed, goals, goalId) };
}
