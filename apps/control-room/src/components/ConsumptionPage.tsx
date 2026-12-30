import { useEffect, useState, type FormEvent } from "react";

import { providerLabel } from "./CoordinationReview.js";
import { ConsumptionChart, isoDay } from "./ConsumptionChart.js";
import { ExportActions } from "./ConsumptionExport.js";
import { InsightsPanel } from "./ConsumptionInsights.js";
import { providerState, quotaStateLabel } from "./ProvidersPage.js";
import { Select } from "./Select.js";
import { hostReadError, roleLabel } from "./UsageHistory.js";
import {
  centerDimensions, centerPeriods, type CenterDimension, type CenterFigures, type CenterFilter, type CenterGroup, type CenterGrouping, type CenterPeriod, type ConsumptionCenter
} from "../../../../src/core/consumption-center-types.js";
import { unreportedFilter } from "../../../../src/core/usage-history-types.js";
import type { ControlRoomClient, ProviderStatus } from "../services/contracts.js";
import { purposes } from "../services/purpose-defaults.js";
import "./orchestration.css";
import "./consumption.css";

const periodLabel: Record<CenterPeriod, string> = {
  today: "Hoje", week: "Nesta semana", month: "Neste mês", "7d": "Últimos 7 dias", "30d": "Últimos 30 dias", "90d": "Últimos 90 dias", all: "Todo o registro", custom: "Período personalizado"
};
const dimensionLabel: Record<CenterDimension, string> = {
  projectId: "Projeto", areaId: "Área", provider: "Provedor", model: "Modelo", agentId: "Agente", purpose: "Finalidade", origin: "Origem", taskId: "Tarefa", executionId: "Execução",
  automationId: "Automação", coordinationId: "Coordenação"
};
const missingLabel: Record<CenterDimension, string> = {
  projectId: "Sem projeto", areaId: "Sem Área", provider: "Provedor não informado", model: "Modelo não informado", agentId: "Sem agente", purpose: "Sem finalidade registrada", origin: "Origem não informada",
  taskId: "Fora de tarefas", executionId: "Fora de execuções", automationId: "Fora de automações", coordinationId: "Fora de coordenações"
};
const purposeLabel: Record<string, string> = { ...purposes, conversation: "Conversa", unknown: "Não classificada" };
const mainFilters: readonly CenterDimension[] = ["projectId", "areaId", "provider", "model"];
const moreFilters = centerDimensions.filter((dimension) => !mainFilters.includes(dimension));
export const tokenFields = [["total", "Total"], ["input", "Entrada"], ["output", "Saída"], ["thinking", "Raciocínio"], ["cacheRead", "Cache lido"], ["cacheWrite", "Cache gravado"]] as const;

const number = (value: number) => value.toLocaleString("pt-BR");
const dateTime = (value: string) => new Date(value).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
const tokensText = (value: number | null) => value === null ? "Não informado" : number(value);

/** The address keeps every filter, so a view can be reopened and the back button works. */
export function consumptionHash(filter: CenterFilter): string {
  const query = new URLSearchParams(Object.entries(filter).filter(([, value]) => value)).toString();
  return "#/consumption" + (query && `?${query}`);
}
export function consumptionRoute(hash: string): CenterFilter {
  const query = new URLSearchParams(hash.split("?")[1]);
  const period = centerPeriods.find((item) => item === query.get("period"));
  const groupBy = centerDimensions.find((item) => item === query.get("groupBy"));
  const [from, to] = [query.get("from"), query.get("to")];
  return {
    ...(period && (period !== "custom" || (from && to)) ? { period } : {}), ...(period === "custom" && from && to ? { from, to } : {}), ...(groupBy ? { groupBy } : {}),
    ...Object.fromEntries(centerDimensions.flatMap((name) => query.get(name) ? [[name, query.get(name)!]] : [])) as Partial<Record<CenterDimension, string>>
  };
}

function keyLabel(dimension: CenterDimension, key: string, label: string | null): string {
  if (key === unreportedFilter) return missingLabel[dimension];
  if (dimension === "provider") return providerLabel(key);
  if (dimension === "model") return key;
  if (dimension === "purpose") return purposeLabel[key] ?? key;
  if (dimension === "origin") return (roleLabel as Record<string, string>)[key] ?? key;
  // Attempts of a task share its title, and so do the coordinations of a conversation.
  const short = key.slice(0, 8);
  return label === null ? `Removido (${short})` : dimension === "executionId" || dimension === "coordinationId" ? `${label} · ${short}` : label;
}

/** Providers that may have a price: the registered ones and any other with recorded calls. */
function providerOptions(providers: readonly ProviderStatus[], { options }: ConsumptionCenter): Array<{ value: string; label: string }> {
  const known = providers.map(({ provider, label }) => ({ value: provider as string, label }));
  return [...known, ...options.provider.items.filter(({ value }) => value !== unreportedFilter && !known.some((item) => item.value === value)).map(({ value }) => ({ value, label: providerLabel(value) }))];
}

/** Consumption recorded by Eleazar and, apart from it, the quota of each account. Every number comes from one reading of the host. */
export function ConsumptionPage({ client, revision, providers, providersLoading, providersError }: {
  client: ControlRoomClient; revision: number; providers: ProviderStatus[]; providersLoading: boolean; providersError: string;
}) {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const follow = () => { if (/^#\/?consumption(\?|$)/.test(window.location.hash)) setHash(window.location.hash); };
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);
  const filter = consumptionRoute(hash);
  const request = JSON.stringify(filter);
  const { groupBy = "projectId", ...shared } = filter;
  const scope = JSON.stringify(shared);
  const [reading, setReading] = useState<{ scope: string; data: ConsumptionCenter } | null>(null);
  const [error, setError] = useState<{ request: string; text: string } | null>(null);
  const [saved, setSaved] = useState(0);

  useEffect(() => {
    if (!client.getConsumptionCenter) return;
    let current = true;
    client.getConsumptionCenter(JSON.parse(request) as CenterFilter).then((data) => { if (current) { setReading({ scope, data }); setError(null); } },
      (reason: unknown) => { if (current) setError({ request, text: hostReadError(reason, "Não foi possível consultar o consumo.") }); });
    return () => { current = false; };
  }, [client, request, scope, revision, saved]);

  const go = (next: CenterFilter) => { window.location.hash = consumptionHash(next); };
  const without = (...names: Array<keyof CenterFilter>) => Object.fromEntries(Object.entries(filter).filter(([name]) => !names.includes(name as keyof CenterFilter))) as CenterFilter;
  const choose = (dimension: CenterDimension, value: string) => go({ ...without(dimension), ...(value ? { [dimension]: value } as Partial<Record<CenterDimension, string>> : {}) });
  const custom = (from: string, to: string) => go({ ...filter, period: "custom", from, to });
  const setPeriod = (period: CenterPeriod) => {
    if (period !== "custom") return go({ ...without("from", "to"), period });
    const start = new Date();
    start.setDate(start.getDate() - 6);
    custom(isoDay(start), isoDay(new Date()));
  };

  // Numbers read under other filters are never shown; the options stay, so the fields do not go blank.
  const data = reading?.scope === scope ? reading.data : null;
  const active = centerDimensions.filter((dimension) => filter[dimension] !== undefined);
  const select = (dimension: CenterDimension) => {
    const known = reading?.data.options[dimension];
    const chosen = filter[dimension] ?? "";
    const options = (known?.items ?? []).map(({ value, label }) => ({ value, label: keyLabel(dimension, value, label) }));
    // The host always returns the chosen value, so it is only missing before the first answer.
    if (chosen && !options.some(({ value }) => value === chosen)) options.push({ value: chosen, label: keyLabel(dimension, chosen, "Consultando…") });
    options.sort((a, b) => a.label.localeCompare(b.label, "pt-BR"));
    return <label key={dimension}>{dimensionLabel[dimension]}<Select aria-label={`${dimensionLabel[dimension]} do consumo`} value={chosen} searchable={options.length > 8}
      options={[{ value: "", label: "Tudo" }, ...options]} onChange={(value) => choose(dimension, value)} />
      {known?.more && <small>Só as opções mais recentes. Reduza o período para ver outras.</small>}</label>;
  };

  return <div className="orchestration-page consumption-page">
    <nav className="orchestration-actions" aria-label="Páginas relacionadas ao consumo">
      <a href="#/orchestration?view=usage">Lista de execuções</a><a href="#/orchestration?view=budgets">Orçamentos</a><a href="#/providers">Provedores</a>
    </nav>
    {!client.getConsumptionCenter ? <p role="status">A Central de Consumo não está disponível neste servidor.</p> : <>
      <section aria-labelledby="consumption-filters">
        <h2 id="consumption-filters">Filtros</h2>
        <div className="orchestration-filters">
          <label>Período<Select aria-label="Período do consumo" value={filter.period ?? "7d"} options={centerPeriods.map((value) => ({ value, label: periodLabel[value] }))} onChange={setPeriod} /></label>
          {mainFilters.map(select)}
        </div>
        {filter.period === "custom" && <CustomPeriod key={`${filter.from}:${filter.to}`} from={filter.from!} to={filter.to!} onApply={custom} />}
        <details open={moreFilters.some((dimension) => filter[dimension] !== undefined) || undefined}><summary>Mais filtros</summary><div className="orchestration-filters">{moreFilters.map(select)}</div></details>
        {active.length > 0 && <div className="orchestration-actions"><button type="button" className="secondary" onClick={() => go(without(...centerDimensions))}>Limpar filtros ({active.length})</button></div>}
      </section>

      {error?.request === request && <p role="alert">{error.text}{data && " A última leitura foi mantida e pode estar desatualizada."}</p>}
      {data ? <Reading data={data} groupBy={groupBy} filter={filter} onGroup={(value) => go({ ...filter, groupBy: value })} onChoose={choose} onRange={custom} />
        : error?.request !== request && <p role="status">Consultando o consumo…</p>}
      {data && client.exportConsumption && <ExportActions save={client.exportConsumption} filter={filter} />}
      {data?.insights && <InsightsPanel insights={data.insights} client={client} providers={providerOptions(providers, data)} keyLabel={keyLabel} onSaved={() => setSaved((count) => count + 1)} />}
    </>}
    <Accounts providers={providers} loading={providersLoading} error={providersError} />
  </div>;
}

function CustomPeriod({ from, to, onApply }: { from: string; to: string; onApply(from: string, to: string): void }) {
  const [error, setError] = useState("");
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const [start, end] = [String(fields.get("from")), String(fields.get("to"))];
    if (!start || !end || start > end) return setError("Informe as duas datas, com o início antes do fim.");
    setError("");
    onApply(start, end);
  };
  return <form className="consumption-dates" onSubmit={submit} noValidate>
    <label>De<input type="date" name="from" defaultValue={from} required /></label>
    <label>Até<input type="date" name="to" defaultValue={to} required /></label>
    <button className="secondary">Aplicar período</button>
    {error && <p role="alert">{error}</p>}
  </form>;
}

function Reading({ data, groupBy, filter, onGroup, onChoose, onRange }: {
  data: ConsumptionCenter; groupBy: CenterDimension; filter: CenterFilter; onGroup(value: CenterDimension): void; onChoose(dimension: CenterDimension, value: string): void;
  onRange(from: string, to: string): void;
}) {
  const { totals, previous, range, previousRange, calendar } = data;
  const measurable = totals.calls - totals.notStarted;
  return <>
    {data.reading === "legacy" && <p role="note" className="budget-notice"><strong>Leitura original.</strong> Chat, chat em grupo, sugestões, comandos do terminal e cache gravado não aparecem aqui
      enquanto o consumo unificado não for ativado no terminal.</p>}

    <section aria-labelledby="consumption-calendar">
      <h2 id="consumption-calendar">Dia, semana e mês atuais</h2>
      <ul className="usage-totals">{([["daily", "Hoje"], ["weekly", "Nesta semana"], ["monthly", "Neste mês"]] as const).map(([name, label]) => <li key={name} className="usage-total">
        <span>{label}</span><strong>{totalText(calendar[name].figures)}</strong><small>{callsText(calendar[name].figures)}</small></li>)}</ul>
      <p className="orchestration-meta">Seguem os filtros, mas não o período escolhido. A semana começa na segunda-feira. Cada chamada conta quando começou; os orçamentos contam quando ela terminou.</p>
    </section>

    <section aria-labelledby="consumption-period">
      <h2 id="consumption-period">{periodLabel[data.period]}</h2>
      <p className="orchestration-meta">{range ? <>De {dateTime(range.since)} a {lastMoment(range.until)}.</> : "Todas as chamadas registradas."}
        {previousRange && <> Período anterior: de {dateTime(previousRange.since)} a {lastMoment(previousRange.until)}.</>}</p>
      <p><strong className="consumption-figure">{totalText(totals)}</strong> {callsText(totals)}</p>
      <p>{comparison(totals, previous)}</p>
      {totals.withoutTotal > 0 && <p className="orchestration-warning"><strong>Dados ausentes:</strong> {number(totals.withoutTotal)} de {number(measurable)} chamadas não têm total de tokens
        {totals.pending > 0 && ` (${number(totals.pending)} ainda sem encerrar)`}. O total é um mínimo, e nada foi estimado.</p>}
      {data.timeline.undated > 0 && <p className="orchestration-warning">{number(data.timeline.undated)} chamadas sem data registrada entram nos totais, mas não no gráfico.</p>}
    </section>

    {totals.calls > 0 && <>
      <section aria-labelledby="consumption-timeline">
        <h2 id="consumption-timeline">Evolução</h2>
        <ConsumptionChart key={JSON.stringify([data.period, range?.since, data.timeline.unit])} timeline={data.timeline} compared={previous !== null} onRange={onRange} />
      </section>
      <section aria-labelledby="consumption-composition">
        <h2 id="consumption-composition">Composição</h2>
        <ul className="usage-totals">{tokenFields.map(([field, label]) => {
          const { total, reported } = totals.tokens[field];
          return <li key={field} className="usage-total"><span>{label}</span><strong>{tokensText(total)}</strong><small>Informado por {number(reported)} de {number(measurable)} chamadas</small></li>;
        })}</ul>
        <p className="orchestration-meta">Os campos podem se sobrepor: em alguns provedores, o raciocínio já está dentro da saída. Por isso eles não são somados entre si nem usados para calcular um total ausente.
          Zero é um valor informado.</p>
      </section>
      <div className="consumption-columns">
        <Distribution title="Por provedor" grouping={data.providers} totals={totals} />
        <Distribution title="Por modelo" grouping={data.models} totals={totals} />
      </div>
    </>}

    <section aria-labelledby="consumption-groups">
      <h2 id="consumption-groups">Agrupamento</h2>
      <div className="orchestration-filters"><label>Agrupar por<Select aria-label="Agrupar o consumo por" value={groupBy}
        options={centerDimensions.map((value) => ({ value, label: dimensionLabel[value] }))} onChange={onGroup} /></label></div>
      {data.group.by !== groupBy ? <p role="status">Consultando o consumo…</p> : <Groups grouping={data.group} compared={previous !== null} chosen={filter[groupBy]} onChoose={onChoose} />}
    </section>
  </>;
}

/** The end of a range is not part of it. */
const lastMoment = (until: string) => dateTime(new Date(Date.parse(until) - 1).toISOString());
const callsText = ({ calls, notStarted, withoutTotal }: CenterFigures) => calls === 0 ? "Nenhuma chamada registrada"
  : `${number(calls)} ${calls === 1 ? "chamada" : "chamadas"}${withoutTotal ? ` · ${number(withoutTotal)} sem total` : ""}${notStarted ? ` · ${number(notStarted)} encerradas sem iniciar` : ""}`;
const totalText = ({ calls, withoutTotal, tokens: { total } }: CenterFigures) => total.total === null ? calls ? "Tokens não informados" : "Sem registros"
  : `${withoutTotal ? "Mínimo de " : ""}${number(total.total)} tokens`;

/** Only between two known totals. A previous period without records is absence of data, not zero. */
export function comparison(current: CenterFigures, previous: CenterFigures | null): string {
  if (!previous) return "Todo o registro não tem período anterior para comparar.";
  if (previous.calls === 0) return "Sem registros no período anterior para comparar.";
  const [now, before] = [current.tokens.total.total, previous.tokens.total.total];
  if (current.calls === 0) return `Nenhuma chamada agora; o período anterior teve ${totalText(previous).toLowerCase()}.`;
  if (now === null || before === null) return "Comparação indisponível: um dos períodos não tem tokens informados.";
  const difference = now - before;
  const sign = difference > 0 ? "+" : "";
  const percent = before === 0 ? "" : ` (${sign}${(difference / before * 100).toLocaleString("pt-BR", { maximumFractionDigits: 1 })}%)`;
  return `${difference === 0 ? "Igual ao período anterior" : `${sign}${number(difference)} tokens${percent} em relação ao período anterior`}, que teve ${number(before)}.${
    current.withoutTotal || previous.withoutTotal ? " Comparação parcial: há chamadas sem total." : ""}`;
}

const shownInDistribution = 8;
function Distribution({ title, grouping, totals }: { title: string; grouping: CenterGrouping; totals: CenterFigures }) {
  const whole = totals.tokens.total.total;
  const hidden = grouping.count - Math.min(grouping.items.length, shownInDistribution);
  return <section aria-label={title}>
    <h2>{title}</h2>
    <ul className="consumption-shares">{grouping.items.slice(0, shownInDistribution).map(({ key, label, figures }) => {
      const total = figures.tokens.total.total;
      const share = whole && total !== null ? total / whole * 100 : null;
      return <li key={key}><span>{keyLabel(grouping.by, key, label)}</span>
        <strong>{totalText(figures)}{share !== null && ` · ${share.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}%`}</strong>
        <div className="consumption-share" aria-hidden="true"><span style={{ width: `${share ?? 0}%` }} /></div>
        <small>{callsText(figures)}</small></li>;
    })}</ul>
    <p className="orchestration-meta">{hidden > 0 && `Mais ${number(hidden)} no agrupamento abaixo. `}Percentuais sobre os tokens com total informado.</p>
  </section>;
}

function Groups({ grouping, compared, chosen, onChoose }: { grouping: CenterGrouping; compared: boolean; chosen: string | undefined; onChoose(dimension: CenterDimension, value: string): void }) {
  const { by, items, count, rest } = grouping;
  if (!items.length) return <p role="status">Nenhuma chamada com estes filtros.</p>;
  const cells = (figures: CenterFigures, previous: CenterGroup["previous"]) => <>
    {tokenFields.map(([field]) => <td key={field}>{tokensText(figures.tokens[field].total)}</td>)}
    <td>{number(figures.calls)}</td><td>{number(figures.withoutTotal)}</td>
    {compared && <td>{previous ? previous.calls ? tokensText(previous.tokens.total.total) : "Sem registros" : "—"}</td>}
  </>;
  return <>
    <div className="consumption-table" role="region" aria-label={`Consumo por ${dimensionLabel[by].toLowerCase()}`} tabIndex={0}><table>
      <thead><tr><th scope="col">{dimensionLabel[by]}</th>{tokenFields.map(([field, label]) => <th key={field} scope="col">{label}</th>)}<th scope="col">Chamadas</th><th scope="col">Sem total</th>
        {compared && <th scope="col">Total anterior</th>}</tr></thead>
      <tbody>{items.map(({ key, label, figures, previous }) => {
        const name = keyLabel(by, key, label);
        return <tr key={key}><th scope="row">{chosen === key ? name : <button type="button" className="text-button" aria-label={`Filtrar por ${name}`} onClick={() => onChoose(by, key)}>{name}</button>}</th>{cells(figures, previous)}</tr>;
      })}
      {rest && <tr><th scope="row">Demais ({number(count - items.length)})</th>{cells(rest, null)}</tr>}</tbody>
    </table></div>
    <p className="orchestration-meta">{rest ? `Os ${number(items.length)} maiores de ${number(count)}; “Demais” soma os outros.` : `${number(count)} no total.`} Escolha um nome para filtrar a página por ele.</p>
  </>;
}

/** What the account reports is another measure: it includes uses outside Eleazar and is never added to the tokens above. */
function Accounts({ providers, loading, error }: { providers: ProviderStatus[]; loading: boolean; error: string }) {
  return <section aria-labelledby="consumption-accounts">
    <h2 id="consumption-accounts">Cotas das contas</h2>
    <p className="orchestration-meta">Informadas pelos provedores, incluem usos fora do Eleazar e não mudam com os filtros nem se somam aos tokens registrados.</p>
    {error && <p role="alert">Não foi possível consultar as cotas: {error}</p>}
    {!providers.length ? !error && <p role="status">{loading ? "Consultando as cotas…" : "Nenhum provedor registrado."}</p>
      : <ul className="consumption-accounts">{providers.map((status) => <Account key={status.provider} status={status} />)}</ul>}
  </section>;
}

function Account({ status }: { status: ProviderStatus }) {
  const { usage, label } = status;
  const state = providerState(status);
  const used = usage.source === "codex_account" ? usage.usedPercent : null;
  const { credits } = usage;
  const percent = (value: number) => value.toLocaleString("pt-BR", { maximumFractionDigits: 1 });
  return <li className="orchestration-item">
    <div className="orchestration-heading"><h3>{label}</h3><span className={`status ${state.tone}`}>{state.label}</span>
      {used !== null && usage.quota?.source === "account" && <span className={`quota-state ${usage.quota.state}`}>{quotaStateLabel[usage.quota.state]}</span>}</div>
    {used === null ? <p>Cota não informada pelo provedor.</p> : <>
      <progress max={100} value={Math.min(used, 100)} aria-label={`Cota da conta usada em ${label}`} />
      <p>{percent(used)}% usada, {percent(Math.max(0, 100 - used))}% disponível.</p>
    </>}
    <p className="orchestration-meta">{used === null ? "Renovação não informada." : !usage.resetAt ? "Renovação não informada pela conta."
      : Date.parse(usage.resetAt) <= Date.now() ? `A renovação prevista para ${dateTime(usage.resetAt)} já passou. Atualize a página para ler a cota nova.` : `Renova em ${dateTime(usage.resetAt)}.`}
      {credits && ` Créditos extras: ${credits.unlimited ? "ilimitados" : !credits.hasCredits ? "nenhum" : credits.balance === null ? "disponíveis, saldo não informado" : `saldo ${credits.balance}`}.`}</p>
  </li>;
}
