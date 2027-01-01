import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Bot, Plus, Trash2 } from "lucide-react";

import { AgentGlyph } from "./AgentGlyph.js";
import { Select } from "./Select.js";
import { skillSourceLabel } from "./SkillsPage.js";
import { mayDiscardDraft, useCatalogDraft } from "../services/catalog-draft.js";
import type { AgentProfile, AgentProfileInput, ProviderStatus, Skill } from "../services/contracts.js";

/** Reusable agents: a role, standing instructions and skills, run by the preferred provider or by Automático. */
export function AgentsPage({ agents, skills, providers, agentId, busy, onCreate, onUpdate, onDelete, catalogActions }: {
  /** Agent of the address, opened on arrival. */
  agentId: string | null;
  /** Export and import buttons of the whole catalog. */
  catalogActions?: ReactNode;
  agents: AgentProfile[];
  skills: Skill[];
  providers: ProviderStatus[];
  busy: boolean;
  onCreate(input: AgentProfileInput): void;
  onUpdate(id: string, input: AgentProfileInput): void;
  onDelete(agent: AgentProfile): void;
}) {
  const [selectedId, setSelectedId] = useState<string | "new" | null>(agentId);
  useEffect(() => { if (agentId) setSelectedId(agentId); }, [agentId]);
  const selected = selectedId === "new" ? null : agents.find((agent) => agent.id === selectedId) ?? null;
  function choose(id: string) { if (id !== selectedId && mayDiscardDraft()) setSelectedId(id); }
  const providerLabel = (id: string | null) => id ? providers.find((item) => item.provider === id)?.label ?? id : "Automático";
  return (
    <section className="catalog-page" aria-label="Agentes">
      <div className="catalog-intro">
        <p>Um agente reúne função, instruções permanentes e skills. Escolha-o na tarefa para aplicar essas orientações. Se você deixar a execução no Automático, o Eleazar usa o provedor preferido do agente quando houver um.</p>
        <div className="catalog-actions">{catalogActions}<button className="primary" disabled={busy} onClick={() => choose("new")}><Plus size={15} aria-hidden="true" /> Novo agente</button></div>
      </div>
      <div className="catalog-layout">
        <div className="catalog-list">
          {!agents.length && <div className="empty">Nenhum agente cadastrado. Crie um, como "Revisor" ou "Implementador", e vincule as skills que ele deve seguir.</div>}
          <ul aria-label="Agentes cadastrados">
            {agents.map((agent) => (
              <li key={agent.id}>
                <button className={`catalog-item ${agent.id === selectedId ? "selected" : ""}`} aria-pressed={agent.id === selectedId} onClick={() => choose(agent.id)}>
                  <span className="catalog-item-title">{agent.provider ? <AgentGlyph provider={agent.provider} /> : <Bot size={14} aria-hidden="true" />} <strong>{agent.name}</strong>
                    <span className="chip">{providerLabel(agent.provider)}{agent.model ? ` · ${agent.model}` : ""}</span></span>
                  {agent.role && <small>{agent.role}</small>}
                  {agent.skillIds.length > 0 && <small>{agent.skillIds.length} skill{agent.skillIds.length === 1 ? "" : "s"}: {agent.skillIds.map((id) => skills.find((skill) => skill.id === id)?.name).filter(Boolean).join(", ")}</small>}
                </button>
              </li>
            ))}
          </ul>
        </div>
        <div className="catalog-editor">
          {/* The editor stays open until the agent really leaves the catalog, so cancelling the deletion loses nothing. */}
          {selectedId !== "new" && !selected ? <div className="empty">Escolha um agente para editar ou crie um novo.</div>
            : <AgentEditor key={selectedId} agent={selected} agents={agents} skills={skills} providers={providers} busy={busy} focusTitle={selectedId === agentId}
                onSave={(input) => selected ? onUpdate(selected.id, input) : onCreate(input)}
                onDelete={selected ? () => onDelete(selected) : undefined} />}
        </div>
      </div>
    </section>
  );
}

function AgentEditor({ agent, agents, skills, providers, busy, focusTitle, onSave, onDelete }: {
  agent: AgentProfile | null; agents: AgentProfile[]; skills: Skill[]; providers: ProviderStatus[]; busy: boolean; focusTitle: boolean;
  onSave(input: AgentProfileInput): void; onDelete: (() => void) | undefined;
}) {
  const [name, setName] = useState(agent?.name ?? "");
  const [role, setRole] = useState(agent?.role ?? "");
  const [instructions, setInstructions] = useState(agent?.instructions ?? "");
  const [provider, setProvider] = useState(agent?.provider ?? "");
  const [model, setModel] = useState(agent?.model ?? "");
  const [skillIds, setSkillIds] = useState<string[]>(agent?.skillIds ?? []);
  const [filter, setFilter] = useState("");
  const [outdated, setOutdated] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const loaded = useRef(agent);
  const shows = (item: AgentProfile) => name.trim() === item.name.trim() && role.trim() === item.role.trim() && instructions.trim() === item.instructions.trim()
    && provider === (item.provider ?? "") && (provider ? model.trim() : "") === (item.model ?? "") && [...skillIds].sort().join() === [...item.skillIds].sort().join();
  const changed = agent ? !shows(agent) : Boolean(name.trim() || role.trim() || instructions.trim() || provider || skillIds.length) && !agents.some(shows);
  useCatalogDraft("agents", agent?.id ?? null, changed);
  // An import or a deleted skill may change the open agent. What was typed is kept, but never saved over the new version unnoticed.
  useEffect(() => {
    const before = loaded.current;
    loaded.current = agent;
    if (!agent || !before || before.updatedAt === agent.updatedAt) return;
    if (shows(before) || shows(agent)) load(agent); else setOutdated(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent]);
  function load(item: AgentProfile) {
    setName(item.name); setRole(item.role); setInstructions(item.instructions); setProvider(item.provider ?? ""); setModel(item.model ?? "");
    setSkillIds(item.skillIds); setOutdated(false);
  }
  // Only on arrival by the address, as the editor may be far below the list.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (focusTitle) title.current?.focus(); }, []);
  const models = providers.find((item) => item.provider === provider)?.verification?.models ?? [];
  function submit(event: FormEvent) {
    event.preventDefault();
    onSave({ name, role, instructions, skillIds, provider: provider || null, model: provider && model.trim() ? model.trim() : null });
  }
  const term = filter.trim().toLocaleLowerCase();
  return (
    <form className="catalog-form" onSubmit={submit} aria-label={agent ? `Editar ${agent.name}` : "Novo agente"}>
      <h2 ref={title} tabIndex={-1}>{agent ? agent.name : "Novo agente"}</h2>
      {outdated && agent && <div className="catalog-impact" role="alert">
        <p>Este agente mudou no catálogo enquanto você editava. Salvar substitui a versão nova pelo que está aqui.</p>
        <button type="button" className="secondary" onClick={() => { load(agent); title.current?.focus(); }}>Carregar versão atual</button>
      </div>}
      <label>Nome<input value={name} required maxLength={80} placeholder="Revisor" onChange={(event) => setName(event.target.value)} /></label>
      <label>Função<input value={role} maxLength={200} placeholder="Revisa código com foco em riscos e testes" onChange={(event) => setRole(event.target.value)} /></label>
      <label>Instruções permanentes<textarea value={instructions} rows={7} maxLength={20000} placeholder="Como este agente trabalha, o que nunca faz, como relata o resultado." onChange={(event) => setInstructions(event.target.value)} /></label>
      <div className="composer-target">
        <label>Provedor preferido
          <Select value={provider} onChange={(value) => { setProvider(value); setModel(""); }}
            options={[{ value: "", label: "Automático" }, ...providers.map((item) => ({ value: item.provider, label: item.label }))]} />
        </label>
        <label>Modelo
          <input value={model} list="agent-models" disabled={!provider} placeholder={provider ? "Padrão do provedor" : "Escolha um provedor"} onChange={(event) => setModel(event.target.value)} />
          <datalist id="agent-models">{models.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</datalist>
        </label>
      </div>
      <fieldset className="task-scope catalog-skills">
        <legend>Skills deste agente ({skillIds.length})</legend>
        {skills.length > 8 && <input className="explorer-filter" type="search" value={filter} placeholder="Filtrar skills…" aria-label="Filtrar skills" onChange={(event) => setFilter(event.target.value)} />}
        {!skills.length && <small>Nenhuma skill cadastrada ainda. Importe ou crie na tela Skills.</small>}
        <div className="catalog-skill-options">
          {skills.filter((skill) => !term || skill.name.toLocaleLowerCase().includes(term) || skillIds.includes(skill.id)).map((skill) => (
            <label key={skill.id} className="scope-option" title={skill.description}>
              <input type="checkbox" checked={skillIds.includes(skill.id)} onChange={(event) => setSkillIds((current) => event.target.checked ? [...current, skill.id] : current.filter((id) => id !== skill.id))} />
              {skill.name} <span className={`chip source-${skill.source}`}>{skillSourceLabel[skill.source]}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="form-actions">
        {onDelete && <button type="button" className="secondary danger" disabled={busy} onClick={onDelete}><Trash2 size={15} aria-hidden="true" /> Excluir</button>}
        <button className="primary" disabled={busy || !name.trim()}>{agent ? "Salvar agente" : "Criar agente"}</button>
      </div>
    </form>
  );
}
