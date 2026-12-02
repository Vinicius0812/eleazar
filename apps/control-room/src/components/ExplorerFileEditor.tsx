import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ExplorerFile, ExplorerSaveInput } from "../services/contracts.js";

interface Draft { content: string; original: string; revision: string; }
// Drafts survive route/file changes in memory only; source code is never copied into browser storage.
const drafts = new Map<string, Draft>();
if (typeof window !== "undefined") window.addEventListener("beforeunload", (event) => {
  if (drafts.size) { event.preventDefault(); event.returnValue = ""; }
});

export function ExplorerFileEditor({ file, locked, save, onSaved, children }: {
  file: ExplorerFile; locked: boolean; save(input: ExplorerSaveInput): Promise<ExplorerFile>;
  onSaved(file: ExplorerFile): void; children: ReactNode;
}) {
  const key = `${file.root.path}\0${file.path}`;
  const [draft, setDraft] = useState<Draft | null>(() => drafts.get(key) ?? null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const textarea = useRef<HTMLTextAreaElement>(null);
  const editing = draft !== null;
  useEffect(() => { if (editing) textarea.current?.focus(); }, [editing]);
  async function submit() {
    if (!draft || saving || locked) return;
    setSaving(true); setError(""); setNotice("");
    try {
      const saved = await save({ content: draft.content, revision: draft.revision });
      drafts.delete(key); setDraft(null); setNotice("Arquivo salvo. Diferenças atualizadas."); onSaved(saved);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Não foi possível confirmar o salvamento. Seu rascunho foi mantido."); }
    finally { setSaving(false); }
  }
  return <>
    <div className="explorer-edit-actions">
      {!draft ? <button className="secondary" disabled={!file.revision || file.content === null || locked} onClick={() => {
        if (!file.revision || file.content === null) return;
        setDraft({ content: file.content, original: file.content, revision: file.revision }); setError(""); setNotice("");
      }}>Editar arquivo</button> : <>
        <button className="primary" disabled={saving || locked} onClick={() => void submit()}>{saving ? "Salvando…" : "Salvar"}</button>
        <button className="secondary" disabled={saving} onClick={() => { drafts.delete(key); setDraft(null); setError(""); setNotice("Edição cancelada."); }}>Cancelar edição</button>
        <button className="text-button" onClick={async () => { try { await navigator.clipboard.writeText(draft.content); setNotice("Rascunho copiado."); } catch { textarea.current?.focus(); textarea.current?.select(); setNotice("Rascunho selecionado. Use Ctrl+C para copiar."); } }}>Copiar rascunho</button>
      </>}
      {locked && <p className="explorer-note">Aguarde a rodada do agente terminar para salvar.</p>}
      {file.editUnavailable && <p className="explorer-note">{file.editUnavailable}</p>}
    </div>
    {notice && <p className="explorer-edit-status" role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {draft ? <div className="explorer-editor">
      <label htmlFor="explorer-edit-content">Editando {file.path}</label>
      <p id="explorer-edit-hint">UTF-8 · Quebras de linha originais preservadas · Ctrl+S para salvar. Rascunhos ficam em memória ao trocar de arquivo ou página.</p>
      <textarea ref={textarea} id="explorer-edit-content" aria-describedby="explorer-edit-hint" spellCheck={false} disabled={saving} value={draft.content} onChange={(event) => {
        const next = { ...draft, content: event.target.value };
        setDraft(next); setNotice("");
        if (next.content.replaceAll("\r\n", "\n") === next.original.replaceAll("\r\n", "\n")) drafts.delete(key); else drafts.set(key, next);
      }} onKeyDown={(event) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); void submit(); } }} />
    </div> : children}
  </>;
}
