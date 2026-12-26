import { useEffect, useState } from "react";

import { providerLabel } from "./CoordinationReview.js";
import { ExecutionRating } from "./ExecutionRating.js";
import { Select } from "./Select.js";
import { formatDuration, hostReadError } from "./UsageHistory.js";
import { defaultRoutingSettings, maxRoutingDecisions, routingCriteria, routingStrategies } from "../../../../src/core/routing-intelligence-types.js";
import { taskPurposes } from "../services/purpose-defaults.js";
import type {
  ControlRoomClient, Project, RoutingCriterion, RoutingDecision, RoutingIndicator, RoutingParticipant, RoutingRecord, RoutingSettings, RoutingSettingsView, RoutingStrategy, TaskPurpose
} from "../services/contracts.js";

const pageSize = 20;
const criterionLabel: Record<RoutingCriterion, string> = { success: "Sucesso", quality: "Qualidade", usage: "Consumo", duration: "Duração", availability: "Disponibilidade" };
const strategies: Record<RoutingStrategy, { label: string; description: string }> = {
  balanced: { label: "Equilibrada", description: "Usa os pesos como estão" },
  economy: { label: "Econômica", description: "Triplica o peso do consumo" },
  performance: { label: "Desempenho", description: "Aumenta sucesso (1,5×) e qualidade (2×)" },
  speed: { label: "Rapidez", description: "Triplica o peso da duração" },
  manual: { label: "Manual", description: "O histórico não escolhe; vale a afinidade" }
};
const modeLabel: Record<RoutingRecord["mode"], string> = { history: "Escolha pelo histórico", fallback: "Escolha por afinidade", manual: "Estratégia manual" };
const statusLabel: Record<RoutingParticipant["status"], string> = { compared: "Comparado", insufficient: "Amostra insuficiente", ineligible: "Não elegível" };
const sourceLabel: Record<RoutingSettingsView["source"], string> = { default: "valores iniciais", global: "configuração global", project: "configuração do projeto" };

const number = (value: number) => value.toLocaleString("pt-BR", { maximumFractionDigits: 2 });
const percent = (value: number) => `${number(Math.round(value * 1_000) / 10)}%`;
const participantName = ({ provider, model }: { provider: string; model: string | null }) => `${providerLabel(provider)} · ${model ?? "modelo padrão"}`;
function measured(criterion: RoutingCriterion, { value, samples }: RoutingIndicator): string {
  if (value === null) return "Sem dado";
  if (criterion === "availability") return percent(value);
  const text = criterion === "usage" ? `${number(value)} tokens` : criterion === "duration" ? formatDuration(Math.round(value)) : percent(value);
  return `${text} (${samples})`;
}

/** What Automático would choose, why, and what it already chose. The project and the Area come from the page. */
export function RoutingIntelligence({ client, projects, projectId, areaId, revision }: { client: ControlRoomClient; projects: Project[]; projectId: string; areaId: string; revision: number }) {
  const [kind, setKind] = useState<TaskPurpose>("implementation");
  /** Grows when a saved setting or rating changes the ranking. */
  const [changes, setChanges] = useState(0);
  const changed = () => setChanges((value) => value + 1);
  if (!client.getRoutingSettings || !client.getRoutingRanking || !client.listRoutingDecisions) return <p role="status">A inteligência de roteamento não está disponível neste servidor.</p>;
  const scope = JSON.stringify([projectId, areaId, kind]);
  return <div className="usage-history">
    <div className="orchestration-filters">
      <label>Finalidade<Select<TaskPurpose> aria-label="Finalidade do roteamento" value={kind} onChange={setKind}
        options={(Object.keys(taskPurposes) as TaskPurpose[]).map((value) => ({ value, label: taskPurposes[value] }))} /></label>
    </div>
    <section aria-labelledby="routing-ranking">
      <h2 id="routing-ranking">Comparação atual</h2>
      {projectId ? <Ranking key={scope} client={client} projectId={projectId} areaId={areaId} kind={kind} version={revision + changes} />
        : <p>Selecione um projeto. Execuções de projetos, Áreas e finalidades diferentes não são comparadas entre si.</p>}
    </section>
    <section aria-labelledby="routing-decisions">
      <h2 id="routing-decisions">Histórico de escolhas</h2>
      <Decisions key={scope} client={client} projects={projects} projectId={projectId} areaId={areaId} kind={kind} version={revision + changes} onRated={changed} />
    </section>
    <section aria-labelledby="routing-settings">
      <h2 id="routing-settings">{projectId ? "Configuração do projeto" : "Configuração global"}</h2>
      <Settings key={projectId} client={client} projectId={projectId} onSaved={changed} />
    </section>
  </div>;
}

function Ranking({ client, projectId, areaId, kind, version }: { client: ControlRoomClient; projectId: string; areaId: string; kind: string; version: number }) {
  const [record, setRecord] = useState<RoutingRecord | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    client.getRoutingRanking!({ projectId, kind, ...(areaId ? { areaId } : {}) }).then((next) => { if (current) { setRecord(next); setError(""); } },
      (reason: unknown) => { if (current) setError(hostReadError(reason, "Não foi possível comparar os participantes.")); });
    return () => { current = false; };
  }, [client, projectId, areaId, kind, version]);
  return <>
    {error && <p role="alert">{error}{record && " A última leitura foi mantida e pode estar desatualizada."}</p>}
    {record ? <>
      <p>{areaId ? "Considera somente execuções desta Área." : "Considera somente execuções do projeto fora de Áreas."} Uma escolha explícita, um agente ou um padrão por finalidade sempre prevalece.</p>
      <RecordView record={record} />
    </> : !error && <p role="status">Comparando os participantes…</p>}
  </>;
}

/** Shared by the current comparison and by each past choice, which shows what was recorded then. */
function RecordView({ record }: { record: RoutingRecord }) {
  const { settings, participants, weights } = record;
  return <>
    <div className="orchestration-heading"><strong>{record.selected ? participantName(record.selected) : "Nenhum provedor apto"}</strong><span className="chat-tag">{modeLabel[record.mode]}</span></div>
    <p>{record.reason}</p>
    <p className="orchestration-meta">Estratégia {strategies[settings.strategy].label.toLowerCase()} ({sourceLabel[record.source]}) · Mínimo de {settings.minSamples} por participante · Execuções desde{" "}
      <time dateTime={record.since}>{new Date(record.since).toLocaleString("pt-BR")}</time> · Algoritmo versão {record.version}</p>
    {participants.length > 0 ? <div className="routing-table" role="region" aria-label="Participantes e indicadores" tabIndex={0}><table>
      <thead><tr><th scope="col">Participante</th><th scope="col">Nota</th>{routingCriteria.map((criterion) => <th key={criterion} scope="col">{criterionLabel[criterion]}<small>Peso {number(weights[criterion])}%</small></th>)}</tr></thead>
      <tbody>{participants.map((item) => <tr key={JSON.stringify([item.provider, item.model])}>
        <th scope="row">{participantName(item)}<small>{statusLabel[item.status]} · {item.samples} {item.samples === 1 ? "execução" : "execuções"}</small>{item.note && <small>{item.note}</small>}</th>
        <td>{item.score === null ? "Sem nota" : number(item.score)}</td>
        {routingCriteria.map((criterion) => <td key={criterion}>{measured(criterion, item.indicators[criterion])}
          {item.indicators[criterion].score !== null && <small>{number(item.indicators[criterion].score!)} pontos</small>}</td>)}
      </tr>)}</tbody>
    </table></div> : record.mode !== "manual" && <p>Nenhuma execução comparável com provedor e modelo registrados no período.</p>}
    {participants.length > 0 && <details><summary>Evidências por participante</summary><ul>{participants.map((item) => <li key={JSON.stringify([item.provider, item.model])}>{participantName(item)}:{" "}
      {item.executionIds.map((id, index) => <span key={id}>{index > 0 && ", "}<a href={`#/executions/${encodeURIComponent(id)}`} aria-label={`Abrir execução ${index + 1} de ${participantName(item)}`}>{index + 1}</a></span>)}
      {item.samples > item.executionIds.length && ` e outras ${item.samples - item.executionIds.length}`}</li>)}</ul></details>}
  </>;
}

function Decisions({ client, projects, projectId, areaId, kind, version, onRated }: { client: ControlRoomClient; projects: Project[]; projectId: string; areaId: string; kind: string; version: number; onRated(): void }) {
  const [items, setItems] = useState<RoutingDecision[] | null>(null);
  const [limit, setLimit] = useState(pageSize);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    client.listRoutingDecisions!({ kind, limit, ...(projectId ? { projectId } : {}), ...(areaId ? { areaId } : {}) }).then((next) => { if (current) { setItems(next.items); setError(""); } },
      (reason: unknown) => { if (current) setError(hostReadError(reason, "Não foi possível consultar as escolhas.")); });
    return () => { current = false; };
  }, [client, projectId, areaId, kind, limit, version]);
  return <>
    {error && <p role="alert">{error}</p>}
    {!items ? !error && <p role="status">Consultando as escolhas…</p> : !items.length ? <p>Nenhuma escolha automática registrada para esta finalidade.</p>
      : <ul className="orchestration-steps">{items.map((item) => <li key={item.id}>
        <div className="orchestration-heading"><strong>{item.taskTitle}</strong><time className="orchestration-meta" dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString("pt-BR")}</time></div>
        <p className="orchestration-meta">{projects.find((project) => project.id === item.projectId)?.name ?? "Projeto indisponível"}{item.areaId && " · Em uma Área"}</p>
        <p>{item.record.selected ? participantName(item.record.selected) : "Nenhum provedor"} · {modeLabel[item.record.mode]}</p>
        <details><summary>Justificativa e indicadores</summary><RecordView record={item.record} /></details>
        <div className="orchestration-actions">
          <a href={`#/executions/${encodeURIComponent(item.executionId)}`} aria-label={`Abrir rodada de ${item.taskTitle}`}>Abrir rodada</a>
          {(item.executionStatus === "completed" || item.executionStatus === "failed") &&
            <ExecutionRating client={client} executionId={item.executionId} feedback={item.feedback} label={`Avaliação de ${item.taskTitle}`} onSaved={onRated} />}
        </div>
      </li>)}</ul>}
    {items && items.length >= limit && limit < maxRoutingDecisions &&
      <div className="orchestration-actions"><button type="button" className="secondary" onClick={() => setLimit((value) => Math.min(value * 2, maxRoutingDecisions))}>Carregar mais escolhas</button></div>}
  </>;
}

type Draft = { strategy: RoutingStrategy; weights: Record<RoutingCriterion, string>; minSamples: string; periodDays: string };
const draftOf = ({ strategy, weights, minSamples, periodDays }: RoutingSettings): Draft => ({ strategy, minSamples: String(minSamples), periodDays: String(periodDays),
  weights: Object.fromEntries(routingCriteria.map((criterion) => [criterion, String(weights[criterion])])) as Draft["weights"] });

function Settings({ client, projectId, onSaved }: { client: ControlRoomClient; projectId: string; onSaved(): void }) {
  const [view, setView] = useState<RoutingSettingsView | null>(null);
  const [draft, setDraft] = useState<Draft>(() => draftOf(defaultRoutingSettings));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    let current = true;
    client.getRoutingSettings!(projectId || undefined).then((next) => { if (current) { setView(next); setDraft(draftOf(next.effective)); } },
      (reason: unknown) => { if (current) setError(hostReadError(reason, "Não foi possível consultar a configuração.")); });
    return () => { current = false; };
  }, [client, projectId]);
  if (!view) return error ? <p role="alert">{error}</p> : <p role="status">Carregando a configuração…</p>;

  const own = projectId ? view.project : view.global;
  const update = (patch: Partial<Draft>) => { setDraft((value) => ({ ...value, ...patch })); setNotice(""); setError(""); };
  async function save(settings: RoutingSettings | null) {
    setBusy(true);
    setNotice("");
    setError("");
    try {
      if (!client.saveRoutingSettings) throw new Error("Este servidor não permite alterar a configuração.");
      const next = await client.saveRoutingSettings(settings, projectId || undefined);
      setView(next);
      setDraft(draftOf(next.effective));
      setNotice(settings ? "Configuração salva. Vale para as próximas escolhas." : projectId ? "O projeto voltou a herdar a configuração global." : "Valores iniciais restaurados.");
      onSaved();
    } catch (reason) { setError(hostReadError(reason, "Não foi possível salvar a configuração.")); }
    finally { setBusy(false); }
  }
  const field = (label: string, value: string, min: number, max: number, onChange: (value: string) => void) => <label key={label}>{label}
    <input type="number" inputMode="numeric" required min={min} max={max} step={1} value={value} disabled={busy} onChange={(event) => onChange(event.target.value)} /></label>;

  return <form onSubmit={(event) => {
    event.preventDefault();
    void save({ strategy: draft.strategy, minSamples: Number(draft.minSamples), periodDays: Number(draft.periodDays),
      weights: Object.fromEntries(routingCriteria.map((criterion) => [criterion, Number(draft.weights[criterion])])) as RoutingSettings["weights"] });
  }}>
    <p>Em uso: {sourceLabel[view.source]}. {projectId ? "Salvar aqui cria uma configuração completa do projeto, que substitui a global." : "Projetos com configuração própria não mudam."}</p>
    <div className="orchestration-filters routing-fields">
      <label>Estratégia<Select aria-label="Estratégia de roteamento" value={draft.strategy} disabled={busy} onChange={(strategy) => update({ strategy })}
        options={routingStrategies.map((value) => ({ value, ...strategies[value] }))} /></label>
      {routingCriteria.map((criterion) => field(`Peso: ${criterionLabel[criterion].toLowerCase()}`, draft.weights[criterion], 0, 100, (value) => update({ weights: { ...draft.weights, [criterion]: value } })))}
      {field("Amostra mínima por participante", draft.minSamples, 1, 50, (minSamples) => update({ minSamples }))}
      {field("Período em dias", draft.periodDays, 1, 365, (periodDays) => update({ periodDays }))}
    </div>
    <p className="orchestration-meta">Os pesos são proporcionais e não precisam somar 100. Um critério sem dado de nenhum participante sai da conta; se faltar só para um deles, ele recebe 50 pontos nesse critério.</p>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <div className="orchestration-actions">
      <button className="primary" disabled={busy}>{busy ? "Salvando…" : "Salvar configuração"}</button>
      <button type="button" className="secondary" disabled={busy || !own} onClick={() => void save(null)}>{projectId ? "Herdar do global" : "Restaurar valores iniciais"}</button>
    </div>
  </form>;
}
