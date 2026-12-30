import { providerLabel } from "./CoordinationReview.js";
import { formatDuration } from "./UsageHistory.js";
import type { RoutingEstimate, RoutingEstimateFigure, RoutingEstimateOption } from "../services/contracts.js";

const confidenceLabel = { low: "baixa", medium: "média", high: "alta" };
const tokens = (value: number) => value.toLocaleString("pt-BR");
const when = (value: string) => new Date(value).toLocaleString("pt-BR");
const percent = (value: number) => `${value.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}%`;

function Figure({ label, figure: { samples, needed, range }, format, unit = "" }: { label: string; figure: RoutingEstimateFigure; format(value: number): string; unit?: string }) {
  return <p>{label}: {range
    ? `${format(range.low)} a ${format(range.high)}${unit}, em geral ${format(range.typical)}. Confiança ${confidenceLabel[range.confidence]}, com ${samples} execuções comparáveis.`
    : `indisponível. Há ${samples} de ${needed} execuções comparáveis necessárias.`}</p>;
}

function Option({ title, option }: { title: string; option: RoutingEstimateOption }) {
  return <li>
    <div className="orchestration-heading"><strong>{providerLabel(option.provider)} · {option.model ?? "modelo padrão"}</strong><span className="chat-tag">{title}</span></div>
    {option.reasons.map((reason) => <p key={reason}>{reason}</p>)}
    <Figure label="Tokens" figure={option.tokens} format={tokens} unit=" tokens" />
    <Figure label="Duração" figure={option.duration} format={formatDuration} />
  </li>;
}

/** What is known before a run. It comes from past executions and account readings; nothing is sent to a model. */
export function RoutingEstimateView({ estimate: { suspended, recommended, alternative, quotas } }: { estimate: RoutingEstimate }) {
  return <section aria-labelledby="routing-estimate">
    <h3 id="routing-estimate">Estimativa antes de executar</h3>
    {suspended && <p role="alert">{suspended}</p>}
    {recommended && <ul className="orchestration-steps">
      <Option title="Recomendado" option={recommended} />
      {alternative && <Option title="Alternativa" option={alternative} />}
    </ul>}
    {recommended && !alternative && <p>Nenhuma alternativa apta agora.</p>}
    {quotas.length > 0 && <details open={Boolean(suspended)}><summary>Cotas e renovações</summary><ul>{quotas.map((quota) => <li key={quota.provider}>
      <strong>{providerLabel(quota.provider)}</strong>: {quota.usedPercent === null ? "cota desconhecida"
        : `${percent(quota.usedPercent)} ${quota.source === "budget" ? "do orçamento local" : "do limite da conta"}${quota.resetAt ? `, renovação prevista para ${when(quota.resetAt)}` : ", renovação não informada"}`}.
      {quota.blocked && ` ${quota.blocked}`}
      {quota.windows.length > 0 && <ul>{quota.windows.map((window) => <li key={window.name}>{window.name}: {percent(window.usedPercent)}{window.resetAt && `, renova em ${when(window.resetAt)}`}</li>)}</ul>}
    </li>)}</ul></details>}
    <p className="orchestration-meta">As faixas vão do percentil 10 ao 90 das execuções concluídas neste escopo, com o mesmo provedor e modelo. São uma referência, não um limite. Consultar esta prévia não envia prompts.</p>
  </section>;
}
