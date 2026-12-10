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
}
