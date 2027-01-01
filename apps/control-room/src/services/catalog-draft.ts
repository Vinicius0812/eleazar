import { useEffect } from "react";

/** The open editor of the catalog, while it holds something not saved. Kept in memory only, and there is one at a time. */
interface CatalogDraft { page: "skills" | "agents"; id: string | null; }
let draft: CatalogDraft | null = null;

if (typeof window !== "undefined") window.addEventListener("beforeunload", (event) => {
  if (draft) { event.preventDefault(); event.returnValue = ""; }
});

export function useCatalogDraft(page: CatalogDraft["page"], id: string | null, changed: boolean): void {
  useEffect(() => {
    if (!changed) return;
    const own: CatalogDraft = { page, id };
    draft = own;
    return () => { if (draft === own) draft = null; };
  }, [page, id, changed]);
}

/** Item with changes not saved, if any. A new one has no id. */
export function draftItemId(): string | null { return draft?.id ?? null; }

/** True when there is nothing to lose or the operator accepts losing it. Then the caller must leave the editor. */
export function mayDiscardDraft(): boolean {
  if (!draft) return true;
  if (!window.confirm(`Descartar as mudanças não salvas ${draft.page === "skills" ? "desta skill" : "deste agente"}?`)) return false;
  draft = null;
  return true;
}

/** The same question for an address, asked only when it closes the editor: the page alone keeps the open item. */
export function mayOpenAddress(hash: string): boolean {
  const [page, id] = hash.replace(/^#\/?/, "").split("?")[0]!.split("/");
  if (draft && page === draft.page && (!id || id === (draft.id && encodeURIComponent(draft.id)))) return true;
  return mayDiscardDraft();
}
