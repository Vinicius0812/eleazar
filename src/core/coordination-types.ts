import type { ChatReference } from "./chat-reference-types.js";

/** JSON contracts of the multi-agent coordinator, shared with the browser. No Node imports here. */
export interface CoordinationParticipant { provider: "claude" | "codex" | "antigravity"; model: string }

export interface CoordinationSubtask {
  id: string;
  title: string;
  objective: string;
  scope: string;
  criteria: string[];
  /** Ids of subtasks whose answers this one receives. */
  dependsOn: string[];
  participant: CoordinationParticipant;
}

export interface CoordinationPlan {
  /** Drafts the plan and consolidates the answers. */
  coordinator: CoordinationParticipant;
  subtasks: CoordinationSubtask[];
}

export type CoordinationStatus = "planning" | "draft" | "running" | "finished";

export interface Coordination {
  /** Chosen by the client, so a repeated request finds the same record. */
  id: string;
  conversationId: string;
  request: string;
  /** Stamped with the file revision the operator authorized. Contents are never stored here. */
  references: ChatReference[];
  /** Grows with every change of plan or context. An approval names exactly one revision. */
  revision: number;
  status: CoordinationStatus;
  plan: CoordinationPlan;
  notice: string | null;
  createdAt: string;
  updatedAt: string;
}

export type CoordinationResultStatus = "pending" | "running" | "done" | "failed" | "cancelled" | "blocked" | "interrupted";

export interface CoordinationResult {
  subtaskId: string;
  status: CoordinationResultStatus;
  content: string;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface CoordinationReport {
  /** "local": built by the host without comparing the answers. */
  source: "model" | "local";
  author: CoordinationParticipant | null;
  summary: string;
  divergences: Array<{ topic: string; positions: Array<{ subtaskId: string; position: string }> }>;
  criteria: Array<{ subtaskId: string; criterion: string; status: "met" | "unmet" | "unverified"; note: string }>;
  /** Subtasks without a complete answer. Always derived by the host. */
  gaps: Array<{ subtaskId: string; status: CoordinationResultStatus; reason: string }>;
  error: string | null;
}

export type CoordinationRunStatus = "running" | "consolidating" | "done" | "partial" | "failed" | "cancelled" | "interrupted";

/** One approved execution. It keeps its own copy of the plan, so later edits never change authorship. */
export interface CoordinationRun {
  id: string;
  coordinationId: string;
  revision: number;
  plan: CoordinationPlan;
  references: ChatReference[];
  status: CoordinationRunStatus;
  results: CoordinationResult[];
  report: CoordinationReport | null;
  startedAt: string;
  finishedAt: string | null;
}

/** Runs come newest first. */
export interface CoordinationView extends Coordination { runs: CoordinationRun[] }

export interface CreateCoordinationInput {
  id: string;
  text: string;
  references: ChatReference[];
  coordinator: CoordinationParticipant;
  /** "model" sends the request and context to the coordinator; "manual" sends nothing. */
  draft: "model" | "manual";
  confirmExternal?: true;
}

export interface SaveCoordinationInput { expectedRevision: number; plan: CoordinationPlan; refreshContext?: boolean }
export interface ApproveCoordinationInput { revision: number; confirmExternal: true }
