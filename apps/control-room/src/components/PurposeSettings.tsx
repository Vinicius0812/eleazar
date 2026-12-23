import { useEffect, useState } from "react";
import type { ControlRoomClient, Project, ProviderStatus, Purpose, PurposeDefaults, PurposeScopes } from "../services/contracts.js";
import { describeChoice, purposes, supportsPurpose } from "../services/purpose-defaults.js";
import { PurposeFields } from "./PurposeFields.js";
import { Select } from "./Select.js";

const keys = Object.keys(purposes) as Purpose[];

export function PurposeSettings({ client, projects, providers }: { client: ControlRoomClient; projects: Project[]; providers: ProviderStatus[] }) {
  const [scope, setScope] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [retry, setRetry] = useState(0);
  const project = projects.find((item) => item.id === scope);
  const directory = (scope ? project : projects.find((item) => item.directories.length))?.directories[0];
  return <section className="settings-interface purpose-settings" aria-label="Padrões por finalidade">
    <h2>Padrões por finalidade</h2>
    <p>Uma escolha feita na operação tem prioridade sobre o projeto, que tem prioridade sobre o padrão global. Automático ignora o padrão herdado.</p>
    <label>Escopo<Select aria-label="Escopo dos padrões" value={scope} disabled={saving} searchable={projects.length > 8}
      options={[{ value: "", label: "Global" }, ...projects.map((item) => ({ value: item.id, label: item.name, description: item.path }))]}
      onChange={(next) => {
        if (next === scope || (dirty && !window.confirm("Descartar as mudanças não salvas deste escopo?"))) return;
        setDirty(false); setScope(next);
      }} /></label>
    <p>O Code usa estes padrões fora de Áreas. O Chat geral continua com Haiku.</p>
    {directory && <small>Catálogo de modelos da pasta <code>{directory.path}</code></small>}
    {scope && !project ? <p role="alert">Projeto indisponível.</p> :
      <DefaultsForm key={JSON.stringify([scope, retry])} client={client} providers={providers} projectId={scope || undefined}
        directoryId={directory?.id} saving={saving} setSaving={setSaving} dirty={dirty} setDirty={setDirty} retry={() => setRetry(retry + 1)} />}
  </section>;
}

function DefaultsForm({ client, projectId, providers, directoryId, saving, setSaving, dirty, setDirty, retry }: {
  client: ControlRoomClient; projectId: string | undefined; providers: ProviderStatus[]; directoryId: string | undefined;
  saving: boolean; setSaving(value: boolean): void; dirty: boolean; setDirty(value: boolean): void; retry(): void;
}) {
  const [saved, setSaved] = useState<PurposeScopes>();
  const [draft, setDraft] = useState<PurposeDefaults>({});
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const scope = projectId ? "project" : "global";
  useEffect(() => {
    let current = true;
    void client.getPurposeDefaults(projectId).then((value) => {
      if (current) { setSaved(value); setDraft(value[scope]); }
    }).catch((cause) => { if (current) setError(cause instanceof Error ? cause.message : "Falha ao consultar os padrões."); });
    return () => { current = false; };
  }, [client, projectId, scope]);

  if (!saved) return error ? <div role="alert">{error} <button className="secondary" onClick={retry}>Tentar novamente</button></div> : <p role="status">Carregando padrões…</p>;
  const issues = keys.flatMap((purpose) => {
    const value = draft[purpose];
    if (!value || value.provider === "auto") return [];
    const provider = providers.find((item) => item.provider === value.provider);
    if (!provider || !supportsPurpose(provider, purpose)) return [purposes[purpose] + " exige um provedor compatível e habilitado."];
    if (value.model !== null && (!value.model.trim() || value.model.length > 160 || /[\x00-\x1f\x7f]/.test(value.model))) return ["Confira o modelo para " + purposes[purpose] + "."];
    return [];
  });
  function update(next: PurposeDefaults) {
    setDraft(next); setNotice(""); setError("");
    setDirty(keys.some((key) => next[key]?.provider !== saved?.[scope][key]?.provider || next[key]?.model !== saved?.[scope][key]?.model));
  }
  async function save() {
    if (saving || !dirty || issues.length) return;
    setSaving(true); setError(""); setNotice("");
    try {
      const defaults: PurposeDefaults = {};
      for (const key of keys) {
        const entry = draft[key];
        if (entry) defaults[key] = { provider: entry.provider, model: entry.model?.trim() || null };
      }
      const next = await client.savePurposeDefaults(defaults, projectId);
      setSaved(next); setDraft(next[scope]); setDirty(false);
      setNotice(projectId ? "Padrões do projeto salvos." : "Padrões globais salvos.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Falha ao salvar os padrões."); }
    finally { setSaving(false); }
  }
  return <form className="purpose-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    {keys.map((purpose) => {
      const inherited = projectId ? saved.global[purpose] : undefined;
      const fallback = purpose === "conversation" ? "Padrão do Code" : "Automático";
      return <div key={purpose} className="purpose-row">
        <div><strong>{purposes[purpose]}</strong>
          <small>{projectId ? "Global" : "Sem configuração"} · {describeChoice(inherited, providers, fallback)}</small>
        </div>
        <PurposeFields client={client} providers={providers} directoryId={directoryId} purpose={purpose} value={draft[purpose]}
          disabled={saving} label={purposes[purpose]} placeholder={projectId ? "Herdar do global" : "Usar padrão atual"}
          onChange={(value) => { const next = { ...draft }; if (value) next[purpose] = value; else delete next[purpose]; update(next); }} />
      </div>;
    })}
    <div className="purpose-footer">
      {issues.map((issue) => <p role="alert" key={issue}>{issue}</p>)}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {dirty && <small>Alterações não salvas</small>}
      <div className="purpose-actions">
        <button className="primary" disabled={saving || !dirty || Boolean(issues.length)}>{saving ? "Salvando…" : "Salvar padrões"}</button>
        <button type="button" className="secondary" disabled={saving || !dirty} onClick={() => update(saved[scope])}>Desfazer alterações</button>
        <button type="button" className="text-button" disabled={saving || !Object.keys(draft).length} onClick={() => update({})}>
          {projectId ? "Herdar todos do global" : "Restaurar padrões"}</button>
      </div>
    </div>
  </form>;
}
