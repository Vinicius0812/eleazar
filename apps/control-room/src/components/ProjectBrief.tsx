import { useEffect, useId, useState, type FormEvent } from "react";
import { BookOpen, Check, Link2, RefreshCw, X } from "lucide-react";

import type { ControlRoomClient, ProjectBrief, ProjectBriefContent, Task } from "../services/contracts.js";
import { Select } from "./Select.js";
import "./project-brief.css";

const empty: ProjectBriefContent = { objective: "", decisions: "", nextSteps: "", sourceTaskIds: [] };
const fields = [
  { key: "objective", label: "Objetivo", description: "O que este projeto pretende alcançar?", max: 1_500 },
  { key: "decisions", label: "Decisões confirmadas", description: "O que já foi decidido e por quê?", max: 4_000 },
  { key: "nextSteps", label: "Próximos passos", description: "O que falta fazer ou esclarecer?", max: 3_000 },
] as const;

function errorText(reason: unknown, fallback: string) { return reason instanceof Error ? reason.message : fallback; }

export function ProjectBriefEditor({ client, projectId, tasks }: { client: ControlRoomClient; projectId: string; tasks: Task[] }) {
  const [revision, setRevision] = useState<string | null>(null);
  const [brief, setBrief] = useState<ProjectBriefContent>(empty);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadingCycle, setLoadingCycle] = useState(0);
  const [source, setSource] = useState("");

  useEffect(() => {
    let active = true;
    setLoading(true); setReady(false); setError(""); setFeedback(""); setSource("");
    if (!client.getProjectBrief || !client.saveProjectBrief) {
      setError("A memória ainda não está disponível neste Control Room."); setLoading(false);
      return;
    }
    void client.getProjectBrief(projectId).then((saved) => {
      if (!active) return;
      setRevision(saved?.revision ?? null); setBrief(saved ?? empty); setReady(true);
    }).catch((reason: unknown) => {
      if (active) setError(errorText(reason, "Não consegui carregar a memória."));
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [client, projectId, loadingCycle]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!client.saveProjectBrief || saving || !ready) return;
    setSaving(true); setFeedback(""); setError("");
    try {
      const { objective, decisions, nextSteps, sourceTaskIds } = brief;
      const saved = await client.saveProjectBrief(projectId, { objective, decisions, nextSteps, sourceTaskIds, expectedRevision: revision });
      setRevision(saved.revision); setBrief(saved); setFeedback("Memória salva.");
    } catch (reason) { setError(errorText(reason, "Não consegui salvar a memória.")); }
    finally { setSaving(false); }
  }

  return (
    <section className="project-brief-editor" aria-labelledby="project-memory-title">
      <h2 id="project-memory-title"><BookOpen size={19} aria-hidden="true" /> Memória do projeto</h2>
      <p>Registre o que precisa continuar valendo entre conversas. Nada daqui é enviado a um agente automaticamente.</p>
      {loading && <p role="status">Carregando memória…</p>}
      {error && <div className="project-brief-error"><p role="alert">{error}</p>
        <button type="button" className="text-button" disabled={loading || saving} onClick={() => setLoadingCycle((cycle) => cycle + 1)}>
          <RefreshCw size={14} aria-hidden="true" /> Recarregar versão salva
        </button>
      </div>}
      {ready && <form onSubmit={(event) => void save(event)}>
        <fieldset disabled={saving}>
          {fields.map(({ key, label, description, max }) => <label key={key}>
            <span>{label}</span>
            <textarea rows={key === "objective" ? 2 : 4} value={brief[key]} maxLength={max} placeholder={description} onChange={(event) => {
              const value = event.target.value;
              setBrief((previous) => ({ ...previous, [key]: value })); setFeedback("");
            }} />
          </label>)}
          <div className="project-brief-sources">
            <h3>Tarefas de origem</h3>
            <p>Links para sua consulta. Anexar a memória não envia o conteúdo das tarefas.</p>
            {brief.sourceTaskIds.length > 0 && <ul>{brief.sourceTaskIds.map((id) => <li key={id}>
              <a href={`#/tasks/${encodeURIComponent(id)}`}><Link2 size={14} aria-hidden="true" /> {tasks.find((task) => task.id === id)?.title ?? "Abrir tarefa"}</a>
              <button type="button" className="icon-button" aria-label={`Remover vínculo com ${tasks.find((task) => task.id === id)?.title ?? id}`}
                onClick={() => { setBrief((previous) => ({ ...previous, sourceTaskIds: previous.sourceTaskIds.filter((item) => item !== id) })); setFeedback(""); }}><X size={15} aria-hidden="true" /></button>
            </li>)}</ul>}
            <div className="project-brief-add">
              <label><span>Escolha uma tarefa para vincular</span><Select value={source} onChange={setSource} disabled={brief.sourceTaskIds.length >= 20} searchable
                searchLabel="Filtrar tarefas" emptyText="Nenhuma tarefa encontrada."
                options={[{ value: "", label: "Selecione uma tarefa…" }, ...tasks.filter((task) => !brief.sourceTaskIds.includes(task.id)).map((task) => ({ value: task.id, label: task.title }))]} /></label>
              <button type="button" className="secondary" disabled={!source || brief.sourceTaskIds.length >= 20} onClick={() => {
                if (tasks.some((task) => task.id === source)) setBrief((previous) => ({ ...previous, sourceTaskIds: [...previous.sourceTaskIds, source] }));
                setSource(""); setFeedback("");
              }}>Vincular</button>
            </div>
          </div>
        </fieldset>
        <div className="project-brief-actions">
          <button className="primary" type="submit" disabled={saving}><Check size={15} aria-hidden="true" /> {saving ? "Salvando…" : "Salvar memória"}</button>
          <span role="status">{feedback}</span>
        </div>
      </form>}
    </section>
  );
}

export interface ProjectBriefSelection { projectId: string; revision: string; }

/** Opens an on-demand preview of the exact text the user can choose to send with this request. */
export function ProjectBriefPicker({ client, projectId, selection, onSelectionChange }: {
  client: ControlRoomClient;
  projectId: string;
  selection: ProjectBriefSelection | null;
  onSelectionChange(selection: ProjectBriefSelection | null): void;
}) {
  const previewId = useId();
  const [open, setOpen] = useState(false);
  const [brief, setBrief] = useState<ProjectBrief | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const checked = selection?.projectId === projectId && selection?.revision === brief?.revision;

  useEffect(() => {
    if (!open || !client.getProjectBrief) return;
    let active = true;
    setBrief(null); setError(""); setLoading(true);
    void client.getProjectBrief(projectId).then((saved) => { if (active) setBrief(saved); })
      .catch((reason: unknown) => { if (active) setError(errorText(reason, "Não consegui carregar a memória.")); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [client, projectId, open]);

  if (!client.getProjectBrief) return null;
  return (
    <div className="project-brief-picker">
      <button type="button" className="text-button" aria-expanded={open} aria-controls={previewId} onClick={() => setOpen((value) => !value)}>
        <BookOpen size={15} aria-hidden="true" /> {selection?.projectId === projectId ? "Memória selecionada" : "Revisar memória do projeto"}
      </button>
      {selection?.projectId === projectId && <button type="button" className="text-button" onClick={() => onSelectionChange(null)}><X size={14} aria-hidden="true" /> Remover memória</button>}
      <div id={previewId} hidden={!open} className="project-brief-preview">
        {loading ? <p role="status">Carregando memória…</p>
          : error ? <p role="alert">{error}</p>
          : !brief || !fields.some(({ key }) => brief[key].length) ? <p>Não há texto salvo na <a href={`#/projects/${encodeURIComponent(projectId)}/brief`}>memória deste projeto</a>.</p>
          : <>
            <p>Confira o texto abaixo. Se você selecionar a memória, ele será enviado ao provedor junto desta mensagem. As tarefas de origem não são enviadas.</p>
            <p>Se a mensagem gerar propostas, elas ficam neste projeto e aguardam sua revisão antes de rodar.</p>
            <dl>{fields.map(({ key, label }) => brief[key] ? <div key={key}><dt>{label}</dt><dd>{brief[key]}</dd></div> : null)}</dl>
            <label className="project-brief-opt-in"><input type="checkbox" checked={checked}
              onChange={(event) => onSelectionChange(event.target.checked ? { projectId, revision: brief.revision } : null)} /> Usar nesta mensagem</label>
          </>}
      </div>
    </div>
  );
}
