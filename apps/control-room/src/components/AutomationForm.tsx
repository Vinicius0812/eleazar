import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import { PurposeFields } from "./PurposeFields.js";
import { Select } from "./Select.js";
import { hostReadError } from "./UsageHistory.js";
import { nextOccurrence, parseSchedule } from "../../../../src/core/automation-schedule.js";
import { defaultAutomationLimits } from "../../../../src/core/automations.js";
import type { AutomationLimits, AutomationSchedule, AutomationView, ControlRoomClient, Project, ProviderStatus, PurposeChoice } from "../services/contracts.js";

/** ISO order: Monday is 1. */
export const weekdayNames = ["segunda", "terça", "quarta", "quinta", "sexta", "sábado", "domingo"];
const scheduleTypes: Array<{ value: AutomationSchedule["type"]; label: string }> = [
  { value: "once", label: "Uma vez" }, { value: "daily", label: "Todos os dias" }, { value: "weekly", label: "Toda semana" }, { value: "custom", label: "Dias e horários escolhidos" }
];
type NumericLimit = Exclude<keyof AutomationLimits, "allowUnverifiedQuota">;
const limitFields: ReadonlyArray<{ key: NumericLimit; label: string; min: number; max: number }> = [
  { key: "maxRunsPerDay", label: "Execuções por dia", min: 1, max: 100 },
  { key: "maxConsecutiveFailures", label: "Falhas seguidas até pausar", min: 1, max: 20 },
  { key: "minQuotaPercent", label: "Reserva mínima de cota, em %", min: 0, max: 95 },
  { key: "permissionTimeoutMinutes", label: "Prazo de permissão, em minutos", min: 1, max: 60 }
];

export function AutomationForm({ client, projects, providers, providersLoading, providersError, automation, onSaved, onCancel }: {
  client: ControlRoomClient; projects: Project[]; providers: ProviderStatus[]; providersLoading: boolean; providersError: string;
  /** Null creates a new one. The revision edited is the one read when the form opened. */
  automation: AutomationView | null;
  onSaved(automation: AutomationView, created: boolean): void;
  onCancel(): void;
}) {
  const initial = automation?.schedule;
  const [name, setName] = useState(automation?.name ?? "");
  const [description, setDescription] = useState(automation?.description ?? "");
  const [prompt, setPrompt] = useState(automation?.prompt ?? "");
  const [projectId, setProjectId] = useState(automation?.projectId ?? projects[0]?.id ?? "");
  const [directoryId, setDirectoryId] = useState(automation?.directoryId ?? projects[0]?.directories[0]?.id ?? "");
  const [choice, setChoice] = useState<PurposeChoice | undefined>(automation ? { provider: automation.provider, model: automation.model } : { provider: "auto", model: null });
  const [type, setType] = useState<AutomationSchedule["type"]>(initial?.type ?? "daily");
  const [date, setDate] = useState(initial?.type === "once" ? initial.date : "");
  const [time, setTime] = useState(initial && initial.type !== "custom" ? initial.time : "09:00");
  const [weekday, setWeekday] = useState(String(initial?.type === "weekly" ? initial.weekday : 1));
  const [weekdays, setWeekdays] = useState<number[]>(initial?.type === "custom" ? initial.weekdays : [1, 2, 3, 4, 5]);
  const [times, setTimes] = useState(initial?.type === "custom" ? initial.times.join(", ") : "09:00");
  const [timeZone, setTimeZone] = useState(() => initial?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [limits, setLimits] = useState<Record<NumericLimit, string>>(() => {
    const source = automation?.limits ?? defaultAutomationLimits;
    return { maxRunsPerDay: String(source.maxRunsPerDay), maxConsecutiveFailures: String(source.maxConsecutiveFailures),
      minQuotaPercent: String(source.minQuotaPercent), permissionTimeoutMinutes: String(source.permissionTimeoutMinutes) };
  });
  const [consent, setConsent] = useState(automation?.limits.allowUnverifiedQuota ?? false);
  const [lean, setLean] = useState(automation?.lean ?? false);
  // A saved choice stays visible while the providers are not known.
  const offersLean = providers.some((item) => item.provider === choice?.provider && item.leanExecution) || (automation?.lean === true && automation.provider === choice?.provider);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => { nameRef.current?.focus(); }, []);

  const directories = projects.find((project) => project.id === projectId)?.directories ?? [];
  const zones = useMemo(() => [...new Set([timeZone, "America/Sao_Paulo", "UTC", ...Intl.supportedValuesOf("timeZone")])].map((value) => ({ value, label: value })), [timeZone]);
  const readSchedule = () => parseSchedule(type === "once" ? { type, date, time, timeZone } : type === "daily" ? { type, time, timeZone }
    : type === "weekly" ? { type, weekday: Number(weekday), time, timeZone }
    : { type, weekdays, times: times.split(/[\s,;]+/).filter(Boolean), timeZone });
  const preview = () => {
    try {
      const next = nextOccurrence(readSchedule(), new Date());
      return next ? `Próximo horário: ${next.toLocaleString("pt-BR", { timeZone, dateStyle: "short", timeStyle: "short" })} (${timeZone}).` : "Este horário já passou. Escolha uma data futura.";
    } catch (reason) { return reason instanceof Error ? reason.message : "Horário inválido."; }
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (!choice) { setError("Selecione um provedor ou o Automático."); return; }
    setSaving(true);
    try {
      const fields = { name: name.trim(), description: description.trim(), directoryId, prompt: prompt.trim(), provider: choice.provider,
        model: choice.provider === "auto" ? null : choice.model?.trim() || null, lean: offersLean && lean, schedule: readSchedule(),
        limits: { maxRunsPerDay: Number(limits.maxRunsPerDay), maxConsecutiveFailures: Number(limits.maxConsecutiveFailures),
          minQuotaPercent: Number(limits.minQuotaPercent), permissionTimeoutMinutes: Number(limits.permissionTimeoutMinutes), allowUnverifiedQuota: consent } };
      const result = automation ? await client.updateAutomation?.(automation.id, automation.revision, fields) : await client.createAutomation?.({ ...fields, projectId });
      if (!result) throw new Error("Este servidor não permite salvar automações.");
      onSaved(result, !automation);
    } catch (reason) {
      setError(hostReadError(reason, "Não foi possível salvar a automação."));
      setSaving(false);
    }
  }

  return <form className="catalog-form automation-form" aria-label={automation ? `Editar ${automation.name}` : "Nova automação"} onSubmit={(event) => void submit(event)}>
    <h2>{automation ? `Editar ${automation.name}` : "Nova automação"}</h2>
    <label>Nome<input ref={nameRef} value={name} required maxLength={100} onChange={(event) => setName(event.target.value)} /></label>
    <label>Descrição (opcional)<input value={description} maxLength={1_000} onChange={(event) => setDescription(event.target.value)} /></label>
    <div className="automation-grid">
      <label>Projeto<Select aria-label="Projeto" value={projectId} disabled={automation !== null} options={projects.map((project) => ({ value: project.id, label: project.name }))}
        onChange={(id) => { setProjectId(id); setDirectoryId(projects.find((project) => project.id === id)?.directories[0]?.id ?? ""); }} /></label>
      <label>Pasta<Select aria-label="Pasta" value={directoryId} options={directories.map((directory) => ({ value: directory.id, label: directory.name, description: directory.path }))} onChange={setDirectoryId} /></label>
    </div>
    {automation && <p className="orchestration-meta">O projeto não pode mudar. Para outro projeto, crie outra automação.</p>}
    <label>Pedido<textarea value={prompt} required rows={6} maxLength={20_000} placeholder="O que analisar e como apresentar o resultado" onChange={(event) => setPrompt(event.target.value)} /></label>
    <PurposeFields client={client} directoryId={directoryId || undefined} providers={providers.filter((item) => item.transport !== "legacy")} purpose="research"
      value={choice} onChange={(next) => { if (next?.provider !== choice?.provider) setLean(false); setChoice(next); }} disabled={saving} label="" placeholder="Selecione o provedor" />
    {offersLean && <div>
      <label className="automation-check"><input type="checkbox" checked={lean} disabled={saving} aria-describedby="automation-lean" onChange={(event) => setLean(event.target.checked)} /> Pedir contexto reduzido</label>
      <p id="automation-lean" className="orchestration-warning">Atenção: a análise fica sem apps e conectores, plugins, navegador, uso do computador, múltiplos agentes, memórias e o REPL de JavaScript do Codex.
        Não use se o pedido depende deles. A redução de consumo varia e não é garantida. O modo restrito continua igual.</p>
    </div>}
    {providersLoading && !providers.length && <p role="status" className="orchestration-meta">Consultando os provedores…</p>}
    {providersError && <p role="alert">Não foi possível consultar os provedores: {providersError} Use Atualizar para tentar de novo.</p>}

    <fieldset>
      <legend>Horário</legend>
      <div className="automation-grid">
        <label>Repetição<Select aria-label="Repetição" value={type} options={scheduleTypes} onChange={(value) => { if (value === "once" || value === "daily" || value === "weekly" || value === "custom") setType(value); }} /></label>
        {type === "once" && <label>Data<input type="date" required value={date} onChange={(event) => setDate(event.target.value)} /></label>}
        {type === "weekly" && <label>Dia da semana<Select aria-label="Dia da semana" value={weekday} options={weekdayNames.map((label, index) => ({ value: String(index + 1), label }))} onChange={setWeekday} /></label>}
        {type === "custom" ? <label>Horários, separados por vírgula<input required value={times} placeholder="09:00, 14:30" onChange={(event) => setTimes(event.target.value)} /></label>
          : <label>Hora<input type="time" required value={time} onChange={(event) => setTime(event.target.value)} /></label>}
        <label>Fuso horário<Select aria-label="Fuso horário" searchable value={timeZone} options={zones} onChange={setTimeZone} /></label>
      </div>
      {type === "custom" && <div className="automation-days" role="group" aria-label="Dias da semana">{weekdayNames.map((label, index) =>
        <label key={label} className="automation-check"><input type="checkbox" checked={weekdays.includes(index + 1)}
          onChange={(event) => setWeekdays((current) => event.target.checked ? [...current, index + 1] : current.filter((day) => day !== index + 1))} /> {label}</label>)}</div>}
      <p className="orchestration-meta" aria-live="polite">{preview()}</p>
    </fieldset>

    <fieldset>
      <legend>Limites</legend>
      <div className="automation-grid">{limitFields.map(({ key, label, min, max }) =>
        <label key={key}>{label} ({min} a {max})<input type="number" required step={1} min={min} max={max} value={limits[key]}
          onChange={(event) => setLimits((current) => ({ ...current, [key]: event.target.value }))} /></label>)}</div>
      <label className="automation-check"><input type="checkbox" checked={consent} aria-describedby="automation-consent" onChange={(event) => setConsent(event.target.checked)} /> Permitir execução com cota desconhecida</label>
      <p id="automation-consent" className="orchestration-warning">Atenção: com esta opção, a automação pode consumir sua conta até o fim sem que o Eleazar perceba.
        Hoje só o Codex informa a cota; Claude e Antigravity são pulados enquanto ela estiver desligada.</p>
    </fieldset>

    {error && <p role="alert">{error}</p>}
    <div className="form-actions">
      <button type="button" className="secondary" disabled={saving} onClick={onCancel}>Cancelar</button>
      <button className="primary" disabled={saving || !name.trim() || !prompt.trim() || !directoryId}>{saving ? "Salvando…" : automation ? "Salvar automação" : "Criar desativada"}</button>
    </div>
  </form>;
}
