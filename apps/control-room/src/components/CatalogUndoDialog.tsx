import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";

import { draftItemId } from "../services/catalog-draft.js";
import type { CatalogUndoPreview, ControlRoomClient } from "../services/contracts.js";
import { Changes } from "./CatalogImportDialog.js";

const time = (value: string) => new Date(value).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });

/** Shows what undoing the last import would do. Only the confirmation changes the catalog. */
export function CatalogUndoDialog({ client, busy, failed, onCancel, onReview, onUndo }: {
  client: ControlRoomClient;
  busy: boolean;
  /** The last attempt was refused or failed: only a new preview allows another one. */
  failed: boolean;
  onCancel(): void;
  /** A new preview is about to be read. */
  onReview(): void;
  onUndo(revision: string): void;
}) {
  const [preview, setPreview] = useState<CatalogUndoPreview | null>(null);
  const [error, setError] = useState("");
  const read = useCallback(async () => {
    setPreview(null); setError("");
    try { setPreview(await client.previewCatalogUndo()); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Não foi possível ler a última importação."); }
  }, [client]);
  useEffect(() => { void read(); }, [read]);

  const shown = preview?.available ? preview : null;
  const groups = shown ? [{ kind: "Skill", group: shown.skills }, { kind: "Agente", group: shown.agents }] : [];
  // The editor of a removed item closes, and what was typed there would go with it.
  const draft = draftItemId();
  const losesDraft = draft !== null && groups.some(({ group }) => group.removed.some((item) => item.id === draft));
  const blocked = [...shown?.blocked ?? [], ...losesDraft ? ["Há mudanças não salvas em um item que seria removido. Cancele e descarte o rascunho antes."] : []];

  return (
    <div className="catalog-import">
      {!preview && !error && <p className="catalog-import-hint" role="status">Lendo a última importação…</p>}
      {error && <div className="error" role="alert">{error}</div>}
      {preview && !shown && <div className="empty">Nenhuma importação para desfazer. Só a última fica disponível, por 30 minutos e até o servidor local reiniciar.</div>}
      {shown && (
        <>
          <p className="catalog-import-hint">Importação das {time(shown.importedAt)}. Pode ser desfeita até {time(shown.expiresAt)}, enquanto o servidor local não reiniciar.</p>
          {blocked.length > 0 && <div className="error" role="alert"><strong>Não é possível desfazer agora.</strong> {blocked.join(" ")}</div>}
          <ul className="catalog-import-list" aria-label="Prévia da reversão">
            {groups.flatMap(({ kind, group }) => [
              ...group.restored.map((item) => (
                <li key={item.id}>
                  <div className="catalog-import-item"><span className="chip">Restaurar</span><span><strong>{item.name}</strong> <small>{kind}</small></span></div>
                  <Changes name={item.name} changes={item.changes} target="original" />
                </li>
              )),
              ...group.removed.map((item) => (
                <li key={item.id}><div className="catalog-import-item"><span className="chip">Remover</span><span><strong>{item.name}</strong> <small>{kind}</small></span></div></li>
              ))
            ])}
          </ul>
          <section className="catalog-import-summary" aria-label="Resumo da reversão">
            <strong>O que muda ao confirmar</strong>
            {groups.map(({ kind, group }) => <p key={kind}>{kind === "Skill" ? "Skills" : "Agentes"}: {group.restored.length} a restaurar, {group.removed.length} a remover.</p>)}
            <p className="catalog-import-hint">Nada foi alterado ainda. Se algo falhar ou mudar antes da confirmação, nada é desfeito. Depois de desfeita, a importação só volta se você importar de novo.</p>
          </section>
        </>
      )}
      <div className="form-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>{preview && !shown ? "Fechar" : "Cancelar"}</button>
        {(failed || error || blocked.length > 0) && <button type="button" className="secondary" disabled={busy} onClick={() => { onReview(); void read(); }}><RefreshCw size={15} aria-hidden="true" /> Atualizar prévia</button>}
        {shown && <button type="button" className="primary" disabled={busy || failed || blocked.length > 0} onClick={() => onUndo(shown.revision)}>{busy ? "Desfazendo…" : "Desfazer importação"}</button>}
      </div>
    </div>
  );
}
