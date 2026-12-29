import { useCallback, useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";

import { AutomationForm, weekdayNames } from "./AutomationForm.js";
import { providerLabel } from "./CoordinationReview.js";
import { hostReadError, usageFields } from "./UsageHistory.js";
import type { AutomationReasonCode, AutomationRun, AutomationRunStatus, AutomationSchedule, AutomationStatus, AutomationView, ControlRoomClient, Project, ProviderStatus } from "../services/contracts.js";
import "./orchestration.css";
import "./automations.css";

const runsPageSize = 20;
/** The host settles runs every 15 seconds, so reading faster would show nothing new. */
const pollMs = 15_000;
const statusLabel: Record<AutomationStatus, string> = { disabled: "Desativada", active: "Ativa", paused: "Pausada" };
const runLabel: Record<AutomationRunStatus, string> = {
  dispatching: "Em preparação", running: "Em execução", completed: "Concluída", failed: "Falhou", cancelled: "Cancelada",
  interrupted: "Interrompida", skipped: "Pulada", missed: "Horário perdido"
};
const reasonLabel: Record<AutomationReasonCode, string> = {
  overlap: "Pasta ou automação ocupada", daily_limit: "Limite diário", quota: "Reserva de cota", quota_unverified: "Cota não confirmada",
  permission_expired: "Permissão sem resposta", missed: "Eleazar indisponível no horário", paused: "Automação pausada"
};
const dateTime = (value: string, timeZone?: string) => new Date(value).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short", ...(timeZone ? { timeZone } : {}) });
const isOpen = (run: AutomationRun | null) => run?.status === "dispatching" || run?.status === "running";
const failure = (reason: unknown) => hostReadError(reason, "Não foi possível concluir a operação.");

function scheduleLabel(schedule: AutomationSchedule): string {
  const day = (value: number) => weekdayNames[value - 1] ?? "";
  const when = schedule.type === "once" ? `Uma vez, em ${schedule.date.split("-").reverse().join("/")} às ${schedule.time}`
    : schedule.type === "daily" ? `Todos os dias às ${schedule.time}`
    : schedule.type === "weekly" ? `Toda semana, ${day(schedule.weekday)} às ${schedule.time}`
    : `${schedule.weekdays.map(day).join(", ")} às ${schedule.times.join(", ")}`;
  return `${when} (${schedule.timeZone})`;
}

export function AutomationsPage({ client, projects, providers, providersLoading = false, providersError = "", revision }: {
  client: ControlRoomClient; projects: Project[]; providers: ProviderStatus[]; providersLoading?: boolean; providersError?: string; revision: number;
}) {
  const [items, setItems] = useState<AutomationView[] | null>(null);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState<{ text: string; failed: boolean } | null>(null);
  const [editing, setEditing] = useState<AutomationView | "new" | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const feedbackRef = useRef<HTMLDivElement>(null);
  const reload = useCallback(() => setTick((value) => value + 1), []);

  useEffect(() => {
    const timer = window.setInterval(reload, pollMs);
    return () => window.clearInterval(timer);
  }, [reload]);
  useEffect(() => {
    if (!client.listAutomations) return;
    let current = true;
    client.listAutomations().then((list) => { if (current) { setItems(list); setError(""); } },
      (reason: unknown) => { if (current) setError(failure(reason)); });
    return () => { current = false; };
  }, [client, revision, tick]);

  if (!client.listAutomations) return <p role="status">As automações não estão disponíveis neste servidor.</p>;

  async function act(automation: AutomationView, operation: () => Promise<unknown> | undefined, success: string) {
    setPending(automation.id);
    setFeedback(null);
    try {
      await operation();
      setFeedback({ text: success, failed: false });
    } catch (reason) {
      setFeedback({ text: `${automation.name}: ${failure(reason)}`, failed: true });
    } finally {
      setPending(null);
      reload();
    }
  }
  function runNow(automation: AutomationView) {
    const provider = automation.provider === "auto" ? "o provedor escolhido pelo Automático" : providerLabel(automation.provider);
    const consent = automation.limits.allowUnverifiedQuota ? " Ela pode consumir mesmo sem cota confirmada." : "";
    if (!window.confirm(`Executar "${automation.name}" agora? A análise usa ${provider}, pode consumir cota e conta no limite diário.${consent}`)) return;
    void act(automation, async () => {
      await client.runAutomation?.(automation.id);
      setHistoryId(automation.id);
    }, `Execução de "${automation.name}" solicitada. Acompanhe no histórico.`);
  }
  function saved(automation: AutomationView, created: boolean) {
    setEditing(null);
    setFeedback({ text: created ? `"${automation.name}" criada desativada. Ative-a para seguir o horário.` : `"${automation.name}" salva. Vale para as próximas execuções.`, failed: false });
    reload();
    feedbackRef.current?.focus();
  }

  return <div className="orchestration-page automations-page">
    <div className="catalog-intro">
      <p>Análises somente leitura, em horário marcado. Elas só rodam com o Eleazar aberto. Horários perdidos são registrados, nunca recuperados.</p>
      <button type="button" className="primary" disabled={editing !== null || !projects.length} onClick={() => { setFeedback(null); setEditing("new"); }}><Plus size={15} aria-hidden="true" /> Nova automação</button>
    </div>
    <div ref={feedbackRef} tabIndex={-1} className="orchestration-feedback">{feedback && <p role={feedback.failed ? "alert" : "status"}>{feedback.text}</p>}</div>
    {error && <p role="alert">{error}{items && " A última leitura foi mantida e pode estar desatualizada."}</p>}
    {editing && <AutomationForm key={editing === "new" ? "new" : editing.id} client={client} projects={projects} providers={providers} providersLoading={providersLoading} providersError={providersError}
      automation={editing === "new" ? null : editing} onSaved={saved} onCancel={() => { setEditing(null); feedbackRef.current?.focus(); }} />}
    {!items ? !error && <p role="status">Consultando as automações…</p>
      : !items.length ? <div className="empty">{projects.length ? "Nenhuma automação ainda. Crie a primeira; ela nasce desativada." : "Cadastre um projeto antes de criar uma automação."}</div>
      : <section aria-labelledby="automations-list">
        <h2 id="automations-list">Automações cadastradas</h2>
        {items.map((item) => {
          const { id, name, status, schedule, lastRun, limits } = item;
          const project = projects.find((entry) => entry.id === item.projectId);
          const directory = project?.directories.find((entry) => entry.id === item.directoryId);
          const busy = pending !== null;
          const shown = historyId === id;
          return <article key={id} className="orchestration-item" aria-label={`Automação: ${name}`}>
            <div className="orchestration-heading"><h3>{name}</h3><span className={`chat-tag automation-${status}`}>{statusLabel[status]}</span></div>
            {item.description && <p>{item.description}</p>}
            <p className="orchestration-meta">{project?.name ?? "Projeto indisponível"} · {directory?.name ?? "Pasta indisponível"} · {item.provider === "auto" ? "Automático" : `${providerLabel(item.provider)} · ${item.model ?? "modelo padrão"}`}</p>
            <p>{scheduleLabel(schedule)}</p>
            <p><strong>Próxima execução:</strong> {item.nextRunAt ? <time dateTime={item.nextRunAt}>{dateTime(item.nextRunAt, schedule.timeZone)}</time> : "nenhuma agendada"}
              {lastRun && <> · <strong>Última:</strong> {runLabel[lastRun.status]}, <time dateTime={lastRun.createdAt}>{dateTime(lastRun.createdAt)}</time></>}</p>
            {item.statusReason && <p className="orchestration-warning">{item.statusReason}</p>}
            {limits.allowUnverifiedQuota && <p className="orchestration-warning">Pode consumir sem cota confirmada.</p>}
            <div className="orchestration-actions">
              {status === "active"
                ? <button type="button" className="secondary" disabled={busy} aria-label={`Pausar ${name}`} onClick={() => void act(item, () => client.pauseAutomation?.(id), `"${name}" pausada. Uma execução em andamento continua.`)}>Pausar</button>
                : <button type="button" className="secondary" disabled={busy} aria-label={`Ativar ${name}`} onClick={() => void act(item, () => client.activateAutomation?.(id), `"${name}" ativada.`)}>Ativar</button>}
              <button type="button" className="secondary" disabled={busy || isOpen(lastRun)} aria-label={`Executar ${name} agora`} onClick={() => runNow(item)}>{isOpen(lastRun) ? "Em andamento" : "Executar agora"}</button>
              <button type="button" className="secondary" disabled={busy || editing !== null} aria-label={`Editar ${name}`} onClick={() => { setFeedback(null); setEditing(item); }}>Editar</button>
              <button type="button" className="secondary" aria-expanded={shown} aria-label={`Histórico de ${name}`} onClick={() => setHistoryId(shown ? null : id)}>Histórico</button>
            </div>
            {shown && <RunList client={client} automation={item} stamp={`${revision}:${tick}`} />}
          </article>;
        })}
      </section>}
  </div>;
}

function RunList({ client, automation, stamp }: { client: ControlRoomClient; automation: AutomationView; stamp: string }) {
  const { id, name } = automation;
  const [runs, setRuns] = useState<AutomationRun[] | null>(null);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const loaded = useRef(false);

  useEffect(() => {
    let current = true;
    client.listAutomationRuns?.(id, { limit: runsPageSize }).then((fresh) => {
      if (!current) return;
      // A refresh keeps the older pages already loaded.
      setRuns((known) => [...fresh, ...(known ?? []).filter((run) => !fresh.some((item) => item.id === run.id))]);
      if (!loaded.current) setMore(fresh.length === runsPageSize);
      loaded.current = true;
      setError("");
    }, (reason: unknown) => { if (current) setError(failure(reason)); });
    return () => { current = false; };
  }, [client, id, stamp]);

  async function loadOlder() {
    const before = runs?.at(-1)?.id;
    if (!before || !client.listAutomationRuns) return;
    setLoading(true);
    try {
      const older = await client.listAutomationRuns(id, { limit: runsPageSize, before });
      setRuns((known) => [...(known ?? []), ...older.filter((run) => !known?.some((item) => item.id === run.id))]);
      setMore(older.length === runsPageSize);
      setError("");
    } catch (reason) { setError(failure(reason)); }
    finally { setLoading(false); }
  }

  return <section aria-label={`Histórico: ${name}`}>
    {error && <p role="alert" className="error-text">{error}</p>}
    {!runs ? !error && <p role="status">Consultando o histórico…</p>
      : !runs.length ? <p>Nenhuma execução registrada.</p>
      : <ul className="orchestration-steps">{runs.map((run) => <RunItem key={run.id} run={run} timeZone={automation.schedule.timeZone} />)}</ul>}
    {more && <div className="orchestration-actions"><button type="button" className="secondary" disabled={loading} onClick={() => void loadOlder()}>Carregar mais execuções</button></div>}
  </section>;
}

function usageText(run: AutomationRun): string {
  if (run.status === "skipped" || run.status === "missed") return "Sem consumo: a análise não foi iniciada.";
  if (isOpen(run)) return "Consumo ainda não informado.";
  const parts = usageFields.flatMap(([field, label]) => {
    const value = run.usage?.[field];
    return value === undefined ? [] : [`${value.toLocaleString("pt-BR")} tokens ${label}`];
  });
  if (parts.length) return `Consumo: ${parts.join(", ")}.`;
  return run.executionId ? "Consumo indisponível: o provedor não informou." : "Encerrada sem rodada registrada.";
}

function RunItem({ run, timeZone }: { run: AutomationRun; timeZone: string }) {
  const at = run.scheduledAt ?? run.createdAt;
  const link = run.executionId ? { href: `#/executions/${encodeURIComponent(run.executionId)}`, label: "Abrir rodada" }
    : run.taskId ? { href: `#/tasks/${encodeURIComponent(run.taskId)}`, label: "Abrir tarefa" } : null;
  return <li>
    <div className="orchestration-heading"><strong>{runLabel[run.status]}</strong><span className="chat-tag">{run.trigger === "manual" ? "Manual" : "Agendada"}</span>
      {run.reasonCode && <span className="chat-tag">{reasonLabel[run.reasonCode]}</span>}{run.missedCount > 1 && <span className="chat-tag">{run.missedCount} horários</span>}</div>
    <p className="orchestration-meta"><time dateTime={at}>{dateTime(at, timeZone)}</time>{run.provider && ` · ${providerLabel(run.provider)} · ${run.model ?? "modelo não informado"}`}</p>
    {run.reason && <p className={run.status === "completed" ? undefined : "orchestration-warning"}>{run.reason}</p>}
    <p>{usageText(run)}</p>
    {run.quota && <p className="orchestration-meta">Cota de {providerLabel(run.quota.provider)}: {run.quota.verified
      ? run.quota.windows.map((window) => `${window.name}: ${Math.round(window.usedPercent)}% usado`).join("; ") : "não confirmada"}
      {run.quota.budgetUsedPercent !== null && ` · Orçamento diário: ${Math.round(run.quota.budgetUsedPercent)}% usado`}</p>}
    {link && <div className="orchestration-actions"><a href={link.href} aria-label={`${link.label} de ${dateTime(at, timeZone)}`}>{link.label}</a></div>}
  </li>;
}
