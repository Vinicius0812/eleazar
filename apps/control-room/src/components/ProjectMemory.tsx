import { useCallback, useEffect, useState } from "react";
import { Lightbulb, RefreshCw } from "lucide-react";

import type {
  ControlRoomClient, MemoryKind, MemoryRef, MemoryStatus, ProjectArea, ProjectMemoryView, SaveMemoryInput, UsedMemory
} from "../services/contracts.js";
import "./project-brief.css";

const maxText = 1_000;
const maxSelected = 10;
export const memoryKindLabel: Record<MemoryKind, string> = { decision: "Decisão", convention: "Convenção", validation: "Comando de validação" };
const statusLabel: Record<MemoryStatus, string> = { pending: "Pendente", approved: "Aprovada", discarded: "Descartada" };
const errorText = (reason: unknown, fallback: string) => reason instanceof Error ? reason.message : fallback;
const areaLabel = (areaId: string | null, areas: readonly ProjectArea[]) => areaId === null ? "Projeto inteiro" : areas.find((area) => area.id === areaId)?.name ?? "Área indisponível";

function Sources({ items }: { items: ProjectMemoryView["sources"] }) {
  return <ul className="project-memory-sources" aria-label="Fontes">{items.map((source, index) => <li key={index}>
    {source.available
      ? <a href={`#/chat/${encodeURIComponent(source.conversationId)}?coordination=${encodeURIComponent(source.coordinationId)}`}>{source.title} (revisão {source.revision} do plano)</a>
      : <span>{source.title} (revisão {source.revision} do plano). Fonte removida: a conversa de origem não existe mais.</span>}
    {source.files.length > 0 && <> · {source.files.map((file) => <code key={file}>{file} </code>)}</>}
  </li>)}</ul>;
}

/** The reviewable part of the Memory screen: suggestions stay apart from what was approved. */
export function ProjectMemoryReview({ client, projectId, areas }: { client: ControlRoomClient; projectId: string; areas: readonly ProjectArea[] }) {
  const [items, setItems] = useState<ProjectMemoryView[] | null>(null);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const [cycle, setCycle] = useState(0);
  const supported = Boolean(client.listProjectMemories && client.saveProjectMemory);
  useEffect(() => {
    if (!client.listProjectMemories) return;
    let alive = true;
    void client.listProjectMemories(projectId).then((next) => { if (alive) { setItems(next); setError(""); } })
      .catch((reason: unknown) => { if (alive) setError(errorText(reason, "Não consegui carregar as memórias.")); });
    return () => { alive = false; };
  }, [client, projectId, cycle]);
  if (!supported) return null;

  async function save(id: string, input: SaveMemoryInput) {
    if (busy) return;
    setBusy(true); setError(""); setFeedback("");
    try {
      const saved = await client.saveProjectMemory!(projectId, id, input);
      setItems((current) => current?.map((item) => item.id === saved.id ? saved : item) ?? null);
      setFeedback(`Memória salva: ${statusLabel[saved.status].toLowerCase()}, versão ${saved.version}.`);
    } catch (reason) { setError(errorText(reason, "Não consegui salvar a memória.")); }
    finally { setBusy(false); }
  }
  const group = (status: MemoryStatus) => (items ?? []).filter((item) => item.status === status).map((item) =>
    <MemoryCard key={`${item.id}-${item.version}`} client={client} item={item} areas={areas} busy={busy} onSave={(input) => void save(item.id, input)} />);
  const pending = group("pending");
  const approved = group("approved");
  const discarded = group("discarded");
  return <section className="project-brief-editor" aria-labelledby="project-memories-title">
    <h2 id="project-memories-title"><Lightbulb size={19} aria-hidden="true" /> Memórias das coordenações</h2>
    <p>Revise o que as coordenações sugeriram. Só memórias aprovadas podem ser escolhidas em um plano, no mesmo escopo, e nenhuma entra sozinha. Comandos ficam guardados como texto e não são executados.</p>
    {error && <div className="project-brief-error"><p role="alert">{error}</p></div>}
    <div className="project-brief-actions">
      <button type="button" className="text-button" disabled={busy} onClick={() => { setFeedback(""); setCycle((value) => value + 1); }}><RefreshCw size={14} aria-hidden="true" /> Recarregar memórias</button>
      <span role="status">{feedback}</span>
    </div>
    {items ? <>
      <section aria-label="Sugestões pendentes"><h3>Sugestões pendentes ({pending.length})</h3>
        {pending.length ? pending : <p>Nada para revisar. Ao fim de uma coordenação, use Sugerir memórias no resultado.</p>}</section>
      <section aria-label="Memórias aprovadas"><h3>Aprovadas ({approved.length})</h3>
        {approved.length ? approved : <p>Nenhuma memória aprovada.</p>}</section>
      {discarded.length > 0 && <details><summary>Descartadas ({discarded.length})</summary>{discarded}</details>}
    </> : !error && <p role="status">Carregando memórias…</p>}
  </section>;
}

function MemoryCard({ client, item, areas, busy, onSave }: {
  client: ControlRoomClient; item: ProjectMemoryView; areas: readonly ProjectArea[]; busy: boolean; onSave(input: SaveMemoryInput): void;
}) {
  const [kind, setKind] = useState(item.kind);
  const [text, setText] = useState(item.text);
  const [areaId, setAreaId] = useState(item.areaId);
  const dirty = kind !== item.kind || text.trim() !== item.text || areaId !== item.areaId;
  const save = (status: MemoryStatus) => onSave({ expectedVersion: item.version, kind, text, areaId, status });
  /** Removing or reopening never carries an unsaved edit along. */
  const move = (status: MemoryStatus) => onSave({ expectedVersion: item.version, kind: item.kind, text: item.text, areaId: item.areaId, status });
  const editable = item.status !== "discarded";
  return <article className="project-memory-card" aria-label={`${memoryKindLabel[item.kind]}: ${item.text.slice(0, 80)}`}>
    <div className="project-brief-actions">
      <span className="chat-tag">{statusLabel[item.status]}</span><span className="chat-tag">Versão {item.version}</span><span className="chat-tag">{areaLabel(item.areaId, areas)}</span>
    </div>
    {editable ? <fieldset disabled={busy}>
      <label>Tipo<select aria-label="Tipo da memória" value={kind} onChange={(event) => setKind(event.target.value as MemoryKind)}>
        {Object.entries(memoryKindLabel).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>Texto<textarea aria-label="Texto da memória" rows={2} maxLength={maxText} value={text} onChange={(event) => setText(event.target.value)} /></label>
      <label>Escopo<select aria-label="Escopo da memória" value={areaId ?? ""} onChange={(event) => setAreaId(event.target.value || null)}>
        <option value="">Projeto inteiro</option>
        {areaId !== null && !areas.some((area) => area.id === areaId) && <option value={areaId}>Área indisponível</option>}
        {areas.map((area) => <option key={area.id} value={area.id}>Área {area.name}</option>)}</select></label>
    </fieldset> : <p className="project-memory-text">{item.text}</p>}
    <Sources items={item.sources} />
    <div className="project-brief-actions">
      {item.status === "pending" && <>
        <button type="button" className="primary" disabled={busy || !text.trim()} onClick={() => save("approved")}>Aprovar</button>
        <button type="button" className="secondary" disabled={busy || !dirty || !text.trim()} onClick={() => save("pending")}>Salvar sem aprovar</button>
      </>}
      {item.status === "approved" && <button type="button" className="primary" disabled={busy || !dirty || !text.trim()} onClick={() => save("approved")}>Salvar e manter aprovada</button>}
      {editable ? <button type="button" className="text-button" disabled={busy} onClick={() => move("discarded")}>Descartar</button>
        : <button type="button" className="secondary" disabled={busy} onClick={() => move("pending")}>Voltar para revisão</button>}
    </div>
    {item.version > 1 && client.getProjectMemoryHistory && <MemoryHistory client={client} item={item} areas={areas} />}
  </article>;
}

function MemoryHistory({ client, item, areas }: { client: ControlRoomClient; item: ProjectMemoryView; areas: readonly ProjectArea[] }) {
  const [versions, setVersions] = useState<ProjectMemoryView[] | null>(null);
  const [error, setError] = useState("");
  async function load() {
    setError("");
    try { setVersions(await client.getProjectMemoryHistory!(item.projectId, item.id)); }
    catch (reason) { setError(errorText(reason, "Não consegui carregar as versões.")); }
  }
  return <details onToggle={(event) => { if (event.currentTarget.open && !versions) void load(); }}>
    <summary>Versões anteriores</summary>
    {error && <p role="alert">{error}</p>}
    {versions && <ul>{versions.filter((entry) => entry.version !== item.version).map((entry) => <li key={entry.version}>
      Versão {entry.version} ({statusLabel[entry.status].toLowerCase()}, {memoryKindLabel[entry.kind].toLowerCase()}, {areaLabel(entry.areaId, areas)}): {entry.text}</li>)}</ul>}
  </details>;
}

/** Explicit choice of approved memories for one plan. The host only returns the ones of this exact scope. */
export function MemoryPicker({ client, projectId, areaId, selected, disabled = false, label = "Memórias aprovadas", target = "neste plano", onChange }: {
  client: ControlRoomClient; projectId: string; areaId: string | null; selected: readonly MemoryRef[]; disabled?: boolean;
  /** Name of the region, when a screen has more than one. */ label?: string; /** Where the choice goes, as in "neste plano". */ target?: string; onChange(next: MemoryRef[]): void;
}) {
  const [items, setItems] = useState<ProjectMemoryView[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async (alive: () => boolean) => {
    if (!client.listUsableMemories) return;
    try {
      const next = await client.listUsableMemories(projectId, areaId);
      if (alive()) { setItems(next); setError(""); }
    } catch (reason) { if (alive()) setError(errorText(reason, "Não consegui carregar as memórias.")); }
  }, [client, projectId, areaId]);
  useEffect(() => {
    let current = true;
    setItems(null);
    void load(() => current);
    return () => { current = false; };
  }, [load]);
  if (!client.listUsableMemories) return null;
  const isSelected = (item: MemoryRef) => selected.some((ref) => ref.id === item.id && ref.version === item.version);
  const stale = items ? selected.filter((ref) => !items.some((item) => item.id === ref.id && item.version === ref.version)) : [];
  const link = <a href={`#/projects/${encodeURIComponent(projectId)}/brief`}>Memória</a>;
  return <section className="project-memory-picker" aria-label={label}>
    <strong>Memórias aprovadas {areaId ? "desta Área" : "do projeto inteiro"}</strong>
    {error && <p role="alert">{error}</p>}
    {!items && !error && <p role="status">Carregando memórias…</p>}
    {items && !items.length && <p>Nenhuma memória aprovada neste escopo. Revise as sugestões em {link}.</p>}
    {items && items.length > 0 && <>
      <p>Marque o que deve entrar {target}, até {maxSelected}. O tipo e o texto marcados vão aos provedores que você confirmar; as fontes, não.</p>
      <ul>{items.map((item) => <li key={item.id}>
        <label className="project-brief-opt-in"><input type="checkbox" checked={isSelected(item)} disabled={disabled || (!isSelected(item) && selected.length >= maxSelected)}
          onChange={(event) => {
            const others = selected.filter((ref) => ref.id !== item.id);
            onChange(event.target.checked ? [...others, { id: item.id, version: item.version }] : others);
          }} /> <span>{memoryKindLabel[item.kind]}: {item.text} <small>(versão {item.version})</small></span></label>
        <Sources items={item.sources} />
      </li>)}</ul>
    </>}
    {stale.length > 0 && <div className="project-brief-error"><p role="alert">{stale.length} memória(s) selecionada(s) mudaram ou não estão mais aprovadas. Remova-as e escolha a versão atual.</p>
      <button type="button" className="text-button" disabled={disabled} onClick={() => onChange(selected.filter((ref) => !stale.includes(ref)))}>Remover memórias desatualizadas</button></div>}
    <button type="button" className="text-button" disabled={disabled} onClick={() => void load(() => true)}><RefreshCw size={14} aria-hidden="true" /> Atualizar lista de memórias</button>
  </section>;
}

/** The exact versions a plan or run used, from its own copy. */
export function UsedMemories({ title, items }: { title: string; items: readonly UsedMemory[] | undefined }) {
  return items?.length ? <details><summary>{title} ({items.length})</summary>
    <ul>{items.map((item) => <li key={item.id}>{memoryKindLabel[item.kind]}, versão {item.version}: {item.text}</li>)}</ul></details> : null;
}

/** Turns a finished run into pending suggestions. Clicking again is harmless. */
export function SuggestMemories({ client, conversationId, coordinationId, runId, projectId, onError }: {
  client: ControlRoomClient; conversationId: string; coordinationId: string; runId: string; projectId: string; onError(message: string): void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  if (!client.suggestMemories) return null;
  async function suggest() {
    setBusy(true);
    try {
      const { created, existing } = await client.suggestMemories!(conversationId, coordinationId, runId);
      setMessage(created || existing ? `${created} sugestão(ões) nova(s) para revisar${existing ? ` e ${existing} já registrada(s)` : ""}.` : "Nenhuma decisão, convenção ou comando de validação foi encontrado nesta execução.");
    } catch (reason) { onError(errorText(reason, "Não foi possível sugerir memórias.")); }
    finally { setBusy(false); }
  }
  return <section aria-label="Sugestões de memória" className="project-memory-picker">
    <p>Reúna decisões, convenções e comandos de validação desta execução para revisar. Nada é enviado a um modelo nem aprovado sozinho.</p>
    <div className="project-brief-actions">
      <button type="button" className="secondary" disabled={busy} onClick={() => void suggest()}><Lightbulb size={14} aria-hidden="true" /> Sugerir memórias</button>
      <span role="status">{message}</span>
      {message && <a className="text-button" href={`#/projects/${encodeURIComponent(projectId)}/brief`}>Revisar na Memória</a>}
    </div>
  </section>;
}
