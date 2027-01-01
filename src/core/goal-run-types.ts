import type { ProviderName } from "./contracts.js";
import type { GoalApproval, GoalApprovalClose, GoalApprovalRequest } from "./goal-approval-types.js";
import type { GoalWorktreeChange, GoalWorktreeView } from "./goal-isolation-types.js";
import type { GoalNightView } from "./goal-night.js";
import type { GoalPlanRecord, GoalStep } from "./goal-plan-types.js";
import type { Goal, GoalCriterion, GoalCriterionCheck, GoalStatus, GoalUsage } from "./goal-types.js";

/** Contracts of the supervised execution of a goal. One step at a time; writes only in its worktree. No Node imports here. */

export const goalRunStatuses = ["running", "completed", "paused", "expired", "stopped"] as const;
/** "stopped": the goal left the execution by another way, such as a cancellation. */
export type GoalRunStatus = (typeof goalRunStatuses)[number];

/** One explicit start by the operator. Its id is the id of the request, so repeating the request never starts again. */
export interface GoalRun {
  id: string;
  goalId: string;
  planVersion: number;
  definitionVersion: number;
  status: GoalRunStatus;
  reason: string | null;
  startedAt: string;
  endedAt: string | null;
}

/**
 * "sending" is written before the prompt leaves, so after a crash it means that the agent may have it. "verifying" already
 * has the answer: it is checked again after an interruption, never sent again. "not_sent" was proven and costs nothing.
 */
export const goalAttemptStates = ["sending", "verifying", "completed", "failed", "interrupted", "not_sent"] as const;
export type GoalAttemptState = (typeof goalAttemptStates)[number];

/** Apart, because a criterion of the step may have the same id as one of the goal. */
export interface GoalStepChecks { goal: GoalCriterionCheck[]; step: GoalCriterionCheck[] }

export interface GoalStepAttempt {
  /** Also the id of the reservation in the goal. */
  id: string;
  /** Run that sent it. A later one may finish the verification. */
  runId: string;
  goalId: string;
  planVersion: number;
  definitionVersion: number;
  stepId: string;
  /** From 1, by step and plan version. */
  attempt: number;
  state: GoalAttemptState;
  provider: ProviderName;
  model: string | null;
  /** Ceiling reserved before sending. It stays committed when nothing was reported. */
  estimatedTokens: number;
  tokens: number | null;
  durationMs: number | null;
  /** Record of the turn, when the dispatcher keeps one. The text of the agent is not evidence and is not stored here. */
  executionId: string | null;
  failure: string | null;
  /** Last observations of the host. */
  checks: GoalStepChecks | null;
  startedAt: string;
  answeredAt: string | null;
  finishedAt: string | null;
}

export const goalRunEventTypes = ["run_started", "step_sending", "step_answered", "step_completed", "step_failed", "step_interrupted", "step_not_sent",
  "verification_pending", "review_recorded", "approval_requested", "approval_closed", "run_ended"] as const;
export interface GoalRunEvent {
  goalId: string;
  /** Grows by one in each goal, across its runs. Used as the cursor to resume the reading. */
  sequence: number;
  runId: string;
  attemptId: string | null;
  stepId: string | null;
  type: (typeof goalRunEventTypes)[number];
  reason: string | null;
  at: string;
}

/** Whether the criterion is one of the goal or of the step itself: their ids may be equal. */
export type GoalCriterionSource = "goal" | "step";

/** A decision of the operator, never changed or deleted. The latest one about the same criterion counts. */
export interface GoalReview {
  /** Id of the request. */
  id: string;
  goalId: string;
  /** Latest run when it was decided. */
  runId: string;
  planVersion: number;
  definitionVersion: number;
  /** Null: the final verification of the goal. */
  attemptId: string | null;
  source: GoalCriterionSource;
  criterionId: string;
  accepted: boolean;
  /** Why the host could not observe it. Null when the criterion always belonged to the operator. */
  hostIssue: string | null;
  /** Required to refuse, or to answer in place of the host. */
  reason: string | null;
  at: string;
}
export interface GoalReviewRequest extends Omit<GoalReview, "runId" | "at"> { expectedRevision: number; now: Date }

/** What another start would do now. */
export type GoalNextAction =
  /** Already answered: only checks again, without sending. */
  | { action: "verify"; stepId: string; attemptId: string }
  /** Every step is completed: only the final verification is missing. */
  | { action: "finish" }
  | { action: "send"; stepId: string }
  /** The previous turn ended with a known result. Sending again needs the confirmation of this exact attempt. */
  | { action: "retry"; stepId: string; attemptId: string }
  /** Never sent again: the result is uncertain or the ceilings are over. */
  | { action: "replan"; stepId: string; attemptId: string; reason: string };

/** How far a send got, in order. "reserved": the host promised to write "dispatching" before handing over the prompt. */
export type GoalSendPhase = "reserved" | "dispatching" | "confirmed";
/**
 * "not_started": proven. "dispatching": being handed over right now. "confirmed": the agent worked on it, even if the
 * result was lost. "uncertain": nobody can tell. Only the first one may be sent again without another plan or confirmation.
 */
export type GoalSendState = "not_started" | "dispatching" | "confirmed" | "uncertain";

/** The goal around one critical operation, written in the same transaction. Facts of the host only: no text of an agent and no path. */
export interface GoalCheckpoint {
  goalId: string;
  /** From 1, by goal. */
  sequence: number;
  runId: string;
  attemptId: string | null;
  stepId: string | null;
  moment: GoalRunEvent["type"] | "step_dispatching" | "step_confirmed";
  /** "before": the operation was only announced, and a crash right after it leaves it undone or unknown. */
  phase: "before" | "after";
  /** Of the attempt. Null when the operation is not about one. */
  send: GoalSendState | null;
  /** What happened. Null when the moment says it all. */
  reason: string | null;
  at: string;
  status: GoalStatus;
  revision: number;
  /** Approved versions in force in the run. */
  planVersion: number;
  definitionVersion: number;
  /** Of the step and plan version, from 1. */
  attempt: number | null;
  progress: { completed: number; total: number };
  usage: GoalUsage;
  /** What is left of the goal. A send without a known consumption counts as its whole ceiling. */
  limits: { deadline: string; tokens: number; attempts: number; stepsWithoutProgress: number };
  approvals: { pending: number; decided: number };
  /** `digest`: last recorded state of the checkout. Null before the first send. */
  worktrees: Array<{ directoryId: string; branch: string; digest: string | null }>;
  /** What a restart at this point would offer. Null when the goal ended. */
  next: GoalNextAction | null;
  nextReason: string;
}

export interface GoalPendingDecision {
  attemptId: string | null;
  stepId: string | null;
  source: GoalCriterionSource;
  criterionId: string;
  description: string;
  kind: GoalCriterion["kind"];
  hostIssue: string | null;
}

/** Text of an agent for the operator to read. Untrusted: it is not evidence and must be shown as plain text. */
export interface GoalAnswerView {
  attemptId: string;
  /** "withheld": it seems to have a secret. "unavailable": never answered, or lost in a restart. */
  state: "available" | "withheld" | "unavailable";
  text: string | null;
  truncated: boolean;
}

export interface GoalRunView {
  goal: Goal;
  /** Latest one. */
  run: GoalRun | null;
  /** A turn or a verification is still in progress, also while a pause or a cancellation is finishing. */
  active: boolean;
  /** Null while running, finished or without an approved plan. */
  next: GoalNextAction | null;
  /** Of the current plan, oldest first. */
  attempts: GoalStepAttempt[];
  decisions: GoalPendingDecision[];
  reviews: GoalReview[];
  /** Where the work of the goal is. Empty while it never wrote. */
  worktrees: GoalWorktreeView[];
  /** Latest one. Null for goals that only ran before the checkpoints. */
  checkpoint: GoalCheckpoint | null;
  /** Changes made outside of the goal. While there is any, resuming needs their digests. */
  changes: GoalWorktreeChange[];
  /** Actions of the agent waiting for the operator. Their content is only in the list of approvals. */
  approvals: GoalApproval[];
  /** Window and final summary of the latest run. Null in other profiles, or after the definition changed. */
  night: GoalNightView | null;
}

export interface GoalRunStart {
  id: string;
  goalId: string;
  expectedRevision: number;
  planVersion: number;
  definitionVersion: number;
  now: Date;
}
export interface GoalStepBegin {
  runId: string;
  stepId: string;
  provider: ProviderName;
  model: string | null;
  expectedRevision: number;
  now: Date;
  /** Whoever sends calls `markGoalDispatch` first. Absent: after a crash the send is always uncertain. */
  tracked?: true;
}
export type GoalStepAnswer =
  | { sent: false; failure: string }
  | { sent: true; outcome: "answered" | "failed" | "interrupted"; /** Null when it was not reported. */ tokens: number | null; durationMs: number | null;
    /** The one that really answered. Null keeps the chosen one. */ model: string | null; executionId: string | null; failure: string | null };
export type GoalRunEnd = { to: "completed"; checks: readonly GoalCriterionCheck[] } | { to: "paused"; reason: string };

/**
 * Throws to refuse. It runs inside the transaction, with the current registrations and policies. The unfinished `steps`
 * have only what is left of their ceilings.
 */
export type GoalRunCheck = (goal: Goal, record: GoalPlanRecord, steps: readonly GoalStep[]) => void;

/** Every write is one transaction with its events, the state of the goal and its reservation. */
export interface GoalRunStore {
  getGoalRun(id: string): GoalRun | null;
  /** Oldest first. */
  listGoalRuns(goalId: string): GoalRun[];
  listGoalStepAttempts(goalId: string, planVersion?: number): GoalStepAttempt[];
  /** In order, after the given sequence. */
  listGoalRunEvents(goalId: string, after?: number, limit?: number): GoalRunEvent[];
  /** `created` false: the same request was already recorded, and nothing was written. */
  startGoalRun(request: GoalRunStart, check: GoalRunCheck): { run: GoalRun; created: boolean };
  /** Checks version, dependencies and limits again, then reserves and records the attempt. Only after it may anything be sent. */
  beginGoalStep(request: GoalStepBegin, check: GoalRunCheck): GoalStepAttempt;
  /** "dispatching" right before the prompt: when it throws, nothing may be sent. "confirmed" at the first sign of work. Repeating writes nothing. */
  markGoalDispatch(attemptId: string, phase: "dispatching" | "confirmed", now: Date): void;
  /** Oldest first, after the given sequence. */
  listGoalCheckpoints(goalId: string, after?: number, limit?: number): GoalCheckpoint[];
  latestGoalCheckpoint(goalId: string): GoalCheckpoint | null;
  answerGoalStep(attemptId: string, answer: GoalStepAnswer, now: Date): GoalStepAttempt;
  /** The rules of the core decide the state from the observations. It stays "verifying" while something was not observed. */
  verifyGoalStep(attemptId: string, checks: GoalStepChecks, now: Date): GoalStepAttempt;
  /** Oldest first. */
  listGoalReviews(goalId: string): GoalReview[];
  /** Only while paused, for an answer waiting for verification or for the final one. Repeating the same request writes nothing. */
  recordGoalReview(request: GoalReviewRequest): GoalReview;
  /** Oldest first. */
  listGoalApprovals(goalId: string): GoalApproval[];
  /** Only for the attempt being sent, in the revision in force. One request for each tool call. */
  requestGoalApproval(request: GoalApprovalRequest): GoalApproval;
  /**
   * Writes the only outcome of a request. A decision of the operator about an action that is no longer current becomes
   * "expired" or "cancelled". `closed` false: it already had an outcome, and nothing was written.
   */
  closeGoalApproval(id: string, close: GoalApprovalClose, now: Date): { approval: GoalApproval; closed: boolean };
  /** Whatever was being sent becomes interrupted, unless it is proven that it never left the host. A goal that already left the execution keeps its state. */
  endGoalRun(runId: string, end: GoalRunEnd, now: Date): GoalRun;
  /** Once at startup, with the host lock held. Pauses what a restart cut and sends nothing. Returns how many runs. */
  recoverGoalRuns(now: Date): number;
}

export interface GoalStepScope { run: GoalRun; goal: Goal; step: GoalStep; signal: AbortSignal }
export interface GoalStepTurn extends GoalStepScope {
  /** Already persisted. Its id is the one to use in the consumption record. */
  attempt: GoalStepAttempt;
  /** What is left of the step and of the deadline. */
  timeoutMs: number;
  /** Throws when the goal left the execution or lost its approval. Call it right before sending and before each read. */
  assertCurrent(): void;
  /** Also refuses what only prevents a new send, such as a lost connection. Call it before sending and after any wait. */
  assertSendable?: () => void;
  /** Persists how far the send got. Always given by the executor. */
  markDispatch?: (phase: "dispatching" | "confirmed") => void;
}
export type GoalDispatchResult =
  | Extract<GoalStepAnswer, { sent: false }>
  | Omit<Extract<GoalStepAnswer, { sent: true }>, "outcome"> & { /** The turn ended normally. It never means that the step is done. */ ok: boolean };

/** Lot B. Failures are written by the host: the message of a provider may have paths and account details. */
export interface GoalStepDispatcher {
  /** It always calls `markDispatch` before handing over the prompt. Absent: a cut send is never taken as not sent. */
  readonly marksDispatch?: true;
  /** Chooses and checks the agent. Sends nothing to a model. */
  prepare(scope: GoalStepScope): Promise<{ provider: ProviderName; model: string | null }>;
  /** Called at most once for each attempt. Must end when `signal` aborts, still reporting what was used. */
  send(turn: GoalStepTurn): Promise<GoalDispatchResult>;
}

/** Lot C. Only observations made by the host or by the operator, never the text of the agent. What could not be observed is left out. */
export interface GoalVerifier {
  verifyStep(scope: GoalStepScope & { attempt: GoalStepAttempt }): Promise<GoalStepChecks>;
  /** Every criterion of the goal, observed during this run. */
  verifyGoal(scope: Omit<GoalStepScope, "step">): Promise<GoalCriterionCheck[]>;
}
