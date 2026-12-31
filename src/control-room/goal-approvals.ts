import { createHash, randomUUID } from "node:crypto";

import { z } from "zod";

import type { AgentProposedChange } from "../core/contracts.js";
import { hasSecret } from "../core/coordination-review.js";
import { conflict, statusError } from "../core/errors.js";
import {
  goalApprovalDecisions, type GoalApproval, type GoalApprovalChange, type GoalApprovalOutcome, type GoalApprovalRequest, type GoalApprovalView
} from "../core/goal-approval-types.js";
import type { GoalActionApprovals, GoalActionRequest } from "../core/goal-isolation-types.js";
import { goalNightSettings } from "../core/goal-night.js";
import type { GoalRunStore } from "../core/goal-run-types.js";
import type { GoalStore } from "../core/goal-types.js";
import { goalFields, invalid } from "../core/goal.js";

const defaultTimeoutMs = 10 * 60_000;
/** Characters of each side of a change shown to the operator. */
const maxShown = 20_000;
const hidden: GoalApprovalChange = { state: "unavailable", before: null, after: null, replaceAll: false, truncated: false };

const decisionSchema = z.strictObject({
  /** Created once per click. */
  requestId: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i),
  /** Of the action the operator saw. */
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  decision: z.enum(goalApprovalDecisions),
  reason: goalFields.line(500).refine((value) => !hasSecret(value)).nullable().default(null)
});

export interface LocalGoalApprovalsOptions {
  goals: Pick<GoalStore, "getGoal">;
  runs: Pick<GoalRunStore, "listGoalStepAttempts" | "listGoalApprovals" | "requestGoalApproval" | "closeGoalApproval">;
  /** Interrupts the turn and pauses the goal with this reason. */
  pause: (goalId: string, reason: string) => void;
  timeoutMs?: number;
  /** How often the clock is compared with the deadline. A single timer would be late after the computer sleeps. */
  tickMs?: number;
  now?: () => Date;
}
interface Waiting { change: GoalApprovalChange; end(approved: boolean): void }

/**
 * One decision of the operator for one action. The request is on record before anyone can see it, and the decision before
 * the agent receives it. Only a turn still waiting in this process can be released, so nothing survives a restart.
 */
export class LocalGoalApprovals implements GoalActionApprovals {
  readonly #waiting = new Map<string, Waiting>();
  constructor(private readonly options: LocalGoalApprovalsOptions) {}

  async decide({ change, ...request }: GoalActionRequest, signal: AbortSignal): Promise<boolean> {
    const { goals, runs, pause, timeoutMs = defaultTimeoutMs, tickMs = 500 } = this.options;
    const { goalId, attemptId, toolCallId } = request;
    const goal = goals.getGoal(goalId);
    const attempt = runs.listGoalStepAttempts(goalId).find(({ id }) => id === attemptId);
    if (signal.aborted || !goal || !attempt || !toolCallId || toolCallId.length > 200) return false;
    // It could neither be shown nor be approved without being seen. The id and the path come from the agent and are recorded.
    if ([toolCallId, request.path, change?.before ?? "", change?.after ?? ""].some(hasSecret)) return false;
    const now = this.#now();
    const expiry = Math.min(now.getTime() + timeoutMs, Date.parse(goal.definition.limits.deadline));
    const bound: Omit<GoalApprovalRequest, "fingerprint"> = {
      ...request, id: randomUUID(), planVersion: attempt.planVersion, definitionVersion: attempt.definitionVersion, goalRevision: goal.revision,
      contentDigest: change?.digest ?? null, requestedAt: now.toISOString(), expiresAt: new Date(expiry).toISOString()
    };
    const { id } = runs.requestGoalApproval({ ...bound, fingerprint: fingerprintOf(bound) });
    if (goalNightSettings(goal.definition)) {
      const reason = "A Madrugada não tem quem aprove a ação pedida pelo agente. O pedido foi registrado e recusado.";
      this.#close(id, "unavailable", reason);
      pause(goalId, reason);
      return false;
    }
    return new Promise<boolean>((resolve) => {
      const end = (approved: boolean) => {
        clearInterval(timer);
        signal.removeEventListener("abort", cancel);
        this.#waiting.delete(id);
        resolve(approved);
      };
      const cancel = () => {
        this.#close(id, "cancelled", null);
        end(false);
      };
      const timer = setInterval(() => {
        if (this.#now().getTime() < expiry) return;
        const closed = this.#close(id, "expired", null);
        end(false);
        // Without an answer the agent would only go on spending.
        if (closed) pause(goalId, expiredReason);
      }, tickMs);
      timer.unref();
      signal.addEventListener("abort", cancel, { once: true });
      this.#waiting.set(id, { change: shown(change), end });
    });
  }

  /** Every request of the goal, oldest first. The content only comes while it waits. */
  list(goalId: string): GoalApprovalView[] {
    if (!this.options.goals.getGoal(goalId)) throw statusError("Meta não encontrada.", 404);
    return this.options.runs.listGoalApprovals(goalId).map((approval) => this.#view(approval));
  }

  /** Repeating the same request returns the recorded decision. Any other one about a closed action is refused. */
  respond(goalId: string, approvalId: string, input: unknown): GoalApprovalView {
    const parsed = decisionSchema.safeParse(input);
    if (!parsed.success) throw invalid("Decisão inválida", parsed.error.issues);
    const { fingerprint, decision, reason } = parsed.data;
    const requestId = parsed.data.requestId.toLowerCase();
    const { runs, pause } = this.options;
    const approval = runs.listGoalApprovals(goalId).find(({ id }) => id === approvalId);
    if (!approval) throw statusError("Pedido de aprovação não encontrado.", 404);
    if (approval.fingerprint !== fingerprint) throw conflict("A decisão não corresponde à ação pedida. Recarregue antes de decidir.");
    if (approval.outcome !== null) {
      if (approval.decisionRequestId === requestId && approval.outcome === decision) return this.#view(approval);
      throw conflict("Este pedido já foi encerrado e não aceita outra decisão.");
    }
    const waiting = this.#waiting.get(approvalId);
    const { approval: settled, closed } = runs.closeGoalApproval(approvalId, waiting ? { outcome: decision, requestId, reason }
      : { outcome: "cancelled", requestId: null, reason: null }, this.#now());
    waiting?.end(closed && settled.outcome === "allow_once");
    if (closed && settled.outcome === "pause") pause(goalId, settled.reason ?? "Pausada por você ao decidir uma ação do agente.");
    if (closed && settled.outcome === "expired") pause(goalId, expiredReason);
    if (settled.outcome !== decision) throw conflict("O pedido venceu ou a meta mudou. Nada foi permitido.");
    return this.#view(settled);
  }

  /** False when it was already closed, or could not be recorded. The action is refused either way. */
  #close(id: string, outcome: GoalApprovalOutcome, reason: string | null): boolean {
    try { return this.options.runs.closeGoalApproval(id, { outcome, requestId: null, reason }, this.#now()).closed; }
    catch { return false; }
  }
  #view(approval: GoalApproval): GoalApprovalView {
    return { ...approval, change: approval.outcome === null ? this.#waiting.get(approval.id)?.change ?? hidden : hidden };
  }
  #now(): Date { return this.options.now?.() ?? new Date(); }
}

const expiredReason = "O prazo para decidir uma ação do agente terminou. Ela foi recusada.";

function fingerprintOf(item: Omit<GoalApprovalRequest, "fingerprint">): string {
  return createHash("sha256").update(JSON.stringify([item.id, item.goalId, item.runId, item.attemptId, item.stepId, item.toolCallId, item.action, item.path,
    item.planVersion, item.definitionVersion, item.goalRevision, item.contentDigest, item.requestedAt, item.expiresAt])).digest("hex");
}

function shown(change: AgentProposedChange | undefined): GoalApprovalChange {
  if (!change) return hidden;
  const { before, after, replaceAll } = change;
  // Characters that could make the text look like another one.
  const clean = (text: string) => text.slice(0, maxShown).replace(/[^\P{Cc}\r\n\t]|[\u202A-\u202E\u2066-\u2069]/gu, " ");
  return { state: "available", before: before === null ? null : clean(before), after: clean(after), replaceAll,
    truncated: after.length > maxShown || (before?.length ?? 0) > maxShown };
}
