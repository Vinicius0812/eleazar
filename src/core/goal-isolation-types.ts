import type { AgentProposedChange } from "./contracts.js";

/** Contracts of the isolated writes of a goal, and the ports of the next lots. No Node imports here. */

/** The checkout of one goal in one registered folder. Written once: a lost one is never replaced in silence. */
export interface GoalWorktree {
  goalId: string;
  directoryId: string;
  /** Canonical path, outside the checkout of the operator. */
  path: string;
  branch: string;
  baseCommit: string;
  /** Canonical Git directory shared with the original repository. */
  repository: string;
  /** Physical identity of the folder and of its parents. */
  identity: string;
  /** The original folder had uncommitted changes, which the goal does not see. */
  sourceDirty: boolean;
  createdAt: string;
}
export interface GoalWorktreeStore {
  getGoalWorktree(goalId: string, directoryId: string): GoalWorktree | null;
  listGoalWorktrees(goalId: string): GoalWorktree[];
  recordGoalWorktree(worktree: GoalWorktree): void;
  /** Append-only. What was seen around a send is refused once the attempt is no longer being sent. */
  recordGoalWorktreeState(state: GoalWorktreeState): void;
  /** Newest one. `trusted`: leaves out the changes that nobody accepted. */
  latestGoalWorktreeState(goalId: string, directoryId: string, trusted: boolean): GoalWorktreeState | null;
}
/**
 * Digest of every changed file and of the commit at one moment, without names. "changed": found different from the last
 * trusted one before going on. Only "accepted", an answer of the operator to that exact digest, makes it the new reference.
 */
export interface GoalWorktreeState {
  goalId: string;
  directoryId: string;
  runId: string;
  attemptId: string | null;
  kind: "before_send" | "after_send" | "changed" | "accepted";
  digest: string;
  at: string;
}
/** A change made outside of the goal that waits for the operator. */
export interface GoalWorktreeChange { directoryId: string; digest: string; foundAt: string }
export interface GoalWorktreeView extends Pick<GoalWorktree, "directoryId" | "path" | "branch" | "baseCommit" | "sourceDirty" | "createdAt"> {
  /** Why the isolation cannot be trusted anymore. Null while it is intact. */
  issue: string | null;
}

export type GoalWriteAction = "create" | "edit";
export interface GoalActionContext { goalId: string; runId: string; attemptId: string; stepId: string }

/** Port of lot C: one decision of the operator about one action. */
export interface GoalActionRequest extends GoalActionContext {
  toolCallId: string;
  action: GoalWriteAction;
  /** Relative to the folder of the step. */
  path: string;
  /** Absent when the provider does not show the content. */
  change?: AgentProposedChange;
}
export interface GoalActionApprovals {
  /** Only `true` releases this single action, and the host checks the file, the scope and the isolation again after it. */
  decide(request: GoalActionRequest, signal: AbortSignal): Promise<boolean>;
}

/**
 * "authorized" and "refused" are answers given during the turn. "applied" and "unexpected" are what the host found in the
 * worktree after it: an authorization alone does not prove that the file was written.
 */
export const goalActionDecisions = ["authorized", "refused", "applied", "unexpected"] as const;
export type GoalActionDecision = (typeof goalActionDecisions)[number];
export const goalActionCodes = [
  /** Released or refused by the policies in force. */
  "policy",
  /** Released once by the operator. */
  "operator",
  /** Asked for a decision and did not get the permission. */
  "not_approved",
  "read_only", "out_of_scope", "protected", "link",
  /** The file, the goal or the policy changed while it waited. */
  "changed",
  /** The content is not the authorized one, or could not be compared with it. */
  "content",
  /** Not a Read, Edit or Write that the host can check. */
  "tool",
  "observed",
  /** The commit of the worktree is another one. */
  "commit",
  "isolation_lost",
  /** The limit of records of the attempt was reached. */
  "limit"
] as const;
export type GoalActionCode = (typeof goalActionCodes)[number];

/** Port of lot D. An authorization that cannot be recorded is refused. It never has content, absolute paths or texts of the agent. */
export interface GoalActionRecord extends GoalActionContext {
  /** Null for what was observed after the turn, or when the id of the agent is not a plain one. */
  toolCallId: string | null;
  action: GoalWriteAction | "read" | "delete" | "unknown";
  /**
   * Relative to the folder of the step in the answers, and to the worktree in what was observed. Null when it is outside,
   * unknown, reserved or looks like a secret.
   */
  path: string | null;
  decision: GoalActionDecision;
  code: GoalActionCode;
  /** Written by the host. */
  reason: string;
  at: string;
}
export type GoalActionAudit = (record: GoalActionRecord) => void;

/** Position in the history of the goal, from 1. */
export interface GoalActionEntry extends GoalActionRecord { sequence: number }
export interface GoalActionQuery { after: number; limit: number; decision: GoalActionDecision | null; attemptId: string | null }
/** `next` is the `after` of the following page. Null when there is nothing else. */
export interface GoalActionPage { items: GoalActionEntry[]; next: number | null }
export interface GoalActionStore {
  /** Append-only. Refuses an authorization for a turn that is no longer being sent. */
  recordGoalAction(record: GoalActionRecord): void;
  /** Oldest first. */
  listGoalActions(goalId: string, query: GoalActionQuery): GoalActionPage;
}
