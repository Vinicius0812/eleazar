import type { EffectiveAutonomy } from "./autonomy-rules.js";
import type { ChatReference } from "./chat-reference-types.js";
import type { TokenUsage } from "./contracts.js";
import type { ExecutionPermission } from "./control-room.js";
import type { MemoryCandidate, MemoryRef, UsedMemory } from "./project-memory-types.js";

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
  /** Reviews the diff of this write subtask. Chosen by the operator, never the same provider and model as `participant`. */
  reviewer?: CoordinationParticipant;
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

/** One reviewed file. The hashes name the exact contents before and after the subtask; null means it did not exist. */
export interface CoordinationReviewFile { path: string; kind: "created" | "modified" | "deleted"; before: string | null; after: string | null }

export type CoordinationSeverity = "blocker" | "major" | "minor" | "note";

/** What the reviewer answered, after validation. Paths are always reviewed files or null. */
export interface CoordinationOpinion {
  verdict: "approved" | "changes_requested";
  summary: string;
  findings: Array<{ severity: CoordinationSeverity; path: string | null; line: number | null; message: string }>;
  /** Where the diff differs from the approved subtask. */
  divergences: Array<{ topic: string; expected: string; found: string }>;
  tests: { status: "sufficient" | "insufficient" | "unverified"; note: string };
}

export type CoordinationDecisionKind = "accepted" | "changes_requested" | "rejected";
/** Recorded by the local operator for one diff. It never publishes anything. */
export interface CoordinationDecision { decision: CoordinationDecisionKind; note: string; diffHash: string; at: string }

/** "blocked": nothing was sent, because the write did not finish or its diff could not be delimited safely. */
export type CoordinationReviewStatus = "pending" | "running" | "done" | "blocked" | "failed" | "cancelled" | "interrupted";

/** A planning or consolidation turn: who ran it, when, and what the provider reported. The text is never here. */
export interface CoordinationTurn {
  notStarted?: true;
  participant: CoordinationParticipant;
  /** "failed" includes an answer that could not be used. */
  status: "running" | "done" | "failed" | "cancelled" | "interrupted";
  /** Null when only the end is known. */
  startedAt: string | null;
  finishedAt: string | null;
  /** Absent when the provider reported nothing; never an estimate. */
  usage?: TokenUsage;
}

export interface CoordinationReview {
  notStarted?: true;
  /** Reported by the provider for this opinion. Absent when it was not measured. */
  usage?: TokenUsage;
  reviewer: CoordinationParticipant;
  status: CoordinationReviewStatus;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  files: CoordinationReviewFile[];
  /** Changed by the subtask but not sent. */
  excluded: Array<{ path: string; reason: string }>;
  /** Exactly what was sent. It only has changes of this subtask. */
  patch: string;
  /** Names the files, versions, exclusions and patch. A decision is bound to it. */
  diffHash: string | null;
  /** Lines of the executor's answer about tests. The host did not run or verify them. */
  tests: { source: "none" | "reported"; text: string };
  opinion: CoordinationOpinion | null;
  /** Oldest first; the last one is in force. */
  decisions: CoordinationDecision[];
  /** Computed on every read, never stored: "stale" when a reviewed file no longer has the reviewed contents. */
  state?: "current" | "stale";
}

/** A finished review as the Area's Git view needs it. */
export interface CoordinationAreaReview {
  conversationId: string;
  coordinationId: string;
  runId: string;
  subtaskId: string;
  title: string;
  executor: CoordinationParticipant;
  review: Omit<CoordinationReview, "patch">;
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
  /** Approved memories the operator selected for this revision, by exact version. */
  memories?: UsedMemory[];
  /** The versions sent to the coordinator when it drafted the plan. Later selections never change it. */
  planningMemories?: UsedMemory[];
  /** The turn that drafted the plan. Absent for manual plans and for records older than this field. */
  planning?: CoordinationTurn;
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
  notStarted?: true;
  subtaskId: string;
  status: CoordinationResultStatus;
  content: string;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** Reported for a text turn. A write subtask keeps its usage only in its execution. */
  usage?: TokenUsage;
  write?: CoordinationWriteRecord;
  /** Present when the approved plan asked for a review. It never changes the subtask status. */
  review?: CoordinationReview;
}

export interface CoordinationReport {
  /** "local": built by the host without comparing the answers. */
  source: "model" | "local";
  author: CoordinationParticipant | null;
  summary: string;
  divergences: Array<{ topic: string; positions: Array<{ subtaskId: string; position: string; /** Position of the subtask's reviewer, not of its executor. */ review?: true }> }>;
  criteria: Array<{ subtaskId: string; criterion: string; status: "met" | "unmet" | "unverified"; note: string }>;
  /** Subtasks without a complete answer. Always derived by the host. */
  gaps: Array<{ subtaskId: string; status: CoordinationResultStatus; reason: string }>;
  /** Proposed by the coordinator. They only become memories if the operator asks for the suggestions and approves them. */
  memories?: MemoryCandidate[];
  error: string | null;
}

export type CoordinationRunStatus = "running" | "consolidating" | "done" | "partial" | "failed" | "cancelled" | "interrupted";

/** What limited one participant of a run, by the role it had. `osSandbox` is false: no agent process is confined by the system. */
export interface CoordinationIsolation {
  role: "group" | "coordinator" | "reviewer" | "area";
  /** Null for the coordinator. */
  subtaskId: string | null;
  participant: CoordinationParticipant;
  guarantee: "none" | "cooperative";
  osSandbox: false;
}

/** One approved execution. It keeps its own copy of the plan, so later edits never change authorship. */
export interface CoordinationRun {
  id: string;
  coordinationId: string;
  revision: number;
  plan: CoordinationPlan;
  /** The write scopes the operator approved for this run. */
  grants?: CoordinationWriteGrant[];
  /** Checked at the approval. Absent in records older than this field and in hosts without a provider registry. */
  isolation?: CoordinationIsolation[];
  references: ChatReference[];
  /** The memory versions sent to the participants of this run. */
  memories?: UsedMemory[];
  status: CoordinationRunStatus;
  results: CoordinationResult[];
  /** Absent when nothing was sent to consolidate, and in records older than this field. */
  consolidation?: CoordinationTurn;
  report: CoordinationReport | null;
  startedAt: string;
  finishedAt: string | null;
}

/** Runs come newest first. */
export interface CoordinationView extends Coordination { runs: CoordinationRun[] }

/** "active": planning, waiting for approval or running. "history": finished. */
export type CoordinationIndexState = "active" | "history";
export interface CoordinationIndexFilter { state: CoordinationIndexState; projectId?: string; areaId?: string; limit?: number }

/** State of a review without its findings, files, tests or diff. */
export interface CoordinationStepReview {
  reviewer: CoordinationParticipant;
  status: CoordinationReviewStatus;
  /** Why there is no opinion. Always written by the host. */
  error: string | null;
  verdict: CoordinationOpinion["verdict"] | null;
  /** The decision in force, without the operator's note. */
  decision: { decision: CoordinationDecisionKind; at: string } | null;
  state: "current" | "stale" | null;
}

/** One subtask as the orchestration panel shows it. It never carries objectives, answers, paths of changed files or diffs. */
export interface CoordinationStep {
  id: string;
  title: string;
  participant: CoordinationParticipant;
  dependsOn: string[];
  /** Area this subtask writes in; null for a text-only turn. */
  areaId: string | null;
  /** "planned": belongs to a revision that was not approved. */
  status: CoordinationResultStatus | "planned";
  /** Host explanation of a blocked, conflicting or interrupted subtask. Provider failures are only shown in the conversation. */
  reason: string | null;
  files: number;
  conflicts: number;
  /** Questions of the running agent, with what the operator needs to answer them. */
  permissions: Array<Omit<ExecutionPermission, "leaseId">>;
  /** Reported by the provider for this execution. Null when it was not measured; never an estimate. */
  usage: TokenUsage | null;
  review: CoordinationStepReview | null;
}

export interface CoordinationRunSummary {
  id: string;
  revision: number;
  status: CoordinationRunStatus;
  startedAt: string;
  finishedAt: string | null;
  steps: CoordinationStep[];
}

export interface CoordinationSummary {
  id: string;
  conversationId: string;
  projectId: string | null;
  /** First line of the request, shortened like a conversation title. */
  title: string;
  status: CoordinationStatus;
  revision: number;
  coordinator: CoordinationParticipant;
  notice: string | null;
  createdAt: string;
  updatedAt: string;
  /** Areas of the conversation, of the current plan and of the latest run. */
  areas: Array<{ id: string; name: string | null }>;
  /** Subtasks of the revision waiting for approval; empty in any other state. */
  plan: CoordinationStep[];
  /** The latest approved run, also while a newer revision waits for approval. */
  run: CoordinationRunSummary | null;
  /** How many runs exist, including the latest one. */
  runs: number;
}
export interface CoordinationIndex { items: CoordinationSummary[]; /** There are older items beyond the limit. */ more: boolean }

export interface CreateCoordinationInput {
  id: string;
  text: string;
  references: ChatReference[];
  memories?: MemoryRef[];
  coordinator: CoordinationParticipant;
  /** "model" sends the request and context to the coordinator; "manual" sends nothing. */
  draft: "model" | "manual";
  confirmExternal?: true;
}

/** Without `memories` the current selection is kept; the approval checks it again anyway. */
export interface SaveCoordinationInput { expectedRevision: number; plan: CoordinationPlan; refreshContext?: boolean; memories?: MemoryRef[] }
/** `confirmWrites` is required when the revision has write subtasks, `confirmReviews` when it sends their diff to a reviewer. */
export interface ApproveCoordinationInput { revision: number; confirmExternal: true; confirmWrites?: true; confirmReviews?: true }
export interface DecideCoordinationInput { runId: string; subtaskId: string; diffHash: string; decision: CoordinationDecisionKind; note?: string }
