import { useEffect, useState } from "react";
import type { ControlRoomClient, ExecutionCapability, ExecutionMode, ExecutionSettings as Settings, ExecutionSettingsView, Project, ProviderExecutionCapabilities } from "../services/contracts.js";
import { levelName, modeNames, resolveExecutionSettings, restrictedPolicyText, sameSettings, stateNames } from "../services/execution-settings.js";
import { SettingsScope } from "./SettingsScope.js";
import { Select } from "./Select.js";
import "./autonomy.css";
import "./purpose-defaults.css";
import "./execution-settings.css";

/** Select values: a level id gets a prefix so that it can never be read as one of the two fixed choices. */
const inherit = "";
const providerDefault = "default";
const levelPrefix = "level:";
const originNames = { project: "definido no projeto", global: "herdado do global", default: "sem escolha salva" };
const failure = (cause: unknown, fallback: string) => cause instanceof Error ? cause.message : fallback;

export function ExecutionSettings({ client, projects }: { client: ControlRoomClient; projects: Project[] }) {
  const [scope, setScope] = useState("");
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  return <section className="settings-interface autonomy-settings" aria-label="Modo e raciocínio">
    <h2>Modo e raciocínio</h2>
    <p>Valem para as próximas rodadas de tarefas nos provedores ACP. Rodadas em andamento não mudam. O chat, os turnos de texto das coordenações e as sugestões de edição e commit não usam estas escolhas.</p>
    <SettingsScope projects={projects} label="Escopo das configurações de execução" value={scope} disabled={saving} dirty={dirty}
      onChange={(next) => { setScope(next); setDirty(false); }} />
    {!client.getExecutionSettings || !client.saveExecutionSettings ? <p role="alert">Este servidor local não oferece estas configurações. Atualize e reinicie o Control Room.</p>
      : scope && !projects.some((item) => item.id === scope) ? <p role="alert">Projeto indisponível.</p>
      : <SettingsForm key={scope} client={client} projectId={scope || undefined} saving={saving} setSaving={setSaving} dirty={dirty} setDirty={setDirty} />}
  </section>;
}

function SettingsForm({ client, projectId, saving, setSaving, dirty, setDirty }: {
  client: ControlRoomClient; projectId: string | undefined;
  saving: boolean; setSaving(value: boolean): void; dirty: boolean; setDirty(value: boolean): void;
}) {
  const [view, setView] = useState<ExecutionSettingsView>();
  const [draft, setDraft] = useState<Settings>({});
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [checking, setChecking] = useState("");
  const [retry, setRetry] = useState(0);
  const scope = projectId ? "project" : "global";
  useEffect(() => {
    let current = true;
    setError("");
    client.getExecutionSettings!(projectId).then((result) => { if (current) { setView(result); setDraft(result[scope]); } },
      (cause) => { if (current) setError(failure(cause, "Falha ao consultar as configurações de execução.")); });
    return () => { current = false; };
  }, [client, projectId, scope, retry]);

  if (!view) return error ? <div role="alert">{error} <button type="button" className="secondary" onClick={() => setRetry(retry + 1)}>Tentar novamente</button></div>
    : <p role="status">Consultando configurações…</p>;

  const effective = projectId ? resolveExecutionSettings(view.global, draft) : resolveExecutionSettings(draft);
  const inheritedMode = view.global.mode ?? "standard";
  const restricted = effective.mode === "restricted";
  // Levels saved for a provider this host no longer has must stay visible, or they could not be removed.
  const missing = Object.keys(draft.thoughtLevels ?? {}).filter((id) => !view.providers.some((item) => item.provider === id));

  function update(next: Settings) {
    setDraft(next); setError(""); setNotice("");
    setDirty(!sameSettings(next, view![scope]));
  }
  function changeMode(mode: ExecutionMode | "") {
    const { mode: _previous, ...rest } = draft;
    update(mode ? { ...rest, mode } : rest);
  }
  function changeLevel(provider: string, choice: string) {
    const { thoughtLevels, ...rest } = draft;
    const levels = Object.fromEntries(Object.entries(thoughtLevels ?? {}).filter(([id]) => id !== provider));
    if (choice !== inherit) levels[provider] = choice === providerDefault ? null : choice.slice(levelPrefix.length);
    update(Object.keys(levels).length ? { ...rest, thoughtLevels: levels } : rest);
  }
  async function save() {
    if (saving || !dirty) return;
    setSaving(true); setError(""); setNotice("");
    try {
      const result = await client.saveExecutionSettings!(Object.keys(draft).length ? draft : null, projectId);
      setView(result); setDraft(result[scope]); setDirty(false);
      setNotice(projectId ? "Configurações do projeto salvas." : "Configurações globais salvas.");
    } catch (cause) { setError(failure(cause, "Não foi possível salvar as configurações.")); }
    finally { setSaving(false); }
  }
  /** Opens and closes one session, without a prompt. The draft stays as it is. */
  async function check(provider: string) {
    setChecking(provider); setError(""); setNotice("");
    try {
      await client.verifyProvider(provider);
      setView(await client.getExecutionSettings!(projectId));
    } catch (cause) { setError(failure(cause, "Não foi possível verificar o provedor.")); }
    finally { setChecking(""); }
  }

  return <form className="autonomy-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <label>Modo de execução<Select<ExecutionMode | ""> aria-label="Modo de execução" value={draft.mode ?? ""} disabled={saving} onChange={changeMode}
      options={[
        { value: "", label: projectId ? `Herdar do global · ${modeNames[inheritedMode]}` : "Sem escolha · Padrão" },
        { value: "standard", label: modeNames.standard, description: "O agente pode editar conforme as permissões da rodada." },
        { value: "restricted", label: modeNames.restricted, description: "Usa a política mais restrita do provedor e recusa todas as permissões." }
      ]} /></label>
    {projectId && draft.mode === "standard" && view.global.mode === "restricted" && <p className="autonomy-warning">
      Este projeto deixa de seguir o modo restrito do global. As tarefas dele poderão editar arquivos conforme as permissões da rodada.</p>}
    {restricted && <div className="autonomy-warning">
      <p>Tarefas de Área são recusadas no modo restrito, porque usam uma política própria por arquivo.</p>
      {view.autonomyActive && <p>Há um perfil de autonomia ativo neste escopo. Os dois não funcionam juntos e as tarefas serão recusadas até você remover um deles.</p>}
      {!projectId && <p>Projetos com perfil de autonomia próprio também terão as tarefas recusadas.</p>}
      {view.providers.length > 0 && view.providers.every((item) => item.restricted.state === "unavailable") && <p>Nenhum provedor oferece o modo restrito. As tarefas ficarão bloqueadas.</p>}
    </div>}
    <section className="autonomy-effective" aria-label="Resultado das configurações">
      <h3>{dirty ? "Prévia após salvar" : "Em vigor"} · {modeNames[effective.mode]}</h3>
      <p>Modo {originNames[effective.modeOrigin]}.</p>
      {Object.entries(effective.thoughtLevels).length > 0 && <ul className="autonomy-paths">{Object.entries(effective.thoughtLevels).map(([id, { value, origin }]) => {
        const provider = view.providers.find((item) => item.provider === id);
        return <li key={id}>{provider?.label ?? id}: {levelName(provider, value)} ({originNames[origin]})</li>;
      })}</ul>}
    </section>
    <h3>Provedores</h3>
    <p>Os níveis são os anunciados pela última sessão aberta, com o modelo padrão. Outro modelo pode ter níveis diferentes. Se a sessão da rodada não confirmar o modo ou o nível escolhido, ela falha antes de enviar o pedido.</p>
    {!view.providers.length && <p>Lista de provedores indisponível.</p>}
    {view.providers.map((item) => <ProviderFields key={item.provider} item={item} draft={draft} inherited={projectId ? view.global : undefined}
      disabled={saving} checking={checking} onLevel={(value) => changeLevel(item.provider, value)} onCheck={() => void check(item.provider)} />)}
    {missing.map((id) => <p key={id}>Nível salvo para {id}, que não está registrado neste servidor.{" "}
      <button type="button" className="text-button" disabled={saving} onClick={() => changeLevel(id, inherit)}>Remover nível de {id}</button></p>)}
    <div className="purpose-footer">
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {dirty && <small>Alterações não salvas</small>}
      <div className="purpose-actions">
        <button className="primary" disabled={saving || !dirty}>{saving ? "Salvando…" : "Salvar configurações"}</button>
        <button type="button" className="secondary" disabled={saving || !dirty} onClick={() => update(view[scope])}>Descartar alterações</button>
        <button type="button" className="text-button" disabled={saving || !Object.keys(draft).length} onClick={() => update({})}>
          {projectId ? "Restaurar herança" : "Restaurar padrões"}</button>
      </div>
    </div>
  </form>;
}

function ProviderFields({ item, draft, inherited, disabled, checking, onLevel, onCheck }: {
  item: ProviderExecutionCapabilities; draft: Settings;
  /** Global choices when a project is being edited. */
  inherited: Settings | undefined;
  disabled: boolean; checking: string; onLevel(value: string): void; onCheck(): void;
}) {
  const choice = (settings: Settings | undefined) => settings?.thoughtLevels && Object.hasOwn(settings.thoughtLevels, item.provider)
    ? settings.thoughtLevels[item.provider] : undefined;
  const saved = choice(draft);
  const { options, state, current, model } = item.thoughtLevel;
  const listed = options.some((option) => option.id === saved);
  return <fieldset className="execution-provider">
    <legend>{item.label}{item.enabled ? "" : " (desativado)"}</legend>
    <label>Nível de raciocínio<Select aria-label={`Nível de raciocínio de ${item.label}`} disabled={disabled} searchable={options.length > 8}
      value={saved === undefined ? inherit : saved === null ? providerDefault : levelPrefix + saved} onChange={onLevel}
      options={[
        { value: inherit, label: inherited ? `Herdar do global · ${levelName(item, choice(inherited) ?? null)}` : "Sem escolha · Padrão do provedor" },
        { value: providerDefault, label: "Padrão do provedor", ...(current ? { description: `Anunciado: ${levelName(item, current)}` } : {}) },
        ...options.map((option) => ({ value: levelPrefix + option.id, label: option.name })),
        // Kept visible so that a saved choice is never replaced without the operator noticing.
        ...(typeof saved === "string" && !listed ? [{ value: levelPrefix + saved, label: saved,
          description: state === "unknown" ? "Ainda não conferido com o provedor" : "Não anunciado na última verificação" }] : [])
      ]} /></label>
    {typeof saved === "string" && !listed && state !== "unknown" && <p className="autonomy-warning">
      {item.label} não anunciou o nível {saved}{model ? ` com o modelo ${model}` : ""}. As tarefas que dependem dele falham antes do envio.</p>}
    <dl>
      <Capability name="Modo restrito" value={item.restricted} detail={restrictedPolicyText(item)} />
      <Capability name="Nível de raciocínio" value={item.thoughtLevel} detail={options.length ? `${options.map((option) => option.name).join(", ")}${model ? ` · modelo ${model}` : ""}` : ""} />
      <Capability name="Tarefas de Área" value={item.area} detail={item.area.state === "available" ? "Somente no modo padrão." : ""} />
      <Capability name="Chat em grupo" value={item.group} detail="" />
    </dl>
    <small>{item.checkedAt ? `Última verificação: ${new Date(item.checkedAt).toLocaleString("pt-BR")}` : "Sem verificação recente."}</small>
    <button type="button" className="secondary" disabled={disabled || Boolean(checking) || !item.enabled} aria-label={`Verificar ${item.label}`} onClick={onCheck}>
      {checking === item.provider ? "Verificando…" : "Verificar conexão"}</button>
  </fieldset>;
}

function Capability({ name, value, detail }: { name: string; value: ExecutionCapability; detail: string }) {
  return <div><dt>{name}</dt><dd><strong>{stateNames[value.state]}</strong>
    {value.reason && <small>{value.reason}</small>}
    {detail && <small>{detail}</small>}</dd></div>;
}
