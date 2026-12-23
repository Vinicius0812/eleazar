import { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import type { AutonomyAction, AutonomyDecision, AutonomyPath, AutonomyPolicy, AutonomyScopes, ControlRoomClient, Project, ProjectArea, ProviderStatus } from "../services/contracts.js";
import { actionNames, decisions, operations, pathError, pathNames, previewAreaPolicy, previewPolicy, profileNames } from "../services/autonomy.js";
import { SettingsScope } from "./SettingsScope.js";
import { Select } from "./Select.js";
import "./autonomy.css";

const profiles = [
  { value: "supervised", label: profileNames.supervised, description: "Permite ler e pede autorização para criar e editar." },
  { value: "automatic", label: profileNames.automatic, description: "Permite ler, criar e editar dentro dos limites." },
  { value: "advanced", label: profileNames.advanced, description: "Personaliza as regras e mantém os caminhos herdados." },
] as const;
const accessOptions = (Object.keys(pathNames) as AutonomyPath["access"][]).map((value) => ({ value, label: pathNames[value] }));
const decisionOptions = (Object.keys(decisions) as AutonomyDecision[]).map((value) => ({ value, label: decisions[value] }));

function Paths({ paths }: { paths: AutonomyPath[] }) {
  return <ul className="autonomy-paths">{paths.map((item) => <li key={item.path}><code>{item.path}</code> · {pathNames[item.access]}</li>)}</ul>;
}

export function AutonomySettings({ client, projects, providers }: { client: ControlRoomClient; projects: Project[]; providers: ProviderStatus[] }) {
  const [scope, setScope] = useState("");
  const [areaId, setAreaId] = useState("");
  const [areas, setAreas] = useState<ProjectArea[]>([]);
  const [areaError, setAreaError] = useState("");
  useEffect(() => {
    let active = true;
    setAreas([]); setAreaError("");
    if (scope && client.listProjectAreas) void client.listProjectAreas(scope).then((items) => { if (active) setAreas(items); },
      () => { if (active) setAreaError("Não foi possível consultar as Áreas deste projeto."); });
    return () => { active = false; };
  }, [client, scope]);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  return <section className="settings-interface autonomy-settings" aria-label="Autonomia e permissões">
    <h2>Autonomia e permissões</h2>
    <p>Controle o acesso a arquivos nas próximas rodadas de tarefas. Os perfis não limitam suas ações manuais nem as consultas sem ferramentas.</p>
    <SettingsScope projects={projects} label="Escopo da autonomia" value={scope} disabled={saving} dirty={dirty}
      onChange={(next) => { setScope(next); setAreaId(""); setDirty(false); }} />
    {scope && <label>Área<Select aria-label="Área da autonomia" value={areaId} disabled={saving} searchable={areas.length > 8}
      options={[{ value: "", label: "Projeto inteiro" }, ...areas.map((area) => ({ value: area.id, label: area.name, description: area.path }))]}
      onChange={(next) => { if (next !== areaId && (!dirty || window.confirm("Descartar as mudanças não salvas deste escopo?"))) { setAreaId(next); setDirty(false); } }} /></label>}
    {areaError && <p role="alert">{areaError}</p>}
    {scope && !projects.some((item) => item.id === scope) ? <p role="alert">Projeto indisponível.</p> :
      areaId && !areas.some((area) => area.id === areaId) ? <p role="alert">Área indisponível.</p> :
      <PolicyForm key={`${scope}:${areaId}`} client={client} projectId={scope || undefined} area={areas.find((item) => item.id === areaId)} providers={providers}
        saving={saving} setSaving={setSaving} dirty={dirty} setDirty={setDirty} />}
  </section>;
}

function PolicyForm({ client, projectId, area, providers, saving, setSaving, dirty, setDirty }: {
  client: ControlRoomClient; projectId: string | undefined; area: ProjectArea | undefined; providers: ProviderStatus[];
  saving: boolean; setSaving(value: boolean): void; dirty: boolean; setDirty(value: boolean): void;
}) {
  const [data, setData] = useState<AutonomyScopes>();
  const [draft, setDraft] = useState<AutonomyPolicy | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [retry, setRetry] = useState(0);
  const scope = area ? "area" : projectId ? "project" : "global";
  useEffect(() => {
    let current = true;
    setError("");
    void client.getAutonomy(projectId, area?.id).then((result) => {
      if (current) { setData(result); setDraft(result[scope] ?? null); }
    }).catch((reason) => { if (current) setError(reason instanceof Error ? reason.message : "Falha ao consultar a autonomia."); });
    return () => { current = false; };
  }, [client, projectId, area?.id, retry, scope]);

  if (!data) return error ? <div role="alert">{error} <button className="secondary" onClick={() => setRetry(retry + 1)}>Tentar novamente</button></div>
    : <p role="status">Consultando permissões…</p>;

  const inherited = previewPolicy(data.project, data.global);
  const parent = area ? inherited : projectId ? data.global : null;
  const base = previewPolicy(parent ?? { profile: "supervised", rules: {}, paths: [] })!;
  const effective = dirty ? area ? previewAreaPolicy(draft, inherited, area.path) : previewPolicy(draft, parent) : data.effective;
  const issues = draft?.paths.map((_, index, paths) => pathError(paths, index)) ?? [];
  const compatible = providers.filter((item) => item.supportsAutonomy && item.roles.implementer && (!area || item.areaExecution));
  const available = compatible.filter((item) => item.available && item.authenticated !== false && item.preferences.enabled);
  const defaultLabel = area ? "Herdar do projeto/global" : projectId ? "Herdar do global" : "Sem perfil";
  const update = (value: AutonomyPolicy | null) => {
    setDraft(value); setError(""); setNotice("");
    setDirty(JSON.stringify(data[scope] ?? null) !== JSON.stringify(value));
  };
  function changeRule(action: AutonomyAction, choice: AutonomyDecision | "") {
    if (!draft) return;
    const rules = { ...draft.rules };
    if (choice) rules[action] = choice; else delete rules[action];
    update({ ...draft, rules });
  }
  function changePath(index: number, patch: Partial<AutonomyPath>) {
    if (draft) update({ ...draft, paths: draft.paths.map((item, i) => i === index ? { ...item, ...patch } : item) });
  }
  async function save() {
    if (!dirty || saving || issues.some(Boolean)) return;
    setSaving(true); setError(""); setNotice("");
    try {
      const result = await (area ? client.saveAutonomy(draft, projectId, area.id) : client.saveAutonomy(draft, projectId));
      setData(result); setDraft(result[scope] ?? null); setDirty(false);
      setNotice(area ? "Restrições da Área salvas." : projectId ? "Permissões do projeto salvas." : "Permissões globais salvas.");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Não foi possível salvar as permissões."); }
    finally { setSaving(false); }
  }
  return <form className="autonomy-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    {area && <p>Área <strong>{area.name}</strong> · <code>{area.path}</code>. Caminhos abaixo são relativos à raiz desta Área. As regras locais só podem reduzir o acesso herdado.</p>}
    <label>{area ? "Restrições adicionais" : "Perfil de autonomia"}<Select<AutonomyPolicy["profile"] | ""> aria-label={area ? "Restrições adicionais da Área" : "Perfil de autonomia"} value={draft?.profile ?? ""} disabled={saving}
      options={[{ value: "", label: defaultLabel, description: parent ? profileNames[parent.profile] : "Mantém o comportamento anterior." }, ...profiles]}
      onChange={(profile) => {
        if (profile === (draft?.profile ?? "")) return;
        update(profile ? { profile, rules: {}, paths: draft?.paths ?? [] } : null);
      }} /></label>
    {parent && <p>Perfil herdado · {profileNames[parent.profile]}{area ? " · projeto/global" : " · global"}</p>}
    {area && draft && draft.profile !== "advanced" && <p className="autonomy-warning">As restrições desta Área são adicionais. Mesmo em Automático, uma regra herdada que exige revisão ou bloqueia uma ação continua valendo.</p>}
    {!area && parent && draft && draft.profile !== "advanced" && <div className="autonomy-warning">
      <strong>Este perfil substitui as regras globais neste projeto.</strong>
      {parent.paths.length > 0 && <><p>Estas restrições globais deixam de ser herdadas. Para mantê-las, escolha Avançado ou adicione-as neste projeto.</p>
        <Paths paths={parent.paths} /></>}
    </div>}
    {draft?.profile === "advanced" && <>
      <div className="autonomy-grid">{operations.map((action) => <label key={action}>{actionNames[action]}
        <Select<AutonomyDecision | ""> aria-label={actionNames[action]} disabled={saving} value={draft.rules[action] ?? ""}
          options={[{ value: "", label: "Herdar · " + decisions[base.rules[action]] }, ...decisionOptions]}
          onChange={(next) => changeRule(action, next)} /></label>)}</div>
      <small>As regras sem escolha própria seguem o perfil {area ? "herdado do projeto/global" : parent ? "global" : "Supervisionado"}. Na Área, uma escolha mais permissiva não eleva o acesso herdado.</small>
      {!area && parent && parent.paths.length > 0 && <div><strong>Caminhos herdados do global</strong>
        <Paths paths={parent.paths} /><small>Prevalece a restrição mais forte quando o caminho se repete.</small></div>}
    </>}
    {draft && <div className="autonomy-limits">
      <h3>Restrições por caminho</h3>
      <p>Use um arquivo ou pasta relativo à raiz {area ? "da Área" : "da tarefa"}, com barras / e sem curingas. As restrições só podem reduzir o acesso.</p>
      {draft.paths.map((item, index) => <div key={index} className="autonomy-path">
        <label>Caminho {index + 1}<input placeholder="Ex. src/config" value={item.path} disabled={saving} aria-invalid={!!issues[index]}
          onChange={(event) => changePath(index, { path: event.target.value })} /></label>
        <label>Acesso<Select aria-label={"Acesso " + (index + 1)} options={accessOptions} disabled={saving} value={item.access}
          onChange={(access) => changePath(index, { access })} /></label>
        <button type="button" className="secondary" aria-label={"Remover caminho " + (index + 1)} disabled={saving}
          onClick={() => update({ ...draft, paths: draft.paths.filter((_, i) => i !== index) })}><Trash2 size={16} /></button>
        {issues[index] && <small role="alert">{issues[index]}</small>}
      </div>)}
      <button type="button" className="secondary" disabled={saving || draft.paths.length >= 100}
        onClick={() => update({ ...draft, paths: [...draft.paths, { path: "", access: "read-only" }] })}><Plus size={16} /> Adicionar caminho</button>
    </div>}
    <section className="autonomy-effective" aria-label="Permissões efetivas">
      <h3>{dirty ? "Prévia após salvar" : "Permissões efetivas"} · {effective ? profileNames[effective.profile] : "Sem perfil"}</h3>
      {effective ? <>
        <dl className="autonomy-grid">{operations.map((action) => <div key={action}>
          <dt>{actionNames[action]}</dt><dd>{decisions[effective.rules[action]]}</dd></div>)}</dl>
        {effective.paths.length > 0 && <Paths paths={effective.paths} />}
        <p>Na execução com edição, o perfil bloqueia comandos, internet, exclusões e publicação pelo agente. Cada rodada usa uma sessão nova.{area && " A Área também limita o agente à própria pasta."}</p>
        {!!effective.paths.length && <p>Com restrições de caminho, pastas de trabalho sobrepostas impedem a execução.</p>}
      </> : <p>As tarefas seguem as permissões do provedor e a aprovação de edições escolhida para a rodada.</p>}
    </section>
    <div className="autonomy-providers">
      <h3>Compatibilidade dos provedores</h3>
      <p>Com um perfil ativo, somente provedores compatíveis {area ? "com execução em Área" : ""} podem executar tarefas.{area && " A consulta da Área segue sem ferramentas."}</p>
      {providers.map((item) => <div key={item.provider}><strong>{item.label}</strong> <span>{!compatible.includes(item) ? "Incompatível"
        : !item.preferences.enabled ? "Compatível, desativado" : !item.available ? "Compatível, indisponível" : item.authenticated === false ? "Compatível, falta entrar" : "Compatível"}</span></div>)}
      {!providers.length && <p>Lista de provedores indisponível.</p>}
      {!!providers.length && effective && !available.length && <p className="autonomy-warning">Nenhum provedor compatível disponível. As tarefas ficarão bloqueadas.</p>}
    </div>
    <div className="purpose-footer">
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {dirty && <small>Alterações não salvas</small>}
      <div className="purpose-actions">
        <button className="primary" disabled={saving || !dirty || issues.some(Boolean)}>{saving ? "Salvando…" : "Salvar permissões"}</button>
        <button type="button" className="secondary" disabled={saving || !dirty} onClick={() => update(data[scope] ?? null)}>Descartar alterações</button>
        <button type="button" className="text-button" disabled={saving || !draft} onClick={() => update(null)}>
          {projectId ? "Restaurar herança" : "Remover perfil global"}</button>
      </div>
    </div>
  </form>;
}
