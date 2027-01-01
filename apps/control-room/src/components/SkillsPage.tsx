import { useEffect, useId, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import { FileText, Plus, Search, Trash2 } from "lucide-react";

import { Select } from "./Select.js";
import type { AgentProfile, Skill, SkillInput, SkillSource, Task } from "../services/contracts.js";
import { mayDiscardDraft, useCatalogDraft } from "../services/catalog-draft.js";
import { agentsUsing, openTasksUsing, usageLabel, type UsageFilter } from "../services/skill-usage.js";

export const skillSourceLabel: Record<SkillSource, string> = { eleazar: "Eleazar", claude: "Claude", codex: "Codex" };

/**
 * The Eleazar's skill catalog. Imported skills are copies: editing one here never touches the
 * original in Claude's or Codex's folder, and a later import keeps the edit.
 */
export function SkillsPage({ skills, agents, tasks, skillId, busy, catalogActions, onCreate, onUpdate, onDelete, onReload }: {
  skills: Skill[];
  /** Null while the links are unknown (not loaded, or the reading failed). */
  agents: AgentProfile[] | null;
  tasks: Task[];
  /** Skill of the address, opened on arrival. */
  skillId: string | null;
  busy: boolean;
  /** Export and import buttons of the whole catalog. */
  catalogActions?: ReactNode;
  onCreate(input: SkillInput): void;
  onUpdate(id: string, input: SkillInput): void;
  /** Asks for confirmation; the editor stays open until the skill really leaves the catalog. */
  onDelete(skill: Skill): void;
  onReload(): void;
}) {
  const [query, setQuery] = useState("");
  const [usage, setUsage] = useState<UsageFilter>("all");
  const [selectedId, setSelectedId] = useState<string | "new" | null>(skillId);
  const shownId = useRef<string | null>(null);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => { if (skillId) setSelectedId(skillId); }, [skillId]);

  const term = query.trim().toLocaleLowerCase();
  // Without the links there is nothing to filter by, and "no agent" would be a guess.
  const activeUsage = agents ? usage : "all";
  const visible = skills.filter((skill) => {
    const using = agents ? agentsUsing(skill.id, agents) : [];
    if (activeUsage !== "all" && (activeUsage === "used") !== using.length > 0) return false;
    return !term || `${skill.name} ${skill.description} ${skill.source} ${using.map((agent) => agent.name).join(" ")}`.toLocaleLowerCase().includes(term);
  });
  const selected = selectedId === "new" ? null : skills.find((skill) => skill.id === selectedId) ?? null;

  useEffect(() => {
    if (selected) { shownId.current = selected.id; return; }
    // The open skill was deleted: its editor closes and the keyboard goes back to the list.
    if (selectedId && selectedId === shownId.current) { shownId.current = null; setSelectedId(null); search.current?.focus(); }
  }, [selected, selectedId]);

  function choose(id: string) {
    if (id === selectedId || !mayDiscardDraft()) return;
    setSelectedId(id);
  }
  function openAgent(event: MouseEvent, skill: Skill) {
    // Another tab or window leaves this page as it is.
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!mayDiscardDraft()) { event.preventDefault(); return; }
    // Going back from the agent reopens this skill.
    window.history.replaceState(null, "", `#/skills/${encodeURIComponent(skill.id)}`);
  }

  return (
    <section className="catalog-page" aria-label="Skills">
      <div className="catalog-intro">
        <p>Skills são instruções no formato SKILL.md. O Eleazar as envia junto com o pedido, então funcionam com qualquer provedor. Escolha-as na tarefa ou vincule-as a um agente.</p>
        <div className="catalog-actions">
          {catalogActions}
          <button className="primary" disabled={busy} onClick={() => choose("new")}><Plus size={15} aria-hidden="true" /> Nova skill</button>
        </div>
      </div>
      <div className="catalog-layout">
        <div className="catalog-list">
          <label className="search"><Search size={16} aria-hidden="true" /><input ref={search} aria-label="Buscar skill" placeholder="Buscar por nome, origem ou agente…" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
          <Select<UsageFilter> aria-label="Filtrar por uso" className="catalog-usage-filter" value={activeUsage} disabled={!agents} onChange={setUsage}
            options={[{ value: "all", label: "Todos os usos" }, { value: "used", label: "Usadas por agentes" }, { value: "unused", label: "Sem agentes" }]} />
          {!agents && <p className="catalog-import-hint">Os vínculos com agentes não foram carregados. <button type="button" className="text-button" onClick={onReload}>Tentar de novo</button></p>}
          {skills.length > 0 && <p className="catalog-import-hint" role="status">{visible.length} de {skills.length} skill(s)</p>}
          {!skills.length && <div className="empty">Nenhuma skill ainda. Importe uma pasta ou um .zip de skills, ou crie uma.</div>}
          {skills.length > 0 && !visible.length && <div className="empty">Nenhuma skill corresponde aos filtros. <button type="button" className="text-button" onClick={() => { setQuery(""); setUsage("all"); search.current?.focus(); }}>Limpar filtros</button></div>}
          <ul aria-label="Skills cadastradas">
            {visible.map((skill) => (
              <li key={skill.id}>
                <button className={`catalog-item ${skill.id === selectedId ? "selected" : ""}`} aria-pressed={skill.id === selectedId} onClick={() => choose(skill.id)}>
                  <span className="catalog-item-title"><FileText size={14} aria-hidden="true" /> <strong>{skill.name}</strong><span className={`chip source-${skill.source}`}>{skillSourceLabel[skill.source]}</span></span>
                  {skill.description && <small>{skill.description}</small>}
                  <small>{usageLabel(skill.id, agents)}</small>
                </button>
              </li>
            ))}
          </ul>
        </div>
        <div className="catalog-editor">
          {selectedId !== "new" && !selected ? <div className="empty">Escolha uma skill para ver e editar o conteúdo.</div>
            : <SkillEditor key={selectedId} skill={selected} skills={skills} busy={busy} focusTitle={selectedId === skillId}
                impact={selected && ((id) => <SkillImpact id={id} skill={selected} agents={agents} tasks={tasks} onOpenAgent={(event) => openAgent(event, selected)} />)}
                onSave={(input) => selected ? onUpdate(selected.id, input) : onCreate(input)}
                onDelete={selected ? () => onDelete(selected) : undefined} />}
        </div>
      </div>
    </section>
  );
}

/** What depends on this skill, shown before any change to it. */
function SkillImpact({ id, skill, agents, tasks, onOpenAgent }: { id: string; skill: Skill; agents: AgentProfile[] | null; tasks: Task[]; onOpenAgent(event: MouseEvent): void }) {
  const using = agents ? agentsUsing(skill.id, agents) : [];
  const open = openTasksUsing(skill.id, tasks).length;
  return (
    <div className="catalog-impact" role="group" aria-label="Impacto desta skill">
      <strong>{usageLabel(skill.id, agents)}</strong>
      {using.length > 0 && <ul aria-label="Agentes que usam esta skill">
        {using.map((agent) => <li key={agent.id}><a href={`#/agents/${encodeURIComponent(agent.id)}`} onClick={onOpenAgent}>{agent.name}</a></li>)}
      </ul>}
      {open > 0 && <p>{open} tarefa(s) em aberto a escolheram diretamente.</p>}
      <p id={id}>{!agents ? "Não foi possível conferir os agentes. Salvar pode mudar o que eles recebem."
        : using.length || open ? "Salvar muda o que eles recebem nas novas rodadas. O histórico não muda." : "Salvar não afeta nenhum agente nem tarefa em aberto."}</p>
    </div>
  );
}

function SkillEditor({ skill, skills, busy, focusTitle, impact, onSave, onDelete }: {
  skill: Skill | null; skills: Skill[]; busy: boolean;
  focusTitle: boolean;
  impact: ((id: string) => ReactNode) | null;
  onSave(input: SkillInput): void; onDelete: (() => void) | undefined;
}) {
  const [name, setName] = useState(skill?.name ?? "");
  const [description, setDescription] = useState(skill?.description ?? "");
  const [content, setContent] = useState(skill?.content ?? "");
  const [outdated, setOutdated] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const loaded = useRef(skill);
  const impactId = useId();
  const shows = (item: Skill) => name.trim() === item.name.trim() && description.trim() === item.description.trim() && content.trim() === item.content.trim();
  const changed = skill ? !shows(skill) : Boolean(name.trim() || description.trim() || content.trim()) && !skills.some(shows);

  useCatalogDraft("skills", skill?.id ?? null, changed);
  // Only on arrival by the address, as the editor may be far below the list.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (focusTitle) title.current?.focus(); }, []);
  // An import may replace the open skill. What was typed is kept, but never saved over the new version unnoticed.
  useEffect(() => {
    const before = loaded.current;
    loaded.current = skill;
    if (!skill || !before || before.updatedAt === skill.updatedAt) return;
    if (shows(before) || shows(skill)) load(skill); else setOutdated(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skill]);

  function load(item: Skill) { setName(item.name); setDescription(item.description); setContent(item.content); setOutdated(false); }
  function submit(event: FormEvent) {
    event.preventDefault();
    onSave({ name, description, content });
  }
  return (
    <form className="catalog-form" onSubmit={submit} aria-label={skill ? `Editar ${skill.name}` : "Nova skill"}>
      <h2 ref={title} tabIndex={-1}>{skill ? skill.name : "Nova skill"}</h2>
      {skill?.sourcePath && <p className="catalog-origin">Cópia de <code>{skill.sourcePath}</code>{skill.supportFiles.length > 0 && <> · arquivos de apoio: {skill.supportFiles.join(", ")}</>}. Editar aqui não altera o original.</p>}
      {impact?.(impactId)}
      {outdated && skill && <div className="catalog-impact" role="alert">
        <p>Esta skill mudou no catálogo enquanto você editava. Salvar substitui a versão nova pelo seu texto.</p>
        <button type="button" className="secondary" onClick={() => { load(skill); title.current?.focus(); }}>Carregar versão atual</button>
      </div>}
      <label>Nome<input value={name} required maxLength={120} onChange={(event) => setName(event.target.value)} /></label>
      <label>Descrição<input value={description} maxLength={1000} placeholder="Quando usar esta skill" onChange={(event) => setDescription(event.target.value)} /></label>
      <label>Conteúdo<textarea className="catalog-content" value={content} required rows={18} spellCheck={false} onChange={(event) => setContent(event.target.value)} placeholder="# Nome da skill&#10;&#10;Passos, regras e exemplos que o agente deve seguir." /></label>
      <div className="form-actions">
        {onDelete && <button type="button" className="secondary danger" disabled={busy} onClick={onDelete}><Trash2 size={15} aria-hidden="true" /> Excluir</button>}
        <button className="primary" aria-describedby={impact ? impactId : undefined} disabled={busy || !name.trim() || !content.trim()}>{skill ? "Salvar skill" : "Criar skill"}</button>
      </div>
    </form>
  );
}
