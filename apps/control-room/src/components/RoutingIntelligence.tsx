import { useEffect, useState } from "react";

import { ExecutionRating } from "./ExecutionRating.js";
import { criterionLabel, draftOf, number, participantName, settingsOf, statusLabel, strategies, type SettingsDraft } from "./routing-labels.js";
import { RoutingEstimateView } from "./RoutingEstimate.js";
import { CandidateList, FallbackTrail, finalChoice } from "./RoutingFallbacks.js";
import { RoutingSimulator } from "./RoutingSimulator.js";
import { Select } from "./Select.js";
import { formatDuration, hostReadError } from "./UsageHistory.js";
import { defaultRoutingSettings, maxRoutingDecisions, routingCriteria, routingStrategies } from "../../../../src/core/routing-intelligence-types.js";
import { taskPurposes } from "../services/purpose-defaults.js";
import type {
  ControlRoomClient, Project, RoutingCriterion, RoutingDecision, RoutingEstimate, RoutingIndicator, RoutingRecord, RoutingSettings, RoutingSettingsView, TaskPurpose
} from "../services/contracts.js";

const pageSize = 20;
const modeLabel: Record<RoutingRecord["mode"], string> = { history: "Escolha pelo histórico", fallback: "Escolha por afinidade", manual: "Estratégia manual" };
const sourceLabel: Record<RoutingRecord["source"], string> = { simulated: "hipótese não salva", default: "valores iniciais", global: "configuração global", project: "configuração do projeto",
  global_kind: "configuração global da finalidade", project_kind: "configuração da finalidade no projeto" };
const ignoredLabel: Record<NonNullable<RoutingRecord["ignored"]>[number]["reason"], string> = { no_data: "sem dados", mixed_costs: "moedas ou cobranças diferentes" };
const billingLabel = { api: "API", subscription: "equivalente da assinatura", credits: "créditos" };

const percent = (value: number) => `${number(Math.round(value * 1_000) / 10)}%`;
function measured(criterion: RoutingCriterion, { value, samples, unit }: RoutingIndicator, quotaPercent: number | null): string {
  if (value === null) return "Sem dado";
  if (criterion === "availability") return quotaPercent === null ? `${percent(value)} das vagas, cota desconhecida` : percent(value);
  if (criterion === "affinity") return `${number(value)} de 100`;
  if (criterion === "reset") return `Em ${value >= 86_400_000 ? `${number(Math.round(value / 8_640_000) / 10)} d` : formatDuration(Math.round(value))}`;
  if (criterion === "cost") return `${unit ? `${unit.currency} ` : ""}${value.toLocaleString("pt-BR", { maximumSignificantDigits: 3 })}${unit ? `, ${billingLabel[unit.billing]}` : ""} (${samples})`;
  const text = criterion === "usage" ? `${number(value)} tokens` : criterion === "duration" ? formatDuration(Math.round(value)) : percent(value);
  return `${text} (${samples})`;
}

/** What Automático would choose, why, and what it already chose. The project and the Area come from the page. */
export function RoutingIntelligence({ client, projects, projectId, areaId, revision }: { client: ControlRoomClient; projects: Project[]; projectId: string; areaId: string; revision: number }) {
  const [kind, setKind] = useState<TaskPurpose>("implementation");
  /** The settings shown are only for the chosen purpose. */
  const [own, setOwn] = useState(false);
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
    {projectId && client.simulateRouting && <section aria-labelledby="routing-simulator">
      <h2 id="routing-simulator">Simulador</h2>
      <RoutingSimulator key={scope} client={client} projectId={projectId} areaId={areaId} kind={kind} renderRecord={(record) => <RecordView record={record} />} />
    </section>}
    <section aria-labelledby="routing-decisions">
      <h2 id="routing-decisions">Histórico de escolhas</h2>
      <Decisions key={scope} client={client} projects={projects} projectId={projectId} areaId={areaId} kind={kind} version={revision + changes} onRated={changed} />
    </section>
    <section aria-labelledby="routing-settings">
      <h2 id="routing-settings">{projectId ? "Configuração do projeto" : "Configuração global"}</h2>
      <div className="orchestration-filters">
        <label>Aplicar a<Select<"all" | "kind"> aria-label="Alcance da configuração" value={own ? "kind" : "all"} onChange={(value) => setOwn(value === "kind")}
          options={[{ value: "all", label: "Todas as finalidades" }, { value: "kind", label: `Somente ${taskPurposes[kind].toLowerCase()}` }]} /></label>
      </div>
      <Settings key={JSON.stringify([projectId, own && kind])} client={client} projectId={projectId} kind={own ? kind : null} onSaved={changed} />
    </section>
  </div>;
}

function Ranking({ client, projectId, areaId, kind, version }: { client: ControlRoomClient; projectId: string; areaId: string; kind: string; version: number }) {
  const [record, setRecord] = useState<RoutingRecord & { estimate?: RoutingEstimate } | null>(null);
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
      {record.estimate && <RoutingEstimateView estimate={record.estimate} />}
      <h3>Por que este agente?</h3>
      <RecordView record={record} />
    </> : !error && <p role="status">Comparando os participantes…</p>}
  </>;
}

/** Shared by the current comparison and by each past choice, which shows what was recorded then. */
function RecordView({ record }: { record: RoutingRecord }) {
  const { settings, participants, weights, ignored = [] } = record;
  // A choice recorded by version 1 only has the criteria of that time.
  const criteria = routingCriteria.filter((criterion) => weights[criterion] !== undefined && participants.every(({ indicators }) => indicators[criterion] !== undefined));
  return <>
    <div className="orchestration-heading"><strong>{record.selected ? participantName(record.selected) : "Nenhum provedor apto"}</strong><span className="chat-tag">{modeLabel[record.mode]}</span></div>
    <p>{record.reason}</p>
    <FallbackTrail fallbacks={record.fallbacks ?? []} />
    <CandidateList candidates={record.candidates ?? []} chosen={finalChoice(record)?.provider ?? null} />
    <p className="orchestration-meta">Estratégia {strategies[settings.strategy].label.toLowerCase()} ({sourceLabel[record.source]}) · Mínimo de {settings.minSamples} por participante · Execuções desde{" "}
      <time dateTime={record.since}>{new Date(record.since).toLocaleString("pt-BR")}</time> · Algoritmo versão {record.version}</p>
    {ignored.length > 0 && <p>Fora da conta: {ignored.map(({ criterion, reason }) => `${criterionLabel[criterion].toLowerCase()} (${ignoredLabel[reason]})`).join(", ")}. Os outros critérios assumiram o peso.</p>}
    {participants.length > 0 ? <div className="routing-table" role="region" aria-label="Participantes e indicadores" tabIndex={0}><table>
      <thead><tr><th scope="col">Participante</th><th scope="col">Nota</th>{criteria.map((criterion) => <th key={criterion} scope="col">{criterionLabel[criterion]}<small>Peso {number(weights[criterion])}%</small></th>)}</tr></thead>
      <tbody>{participants.map((item) => <tr key={JSON.stringify([item.provider, item.model])}>
        <th scope="row">{participantName(item)}<small>{statusLabel[item.status]} · {item.samples} {item.samples === 1 ? "execução" : "execuções"}</small>{item.note && <small>{item.note}</small>}</th>
        <td>{item.score === null ? "Sem nota" : number(item.score)}</td>
        {criteria.map((criterion) => {
          const { score, contribution } = item.indicators[criterion];
          return <td key={criterion}>{measured(criterion, item.indicators[criterion], item.quotaPercent)}
            {score !== null && <small>{number(score)} pontos</small>}
            {typeof contribution === "number" && <small>+{number(contribution)} na nota</small>}</td>;
        })}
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
      : <ul className="orchestration-steps">{items.map((item) => ({ ...item, final: finalChoice(item.record), changes: item.record.fallbacks?.filter(({ to }) => to).length ?? 0 })).map((item) => <li key={item.id}>
        <div className="orchestration-heading"><strong>{item.taskTitle}</strong><time className="orchestration-meta" dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString("pt-BR")}</time></div>
        <p className="orchestration-meta">{projects.find((project) => project.id === item.projectId)?.name ?? "Projeto indisponível"}{item.areaId && " · Em uma Área"}</p>
        <p>{item.final ? participantName(item.final) : "Nenhum provedor"} · {modeLabel[item.record.mode]}{item.changes > 0 && ` · ${item.changes} ${item.changes === 1 ? "troca automática" : "trocas automáticas"}`}</p>
        <details><summary>Por que este agente?</summary><RecordView record={item.record} /></details>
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

function Settings({ client, projectId, kind, onSaved }: { client: ControlRoomClient; projectId: string; kind: TaskPurpose | null; onSaved(): void }) {
  const [view, setView] = useState<RoutingSettingsView | null>(null);
  const [draft, setDraft] = useState<SettingsDraft>(() => draftOf(defaultRoutingSettings));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    let current = true;
    (kind ? client.getRoutingSettings!(projectId || undefined, kind) : client.getRoutingSettings!(projectId || undefined)).then((next) => { if (current) { setView(next); setDraft(draftOf(next.effective)); } },
      (reason: unknown) => { if (current) setError(hostReadError(reason, "Não foi possível consultar a configuração.")); });
    return () => { current = false; };
  }, [client, projectId, kind]);
  if (!view) return error ? <p role="alert">{error}</p> : <p role="status">Carregando a configuração…</p>;

  const scope = kind ? view.purpose : view;
  const own = projectId ? scope?.project : scope?.global;
  const update = (patch: Partial<SettingsDraft>) => { setDraft((value) => ({ ...value, ...patch })); setNotice(""); setError(""); };
  async function save(settings: RoutingSettings | null) {
    setBusy(true);
    setNotice("");
    setError("");
    try {
      if (!client.saveRoutingSettings) throw new Error("Este servidor não permite alterar a configuração.");
      const next = await (kind ? client.saveRoutingSettings(settings, projectId || undefined, kind) : client.saveRoutingSettings(settings, projectId || undefined));
      setView(next);
      setDraft(draftOf(next.effective));
      setNotice(settings ? "Configuração salva. Vale para as próximas escolhas." : kind ? "A finalidade voltou a herdar a configuração." : projectId ? "O projeto voltou a herdar a configuração global." : "Valores iniciais restaurados.");
      onSaved();
    } catch (reason) { setError(hostReadError(reason, "Não foi possível salvar a configuração.")); }
    finally { setBusy(false); }
  }
  const field = (label: string, value: string, min: number, max: number, onChange: (value: string) => void) => <label key={label}>{label}
    <input type="number" inputMode="numeric" required min={min} max={max} step={1} value={value} disabled={busy} onChange={(event) => onChange(event.target.value)} /></label>;

  return <form onSubmit={(event) => {
    event.preventDefault();
    void save(settingsOf(draft));
  }}>
    <p>Em uso: {sourceLabel[view.source]}. {kind ? "Salvar aqui vale só para esta finalidade. A ordem é: finalidade no projeto, projeto, finalidade global e global." : projectId ?"Salvar aqui cria uma configuração completa do projeto, que substitui a global." : "Projetos com configuração própria não mudam."}</p>
    <div className="orchestration-filters routing-fields">
      <label>Estratégia<Select aria-label="Estratégia de roteamento" value={draft.strategy} disabled={busy} onChange={(strategy) => update({ strategy, ...(strategy === "custom" ? {} : { weights: draftOf(defaultRoutingSettings).weights }) })}
        options={routingStrategies.map((value) => ({ value, ...strategies[value] }))} /></label>
      {draft.strategy === "custom" && routingCriteria.map((criterion) => field(`Peso: ${criterionLabel[criterion].toLowerCase()}`, draft.weights[criterion], 0, 100, (value) => update({ weights: { ...draft.weights, [criterion]: value } })))}
      {field("Amostra mínima por participante", draft.minSamples, 1, 50, (minSamples) => update({ minSamples }))}
      {field("Período em dias", draft.periodDays, 1, 365, (periodDays) => update({ periodDays }))}
    </div>
    {draft.strategy !== "custom" && <p className="orchestration-meta">Pesos base: {routingCriteria.map((criterion) => `${criterionLabel[criterion].toLowerCase()} ${draft.weights[criterion]}`).join(", ")}. Para mudá-los, escolha Personalizada.</p>}
    <p className="orchestration-meta">Os pesos são proporcionais e não precisam somar 100. Um critério sem dado de nenhum participante sai da conta; se faltar só para um deles, ele recebe 50 pontos nesse critério.</p>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <div className="orchestration-actions">
      <button className="primary" disabled={busy}>{busy ? "Salvando…" : "Salvar configuração"}</button>
      <button type="button" className="secondary" disabled={busy || !own} onClick={() => void save(null)}>{kind ? "Remover configuração da finalidade" : projectId ? "Herdar do global" : "Restaurar valores iniciais"}</button>
    </div>
  </form>;
}
