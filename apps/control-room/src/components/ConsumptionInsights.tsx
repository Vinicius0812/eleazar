import { useState, type FormEvent, type ReactNode } from "react";

import { providerLabel } from "./CoordinationReview.js";
import { Select } from "./Select.js";
import { budgetName } from "../../../../src/core/consumption-budget.js";
import type { CenterDimension } from "../../../../src/core/consumption-center-types.js";
import {
  billings, missingCosts, projectionMinimum, type Billing, type BudgetEventKind, type BudgetOutlook, type ChargeInput, type ConsumptionInsights, type CostFigures, type CostGrouping,
  type MissingCost, type PriceChannel, type PriceInput, type PriceVersion, type Recommendation
} from "../../../../src/core/consumption-insights-types.js";
import type { ControlRoomClient } from "../services/contracts.js";

type KeyLabel = (dimension: CenterDimension, key: string, label: string | null) => string;
type Efficiency = ConsumptionInsights["efficiency"];

const billingLabel: Record<Billing, string> = { api: "API", subscription: "Assinatura", credits: "Créditos adicionais" };
const billingNote: Record<Billing, string> = {
  api: "Estimativa pelo preço que você informou.", subscription: "Valor equivalente: a assinatura não cobra por token.", credits: "Estimativa. O saldo real está na conta do provedor."
};
const channelLabel: Record<PriceChannel, string> = { agent: "Agente (CLI)", api: "API por chave" };
const missingLabel: Record<MissingCost, string> = {
  no_model: "sem modelo ou provedor informado", undated: "sem data", no_price: "sem preço em vigor", no_breakdown: "sem entrada ou saída informada", composition: "com composição de tokens não confirmada"
};
const stateLabel: Record<BudgetOutlook["state"], string> = { ok: "Dentro do limite", warning: "Atenção", critical: "Perto do bloqueio", blocked: "Bloqueado" };
const eventLabel: Record<BudgetEventKind, string> = { warning: "Primeiro alerta", critical: "Segundo alerta", blocked: "Limite de bloqueio atingido", refused: "Envio recusado" };

const number = (value: number, digits = 0) => value.toLocaleString("pt-BR", { maximumFractionDigits: digits });
const percent = (ratio: number | null) => ratio === null ? "Sem base para calcular" : `${number(ratio * 100, 1)}%`;
const dateTime = (value: string) => new Date(value).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
const dayText = (value: string) => value.split("-").reverse().join("/");
export const money = (value: number, currency: string) => value.toLocaleString("pt-BR", { style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: 4 });
const plural = (count: number, one: string, many: string) => `${number(count)} ${count === 1 ? one : many}`;
const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
function duration(ms: number | null): string {
  if (ms === null) return "Sem base para calcular";
  const seconds = Math.round(ms / 1_000);
  return seconds < 60 ? `${number(ms / 1_000, 1)} s` : seconds < 3_600 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${Math.floor(seconds / 3_600)} h ${Math.floor(seconds % 3_600 / 60)} min`;
}
/** Empty is null; an invalid text is never read as a number. */
export function decimal(text: string): number | null | undefined {
  const value = text.trim();
  return !value ? null : /^\d+([.,]\d+)?$/.test(value) ? Number(value.replace(",", ".")) : undefined;
}

/** Amounts of different billings and currencies stay apart: adding them would presume a conversion or a charge. */
function costText(costs: CostFigures): string {
  if (!costs.amounts.length) return costs.calls ? "Sem custo calculado" : "Sem chamadas";
  return costs.amounts.map(({ billing, currency, amount, partial }) => `${partial ? "Mínimo de " : ""}${money(amount, currency)} (${billingLabel[billing].toLowerCase()})`).join(" · ");
}
const missingText = ({ missing }: CostFigures) => missingCosts.filter((name) => missing[name]).map((name) => `${number(missing[name])} ${missingLabel[name]}`).join(", ");

export function InsightsPanel({ insights, client, providers, keyLabel, onSaved }: {
  insights: ConsumptionInsights; client: ControlRoomClient; providers: ReadonlyArray<{ value: string; label: string }>; keyLabel: KeyLabel; onSaved(): void;
}) {
  return <>
    <Recommendations items={insights.recommendations} keyLabel={keyLabel} />
    <Costs insights={insights} client={client} providers={providers} keyLabel={keyLabel} onSaved={onSaved} />
    <EfficiencySection efficiency={insights.efficiency} />
    <BudgetSection insights={insights} keyLabel={keyLabel} />
  </>;
}

function recommendationText(item: Recommendation, keyLabel: KeyLabel): ReactNode {
  switch (item.code) {
    case "budget_blocked": return <>{plural(item.count, "orçamento atingiu", "orçamentos atingiram")} o percentual de bloqueio. <a href="#consumption-budgets" onClick={toSection}>Ver orçamentos</a></>;
    case "budget_near": return <>{plural(item.count, "orçamento passou", "orçamentos passaram")} de um alerta. <a href="#consumption-budgets" onClick={toSection}>Ver orçamentos</a></>;
    case "budget_projection": return <>No ritmo atual, {plural(item.count, "orçamento pode", "orçamentos podem")} chegar ao bloqueio antes de renovar (estimativa).</>;
    case "project_without_budget": return <>{keyLabel("projectId", item.key, item.label)} concentra {number(item.percent, 1)}% dos tokens de projetos e não tem orçamento próprio. <a href="#/orchestration?view=budgets">Definir orçamento</a></>;
    case "failures": return <>{number(item.count)} de {number(item.base)} chamadas concluídas ou com falha falharam. Confira os motivos na <a href="#/orchestration?view=usage">lista de execuções</a>.</>;
    case "rework": return <>{number(item.count)} de {number(item.base)} tarefas tiveram mais de uma execução. Pedidos mais específicos podem reduzir novas tentativas.</>;
    case "missing_totals": return <>{number(item.count)} de {number(item.base)} chamadas não informaram o total. Trate os totais e as projeções como mínimos.</>;
    case "unpriced": return <>{plural(item.count, "modelo usado não tem", "modelos usados não têm")} preço em vigor em alguma chamada. Informe os preços em Custos, se quiser estimar.</>;
  }
}
/** The address of the page holds the filters, so an anchor must not replace it. */
function toSection(event: { preventDefault(): void }) {
  event.preventDefault();
  const heading = document.getElementById("consumption-budgets");
  heading?.scrollIntoView?.({ block: "start" });
  heading?.focus({ preventScroll: true });
}

function Recommendations({ items, keyLabel }: { items: readonly Recommendation[]; keyLabel: KeyLabel }) {
  return <section aria-labelledby="consumption-recommendations">
    <h2 id="consumption-recommendations">Recomendações</h2>
    {items.length ? <ul className="consumption-notes">{items.map((item) => <li key={item.code + ("key" in item ? item.key : "")}>{recommendationText(item, keyLabel)}</li>)}</ul>
      : <p>Nada a destacar com estes filtros.</p>}
    <p className="orchestration-meta">São só sugestões. Nenhuma altera orçamentos, provedores ou envios.</p>
  </section>;
}

function Costs({ insights: { costs, charges, prices, unpriced }, client, providers, keyLabel, onSaved }: Parameters<typeof InsightsPanel>[0]) {
  const [suggested, setSuggested] = useState<{ provider: string; model: string; channel: PriceChannel; position: number } | null>(null);
  const [error, setError] = useState("");
  const { total } = costs;
  const remove = async (id: number) => {
    setError("");
    try { await client.removeConsumptionCharge!(id); onSaved(); } catch (reason) { setError(reason instanceof Error ? reason.message : "Não foi possível remover."); }
  };
  return <section aria-labelledby="consumption-costs">
    <h2 id="consumption-costs">Custos</h2>
    <h3>Estimados</h3>
    {total.amounts.length > 0 && <ul className="usage-totals">{total.amounts.map(({ billing, currency, amount, calls, partial }) => <li key={billing + currency} className="usage-total">
      <span>{billingLabel[billing]} · {currency}</span><strong>{partial ? "Mínimo de " : ""}{money(amount, currency)}</strong>
      <small>{plural(calls, "chamada", "chamadas")}{partial > 0 && `, ${number(partial)} com parte sem preço ou medida`}. {billingNote[billing]}</small></li>)}</ul>}
    <p>{total.calls === 0 ? "Nenhuma chamada para calcular." : `${number(total.priced)} de ${number(total.calls)} chamadas têm custo estimado.`}
      {total.priced < total.calls && ` Fora do cálculo: ${missingText(total)}.`}</p>
    <p className="orchestration-meta">Cada chamada usa o preço em vigor quando começou. Nenhum preço, moeda ou cobrança é presumido, e valores de cobranças ou moedas diferentes não são somados.
      O cache é calculado à parte da entrada, e o raciocínio já está na saída.</p>

    <h3>Reais</h3>
    {charges.totals.length ? <>
      <ul className="usage-totals">{charges.totals.map(({ billing, currency, amount }) => <li key={billing + currency} className="usage-total"><span>{billingLabel[billing]} · {currency}</span>
        <strong>{money(amount, currency)}</strong><small>Informado por você</small></li>)}</ul>
      <ul className="consumption-notes">{charges.items.map((item) => <li key={item.id}>{dayText(item.chargedOn)} · {providerLabel(item.provider)} · {billingLabel[item.billing]} · {money(item.amount, item.currency)}{" "}
        {client.removeConsumptionCharge && <button type="button" className="text-button" aria-label={`Remover cobrança de ${money(item.amount, item.currency)} em ${dayText(item.chargedOn)}`}
          onClick={() => void remove(item.id)}>Remover</button>}</li>)}</ul></> : <p>Nenhuma cobrança real informada neste período.</p>}
    <p className="orchestration-meta">Valem para a conta inteira: seguem o período e o filtro de provedor, mas não são divididos entre projetos ou tarefas nem somados às estimativas.</p>
    {error && <p role="alert">{error}</p>}

    {total.calls > 0 && <>
      <CostTable title="Custo por provedor" heading="Provedor" grouping={costs.providers} keyLabel={keyLabel} />
      <CostTable title="Custo por projeto" heading="Projeto" grouping={costs.projects} keyLabel={keyLabel} />
      <CostTable title="Custo por tarefa" heading="Tarefa" grouping={costs.tasks} keyLabel={keyLabel} />
    </>}

    {unpriced.count > 0 && <><h3>Modelos sem preço</h3>
      <ul className="consumption-notes">{unpriced.items.map(({ provider, model, channel, calls }, index) => <li key={`${provider}:${model}:${channel}`}>{providerLabel(provider)} · {model} · {channelLabel[channel]} · {plural(calls, "chamada", "chamadas")}{" "}
        {client.saveConsumptionPrice && <button type="button" className="text-button" aria-label={`Preencher preço de ${model}, ${channelLabel[channel]}`}
          onClick={() => setSuggested({ provider, model, channel, position: index })}>Preencher preço</button>}</li>)}</ul>
      {unpriced.count > unpriced.items.length && <p className="orchestration-meta">E mais {number(unpriced.count - unpriced.items.length)}.</p>}</>}

    {client.saveConsumptionPrice && <details open={suggested !== null || undefined}><summary>Informar preço de um modelo</summary>
      <PriceForm key={suggested ? `${suggested.provider}:${suggested.model}:${suggested.channel}` : "new"} initial={suggested} providers={providers}
        onSave={async (price) => { await client.saveConsumptionPrice!(price); onSaved(); }} /></details>}
    {prices.length > 0 && <details><summary>Preços informados ({number(prices.length)})</summary><PriceTable prices={prices} /></details>}
    {client.saveConsumptionCharge && <details><summary>Informar cobrança real</summary>
      <ChargeForm providers={providers} onSave={async (charge) => { await client.saveConsumptionCharge!(charge); onSaved(); }} /></details>}
  </section>;
}

function CostTable({ title, heading, grouping: { by, items, count, rest }, keyLabel }: { title: string; heading: string; grouping: CostGrouping; keyLabel: KeyLabel }) {
  const cells = (costs: CostFigures) => <><td>{costText(costs)}</td><td>{number(costs.priced)} de {number(costs.calls)}</td><td>{missingText(costs) || "—"}</td></>;
  return <details><summary>{title} ({number(count)})</summary>
    <div className="consumption-table" role="region" aria-label={title} tabIndex={0}><table>
      <thead><tr><th scope="col">{heading}</th><th scope="col">Custo estimado</th><th scope="col">Chamadas com custo</th><th scope="col">Fora do cálculo</th></tr></thead>
      <tbody>{items.map(({ key, label, costs }) => <tr key={key}><th scope="row">{keyLabel(by, key, label)}</th>{cells(costs)}</tr>)}
        {rest && <tr><th scope="row">Demais ({number(count - items.length)})</th>{cells(rest)}</tr>}</tbody>
    </table></div></details>;
}

function PriceTable({ prices }: { prices: readonly PriceVersion[] }) {
  const rate = (value: number | null | undefined, currency: string) => value === null || value === undefined ? "Não informado" : money(value, currency);
  return <><div className="consumption-table" role="region" aria-label="Preços informados" tabIndex={0}><table>
    <thead><tr><th scope="col">Modelo</th><th scope="col">Canal</th><th scope="col">Cobrança</th><th scope="col">Vale desde</th><th scope="col">Entrada</th><th scope="col">Saída</th><th scope="col">Cache lido</th><th scope="col">Cache gravado</th></tr></thead>
    <tbody>{prices.map(({ id, provider, model, channel, billing, currency, rates, effectiveFrom }) => <tr key={id}><th scope="row">{providerLabel(provider)} · {model}</th><td>{channelLabel[channel]}</td>
      <td>{billingLabel[billing]}</td><td>{dateTime(effectiveFrom)}</td>{rates ? <><td>{rate(rates.input, currency)}</td><td>{rate(rates.output, currency)}</td><td>{rate(rates.cacheRead, currency)}</td>
        <td>{rate(rates.cacheWrite, currency)}</td></> : <td colSpan={4}>Preço encerrado</td>}</tr>)}</tbody>
  </table></div><p className="orchestration-meta">Por milhão de tokens. Cada versão vale até a seguinte do mesmo modelo e canal, e nenhuma é alterada ou apagada.</p></>;
}

/** Saves with feedback. The fields are kept when it fails. */
function useSave<T>(save: (value: T) => Promise<void>, done: string) {
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; failed: boolean } | null>(null);
  const fail = (text: string) => setFeedback({ text, failed: true });
  const send = async (value: T) => {
    setBusy(true);
    setFeedback(null);
    try { await save(value); setFeedback({ text: done, failed: false }); }
    catch (reason) { fail(reason instanceof Error ? reason.message : "Não foi possível salvar."); }
    finally { setBusy(false); }
  };
  return { busy, send, fail, shown: feedback && <p role={feedback.failed ? "alert" : "status"}>{feedback.text}</p> };
}

const billingOptions = billings.map((value) => ({ value, label: billingLabel[value] }));

function PriceForm({ initial, providers, onSave }: {
  initial: Pick<PriceInput, "provider" | "model" | "channel"> | null; providers: ReadonlyArray<{ value: string; label: string }>; onSave(price: PriceInput): Promise<void>;
}) {
  const [provider, setProvider] = useState(initial?.provider ?? "");
  const [channel, setChannel] = useState<PriceChannel>(initial?.channel ?? "agent");
  const [billing, setBilling] = useState<Billing | "">(initial?.channel === "api" ? "api" : "");
  const [ends, setEnds] = useState(false);
  const { busy, send, fail, shown } = useSave(onSave, "Preço salvo.");
  const options = initial && !providers.some(({ value }) => value === initial.provider) ? [...providers, { value: initial.provider, label: providerLabel(initial.provider) }] : providers;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "").trim();
    if (!provider || !text("model") || !billing) return fail("Informe o provedor, o modelo e a forma de cobrança.");
    if (!/^[A-Za-z]{3}$/.test(text("currency"))) return fail("Informe a moeda com três letras, como USD ou BRL.");
    const [input, output, cacheRead, cacheWrite] = ["input", "output", "cacheRead", "cacheWrite"].map((name) => decimal(text(name)));
    if (!ends && (input === null || input === undefined || output === null || output === undefined || cacheRead === undefined || cacheWrite === undefined)) {
      return fail("Informe os preços de entrada e saída, sem separador de milhar. Os de cache são opcionais.");
    }
    const [year, month, day] = text("from").split("-").map(Number);
    void send({ provider, model: text("model"), channel, billing, currency: text("currency").toUpperCase(),
      rates: ends ? null : { input: input!, output: output!, cacheRead: cacheRead!, cacheWrite: cacheWrite! }, effectiveFrom: year && month && day ? new Date(year, month - 1, day).toISOString() : null });
  };
  return <form className="consumption-form" onSubmit={submit} noValidate>
    <div className="orchestration-filters">
      <label>Provedor<Select aria-label="Provedor do preço" value={provider} options={options} onChange={setProvider} /></label>
      <label>Modelo<input name="model" defaultValue={initial?.model} maxLength={200} autoComplete="off" /></label>
      <label>Canal<Select<PriceChannel> aria-label="Canal do preço" value={channel} options={[{ value: "agent", label: channelLabel.agent }, { value: "api", label: channelLabel.api }]}
        onChange={(value) => { setChannel(value); if (value === "api") setBilling("api"); }} /></label>
      <label>Cobrança<Select<Billing | ""> aria-label="Forma de cobrança do preço" value={billing} options={channel === "api" ? billingOptions.slice(0, 1) : billingOptions} onChange={setBilling} /></label>
      <label>Moeda<input name="currency" maxLength={3} placeholder="Ex.: USD" autoComplete="off" /></label>
      <label>Vale desde<input type="date" name="from" /><small>Vazio: a partir de agora.</small></label>
      {!ends && ([["input", "Entrada"], ["output", "Saída"], ["cacheRead", "Cache lido (opcional)"], ["cacheWrite", "Cache gravado (opcional)"]] as const).map(([name, label]) =>
        <label key={name}>{label}<input name={name} inputMode="decimal" placeholder="Por milhão de tokens" autoComplete="off" /></label>)}
    </div>
    <label className="consumption-check"><input type="checkbox" checked={ends} onChange={(event) => setEnds(event.target.checked)} /> Encerrar o preço deste modelo, sem outro no lugar</label>
    <p className="orchestration-meta">O Eleazar não sabe como a sua CLI é cobrada: escolha você a forma de cobrança. Uma data passada só é aceita onde o modelo ainda não tinha preço.</p>
    <div className="orchestration-actions"><button className="secondary" disabled={busy}>Salvar preço</button></div>
    {shown}
  </form>;
}

function ChargeForm({ providers, onSave }: { providers: ReadonlyArray<{ value: string; label: string }>; onSave(charge: ChargeInput): Promise<void> }) {
  const [provider, setProvider] = useState("");
  const [billing, setBilling] = useState<Billing | "">("");
  const { busy, send, fail, shown } = useSave(onSave, "Cobrança salva. Ela aparece quando o período inclui a data.");
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "").trim();
    const amount = decimal(text("amount"));
    if (!provider || !billing || !text("chargedOn")) return fail("Informe o provedor, a forma de cobrança e a data.");
    if (amount === null || amount === undefined || !/^[A-Za-z]{3}$/.test(text("currency"))) return fail("Informe o valor, sem separador de milhar, e a moeda com três letras.");
    void send({ provider, billing, amount, currency: text("currency").toUpperCase(), chargedOn: text("chargedOn") });
  };
  return <form className="consumption-form" onSubmit={submit} noValidate>
    <div className="orchestration-filters">
      <label>Provedor<Select aria-label="Provedor da cobrança" value={provider} options={providers} onChange={setProvider} /></label>
      <label>Cobrança<Select<Billing | ""> aria-label="Tipo da cobrança real" value={billing} options={billingOptions} onChange={setBilling} /></label>
      <label>Valor pago<input name="amount" inputMode="decimal" placeholder="Ex.: 20,00" autoComplete="off" /></label>
      <label>Moeda da cobrança<input name="currency" maxLength={3} placeholder="Ex.: BRL" autoComplete="off" /></label>
      <label>Data da cobrança<input type="date" name="chargedOn" /></label>
    </div>
    <div className="orchestration-actions"><button className="secondary" disabled={busy}>Salvar cobrança</button></div>
    {shown}
  </form>;
}

function EfficiencySection({ efficiency }: { efficiency: Efficiency }) {
  const { tasks, tokensPerCompletedTask: tokens, costPerCompletedTask: cost, success, duration: time, rework, cache, waste } = efficiency;
  const none = "Sem base para calcular";
  const items: Array<{ label: string; value: string; base: string }> = [
    { label: "Tokens por tarefa concluída", value: tokens.value === null ? none : number(tokens.value), base: `${number(tokens.tasks)} de ${plural(tasks.completed, "tarefa concluída", "tarefas concluídas")} com todos os totais` },
    ...(cost.length ? cost.map(({ billing, currency, value, tasks: base }) => ({ label: `Custo por tarefa concluída · ${billingLabel[billing]}`, value: money(value, currency),
      base: `Estimativa sobre ${number(base)} de ${plural(tasks.completed, "tarefa concluída", "tarefas concluídas")}, só as com custo completo` }))
      : [{ label: "Custo por tarefa concluída", value: none, base: "Nenhuma tarefa concluída tem custo completo" }]),
    { label: "Taxa de sucesso", value: percent(success.rate), base: `${number(success.completed)} concluídas e ${number(success.failed)} com falha. Fora da taxa: ${number(success.cancelled)} canceladas e ${number(success.interrupted)} interrompidas` },
    { label: "Tempo médio por chamada", value: duration(time.averageMs), base: `${number(time.measured)} de ${plural(time.completed, "chamada concluída", "chamadas concluídas")} com duração` },
    { label: "Retrabalho", value: rework.tasks ? `${number(rework.repeated)} de ${plural(rework.tasks, "tarefa", "tarefas")}` : none,
      base: `${plural(rework.extraExecutions, "execução adicional", "execuções adicionais")}, ${rework.extraTokens === null ? "tokens não informados" : `${number(rework.extraTokens)} tokens`}${rework.extraWithoutTotal ? `, ${number(rework.extraWithoutTotal)} sem total` : ""}. Inclui continuações pedidas` },
    { label: "Aproveitamento do cache", value: percent(cache.rate), base: `${number(cache.read)} de ${number(cache.base)} tokens de entrada, em ${plural(cache.calls, "chamada", "chamadas")} com esses dados` },
    { label: "Tokens em falhas", value: waste.calls === 0 ? "Nenhuma falha" : waste.tokens === null ? "Não informado" : `${waste.withoutTotal ? "Mínimo de " : ""}${number(waste.tokens)}`,
      base: waste.calls === 0 ? "Nenhuma chamada com falha no período" : `${plural(waste.calls, "falha", "falhas")}${waste.share === null ? "" : `, ${percent(waste.share)} dos tokens conhecidos`}${waste.withoutTotal ? `, ${number(waste.withoutTotal)} sem total` : ""}. ${costText(waste.costs)}` }
  ];
  return <section aria-labelledby="consumption-efficiency">
    <h2 id="consumption-efficiency">Eficiência</h2>
    <ul className="usage-totals">{items.map(({ label, value, base }) => <li key={label} className="usage-total"><span>{label}</span><strong>{value}</strong><small>{base}</small></li>)}</ul>
    <p className="orchestration-meta">Só entram chamadas do período e dos filtros. Uma tarefa conta como concluída pelo estado de hoje, e as execuções dela fora do período não aparecem. Foram {plural(tasks.total, "tarefa", "tarefas")} com chamadas.</p>
  </section>;
}

function projectionText({ projection, period }: BudgetOutlook): string {
  if (projection.state === "reached") return "O percentual de bloqueio já foi atingido.";
  const unit = period === "daily" ? "horas" : "dias";
  if (projection.state === "insufficient") return `Sem projeção: amostra insuficiente, com ${plural(projection.calls, "chamada medida", "chamadas medidas")} em ${plural(projection.slots, unit.slice(0, -1), `${unit} diferentes`)}. São necessárias ${projectionMinimum.calls} chamadas em ${projectionMinimum.slots} ${unit} diferentes.`;
  return `Estimativa: ${projection.reachesAt ? `no ritmo atual, chega ao bloqueio em ${dateTime(projection.reachesAt)}` : "no ritmo atual, renova antes de chegar ao bloqueio"}. Média de ${number(projection.tokensPerDay)} tokens por dia, em ${number(projection.calls)} chamadas.${
    projection.minimum ? " Há chamadas sem total, então pode acontecer antes." : ""}`;
}

function BudgetSection({ insights: { budgets, highProjects }, keyLabel }: { insights: ConsumptionInsights; keyLabel: KeyLabel }) {
  const { stage, items, events, alerts, blockPercent } = budgets;
  const name = (item: Pick<BudgetOutlook, "scope" | "target" | "period" | "label">) => capitalized(budgetName(item)) + (item.target === null ? "" : `: ${item.scope === "provider" ? providerLabel(item.target)
    : keyLabel(item.scope === "project" ? "projectId" : "automationId", item.target, item.label)}`);
  return <section aria-labelledby="consumption-budgets">
    <h2 id="consumption-budgets" tabIndex={-1}>Orçamentos e previsões</h2>
    <p className="orchestration-meta">Não seguem os filtros nem o período da página. Alertas em {alerts[0]}% e {alerts[1]}%, bloqueio em {blockPercent}%. <a href="#/orchestration?view=budgets">Configurar orçamentos</a></p>
    {stage !== "budget" && <p role="note" className="budget-notice">{stage === "legacy" ? "Os orçamentos unificados não estão ativos, por isso não há barras nem projeções." : "Prévia: estes orçamentos ainda não bloqueiam envios."}</p>}
    {items.length > 0 ? <ul className="consumption-budgets">{items.map((item) => <li key={JSON.stringify([item.source, item.scope, item.target, item.period])} className="orchestration-item">
      <div className="orchestration-heading"><strong>{name(item)}</strong><span className={`chat-tag budget-state ${item.state}`}>{stage === "budget" ? stateLabel[item.state] : `Prévia: ${stateLabel[item.state].toLowerCase()}`}</span></div>
      <progress max={100} value={Math.min(item.percent, 100)} aria-label={`Uso de ${name(item)}`} />
      <p>{number(item.percent, 1)}% · {number(item.used)} de {number(item.limit)} tokens{item.withoutTotal > 0 && ` · no mínimo, com ${plural(item.withoutTotal, "chamada", "chamadas")} sem total`}</p>
      <p>{projectionText(item)}</p>
      <p className="orchestration-meta">Renova em {dateTime(item.renewsAt)}.</p>
    </li>)}</ul> : stage !== "legacy" && <p>Nenhum orçamento definido.</p>}

    <h3>Projetos de alto consumo</h3>
    {highProjects.length ? <ul className="consumption-notes">{highProjects.map((item) => <li key={item.key}>{keyLabel("projectId", item.key, item.label)}: {number(item.tokens)} tokens, {number(item.share, 1)}% do total conhecido dos projetos
      {item.withoutTotal > 0 && `, com ${plural(item.withoutTotal, "chamada", "chamadas")} sem total`}. {item.budgeted ? "Tem orçamento próprio." : "Sem orçamento próprio."}</li>)}</ul>
      : <p>Nenhum projeto concentra 40% ou mais dos tokens, ou não há base para comparar.</p>}
    <p className="orchestration-meta">Segue o período e os filtros. Exige ao menos dois projetos e cinco chamadas com total no projeto destacado.</p>

    <h3>Histórico de alertas e bloqueios</h3>
    {events.length ? <div className="consumption-table" role="region" aria-label="Histórico de alertas e bloqueios" tabIndex={0}><table>
      <thead><tr><th scope="col">Orçamento</th><th scope="col">Quando</th><th scope="col">Registro</th><th scope="col">Uso</th></tr></thead>
      <tbody>{events.map((item) => <tr key={item.id}><th scope="row">{name(item)}</th><td>{dateTime(item.at)}</td><td>{eventLabel[item.kind]} ({item.threshold}%){!item.enforced && " · prévia"}</td>
        <td>{number(item.used)} de {number(item.limit)}</td></tr>)}</tbody>
    </table></div> : <p>Nenhum alerta ou bloqueio registrado.</p>}
    <p className="orchestration-meta">Guarda a primeira vez em que cada situação foi vista em cada período, a partir desta versão. Mostra os 100 registros mais recentes.</p>
  </section>;
}
