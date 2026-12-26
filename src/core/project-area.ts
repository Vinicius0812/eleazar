/** An immutable, single-root pilot under a registered project folder. */
export interface ProjectArea {
  id: string;
  projectId: string;
  directoryId: string;
  name: string;
  path: string;
}

export interface StoredProjectArea extends ProjectArea {
  /** Local-only proof that a later turn still points at the selected directory. */
  rootIdentity: string;
  /** Set when the operator put the Area aside. Its tasks, conversations and memories stay. */
  archivedAt?: string | null;
}

/** "unavailable": the folder is gone, was replaced or left the project. Nothing runs there until it is linked again. */
export type ProjectAreaState = "active" | "unavailable" | "archived";
export interface ProjectAreaStatus extends ProjectArea { state: ProjectAreaState }
