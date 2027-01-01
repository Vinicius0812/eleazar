import { useEffect, useRef, useState, type FormEvent } from "react";

import type { GoalApprovalDecision, GoalApprovalView } from "../../../../src/core/goal-approval-types.js";
import type { GoalActionDecision, GoalActionEntry } from "../../../../src/core/goal-isolation-types.js";
import type { GoalPlanRecord } from "../../../../src/core/goal-plan-types.js";
import type { GoalAnswerView, GoalCheckpoint, GoalPendingDecision, GoalRunView, GoalStepAttempt } from "../../../../src/core/goal-run-types.js";
import type { Project } from "../services/contracts.js";
import type { GoalClient, GoalQuotaResume, GoalStreamEvent } from "../services/goal-client.js";
import { providerLabel } from "./CoordinationReview.js";
import { attemptLabel, auditLabel, checkText, count, dateTime, eventLabel, goalFailure, momentLabel, sendLabel } from "./goal-labels.js";
import { Select } from "./Select.js";
import { formatDuration } from "./UsageHistory.js";

const pageSize = 50;
const stepTitle = (record: GoalPlanRecord | null, id: string | null) => id === null ? "Verificação final" : record?.plan.steps.find((step) => step.id === id)?.title ?? id;

/** One action of an agent. The answer carries the fingerprint of what was on screen, so it never releases another content. */
export function GoalApprovals({ approvals, record, onDecide }: {
  approvals: readonly GoalApprovalView[]; record: GoalPlanRecord | null; onDecide(approval: GoalApprovalView, decision: GoalApprovalDecision): Promise<unknown>;
}) {
  const [pending, setPending] = useState<string | null>(null);
  async function decide(approval: GoalApprovalView, decision: GoalApprovalDecision) {
    setPending(approval.id);
    try { await onDecide(approval, decision); } finally { setPending(null); }
  }
  return <>{approvals.map((approval) => {
    const { id, path, action, change } = approval;
    const name = `${action === "create" ? "criar" : "editar"} ${path}`;
    return <article key={id} className="orchestration-item" aria-label={`Aprovação: ${name}`}>
      <div className="orchestration-heading"><h3>{action === "create" ? "Criar" : "Editar"} <code>{path}</code></h3></div>
      <p className="orchestration-meta">{stepTitle(record, approval.stepId)} · responda até {dateTime(approval.expiresAt)}. Sem resposta, a meta pausa.</p>
      {change.state === "unavailable" ? <p className="orchestration-warning">O conteúdo não está disponível. Negue ou pause se não puder conferir.</p> : <>
        <p className="orchestration-meta">Texto escrito pelo agente. Confira antes de permitir.{change.replaceAll && " A troca vale para todas as ocorrências."}</p>
        <div className="goal-change">
          {change.before !== null && <div><strong>Antes</strong><pre tabIndex={0} aria-label={`Antes de ${name}`}>{change.before}</pre></div>}
          {change.after !== null && <div><strong>{change.before === null ? "Conteúdo" : "Depois"}</strong><pre tabIndex={0} aria-label={`Conteúdo para ${name}`}>{change.after}</pre></div>}
        </div>
        {change.truncated && <p className="orchestration-warning">Parte do conteúdo não é mostrada aqui, mas a permissão vale para ele inteiro.</p>}
      </>}
      <div className="orchestration-actions">
        <button type="button" className="primary" disabled={pending !== null} aria-label={`Permitir uma vez: ${name}`} onClick={() => void decide(approval, "allow_once")}>Permitir uma vez</button>
        <button type="button" className="secondary" disabled={pending !== null} aria-label={`Negar: ${name}`} onClick={() => void decide(approval, "deny")}>Negar e continuar</button>
        <button type="button" className="secondary" disabled={pending !== null} aria-label={`Pausar a meta em vez de ${name}`} onClick={() => void decide(approval, "pause")}>Pausar meta</button>
      </div>
    </article>;
  })}</>;
}

export function GoalDecisions({ api, goalId, decisions, record, onReview }: {
  api: GoalClient; goalId: string; decisions: readonly GoalPendingDecision[]; record: GoalPlanRecord | null; onReview(decision: GoalPendingDecision, accepted: boolean, reason: string | undefined): Promise<unknown>;
}) {
  const attempts = [...new Set(decisions.flatMap(({ attemptId }) => attemptId ?? []))];
  return <>
    {attempts.map((attemptId) => <GoalAnswer key={attemptId} api={api} goalId={goalId} attemptId={attemptId} />)}
    {decisions.map((decision) => <GoalDecision key={`${decision.attemptId}:${decision.source}:${decision.criterionId}`} decision={decision} title={stepTitle(record, decision.stepId)} onReview={onReview} />)}
  </>;
}

function GoalDecision({ decision, title, onReview }: { decision: GoalPendingDecision; title: string; onReview(decision: GoalPendingDecision, accepted: boolean, reason: string | undefined): Promise<unknown> }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const { description, hostIssue } = decision;
  async function answer(accepted: boolean) {
    setBusy(true);
    try { await onReview(decision, accepted, reason.trim() || undefined); } finally { setBusy(false); }
  }
  return <div className="orchestration-item" role="group" aria-label={`Critério: ${description}`}>
    <h3>{description}</h3>
    <p className="orchestration-meta">{title}</p>
    {hostIssue && <p>O host não conferiu: {hostIssue}</p>}
    <label>{hostIssue ? "O que você conferiu" : "Motivo, se recusar"}<textarea rows={2} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} /></label>
    <div className="orchestration-actions">
      <button type="button" className="primary" disabled={busy || hostIssue !== null && !reason.trim()} aria-label={`Aceitar: ${description}`} onClick={() => void answer(true)}>Aceitar</button>
      <button type="button" className="secondary" disabled={busy || !reason.trim()} aria-label={`Recusar: ${description}`} onClick={() => void answer(false)}>Recusar</button>
    </div>
  </div>;
}

/** Read only when asked: it is text of an agent, kept in the memory of the host. */
export function GoalAnswer({ api, goalId, attemptId, label = "Ver resposta do agente" }: { api: GoalClient; goalId: string; attemptId: string; label?: string }) {
  const [answer, setAnswer] = useState<GoalAnswerView | null>(null);
  const [error, setError] = useState("");
  async function toggle() {
    if (answer) { setAnswer(null); return; }
    try { setAnswer(await api.answer(goalId, attemptId)); setError(""); }
    catch (reason) { setError(goalFailure(reason)); }
  }
  return <div className="orchestration-review">
    <div className="orchestration-actions"><button type="button" className="secondary" aria-expanded={answer !== null} onClick={() => void toggle()}>{answer ? "Ocultar resposta" : label}</button></div>
    {error && <p role="alert">{error}</p>}
    {answer && (answer.state === "available" ? <>
      <p className="orchestration-meta">Texto do agente, que não vale como prova.{answer.truncated && " Só uma parte foi guardada."}</p>
      <pre tabIndex={0} aria-label="Resposta do agente">{answer.text}</pre>
    </> : <p>{answer.state === "withheld" ? "A resposta foi retida porque parece conter um segredo." : "A resposta não está disponível. Ela some quando o Eleazar reinicia."}</p>)}
  </div>;
}

export function GoalMeters({ run, record }: { run: GoalRunView; record: GoalPlanRecord | null }) {
  const { usage, definition: { limits } } = run.goal;
  const steps = record?.plan.steps ?? [];
  const meters = [
    ...(steps.length ? [{ name: "Etapas concluídas", value: steps.filter(({ status }) => status === "completed").length, max: steps.length, note: "" }] : []),
    { name: "Tokens", value: usage.tokens, max: limits.maxTokens, note: usage.tokensComplete ? "" : "Valor mínimo: há envio sem consumo informado." },
    { name: "Tentativas", value: usage.attempts, max: limits.maxAttempts, note: "" },
    { name: "Seguidas sem progresso", value: usage.stepsWithoutProgress, max: limits.maxStepsWithoutProgress, note: "" }
  ];
  return <ul className="goal-meters">
    {meters.map(({ name, value, max, note }) => <li key={name}><strong>{name}</strong><progress aria-label={name} value={Math.min(value, max)} max={max} />
      <span>{count(value)} de {count(max)}</span>{note && <small className="orchestration-warning">{note}</small>}</li>)}
    <li><strong>Prazo</strong><time dateTime={limits.deadline}>{dateTime(limits.deadline)}</time></li>
  </ul>;
}

function AttemptItem({ api, attempt, record, run }: { api: GoalClient; attempt: GoalStepAttempt; record: GoalPlanRecord | null; run: GoalRunView }) {
  const step = record?.plan.steps.find(({ id }) => id === attempt.stepId);
  const describe = (id: string, own: boolean) => (own ? step?.criteria : run.goal.definition.criteria)?.find((item) => item.id === id)?.description ?? id;
  const checks = [...(attempt.checks?.goal ?? []).map((check) => ({ check, own: false })), ...(attempt.checks?.step ?? []).map((check) => ({ check, own: true }))];
  return <li>
    <div className="orchestration-heading"><strong>{stepTitle(record, attempt.stepId)}</strong><span className="chat-tag">Tentativa {attempt.attempt}</span><span className="chat-tag">{attemptLabel[attempt.state]}</span></div>
    <p className="orchestration-meta">{dateTime(attempt.startedAt)} · {providerLabel(attempt.provider)}{attempt.model && ` · ${attempt.model}`}{attempt.durationMs !== null && ` · ${formatDuration(attempt.durationMs)}`}
      {" · "}{attempt.state === "not_sent" ? "sem consumo" : attempt.tokens !== null ? `${count(attempt.tokens)} tokens` : attempt.answeredAt || attempt.finishedAt ? `consumo não informado; ${count(attempt.estimatedTokens)} tokens comprometidos` : `até ${count(attempt.estimatedTokens)} tokens reservados`}</p>
    {attempt.failure && <p className="orchestration-warning">{attempt.failure}</p>}
    {checks.length > 0 && <ul className="goal-list">{checks.map(({ check, own }, index) => <li key={index}>{describe(check.criterionId, own)}: {checkText(check)}</li>)}</ul>}
    {attempt.answeredAt && <GoalAnswer api={api} goalId={run.goal.id} attemptId={attempt.id} label={`Ver resposta de ${stepTitle(record, attempt.stepId)}, tentativa ${attempt.attempt}`} />}
  </li>;
}

export function GoalEvidence({ api, run, record }: { api: GoalClient; run: GoalRunView; record: GoalPlanRecord | null }) {
  const { goal, attempts, reviews } = run;
  const criterion = (id: string) => goal.definition.criteria.find((item) => item.id === id)?.description ?? id;
  return <section className="goal-section" aria-labelledby="goal-evidence">
    <h2 id="goal-evidence">Tentativas e evidências</h2>
    {!attempts.length ? <p>Nenhuma etapa foi enviada nesta versão do plano.</p>
      : <ul className="orchestration-steps">{[...attempts].reverse().map((attempt) => <AttemptItem key={attempt.id} api={api} attempt={attempt} record={record} run={run} />)}</ul>}
    {goal.completion && <><h3>Verificação final, em {dateTime(goal.completion.completedAt)}</h3>
      <ul className="goal-list">{goal.completion.checks.map((check) => <li key={check.criterionId}>{criterion(check.criterionId)}: {checkText(check)}</li>)}</ul></>}
    {reviews.length > 0 && <details><summary>Suas decisões ({reviews.length})</summary><ul className="goal-list">{[...reviews].reverse().map((review) => <li key={review.id}>
      {review.accepted ? "Aceito" : "Recusado"} em {dateTime(review.at)}: {review.source === "goal" ? criterion(review.criterionId) : review.criterionId}{review.reason && `. ${review.reason}`}</li>)}</ul></details>}
  </section>;
}

export function GoalWorktreeList({ run, project }: { run: GoalRunView; project: Project | undefined }) {
  if (!run.worktrees.length) return null;
  return <section className="goal-section" aria-labelledby="goal-worktrees">
    <h2 id="goal-worktrees">Worktrees</h2>
    <p>O trabalho fica nestas cópias. A pasta original não é alterada e nada é removido sozinho.</p>
    <ul className="orchestration-steps">{run.worktrees.map((item) => <li key={item.directoryId}>
      <strong>{project?.directories.find(({ id }) => id === item.directoryId)?.name ?? "Pasta indisponível"}</strong>
      <p>Branch <code>{item.branch}</code></p><p>Pasta <code>{item.path}</code></p>
      <p className="orchestration-meta">Criada em {dateTime(item.createdAt)} a partir de <code>{item.baseCommit.slice(0, 12)}</code></p>
      {item.sourceDirty && <p className="orchestration-warning">A pasta original tinha mudanças sem commit, que não estão nesta cópia.</p>}
      {item.issue && <p className="error-text">{item.issue}</p>}
      {run.changes.some(({ directoryId }) => directoryId === item.directoryId) && <p className="orchestration-warning">Há mudanças feitas fora da meta. Confira os arquivos antes de retomar.</p>}
    </li>)}</ul>
  </section>;
}

/** Records with a cursor, oldest first as the host keeps them. Another page is only read when asked. */
function usePages<T>(load: (after: number) => Promise<{ items: T[]; next: number | null }>, open: boolean, stamp: string) {
  const [items, setItems] = useState<T[] | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  /** The last page came from the button, which then leaves the screen. `focused`: it had the focus. */
  const [ended, setEnded] = useState<{ focused: boolean } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const end = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (ended?.focused) end.current?.focus(); }, [ended]);
  useEffect(() => {
    if (!open) return;
    let current = true;
    setItems(null);
    setNext(null);
    setEnded(null);
    load(0).then((page) => { if (current) { setItems(page.items); setNext(page.next); setError(""); } }, (reason: unknown) => { if (current) setError(goalFailure(reason)); });
    return () => { current = false; };
    // `stamp` says when `load` reads something else.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, stamp]);
  async function more() {
    if (next === null || loading) return;
    setLoading(true);
    try {
      const page = await load(next);
      setItems((known) => [...(known ?? []), ...page.items]);
      setNext(page.next);
      if (page.next === null) setEnded({ focused: document.activeElement === button.current });
      setError("");
    } catch (reason) { setError(goalFailure(reason)); }
    finally { setLoading(false); }
  }
  // Not `disabled` while it loads: that would drop the focus of whoever uses the keyboard.
  return { items, error, more: next !== null ? <div className="orchestration-actions"><button ref={button} type="button" className="secondary" aria-disabled={loading || undefined} onClick={() => void more()}>Carregar mais</button></div>
    : ended && items ? <p ref={end} tabIndex={-1} className="orchestration-meta">Fim dos registros: {count(items.length)} carregados.</p> : null };
}

export function GoalRecords({ api, run, record, events }: { api: GoalClient; run: GoalRunView; record: GoalPlanRecord | null; events: readonly GoalStreamEvent[] }) {
  const goalId = run.goal.id;
  const [checkpointsOpen, setCheckpointsOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [decision, setDecision] = useState<GoalActionDecision | "">("");
  const checkpoints = usePages<GoalCheckpoint>((after) => api.checkpoints(goalId, { after, limit: pageSize }), checkpointsOpen, goalId);
  const actions = usePages<GoalActionEntry>((after) => api.actions(goalId, { after, limit: pageSize, ...(decision ? { decision } : {}) }), actionsOpen, `${goalId}:${decision}`);
  const last = run.checkpoint;
  return <section className="goal-section" aria-labelledby="goal-records">
    <h2 id="goal-records">Registros</h2>
    {last && <p><strong>Último checkpoint:</strong> {momentLabel(last.moment)}, {dateTime(last.at)}{last.send && ` · envio ${sendLabel[last.send]}`}. {last.nextReason}</p>}
    <details><summary>Eventos ({events.length})</summary>
      {!events.length ? <p>Nenhum evento ainda.</p> : <ol className="goal-list">{[...events].reverse().map((event) => <li key={event.id}><time dateTime={event.at}>{dateTime(event.at)}</time> · {eventLabel[event.kind] ?? event.kind}
        {event.stepId && ` · ${stepTitle(record, event.stepId)}`}{event.reason && `: ${event.reason}`}</li>)}</ol>}</details>
    <details onToggle={(event) => setCheckpointsOpen(event.currentTarget.open)}><summary>Checkpoints</summary>
      {checkpoints.error && <p role="alert">{checkpoints.error}</p>}
      {!checkpoints.items ? !checkpoints.error && <p role="status">Consultando…</p> : !checkpoints.items.length ? <p>Nenhum checkpoint.</p>
        : <ol className="goal-list">{checkpoints.items.map((item) => <li key={item.sequence}>{dateTime(item.at)} · {momentLabel(item.moment)}{item.phase === "before" && " (anunciado)"}{item.stepId && ` · ${stepTitle(record, item.stepId)}`}
          {` · ${item.progress.completed}/${item.progress.total} etapas · ${count(item.usage.tokens)} tokens`}{item.send && ` · envio ${sendLabel[item.send]}`}{item.reason && `. ${item.reason}`}</li>)}</ol>}
      {checkpoints.more}</details>
    <details onToggle={(event) => setActionsOpen(event.currentTarget.open)}><summary>Auditoria das ações do agente</summary>
      <label>Mostrar<Select<GoalActionDecision | ""> aria-label="Filtrar ações" value={decision} onChange={setDecision}
        options={[{ value: "", label: "Todas" }, ...(["authorized", "refused", "applied", "unexpected"] as const).map((value) => ({ value, label: auditLabel[value] }))]} /></label>
      {actions.error && <p role="alert">{actions.error}</p>}
      {!actions.items ? !actions.error && <p role="status">Consultando…</p> : !actions.items.length ? <p>Nenhuma ação registrada.</p>
        : <ol className="goal-list">{actions.items.map((item) => <li key={item.sequence}>{dateTime(item.at)} · <strong>{auditLabel[item.decision]}</strong> · <code>{item.path ?? "caminho não mostrado"}</code> · {item.reason}</li>)}</ol>}
      {actions.more}</details>
  </section>;
}

/** One resume after the quota comes back. It never releases the goal to run alone. */
export function GoalQuotaPanel({ quota, onGrant, onRevoke }: { quota: GoalQuotaResume; onGrant(hours: number): Promise<unknown>; onRevoke(): Promise<unknown> }) {
  const [hours, setHours] = useState("2");
  const [marked, setMarked] = useState(false);
  const [busy, setBusy] = useState(false);
  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    try { await work(); } finally { setBusy(false); setMarked(false); }
  }
  function submit(event: FormEvent) { event.preventDefault(); void run(() => onGrant(Number(hours))); }
  return <details open={quota.state === "waiting" || undefined}><summary>Retomar quando a cota voltar</summary>
    {quota.reason && <p>{quota.reason}</p>}
    {quota.state === "waiting" ? <>
      <p>Aguardando a cota de {quota.provider ? providerLabel(quota.provider) : "um provedor"}{quota.expiresAt && `, até ${dateTime(quota.expiresAt)}`}{quota.nextCheckAt && `. Próxima leitura: ${dateTime(quota.nextCheckAt)}`}.</p>
      <div className="orchestration-actions"><button type="button" className="secondary" disabled={busy} onClick={() => void run(onRevoke)}>Revogar autorização</button></div>
    </> : <form className="automation-form" onSubmit={submit}>
      <p className="orchestration-meta">Vale para uma retomada, sem memórias, e exige que a conta informe a própria cota. Hoje os provedores que executam metas não a informam, então o host costuma recusar.</p>
      <label>Validade em horas (1 a 6)<input type="number" required min={1} max={6} value={hours} onChange={(event) => setHours(event.target.value)} /></label>
      <label className="automation-check"><input type="checkbox" checked={marked} onChange={(event) => setMarked(event.target.checked)} /> Autorizo uma retomada que pode consumir cota e continuo acompanhando a meta.</label>
      <div className="orchestration-actions"><button className="secondary" disabled={busy || !marked}>Autorizar uma retomada</button></div>
    </form>}
  </details>;
}
