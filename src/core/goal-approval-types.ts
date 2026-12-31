import type { GoalActionRequest } from "./goal-isolation-types.js";

/** Decisions of the operator about one action of an agent in a goal. No Node imports here. */

export const goalApprovalDecisions = ["allow_once", "deny", "pause"] as const;
export type GoalApprovalDecision = (typeof goalApprovalDecisions)[number];
/** "cancelled": the turn ended, the goal changed or the host restarted. "unavailable": the profile has nobody to ask. */
export type GoalApprovalOutcome = GoalApprovalDecision | "expired" | "cancelled" | "unavailable";

/** Written before anyone sees it, never changed or deleted. The outcome is another record, written once. */
export interface GoalApproval extends Omit<GoalActionRequest, "change"> {
  id: string;
  planVersion: number;
  definitionVersion: number;
  goalRevision: number;
  /** Of the proposed content and the state of the file. Null when the provider did not show it. */
  contentDigest: string | null;
  /** Of everything above and the times below. The decision must repeat it. */
  fingerprint: string;
  requestedAt: string;
  expiresAt: string;
  /** Null while pending. */
  outcome: GoalApprovalOutcome | null;
  /** Id of the request of the operator. Null when the host closed it. */
  decisionRequestId: string | null;
  reason: string | null;
  decidedAt: string | null;
}
export type GoalApprovalRequest = Omit<GoalApproval, "outcome" | "decisionRequestId" | "reason" | "decidedAt">;
/** With a `requestId` it is a decision of the operator, only valid while the action is still current. */
export interface GoalApprovalClose { outcome: GoalApprovalOutcome; requestId: string | null; reason: string | null }

/** Untrusted text of an agent, kept only in memory while the action waits. */
export interface GoalApprovalChange {
  state: "available" | "unavailable";
  before: string | null;
  after: string | null;
  replaceAll: boolean;
  /** Part of the text is not shown. The digest covers all of it. */
  truncated: boolean;
}
export interface GoalApprovalView extends GoalApproval { change: GoalApprovalChange }
