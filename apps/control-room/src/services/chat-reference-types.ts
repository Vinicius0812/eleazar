/** JSON counterpart of src/core/chat-reference-types.ts. The server resolves labels from the catalog. */
export type ChatReference =
  | { kind: "file" | "folder"; projectId: string; directoryId: string; areaId?: string; path: string; label?: string; revision?: string }
  | { kind: "skill" | "profile"; id: string; label?: string; revision?: string };
