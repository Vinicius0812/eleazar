import type { GoalApproval, GoalApprovalClose, GoalApprovalRequest } from "../core/goal-approval-types.js";
import type {
  GoalCheckpoint, GoalReview, GoalReviewRequest, GoalRun, GoalRunCheck, GoalRunEnd, GoalRunEvent, GoalRunStart, GoalRunStore, GoalStepAnswer, GoalStepAttempt, GoalStepBegin, GoalStepChecks
} from "../core/goal-run-types.js";

/**
 * The same store, which also announces each goal after its transaction was committed. The events are never carried by the
 * announcement: whoever follows reads them from the database, so nothing uncommitted is ever shown.
 */
export class GoalRunFeed implements GoalRunStore {
  readonly #listeners = new Map<string, Set<() => void>>();
  constructor(private readonly runs: GoalRunStore) {}

  /** Returns how to stop following. */
  follow(goalId: string, listener: () => void): () => void {
    const found: Set<() => void> = this.#listeners.get(goalId) ?? new Set<() => void>();
    found.add(listener);
    this.#listeners.set(goalId, found);
    return () => {
      found.delete(listener);
      if (!found.size && this.#listeners.get(goalId) === found) this.#listeners.delete(goalId);
    };
  }
  followers(goalId: string): number { return this.#listeners.get(goalId)?.size ?? 0; }

  getGoalRun(id: string): GoalRun | null { return this.runs.getGoalRun(id); }
  listGoalRuns(goalId: string): GoalRun[] { return this.runs.listGoalRuns(goalId); }
  listGoalStepAttempts(goalId: string, planVersion?: number): GoalStepAttempt[] { return this.runs.listGoalStepAttempts(goalId, planVersion); }
  listGoalRunEvents(goalId: string, after?: number, limit?: number): GoalRunEvent[] { return this.runs.listGoalRunEvents(goalId, after, limit); }
  listGoalReviews(goalId: string): GoalReview[] { return this.runs.listGoalReviews(goalId); }

  startGoalRun(request: GoalRunStart, check: GoalRunCheck): { run: GoalRun; created: boolean } {
    const result = this.runs.startGoalRun(request, check);
    this.#announce(request.goalId);
    return result;
  }
  beginGoalStep(request: GoalStepBegin, check: GoalRunCheck): GoalStepAttempt { return this.#announced(this.runs.beginGoalStep(request, check)); }
  answerGoalStep(attemptId: string, answer: GoalStepAnswer, now: Date): GoalStepAttempt { return this.#announced(this.runs.answerGoalStep(attemptId, answer, now)); }
  /** Not announced: it has no event. */
  markGoalDispatch(attemptId: string, phase: "dispatching" | "confirmed", now: Date): void { this.runs.markGoalDispatch(attemptId, phase, now); }
  listGoalCheckpoints(goalId: string, after?: number, limit?: number): GoalCheckpoint[] { return this.runs.listGoalCheckpoints(goalId, after, limit); }
  latestGoalCheckpoint(goalId: string): GoalCheckpoint | null { return this.runs.latestGoalCheckpoint(goalId); }
  verifyGoalStep(attemptId: string, checks: GoalStepChecks, now: Date): GoalStepAttempt { return this.#announced(this.runs.verifyGoalStep(attemptId, checks, now)); }
  recordGoalReview(request: GoalReviewRequest): GoalReview { return this.#announced(this.runs.recordGoalReview(request)); }
  listGoalApprovals(goalId: string): GoalApproval[] { return this.runs.listGoalApprovals(goalId); }
  requestGoalApproval(request: GoalApprovalRequest): GoalApproval { return this.#announced(this.runs.requestGoalApproval(request)); }
  closeGoalApproval(id: string, close: GoalApprovalClose, now: Date): { approval: GoalApproval; closed: boolean } {
    const result = this.runs.closeGoalApproval(id, close, now);
    if (result.closed) this.#announce(result.approval.goalId);
    return result;
  }
  endGoalRun(runId: string, end: GoalRunEnd, now: Date): GoalRun { return this.#announced(this.runs.endGoalRun(runId, end, now)); }
  recoverGoalRuns(now: Date): number {
    const count = this.runs.recoverGoalRuns(now);
    if (count) for (const goalId of [...this.#listeners.keys()]) this.#announce(goalId);
    return count;
  }

  #announced<T extends { goalId: string }>(value: T): T {
    this.#announce(value.goalId);
    return value;
  }
  /** Whoever watches must never break the execution. */
  #announce(goalId: string): void {
    for (const listener of [...this.#listeners.get(goalId) ?? []]) {
      try { listener(); } catch { /* the next announcement reads everything that is missing */ }
    }
  }
}
