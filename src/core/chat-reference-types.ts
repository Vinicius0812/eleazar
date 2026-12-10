/** Explicit context picked for one chat message. These references never grant new access. */
export type ChatReference =
  | { kind: "file" | "folder"; projectId: string; directoryId: string; path: string; label?: string; revision?: string; areaId?: string }
  | { kind: "skill" | "profile"; id: string; label?: string; revision?: string };
