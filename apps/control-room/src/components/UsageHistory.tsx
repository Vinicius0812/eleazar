import { useEffect, useState } from "react";

import { providerLabel } from "./CoordinationReview.js";
import { Select } from "./Select.js";
import { maxUsageItems, unreportedFilter } from "../../../../src/core/usage-history-types.js";
import type { ControlRoomClient, Project, TokenField, TokenUsage, UsageGroup, UsageHistory as History, UsageItem, UsagePeriod, UsageRole, UsageState } from "../services/contracts.js";

const pageSize = 50;
const periods: Array<{ value: UsagePeriod; label: string }> = [
  { value: "24h", label: "Últimas 24 horas" }, { value: "7d", label: "Últimos 7 dias" }, { value: "30d", label: "Últimos 30 dias" },
  { value: "90d", label: "Últimos 90 dias" }, { value: "all", label: "Todo o histórico" }
];
export const roleLabel: Record<UsageRole, string> = { task: "Tarefa", write: "Subtarefa de escrita", text: "Subtarefa de texto", planning: "Planejamento", review: "Revisão", consolidation: "Consolidação",
  automation: "Automação", chat: "Chat", group_chat: "Chat em grupo", suggestion: "Sugestão", cli: "Terminal" };
const stateLabel: Record<UsageState, string> = { waiting: "Aguardando", running: "Em execução", completed: "Concluída", failed: "Falhou", cancelled: "Cancelada", interrupted: "Interrompida" };
export const usageFields: ReadonlyArray<readonly [TokenField, string]> = [["total", "no total"], ["input", "de entrada"], ["output", "de saída"], ["thinking", "de raciocínio"], ["cacheRead", "lidos do cache"]];
const groupLabel: Record<UsageGroup, string> = {
  all: "Execuções", completed: "Concluídas", failed: "Com falha", cancelled: "Canceladas", interrupted: "Interrompidas", active: "Em andamento",
  reported: "Com consumo informado", unavailable: "Consumo indisponível", not_started: "Encerradas sem iniciar", duration: "Tempo de execução",
  "tokens:total": "Tokens no total", "tokens:input": "Tokens de entrada", "tokens:output": "Tokens de saída", "tokens:thinking": "Tokens de raciocínio", "tokens:cacheRead": "Tokens lidos do cache",
  "tokens:cacheWrite": "Tokens gravados no cache"
};
const coverageNote = { unavailable: "Consumo indisponível: o provedor não informou.", pending: "Consumo ainda não informado.", not_started: "Encerrada sem iniciar." };

const number = (value: number) => value.toLocaleString("pt-BR");
const dateTime = (value: string) => new Date(value).toLocaleString("pt-BR");
export function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms} ms`;
  const seconds = Math.floor(ms / 1_000);
  const parts = [[Math.floor(seconds / 3_600), "h"], [Math.floor(seconds / 60) % 60, "min"], [seconds % 60, "s"]] as const;
  return parts.filter(([value]) => value > 0).slice(0, 2).map(([value, unit]) => `${value} ${unit}`).join(" ");
}

/** Only what the provider reported, field by field; empty when it reported nothing. */
export function usageSummary(usage: TokenUsage | null | undefined): string {
  return usageFields.flatMap(([field, label]) => {
    const value = usage?.[field];
    return value === undefined ? [] : [`${number(value)} tokens ${label}`];
  }).join(", ");
}

/** An older host does not have the routes of this page. */
export function hostReadError(reason: unknown, fallback: string): string {
  const text = reason instanceof Error ? reason.message : fallback;
  return /Rota n[aã]o encontrada/i.test(text) ? "O servidor local ainda está na versão anterior. Reinicie o Control Room quando não houver tarefas em andamento." : text;
}

/** Executions and reported usage. The project and the Area come from the page; the other filters live here. */
export function UsageHistory({ client, projects, projectId, areaId, revision }: { client: ControlRoomClient; projects: Project[]; projectId: string; areaId: string; revision: number }) {
  const [period, setPeriod] = useState<UsagePeriod>("7d");
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [group, setGroup] = useState<UsageGroup>("all");
  const [limit, setLimit] = useState(pageSize);
  const [reading, setReading] = useState<{ scope: string; data: History } | null>(null);
  const [error, setError] = useState("");
  const scope = JSON.stringify([period, projectId, areaId, provider, model]);

  useEffect(() => {
    if (!client.getUsageHistory) return;
    let current = true;
    client.getUsageHistory({ period, group, limit, ...(projectId ? { projectId } : {}), ...(areaId ? { areaId } : {}), ...(provider ? { provider } : {}), ...(model ? { model } : {}) })
      .then((data) => { if (current) { setReading({ scope, data }); setError(""); } },
        (reason: unknown) => { if (current) setError(hostReadError(reason, "Não foi possível consultar as execuções.")); });
    return () => { current = false; };
  }, [client, scope, period, projectId, areaId, provider, model, group, limit, revision]);

  if (!client.getUsageHistory) return <p role="status">O histórico de execuções não está disponível neste servidor.</p>;

  // Numbers read under other filters are never shown.
  const data = reading?.scope === scope ? reading.data : null;
  const known = (values: string[], selected: string) => [...new Set([...values, ...(selected ? [selected] : [])])];
  const filterBy = (apply: () => void) => { apply(); setLimit(pageSize); };
  const open = (next: UsageGroup) => filterBy(() => setGroup(next));

  return <div className="usage-history">
    <div className="orchestration-filters">
      <label>Período<Select aria-label="Período do histórico" value={period} options={periods} onChange={(value) => filterBy(() => setPeriod(value))} /></label>
      <label>Provedor<Select aria-label="Provedor do histórico" value={provider}
        options={[{ value: "", label: "Todos os provedores" }, ...known(reading?.data.options.providers ?? [], provider)
          .map((value) => ({ value, label: value === unreportedFilter ? "Provedor não informado" : providerLabel(value) }))]}
        onChange={(value) => filterBy(() => { setProvider(value); setModel(""); })} /></label>
      <label>Modelo<Select aria-label="Modelo do histórico" value={model} searchable={(reading?.data.options.models.length ?? 0) > 8}
        options={[{ value: "", label: "Todos os modelos" }, ...known(reading?.data.options.models ?? [], model)
          .map((value) => ({ value, label: value === unreportedFilter ? "Modelo não informado" : value }))]}
        onChange={(value) => filterBy(() => setModel(value))} /></label>
    </div>
    {error && <p role="alert">{error}{data && " A última leitura foi mantida e pode estar desatualizada."}</p>}
    {data?.reading === "unified" && <p role="note" className="budget-notice"><strong>Consumo unificado.</strong> Os totais agora incluem chat, chat em grupo, sugestões e comandos do terminal,
      além de tarefas, automações e coordenações. Por isso podem ser maiores que os anteriores.</p>}
    {data ? <Totals data={data} group={group} onOpen={open} /> : !error && <p role="status">Consultando as execuções…</p>}
    {data && <section id="usage-details" aria-labelledby="usage-details-title">
      <h2 id="usage-details-title">Detalhes: {groupLabel[group].toLowerCase()}</h2>
      {data.group !== group ? !error && <p role="status">Consultando as execuções…</p> : <>
        <p role="status">{data.count ? `Mostrando ${number(data.items.length)} de ${number(data.count)} execuções, da mais recente para a mais antiga.` : "Nenhuma execução neste total."}</p>
        {data.items.length > 0 && <ul className="orchestration-steps">{data.items.map((item) => <Item key={item.id} item={item} projects={projects} />)}</ul>}
        {data.count > data.items.length && (limit < maxUsageItems
          ? <div className="orchestration-actions"><button type="button" className="secondary" onClick={() => setLimit((value) => Math.min(value + pageSize, maxUsageItems))}>Carregar mais execuções</button></div>
          : <p>A lista mostra até {number(maxUsageItems)} execuções. Use os filtros para ver as demais; os totais já incluem todas.</p>)}
      </>}
    </section>}
  </div>;
}

function Totals({ data, group, onOpen }: { data: History; group: UsageGroup; onOpen(group: UsageGroup): void }) {
  const { totals } = data;
  const ended = totals.reported + totals.unavailable;
  const total = (id: UsageGroup, value: string, note?: string) => <li key={id}>
    <button type="button" className="usage-total" aria-pressed={group === id} aria-controls="usage-details" onClick={() => onOpen(id)}>
      <strong>{value}</strong><span>{groupLabel[id]}</span>{note && <small>{note}</small>}
    </button></li>;
  return <>
    <p className="orchestration-meta">{data.since ? <>Execuções iniciadas desde <time dateTime={data.since}>{dateTime(data.since)}</time>.</> : "Todas as execuções registradas."} Escolha um total para ver as execuções que o compõem.</p>
    <section aria-labelledby="usage-executions">
      <h2 id="usage-executions">Execuções</h2>
      <ul className="usage-totals">
        {total("all", number(totals.executions))}
        {total("completed", number(totals.completed))}
        {total("failed", number(totals.failed))}
        {total("cancelled", number(totals.cancelled))}
        {total("interrupted", number(totals.interrupted))}
        {total("active", number(totals.active))}
        {total("duration", totals.duration.measured ? formatDuration(totals.duration.ms) : "Indisponível", `Soma de ${number(totals.duration.measured)} execuções medidas`)}
      </ul>
    </section>
    <section aria-labelledby="usage-tokens">
      <h2 id="usage-tokens">Consumo informado</h2>
      <p>{ended ? <><strong>Cobertura: {number(totals.reported)} de {number(ended)} execuções ({Math.floor(totals.reported / ended * 100)}%)</strong> informaram consumo.</> : <strong>Cobertura: nenhuma execução encerrada para medir.</strong>}{" "}
        A conta considera as execuções que iniciaram e já terminaram. Ficam fora dela {number(totals.active)} em andamento e {number(totals.notStarted)} encerradas sem iniciar.</p>
      <ul className="usage-totals">
        {total("reported", number(totals.reported))}
        {total("unavailable", number(totals.unavailable))}
        {total("not_started", number(totals.notStarted))}
        {totals.tokens.map(({ field, total: sum, reported }) => total(`tokens:${field}`, sum === null ? "Indisponível" : number(sum), `Informado por ${number(reported)} de ${number(ended)} execuções`))}
      </ul>
      <p className="orchestration-meta">Cada campo soma só o que os provedores informaram. Zero é um valor informado; “Indisponível” significa que nenhuma execução informou o campo. Nenhum valor é estimado e custos não são calculados.</p>
    </section>
  </>;
}

function Item({ item, projects }: { item: UsageItem; projects: Project[] }) {
  const { source, usage, coverage } = item;
  const name = item.title ?? roleLabel[item.role];
  const unlinked = item.role === "chat" || item.role === "group_chat" || item.role === "suggestion" || item.role === "cli";
  const project = item.projectId === null && unlinked ? "Sem projeto" : projects.find((entry) => entry.id === item.projectId)?.name ?? "Projeto indisponível";
  const area = item.areaId ? ` · ${item.areaName ?? "Área removida"}` : "";
  const when = item.at ? dateTime(item.at) : "data não informada";
  const time = item.at ? <time dateTime={item.at}>{when}</time> : when;
  const cacheWrite = usage?.cacheWrite === undefined ? "" : `${number(usage.cacheWrite)} tokens gravados no cache`;
  return <li>
    <div className="orchestration-heading"><strong>{name}</strong>{item.title && <span className="chat-tag">{roleLabel[item.role]}</span>}<span className="chat-tag">{stateLabel[item.state]}</span></div>
    <p>{item.provider ? providerLabel(item.provider) : "Provedor não informado"} · {item.model ?? "modelo não informado"}</p>
    <p className="orchestration-meta">{project}{area} · {item.startedAt ? "Início em" : "Registro em"} {time} · {item.durationMs !== null ? `Duração: ${formatDuration(item.durationMs)}`
      : item.state === "running" || item.state === "waiting" ? "Sem duração final" : "Duração indisponível"}</p>
    <p>{coverage === "reported" ? [usageSummary(usage), cacheWrite].filter(Boolean).join(", ") : coverageNote[coverage]}</p>
    <div className="orchestration-actions">{source.kind === "execution"
      ? <a href={`#/executions/${encodeURIComponent(source.executionId)}`} aria-label={`Abrir rodada de ${name}, ${when}`}>Abrir rodada</a>
      : source.kind !== "none" && <a href={`#/chat/${encodeURIComponent(source.conversationId)}${source.kind === "coordination" ? `?coordination=${encodeURIComponent(source.coordinationId)}` : ""}`}
        aria-label={`Abrir na conversa: ${name}, ${when}`}>Abrir na conversa</a>}</div>
  </li>;
}
