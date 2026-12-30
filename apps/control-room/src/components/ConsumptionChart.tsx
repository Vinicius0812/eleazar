import { useRef, useState, type KeyboardEvent } from "react";

import { Select } from "./Select.js";
import type { CenterBucket, CenterFigures, CenterUnit, ConsumptionCenter } from "../../../../src/core/consumption-center-types.js";

type Metric = keyof CenterFigures["tokens"] | "calls";
const metrics: Array<{ value: Metric; label: string }> = [
  { value: "total", label: "Tokens no total" }, { value: "input", label: "Tokens de entrada" }, { value: "output", label: "Tokens de saída" }, { value: "thinking", label: "Tokens de raciocínio" },
  { value: "cacheRead", label: "Tokens lidos do cache" }, { value: "cacheWrite", label: "Tokens gravados no cache" }, { value: "calls", label: "Chamadas" }
];
const unitLabel: Record<CenterUnit, string> = { hour: "hora", day: "dia", week: "7 dias", month: "mês" };
const number = (value: number) => value.toLocaleString("pt-BR");

/** Local day, as the period fields and the host read it. */
export const isoDay = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const lastDay = ({ until }: CenterBucket) => new Date(Date.parse(until) - 1);

function bucketLabel(bucket: CenterBucket, unit: CenterUnit): string {
  const start = new Date(bucket.since);
  const day = (date: Date) => date.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" });
  if (unit === "hour") return `${day(start)}, ${start.getHours()}h`;
  if (unit === "month") return start.toLocaleDateString("pt-BR", { month: "2-digit", year: "numeric" });
  return unit === "day" || isoDay(start) === isoDay(lastDay(bucket)) ? day(start) : `${day(start)} a ${day(lastDay(bucket))}`;
}
const valueOf = (figures: CenterFigures | null, metric: Metric) => !figures ? null : metric === "calls" ? figures.calls : figures.tokens[metric].total;
/** Calls that may have the field and did not report it. */
const missing = (figures: CenterFigures, metric: Metric) => metric === "calls" ? 0 : figures.calls - figures.notStarted - figures.tokens[metric].reported;
function valueText(figures: CenterFigures | null, metric: Metric): string {
  if (!figures) return "sem intervalo equivalente";
  if (!figures.calls) return "sem registros";
  const value = valueOf(figures, metric);
  if (metric === "calls") return `${number(figures.calls)} ${figures.calls === 1 ? "chamada" : "chamadas"}`;
  const absent = missing(figures, metric);
  return value === null ? "tokens não informados" : `${number(value)} tokens${absent > 0 ? `, ${number(absent)} chamadas sem o dado` : ""}`;
}

/** Bars by interval. One stop in the tab order; the arrows, the pointer and the click choose the interval in detail. */
export function ConsumptionChart({ timeline, compared, onRange }: { timeline: ConsumptionCenter["timeline"]; compared: boolean; onRange(from: string, to: string): void }) {
  const { unit, buckets } = timeline;
  const [metric, setMetric] = useState<Metric>("total");
  const [previous, setPrevious] = useState(true);
  const [selected, setSelected] = useState(buckets.length - 1);
  const bars = useRef<Array<HTMLButtonElement | null>>([]);
  const comparing = compared && previous;
  const highest = buckets.reduce((max, bucket) => Math.max(max, valueOf(bucket.figures, metric) ?? 0, comparing ? valueOf(bucket.previous, metric) ?? 0 : 0), 0);
  const height = (figures: CenterFigures | null) => `${highest ? (valueOf(figures, metric) ?? 0) / highest * 100 : 0}%`;
  const index = Math.min(selected, buckets.length - 1);
  const current = buckets[index];
  if (!current) return null;

  const onKeyDown = (event: KeyboardEvent) => {
    const moves: Record<string, number> = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: buckets.length - 1 };
    const next = moves[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const target = Math.max(0, Math.min(next, buckets.length - 1));
    setSelected(target);
    bars.current[target]?.focus();
  };
  const name = metrics.find(({ value }) => value === metric)!.label;
  const text = (bucket: CenterBucket) => `${bucketLabel(bucket, unit)}: ${valueText(bucket.figures, metric)}${comparing ? `. Período anterior: ${valueText(bucket.previous, metric)}` : ""}`;

  return <div className="consumption-timeline">
    <div className="orchestration-filters">
      <label>Medida<Select<Metric> aria-label="Medida do gráfico" value={metric} options={metrics} onChange={setMetric} /></label>
      {compared && <label className="consumption-toggle"><input type="checkbox" checked={previous} onChange={(event) => setPrevious(event.target.checked)} /> Comparar com o período anterior</label>}
    </div>
    <p className="consumption-legend"><span className="current" /> Período{comparing && <><span className="previous" /> Período anterior</>}<span className="unknown" /> Com dados ausentes · Máximo: {number(highest)}</p>
    <div className="consumption-scroll">
      <div className="consumption-bars" role="group" aria-label={`${name} por ${unitLabel[unit]}. Use as setas para percorrer.`} onKeyDown={onKeyDown}>
        {buckets.map((bucket, position) => <button key={bucket.since} ref={(element) => { bars.current[position] = element; }} type="button" tabIndex={position === index ? 0 : -1}
          aria-pressed={position === index} aria-label={text(bucket)} onClick={() => setSelected(position)} onFocus={() => setSelected(position)} onPointerEnter={() => setSelected(position)}>
          {comparing && <span className="previous" style={{ height: height(bucket.previous) }} />}
          <span className={`current${missing(bucket.figures, metric) > 0 ? " unknown" : ""}`} style={{ height: height(bucket.figures) }} />
        </button>)}
      </div>
      <div className="consumption-axis" aria-hidden="true"><span>{bucketLabel(buckets[0]!, unit)}</span>{buckets.length > 1 && <span>{bucketLabel(buckets.at(-1)!, unit)}</span>}</div>
    </div>
    <div className="orchestration-actions consumption-detail"><p>{text(current)}.</p>
      {unit !== "hour" && <button type="button" className="secondary" onClick={() => onRange(isoDay(new Date(current.since)), isoDay(lastDay(current)))}>Ver só este intervalo</button>}</div>
    <details><summary>Ver os dados em tabela</summary><div className="consumption-table" role="region" aria-label="Dados do gráfico" tabIndex={0}><table>
      <thead><tr><th scope="col">Intervalo</th><th scope="col">{name}</th>{comparing && <th scope="col">Período anterior</th>}</tr></thead>
      <tbody>{buckets.map((bucket) => <tr key={bucket.since}><th scope="row">{bucketLabel(bucket, unit)}</th><td>{valueText(bucket.figures, metric)}</td>{comparing && <td>{valueText(bucket.previous, metric)}</td>}</tr>)}</tbody>
    </table></div></details>
  </div>;
}
