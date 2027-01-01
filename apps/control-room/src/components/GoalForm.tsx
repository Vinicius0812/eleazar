import { useEffect, useRef, useState, type FormEvent } from "react";

import type { GoalCompatibility } from "../../../../src/core/goal-compatibility.js";
import { completeGoalNight, type GoalNightSettings } from "../../../../src/core/goal-night.js";
import {
  goalActions, goalPermissionMatrix, goalPresetIds, goalPresets, guardedGoalActions, implementedGoalActions, type GoalPermissionChoice, type GoalPermissionMatrix, type GoalPresetId
} from "../../../../src/core/goal-permissions.js";
import type { Goal, GoalAutonomyProfile, GoalCriterion } from "../../../../src/core/goal-types.js";
import type { ProjectAreaStatus } from "../../../../src/core/project-area.js";
import { routingStrategies } from "../../../../src/core/routing-intelligence-types.js";
import type { ControlRoomClient, Priority, Project, ProviderStatus, RoutingStrategy } from "../services/contracts.js";
import type { GoalClient, GoalDefinitionInput } from "../services/goal-client.js";
import { cleanCriteria, GoalCriteriaFields } from "./GoalCriteriaFields.js";
import { actionLabel, goalFailure, permissionLabel, priorityLabel } from "./goal-labels.js";
import { strategies } from "./routing-labels.js";
import { Select } from "./Select.js";

const limitFields = [
  { key: "maxTokens", label: "Tokens no total", max: 1_000_000_000 },
  { key: "maxAttempts", label: "Tentativas no total", max: 1_000 },
  { key: "maxStepsWithoutProgress", label: "Etapas seguidas sem progresso", max: 100 }
] as const;
const profiles: Array<{ value: GoalAutonomyProfile; label: string }> = [{ value: "supervised", label: "Supervisionada" }, { value: "automatic", label: "Automática" }, { value: "advanced", label: "Avançada" }];
type Preset = GoalPresetId | "custom" | "";

/** `datetime-local` has no time zone: it is the clock of whoever types. */
function localInput(value: Date): string {
  return new Date(value.getTime() - value.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function GoalForm({ client, api, goal, projects, providers, providersError, onSaved, onCancel }: {
  client: ControlRoomClient; api: GoalClient; /** Null creates a new one. */ goal: Goal | null; projects: Project[]; providers: ProviderStatus[]; providersError: string;
  onSaved(goal: Goal): void; onCancel(): void;
}) {
  // Whatever is read while the form is open does not change what is being edited.
  const [base] = useState(goal);
  const saved = base?.definition;
  const [title, setTitle] = useState(saved?.title ?? "");
  const [objective, setObjective] = useState(saved?.objective ?? "");
  const [projectId, setProjectId] = useState(saved?.projectId ?? projects[0]?.id ?? "");
  const [areaIds, setAreaIds] = useState<string[]>(saved?.areaIds ?? []);
  const [areas, setAreas] = useState<ProjectAreaStatus[]>([]);
  const [priority, setPriority] = useState<Priority>(saved?.priority ?? "normal");
  const [criteria, setCriteria] = useState<GoalCriterion[]>(saved?.criteria ?? [{ id: "criterio-1", description: "", kind: "operator_review" }]);
  const [deadline, setDeadline] = useState(() => localInput(saved ? new Date(saved.limits.deadline) : new Date(Date.now() + 7 * 86_400_000)));
  const [limits, setLimits] = useState(() => ({ maxTokens: String(saved?.limits.maxTokens ?? 200_000), maxAttempts: String(saved?.limits.maxAttempts ?? 10),
    maxStepsWithoutProgress: String(saved?.limits.maxStepsWithoutProgress ?? 3) }));
  const [allowed, setAllowed] = useState<string[]>(saved?.allowedProviders ?? []);
  const [strategy, setStrategy] = useState<RoutingStrategy>(saved?.routingStrategy ?? "balanced");
  const [profile, setProfile] = useState<GoalAutonomyProfile>(saved?.autonomyProfile ?? "supervised");
  const [preset, setPreset] = useState<Preset>(saved ? saved.permissions?.preset ?? "" : "reading");
  const [matrix, setMatrix] = useState<GoalPermissionMatrix>(() => goalPermissionMatrix(saved?.permissions));
  const [night, setNight] = useState<GoalNightSettings>(() => completeGoalNight(saved?.permissions?.preset === "night" ? saved.permissions.night : {}));
  const [compatibility, setCompatibility] = useState<GoalCompatibility[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [checked, setChecked] = useState("");
  const titleRef = useRef<HTMLInputElement>(null);
  useEffect(() => { titleRef.current?.focus(); }, []);
  useEffect(() => { api.compatibility().then(setCompatibility, () => undefined); }, [api]);
  useEffect(() => {
    let current = true;
    setAreas([]);
    if (projectId) client.listProjectAreaStatus?.(projectId).then((items) => { if (current) setAreas(items); }, () => undefined);
    return () => { current = false; };
  }, [client, projectId]);

  const project = projects.find((item) => item.id === projectId);
  const agents = [...providers.map(({ provider, label }) => ({ id: provider, label })),
    ...allowed.filter((id) => !providers.some(({ provider }) => provider === id)).map((id) => ({ id, label: id }))];
  const ability = (id: string) => {
    const found = compatibility.find(({ provider }) => provider === id);
    return !found ? "" : found.write.eligible ? "lê e escreve" : found.read.eligible ? "só lê" : "não executa etapas";
  };
  const toggle = (list: string[], id: string, on: boolean) => on ? [...list, id] : list.filter((item) => item !== id);
  const rules = goalActions.filter((action) => implementedGoalActions.has(action))
    .map((action) => `${actionLabel[action]}: ${permissionLabel[(preset === "custom" ? matrix : goalPresets[preset || "reading"].matrix)[action]].toLowerCase()}`).join(" · ");

  function definition(): GoalDefinitionInput {
    const at = new Date(deadline);
    if (Number.isNaN(at.getTime())) throw new Error("Informe um prazo válido.");
    if (!allowed.length) throw new Error("Escolha ao menos um provedor.");
    const permissions: GoalPermissionChoice | undefined = preset === "" ? undefined : preset === "custom" ? { preset, matrix }
      : preset === "night" ? { preset, night: { ...night, preferredProvider: night.preferredProvider && allowed.includes(night.preferredProvider) ? night.preferredProvider : null } } : { preset };
    return { title: title.trim(), objective: objective.trim(), criteria: cleanCriteria(criteria), projectId, areaIds, priority,
      limits: { deadline: at.toISOString(), maxTokens: Number(limits.maxTokens), maxAttempts: Number(limits.maxAttempts), maxStepsWithoutProgress: Number(limits.maxStepsWithoutProgress) },
      allowedProviders: allowed, routingStrategy: strategy, autonomyProfile: profile, ...(permissions ? { permissions } : {}) };
  }
  async function attempt(work: () => Promise<void>) {
    setSaving(true);
    setError("");
    setChecked("");
    try { await work(); }
    catch (reason) { setError(goalFailure(reason)); }
    finally { setSaving(false); }
  }
  const check = () => attempt(async () => {
    const { permissions } = await api.validate(definition());
    const denied = permissions.some(({ actions }) => actions.read.decision === "deny");
    setChecked(denied ? "A definição é válida, mas a política atual nega a leitura em parte do escopo." : "A definição é válida. Nada foi salvo.");
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    void attempt(async () => { onSaved(base ? await api.update(base.id, base.revision, definition()) : await api.create(definition())); });
  }

  return <form className="catalog-form automation-form" aria-label={base ? "Editar meta" : "Nova meta"} onSubmit={submit}>
    <h2>{base ? "Editar meta" : "Nova meta"}</h2>
    <p className="orchestration-meta">Salvar não inicia nada. Não escreva senhas ou tokens: o texto fica no banco local e pode ser enviado ao provedor.</p>
    <label>Título<input ref={titleRef} required maxLength={160} value={title} onChange={(event) => setTitle(event.target.value)} /></label>
    <label>Objetivo<textarea required rows={4} maxLength={4_000} value={objective} onChange={(event) => setObjective(event.target.value)} /></label>
    <div className="automation-grid">
      <label>Projeto<Select aria-label="Projeto da meta" value={projectId} disabled={base !== null} options={projects.map(({ id, name }) => ({ value: id, label: name }))}
        onChange={(id) => { setProjectId(id); setAreaIds([]); setCriteria((items) => items.map((item) => item.kind === "operator_review" ? item : { ...item, directoryId: null })); }} /></label>
      <label>Prioridade<Select<Priority> aria-label="Prioridade" value={priority} options={(["low", "normal", "high", "critical"] as const).map((value) => ({ value, label: priorityLabel[value] }))} onChange={setPriority} /></label>
    </div>
    {areas.some(({ id, state }) => state === "active" || areaIds.includes(id)) && <fieldset>
      <legend>Áreas</legend>
      <p className="orchestration-meta">Sem escolher nenhuma, a meta vale para o projeto inteiro.</p>
      <div className="automation-days">{areas.filter(({ id, state }) => state === "active" || areaIds.includes(id)).map(({ id, name, state }) =>
        <label key={id} className="automation-check"><input type="checkbox" checked={areaIds.includes(id)} onChange={(event) => setAreaIds(toggle(areaIds, id, event.target.checked))} /> {name}{state !== "active" && " (indisponível)"}</label>)}</div>
    </fieldset>}

    <GoalCriteriaFields legend="Critérios de conclusão" criteria={criteria} onChange={setCriteria} project={project} minimum={1} maximum={30} />

    <fieldset>
      <legend>Limites</legend>
      <div className="automation-grid">
        <label>Prazo<input type="datetime-local" required value={deadline} onChange={(event) => setDeadline(event.target.value)} /></label>
        {limitFields.map(({ key, label, max }) => <label key={key}>{label}<input type="number" required step={1} min={1} max={max} value={limits[key]}
          onChange={(event) => setLimits((current) => ({ ...current, [key]: event.target.value }))} /></label>)}
      </div>
      <p className="orchestration-meta">Os tokens não cortam um envio em andamento. O excesso é cobrado e impede o próximo.</p>
    </fieldset>

    <fieldset>
      <legend>Provedores permitidos</legend>
      {providersError && <p role="alert">Não foi possível consultar os provedores: {providersError}</p>}
      {!agents.length && !providersError && <p role="status">Consultando os provedores…</p>}
      <div className="automation-days">{agents.map(({ id, label }) => <label key={id} className="automation-check"><input type="checkbox" checked={allowed.includes(id)}
        onChange={(event) => setAllowed(toggle(allowed, id, event.target.checked))} /> {label}{ability(id) && ` (${ability(id)})`}</label>)}</div>
      <label>Estratégia do Automático<Select<RoutingStrategy> aria-label="Estratégia do Automático" value={strategy} options={routingStrategies.map((value) => ({ value, ...strategies[value] }))} onChange={setStrategy} /></label>
    </fieldset>

    <fieldset>
      <legend>Permissões</legend>
      <div className="automation-grid">
        <label>Perfil<Select<Preset> aria-label="Perfil de permissões" value={preset} onChange={setPreset}
          options={[...(saved && !saved.permissions ? [{ value: "" as const, label: "Manter como está (leitura)" }] : []), ...goalPresetIds.map((value) => ({ value, label: goalPresets[value].label })), { value: "custom" as const, label: "Personalizado" }]} /></label>
        <label>Autonomia máxima<Select<GoalAutonomyProfile> aria-label="Autonomia máxima" value={profile} options={profiles} onChange={setProfile} /></label>
      </div>
      <p className="orchestration-meta">{rules}. As políticas do projeto e das Áreas ainda podem restringir mais.</p>
      {preset === "custom" && <div className="automation-grid">{goalActions.map((action) =>
        <label key={action}>{actionLabel[action]}{!implementedGoalActions.has(action) && " (ainda indisponível)"}<Select aria-label={`Permissão: ${actionLabel[action]}`} value={matrix[action]}
          options={(["allow", "ask", "deny"] as const).filter((value) => value !== "allow" || !guardedGoalActions.has(action)).map((value) => ({ value, label: permissionLabel[value] }))}
          onChange={(value) => setMatrix((current) => ({ ...current, [action]: value }))} /></label>)}</div>}
      {preset === "night" && <>
        <p className="orchestration-warning">A Madrugada ainda exige que alguém acompanhe. Ela não inicia sozinha nem por horário.</p>
        <div className="automation-grid">
          {([["prepareAt", "Última etapa enviada até"], ["lastOperationAt", "Última operação até"], ["cutoffAt", "Corte, no máximo 06:00"]] as const).map(([key, label]) =>
            <label key={key}>{label}<input type="time" required max="06:00" value={night[key]} onChange={(event) => setNight((current) => ({ ...current, [key]: event.target.value }))} /></label>)}
          <label>Reserva mínima de cota, em %<input type="number" required min={15} max={95} value={night.minReservePercent} onChange={(event) => setNight((current) => ({ ...current, minReservePercent: Number(event.target.value) }))} /></label>
          <label>Envios por etapa (1 a 3)<input type="number" required min={1} max={3} value={night.maxAttempts} onChange={(event) => setNight((current) => ({ ...current, maxAttempts: Number(event.target.value) }))} /></label>
          <label>Agente preferido<Select aria-label="Agente preferido" value={night.preferredProvider ?? ""} options={[{ value: "", label: "Nenhum" }, ...agents.filter(({ id }) => allowed.includes(id)).map(({ id, label }) => ({ value: id, label }))]}
            onChange={(id) => setNight((current) => ({ ...current, preferredProvider: id || null }))} /></label>
        </div>
        <p className="orchestration-meta">Horários de São Paulo.</p>
      </>}
    </fieldset>

    {error && <p role="alert">{error}</p>}
    {checked && <p role="status">{checked}</p>}
    <div className="form-actions">
      <button type="button" className="secondary" disabled={saving} onClick={onCancel}>Cancelar</button>
      <button type="button" className="secondary" disabled={saving} onClick={() => void check()}>Conferir sem salvar</button>
      <button className="primary" disabled={saving || !projectId}>{saving ? "Aguarde…" : base ? "Salvar meta" : "Criar rascunho"}</button>
    </div>
  </form>;
}
