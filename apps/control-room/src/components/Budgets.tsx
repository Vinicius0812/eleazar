import { useEffect, useState, type FormEvent } from "react";

import { providerLabel } from "./CoordinationReview.js";
import { Select } from "./Select.js";
import { hostReadError } from "./UsageHistory.js";
import { budgetName, defaultBudgetSettings, maxBudgetRules } from "../../../../src/core/consumption-budget.js";
import type { BudgetPeriod, BudgetRule, BudgetScope, BudgetSettings, BudgetStatus, ConsumptionView, ControlRoomClient, Project } from "../services/contracts.js";

const alertsMs = 60_000;
const scopeLabel: Record<BudgetScope, string> = { global: "Tudo no Eleazar", provider: "Provedor", project: "Projeto", automation: "Automação" };
const periodLabel: Record<BudgetPeriod, string> = { daily: "Diário", weekly: "Semanal", monthly: "Mensal" };
const stateLabel: Record<BudgetStatus["state"], string> = { ok: "Dentro do limite", warning: "Atenção", critical: "Perto do bloqueio", blocked: "Bloqueado" };
const number = (value: number) => value.toLocaleString("pt-BR");
const dateTime = (value: string) => new Date(value).toLocaleString("pt-BR");
const sameBudget = (a: BudgetRule, b: BudgetRule) => a.scope === b.scope && a.target === b.target && a.period === b.period;
const keyOf = ({ scope, target, period }: BudgetRule) => JSON.stringify([scope, target, period]);
const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** An empty or invalid text is never read as a number. */
const wholeNumber = (text: string) => /^\d+$/.test(text.replace(/[.\s]/g, "")) ? Number(text.replace(/[.\s]/g, "")) : null;

interface Names { projects: ReadonlyArray<Pick<Project, "id" | "name">>; automations: ReadonlyArray<{ id: string; name: string }> }
function targetName({ scope, target }: BudgetRule, { projects, automations }: Names): string | null {
  if (scope === "global" || target === null) return null;
  if (scope === "provider") return providerLabel(target);
  return (scope === "project" ? projects : automations).find(({ id }) => id === target)?.name ?? (scope === "project" ? "projeto removido" : "automação removida");
}
const describe = (rule: BudgetRule, names: Names) => {
  const name = targetName(rule, names);
  return capitalized(budgetName(rule)) + (name ? `: ${name}` : "");
};

/** What a budget counts, in words. Shown wherever the unified budgets act. */
const included = "Incluem tarefas, automações, coordenações, chat, chat em grupo, sugestões e comandos do terminal. O consumo do chat agora conta para os limites.";

/** Local budgets: limits in tokens over what Eleazar recorded. They are not the quota of any account. */
export function Budgets({ client, projects, revision }: { client: ControlRoomClient; projects: Project[]; revision: number }) {
  const [view, setView] = useState<ConsumptionView | null>(null);
  const [error, setError] = useState("");
  const [automations, setAutomations] = useState<Names["automations"]>([]);
  const [providers, setProviders] = useState<Array<{ value: string; label: string }>>([]);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; failed: boolean } | null>(null);

  useEffect(() => {
    if (!client.getConsumption) return;
    let current = true;
    client.getConsumption().then((next) => { if (current) { setView(next); setError(""); } },
      (reason: unknown) => { if (current) setError(hostReadError(reason, "Não foi possível consultar os orçamentos.")); });
    return () => { current = false; };
  }, [client, revision]);
  useEffect(() => {
    let current = true;
    // Only names: without them the budgets are still shown and enforced.
    void client.listAutomations?.().then((items) => { if (current) setAutomations(items.map(({ id, name }) => ({ id, name }))); }, () => undefined);
    void client.getProviderStatuses().then((items) => { if (current) setProviders(items.map(({ provider, label }) => ({ value: provider, label }))); }, () => undefined);
    return () => { current = false; };
  }, [client]);

  if (!client.getConsumption || !client.saveBudgets) return <p role="status">Os orçamentos não estão disponíveis neste servidor.</p>;
  if (!view) return error ? <p role="alert">{error}</p> : <p role="status">Consultando os orçamentos…</p>;

  const names = { projects, automations };
  const { stage, budget } = view;
  async function save(next: BudgetSettings, done: string): Promise<boolean> {
    setBusy(true);
    setFeedback(null);
    try {
      setView(await client.saveBudgets!(next));
      setFeedback({ text: done, failed: false });
      return true;
    } catch (reason) {
      setFeedback({ text: reason instanceof Error ? reason.message : "Não foi possível salvar.", failed: true });
      return false;
    } finally { setBusy(false); }
  }
  /** The same scope and period replaces the current limit. */
  async function define(rule: BudgetRule): Promise<boolean> {
    const others = budget.rules.filter((item) => !sameBudget(item, rule));
    if (others.length < maxBudgetRules) return save({ ...budget, rules: [...others, rule] }, others.length < budget.rules.length ? "Limite atualizado." : "Orçamento salvo.");
    setFeedback({ text: `O máximo é de ${maxBudgetRules} orçamentos.`, failed: true });
    return false;
  }
  const removeButton = (rule: BudgetRule) => <button type="button" className="text-button" disabled={busy} aria-label={`Remover ${describe(rule, names)}`}
    onClick={() => void save({ ...budget, rules: budget.rules.filter((item) => !sameBudget(item, rule)) }, "Orçamento removido.")}>Remover</button>;
  const pending = budget.rules.filter((rule) => !view.budgets.some((item) => item.source === "rule" && sameBudget(item, rule)));

  return <div className="usage-history">
    {error && <p role="alert">{error} A última leitura foi mantida e pode estar desatualizada.</p>}
    {stage === "budget" ? <p role="note" className="budget-notice"><strong>Orçamentos unificados ativos.</strong> {included}</p>
      : <p role="note" className="budget-notice"><strong>Orçamentos ainda não ativos.</strong> O que você salvar aqui não gera alertas nem bloqueia envios até a ativação, feita no terminal, com o Eleazar fechado:{" "}
        <code>eleazar consumption activate {stage === "legacy" ? "history" : "budget"}</code>. {stage === "legacy" ? "O estado atual aparece aqui depois dessa ativação." : "Os números abaixo são uma prévia."}{" "}
        Até lá, só o orçamento diário de cada provedor vale, sem contar o chat.</p>}
    <section aria-labelledby="budget-list">
      <h2 id="budget-list">Orçamentos locais</h2>
      <p>São limites seus, em tokens, sobre o que o Eleazar registrou. Não alteram a cota da conta nem os créditos do provedor.</p>
      {!view.budgets.length && !pending.length && <p>Nenhum orçamento definido.</p>}
      <ul className="orchestration-steps">
        {view.budgets.map((item) => <li key={`${item.source}:${keyOf(item)}`}>
          <div className="orchestration-heading"><strong>{describe(item, names)}</strong><span className={`chat-tag budget-state ${item.state}`}>{stage === "budget" ? stateLabel[item.state] : `Prévia: ${stateLabel[item.state].toLowerCase()}`}</span></div>
          <div className="orchestration-progress"><progress aria-label={`Uso do ${budgetName(item)}`} max={100} value={Math.min(item.percent, 100)} />
            <span>{item.percent.toLocaleString("pt-BR")}% · {number(item.used)} de {number(item.limit)} tokens</span></div>
          {item.pending && <p className="orchestration-warning">Reservas em andamento: {number(item.pending.calls)}.
            {item.pending.estimatedTokens !== null && ` ${number(item.pending.estimatedTokens)} tokens estimados, separados do uso registrado.`}
            {item.pending.withoutEstimate > 0 && " Sem estimativa suficiente para envios simultâneos neste orçamento."}</p>}
          {item.withoutTotal > 0 && <p className="orchestration-warning">Valor mínimo: {number(item.withoutTotal)} {item.withoutTotal === 1 ? "chamada" : "chamadas"} sem total informado. Nada é estimado.</p>}
          <p className="orchestration-meta">Desde <time dateTime={item.since}>{dateTime(item.since)}</time> · Renova em <time dateTime={item.renewsAt}>{dateTime(item.renewsAt)}</time></p>
          <div className="orchestration-actions">{item.source === "card" ? <a href="#/providers">Alterar no cartão do provedor</a>
            : removeButton(item)}</div>
        </li>)}
        {pending.map((rule) => <li key={keyOf(rule)}>
          <div className="orchestration-heading"><strong>{describe(rule, names)}</strong><span className="chat-tag">Inativo</span></div>
          <p>Limite de {number(rule.limit)} tokens.</p>
          <div className="orchestration-actions">{removeButton(rule)}</div>
        </li>)}
      </ul>
    </section>
    <div className="orchestration-feedback">{feedback && <p role={feedback.failed ? "alert" : "status"}>{feedback.text}</p>}</div>
    <section aria-labelledby="budget-new">
      <h2 id="budget-new">Definir orçamento</h2>
      <RuleForm names={names} providers={providers} busy={busy} onSave={define} />
    </section>
    <section aria-labelledby="budget-percents">
      <h2 id="budget-percents">Alertas e bloqueio</h2>
      <PercentForm key={JSON.stringify([budget.alerts, budget.blockPercent])} budget={budget} busy={busy} onSave={(next) => void save(next, "Percentuais salvos.")} />
    </section>
  </div>;
}

function RuleForm({ names, providers, busy, onSave }: { names: Names; providers: ReadonlyArray<{ value: string; label: string }>; busy: boolean; onSave(rule: BudgetRule): Promise<boolean> }) {
  const [scope, setScope] = useState<BudgetScope>("global");
  const [target, setTarget] = useState("");
  const [period, setPeriod] = useState<BudgetPeriod>("daily");
  const [limit, setLimit] = useState("");
  const tokens = wholeNumber(limit);
  const valid = tokens !== null && Number.isSafeInteger(tokens) && tokens > 0 && (scope === "global" || target !== "");
  const targets = scope === "provider" ? providers : (scope === "project" ? names.projects : names.automations).map(({ id, name }) => ({ value: id, label: name }));
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (valid && await onSave({ scope, target: scope === "global" ? null : target, period, limit: tokens })) setLimit("");
  }
  return <form onSubmit={(event) => void submit(event)}>
    <div className="orchestration-filters">
      <label>Escopo<Select<BudgetScope> aria-label="Escopo do orçamento" value={scope} onChange={(value) => { setScope(value); setTarget(""); }}
        options={(Object.keys(scopeLabel) as BudgetScope[]).map((value) => ({ value, label: scopeLabel[value] }))} /></label>
      {scope !== "global" && <label>{scopeLabel[scope]}<Select aria-label="Alvo do orçamento" value={target} onChange={setTarget} placeholder="Selecione" searchable={targets.length > 8} options={targets} /></label>}
      <label>Período<Select<BudgetPeriod> aria-label="Período do orçamento" value={period} onChange={setPeriod}
        options={(Object.keys(periodLabel) as BudgetPeriod[]).map((value) => ({ value, label: periodLabel[value] }))} /></label>
      <label>Limite em tokens<input inputMode="numeric" value={limit} maxLength={20} disabled={busy} onChange={(event) => setLimit(event.target.value)} /></label>
    </div>
    <p className="orchestration-meta">O dia começa à meia-noite deste computador, a semana na segunda-feira e o mês no dia 1. Repetir escopo e período troca o limite atual.</p>
    <div className="orchestration-actions"><button className="secondary" disabled={busy || !valid}>Salvar orçamento</button></div>
  </form>;
}

function PercentForm({ budget, busy, onSave }: { budget: BudgetSettings; busy: boolean; onSave(next: BudgetSettings): void }) {
  const [first, setFirst] = useState(String(budget.alerts[0]));
  const [second, setSecond] = useState(String(budget.alerts[1]));
  const [block, setBlock] = useState(String(budget.blockPercent));
  const [a, b, c] = [wholeNumber(first), wholeNumber(second), wholeNumber(block)];
  const valid = a !== null && b !== null && c !== null && a >= 1 && a < b && b <= c && c <= 100;
  const unchanged = a === budget.alerts[0] && b === budget.alerts[1] && c === budget.blockPercent;
  const field = (label: string, value: string, change: (value: string) => void) =>
    <label>{label}<input inputMode="numeric" value={value} maxLength={3} disabled={busy} onChange={(event) => change(event.target.value)} /></label>;
  return <form onSubmit={(event) => { event.preventDefault(); if (valid) onSave({ ...budget, alerts: [a, b], blockPercent: c }); }}>
    <div className="orchestration-filters">
      {field("Primeiro alerta (%)", first, setFirst)}
      {field("Segundo alerta (%)", second, setSecond)}
      {field("Bloqueio (%)", block, setBlock)}
    </div>
    {!valid && <p role="alert">Use números inteiros crescentes, de 1 a 100. O segundo alerta não pode passar do bloqueio.</p>}
    <p className="orchestration-meta">Valores iniciais: {defaultBudgetSettings.alerts.join("% e ")}% para alertas e {defaultBudgetSettings.blockPercent}% para o bloqueio. O bloqueio recusa novos envios e não interrompe o que já começou.
      A reserva mínima de cada automação continua valendo; prevalece a regra mais restritiva.</p>
    <div className="orchestration-actions"><button className="secondary" disabled={busy || !valid || unchanged}>Salvar percentuais</button></div>
  </form>;
}

/** Alert on every page while a unified budget passed one of its limits. It never replaces a screen or an answer. */
export function BudgetAlerts({ client, projects }: { client: ControlRoomClient; projects: ReadonlyArray<Pick<Project, "id" | "name">> }) {
  const [alerts, setAlerts] = useState<BudgetStatus[]>([]);
  useEffect(() => {
    const read = client.getConsumption?.bind(client);
    if (!read) return;
    let alive = true;
    const load = () => {
      if (document.visibilityState === "hidden") return;
      // A failed read keeps the last alert: the page that needs the server already reports its failure.
      void read().then((view) => { if (alive) setAlerts(view.stage === "budget" ? view.budgets.filter(({ state }) => state !== "ok") : []); }, () => undefined);
    };
    load();
    const timer = setInterval(load, alertsMs);
    return () => { alive = false; clearInterval(timer); };
  }, [client]);
  if (!alerts.length) return null;
  const blocked = alerts.some(({ state }) => state === "blocked");
  const worst = [...alerts].sort((a, b) => b.used / b.limit - a.used / a.limit)[0]!;
  const name = targetName(worst, { projects, automations: [] });
  return <section className="host-banner budget-banner" aria-label="Alerta de orçamento">
    <p role={blocked ? "alert" : "status"}><strong>{stateLabel[worst.state]}:</strong> {budgetName(worst)}{name && worst.scope !== "automation" ? ` (${name})` : ""} em {worst.percent.toLocaleString("pt-BR")}%.
      {blocked && " Novos envios neste escopo são recusados até a renovação."}{alerts.length > 1 && ` Há mais ${alerts.length - 1} em alerta.`} A conta inclui o chat.{" "}
      <a href="#/orchestration?view=budgets">Ver orçamentos</a></p>
  </section>;
}
