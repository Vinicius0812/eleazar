import { useState } from "react";
import type { ChatReference } from "../services/chat-reference-types.js";
import type { BrainContextPreviewData, ControlRoomClient, ProjectArea } from "../services/contracts.js";

const labels = { note: "Nota", profile: "Agente (nota)", skill: "Skill (nota)" } as const;
function isNote(ref: ChatReference): ref is Extract<ChatReference, { kind: "file" | "folder" }> {
  return ref.kind === "file" && /\.md$/iu.test(ref.path);
}

/** A separate local preview; it never edits drafts or enables sending content. */
export function BrainContextPreview({ client, area, references }: {
  client: ControlRoomClient; area: ProjectArea; references: readonly ChatReference[];
}) {
  const notes = references.filter(isNote).filter(note => note.areaId === area.id && note.projectId === area.projectId && note.directoryId === area.directoryId);
  const signature = JSON.stringify([area.projectId, area.id, area.directoryId, area.path, notes.map(({ path, revision }) => [path, revision])]);
  const [state, setState] = useState<{ signature: string; loading: boolean; result?: BrainContextPreviewData; error?: string }>();
  const active = state?.signature === signature ? state : undefined;
  if (!client.previewBrainContext || notes.length === 0) return null;
  const tooMany = notes.length > 3;

  async function preview() {
    if (!client.previewBrainContext || tooMany) return;
    setState({ signature, loading: true });
    try {
      const result = await client.previewBrainContext({ projectId: area.projectId, areaId: area.id }, notes);
      if (result.mode !== "preview-only" || result.areaId !== area.id || result.projectId !== area.projectId) {
        throw new Error("Prévia de outra Área descartada.");
      }
      setState({ signature, loading: false, result });
    } catch (error) {
      setState({ signature, loading: false, error: error instanceof Error ? error.message : "Não foi possível revisar as notas." });
    }
  }

  return <section className="chat-area-context brain-context-preview" aria-label="Prévia dos cérebros (piloto)">
    <strong>🧠 Cérebros · piloto local</strong>
    <p>Revise até três notas Markdown selecionadas pelo + nesta Área. Use um cofre fictício; esta prévia não envia nada ao modelo nem habilita edição.</p>
    <button type="button" className="secondary" disabled={tooMany || active?.loading} onClick={() => void preview()}>
      {active?.loading ? "Lendo…" : "Revisar pacote de contexto"}
    </button>
    {tooMany && <p role="alert">Selecione no máximo três notas Markdown.</p>}
    {active?.error && <p role="alert">{active.error}</p>}
    {active?.result && <div aria-label="Pacote revisado">
      <p>Área: <strong>{area.name}</strong> · {active.result.items.length} nota(s) · {active.result.bytes} bytes · somente prévia</p>
      {active.result.items.map(item => <details key={item.path}>
        <summary>{labels[item.kind]}: {item.path} ({item.bytes} bytes)</summary>
        <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 220, overflow: "auto" }}>{item.content}</pre>
      </details>)}
      <details><summary>Pacote exato de contexto</summary>
        <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 260, overflow: "auto" }}>{active.result.context}</pre>
        <small>SHA-256: {active.result.digest}</small>
      </details>
    </div>}
  </section>;
}
