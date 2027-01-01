import type { GoalAttemptState } from "./goal-run-types.js";
import type { GoalCriterion, GoalCriterionCheck, GoalCriterionState, GoalStatus, GoalUsage } from "./goal-types.js";

/** Contracts of the delivery of a goal. Finishing a goal never delivers it. No Node imports here. */

export interface GoalDeliveryCriterion {
  criterionId: string;
  description: string;
  kind: GoalCriterion["kind"];
  /** Compared by the core with what was observed now. */
  state: GoalCriterionState;
  current: GoalCriterionCheck | null;
  /** What was observed when the goal was completed. */
  recorded: GoalCriterionCheck | null;
  hostIssue: string | null;
}
export interface GoalDeliveryFile {
  path: string;
  kind: "added" | "modified" | "deleted";
  /** Null for binary and new files, which Git does not count. */
  additions: number | null;
  deletions: number | null;
  /** Why it is neither shown nor delivered from here. */
  blocked: string | null;
}
export interface GoalDeliveryCommit { hash: string; subject: string }
export interface GoalDeliveryWorktree {
  directoryId: string;
  name: string;
  path: string;
  branch: string;
  baseCommit: string;
  head: string | null;
  /** Without credentials. */
  remote: string | null;
  /** Not committed yet. */
  pending: GoalDeliveryFile[];
  /** Between the base and the current commit. */
  committed: GoalDeliveryFile[];
  commits: GoalDeliveryCommit[];
  /** It differs from the last state recorded by the goal. Null when there is no record. A commit made here also counts. */
  changedSinceGoal: boolean | null;
  message: { title: string; body: string };
  /** Text for the operator to publish. The host never opens or merges a pull request of a goal. */
  pullRequest: { title: string; body: string; url: string | null };
  /** Why it could not be read. */
  issue: string | null;
}
export interface GoalDeliveryEvidence {
  attemptId: string;
  planVersion: number;
  stepId: string;
  title: string;
  attempt: number;
  state: GoalAttemptState;
  checks: number;
  durationMs: number | null;
  tokens: number | null;
}
export interface GoalDeliveryReport {
  goalId: string;
  title: string;
  status: GoalStatus;
  revision: number;
  generatedAt: string;
  /** Commit and push may be prepared here. It never means that anything was, or will be, delivered. */
  ready: boolean;
  blockers: string[];
  progress: { completed: number; total: number };
  criteria: GoalDeliveryCriterion[];
  pending: string[];
  evidence: GoalDeliveryEvidence[];
  /** `agentMs` is a floor while `complete` is false. `runsMs` includes verifications and waits. */
  duration: { agentMs: number; runsMs: number; complete: boolean };
  usage: GoalUsage;
  worktrees: GoalDeliveryWorktree[];
}
export interface GoalDeliveryDiff { directoryId: string; path: string; scope: "pending" | "committed"; diff: string; truncated: boolean }

export type GoalDeliveryRequest = { directoryId: string; expectedRevision: number } & (
  | { kind: "commit"; files: string[]; title: string; body: string }
  | { kind: "push" }
);
/** Exactly what one approval covers. It is used once, and expires. */
export interface GoalDeliveryPreview {
  id: string;
  kind: "commit" | "push";
  goalId: string;
  goalRevision: number;
  directoryId: string;
  branch: string;
  /** Commit the operation starts from, or the one that is sent. */
  head: string;
  /** Content of the commit. Null in a push. */
  tree: string | null;
  remote: string | null;
  newBranch: boolean;
  files: string[];
  title: string;
  body: string;
  commits: GoalDeliveryCommit[];
  /** Changes that stay out of this operation. */
  leftOut: number;
  fingerprint: string;
  expiresAt: string;
}
export interface GoalDeliveryConfirmation { previewId: string; kind: "commit" | "push"; fingerprint: string; confirm: true }
export interface GoalDeliveryResult { kind: "commit" | "push"; commit: string; branch: string; message: string }

export type GoalAttentionReason = "plan" | "approval" | "decision" | "stopped" | "delivery";
/** One goal waiting for the operator, for the general inbox. */
export interface GoalAttention {
  goalId: string;
  projectId: string;
  title: string;
  reason: GoalAttentionReason;
  fact: string;
  at: string;
  /** Changes when there is something new to announce. */
  key: string;
}
