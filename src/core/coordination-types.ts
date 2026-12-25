import type { EffectiveAutonomy } from "./autonomy-rules.js";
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
  /** Opt-in by the operator. Without it the subtask is a text-only turn. */
  write?: CoordinationWrite;
}

export interface CoordinationWrite {
  areaId: string;
  /** Files or folders relative to the Area; "." is the whole Area. */
  paths: string[];
  /** "review" asks the operator before each write. */
  editPolicy: "scope" | "review";
}

/** What the host resolved for a write subtask at one revision. The approval covers exactly this. */
export interface CoordinationWriteGrant {
  subtaskId: string;
  areaId: string;
  areaName: string;
  directoryId: string;
  /** Area folder, relative to the project directory. */
  folder: string;
  paths: string[];
  editPolicy: "scope" | "review";
  policy: EffectiveAutonomy | null;
  fileCount: number;
  /** Fingerprints of the folder and of the files in scope. */
  identity: string;
  state: string;
}

/** What happened while a write subtask ran. Paths are relative to its Area. */
export interface CoordinationWriteRecord {
  areaId: string;
  taskId: string | null;
  executionId: string | null;
  steps: Array<{ at: string; text: string }>;
  files: Array<{ path: string; kind: "created" | "modified" | "deleted" }>;
  conflicts: Array<{ path: string; reason: string }>;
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
  /** One per write subtask, stamped by the host when the revision was saved. */
  grants?: CoordinationWriteGrant[];
  notice: string | null;
  createdAt: string;
  updatedAt: string;
}

/** "conflict": the files or the folder changed outside the approved writes, so the subtask stopped. */
export type CoordinationResultStatus = "pending" | "running" | "done" | "failed" | "cancelled" | "blocked" | "interrupted" | "conflict";

export interface CoordinationResult {
  subtaskId: string;
  status: CoordinationResultStatus;
  content: string;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  write?: CoordinationWriteRecord;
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
  /** The write scopes the operator approved for this run. */
  grants?: CoordinationWriteGrant[];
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
/** `confirmWrites` is required when the revision has write subtasks. */
export interface ApproveCoordinationInput { revision: number; confirmExternal: true; confirmWrites?: true }
