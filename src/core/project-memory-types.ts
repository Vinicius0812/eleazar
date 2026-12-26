/** JSON contracts of the reviewable project memory, shared with the browser. No Node imports here. */
export type MemoryKind = "decision" | "convention" | "validation";
/** Only "approved" items can ever be selected for a plan. */
export type MemoryStatus = "pending" | "approved" | "discarded";

/** Where a suggestion came from. It is shown to the operator and never sent to a provider. */
export interface MemorySource {
  conversationId: string;
  coordinationId: string;
  runId: string;
  /** Revision of the plan that produced the answer. */
  revision: number;
  subtaskId: string;
  title: string;
  /** Files the subtask changed, relative to its Area. */
  files: string[];
}

export interface ProjectMemory {
  id: string;
  projectId: string;
  /** null: the whole project. Otherwise the memory is only offered inside this Area. */
  areaId: string | null;
  kind: MemoryKind;
  /** Plain text. Commands in it are never executed by the Eleazar. */
  text: string;
  status: MemoryStatus;
  /** Grows with every change of text, kind, scope or status. Earlier versions are kept. */
  version: number;
  sources: MemorySource[];
  createdAt: string;
  updatedAt: string;
}

export interface ProjectMemoryStore {
  /** Pending first, then approved and discarded; newest first in each group. */
  listProjectMemories(projectId: string): ProjectMemory[];
  getProjectMemory(id: string): ProjectMemory | null;
  /** Every version, newest first. */
  listProjectMemoryVersions(id: string): ProjectMemory[];
  /** Inserts all in one transaction, skipping texts already known in the same scope. Returns how many were new. */
  createProjectMemories(items: readonly ProjectMemory[]): number;
  /** Compare-and-set on the version. "duplicate": another item of the scope has the same text. */
  updateProjectMemory(item: ProjectMemory, expectedVersion: number): "saved" | "stale" | "duplicate";
  memorySourceExists(source: MemorySource): boolean;
}

/** `available` is computed on every read: false after the source conversation was deleted. */
export interface ProjectMemoryView extends Omit<ProjectMemory, "sources"> { sources: Array<MemorySource & { available: boolean }> }

export interface SaveMemoryInput { expectedVersion: number; kind: MemoryKind; text: string; areaId: string | null; status: MemoryStatus }

/** Names exactly one reviewed version. */
export interface MemoryRef { id: string; version: number }

/** What a plan used. The text is copied, so later edits never change the record. */
export interface UsedMemory extends MemoryRef { kind: MemoryKind; areaId: string | null; text: string }

/** Proposed by the coordinator during the consolidation; not a memory until the operator reviews it. */
export interface MemoryCandidate { kind: MemoryKind; text: string; subtaskId: string }

export interface MemorySuggestionResult {
  /** New suggestions waiting for review. */
  created: number;
  /** Already known in the same scope, including discarded ones. */
  existing: number;
}
