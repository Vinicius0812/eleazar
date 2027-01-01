import { useEffect, useRef, useState } from "react";

import type { GoalApprovalDecision, GoalApprovalView } from "../../../../src/core/goal-approval-types.js";
import { goalNightSettings } from "../../../../src/core/goal-night.js";
import { goalPresets } from "../../../../src/core/goal-permissions.js";
import type { GoalPlanView } from "../../../../src/core/goal-plan-types.js";
import type { GoalPendingDecision, GoalRunView } from "../../../../src/core/goal-run-types.js";
import { isTerminalGoalStatus } from "../../../../src/core/goal-state.js";
import type { Goal, GoalHistory } from "../../../../src/core/goal-types.js";
import type { ProjectAreaStatus } from "../../../../src/core/project-area.js";
import type { ControlRoomClient, Project, ProviderStatus } from "../services/contracts.js";
import type { GoalClient } from "../services/goal-client.js";
import { providerLabel } from "./CoordinationReview.js";
import { GoalDeliveryPanel } from "./GoalDeliveryPanel.js";
import { GoalGenerateDialog, GoalLaunchDialog, GoalReasonDialog, type GenerateChoice, type LaunchChoice, type ReasonRequest } from "./GoalDialogs.js";
import { GoalForm } from "./GoalForm.js";
import { count, dateTime, goalFailure, goalStatusLabel, limitLabel, nextActionText, priorityLabel } from "./goal-labels.js";
import { GoalPlanEditor } from "./GoalPlanEditor.js";
import { criterionText, GoalPlanPanel } from "./GoalPlanPanel.js";
import { GoalApprovals, GoalDecisions, GoalEvidence, GoalMeters, GoalQuotaPanel, GoalRecords, GoalWorktreeList } from "./GoalRunPanel.js";
import { strategies } from "./routing-labels.js";
import { useGoal, useRequestIds } from "./useGoal.js";

/** Leaving one of these drops a plan already presented or approved. */
const reopenNeedsReason: ReadonlySet<Goal["status"]> = new Set(["waiting_approval", "ready", "paused", "blocked"]);
type Dialog = { kind: "launch" } | { kind: "generate" } | { kind: "reason"; request: ReasonRequest };

export function GoalDetail({ client, api, goalId, projects, providers, providersError, revision }: {
  client: ControlRoomClient; api: GoalClient; goalId: string; projects: Project[]; providers: ProviderStatus[]; providersError: string; revision: number;
}) {
  const { facts, error, events, disconnected, reload } = useGoal(api, goalId, revision);
  const once = useRequestIds();
  const [feedback, setFeedback] = useState<{ text: string; failed: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [editing, setEditing] = useState<"goal" | "plan" | null>(null);
  const [areas, setAreas] = useState<ProjectAreaStatus[]>([]);
  const heading = useRef<HTMLHeadingElement>(null);
  const loaded = facts !== null;
  const projectId = facts?.run.goal.definition.projectId;
  const [settled, setSettled] = useState(0);
  /** After an action or a form, what had the focus may be gone. Then it goes to the title, instead of the start of the page. */
  const settle = () => setSettled((value) => value + 1);
  useEffect(() => { if (loaded) heading.current?.focus(); }, [loaded]);
  useEffect(() => { if (settled && document.activeElement === document.body) heading.current?.focus({ preventScroll: true }); }, [settled]);
  useEffect(() => {
    let current = true;
    if (projectId) client.listProjectAreaStatus?.(projectId).then((items) => { if (current) setAreas(items); }, () => undefined);
    return () => { current = false; };
  }, [client, projectId]);

  const back = <a className="text-button" href="#/goals">Voltar às metas</a>;
  if (!facts) return <>{back}{error ? <p role="alert">{error}</p> : <p role="status">Consultando a meta…</p>}</>;

  const { details, plan, run, approvals, quota } = facts;
  // The run is read together with the others, and its goal is the one the versions below belong to.
  const { goal } = run;
  const { status, definition } = goal;
  const record = plan.record;
  const project = projects.find(({ id }) => id === definition.projectId);
  const terminal = isTerminalGoalStatus(status);
  const planning = plan.planning || generating;
  const stopped = status === "paused" || status === "blocked";
  const night = goalNightSettings(definition) !== null;
  const title = (id: string) => record?.plan.steps.find((step) => step.id === id)?.title ?? id;
  const decisions = run.decisions;
  const needs = approvals.length + decisions.length + (stopped ? run.changes.length : 0) + (status === "waiting_approval" ? 1 : 0);
  const canLaunch = !run.active && record !== null && plan.approval !== null && !plan.obsolete && (status === "ready" || stopped && run.next !== null && run.next.action !== "replan" && !decisions.length);

  /** For buttons: the result is shown on the page. */
  async function act(work: () => Promise<unknown>, success: string) {
    setBusy(true);
    setFeedback(null);
    try { await work(); setFeedback({ text: success, failed: false }); }
    catch (reason) { setFeedback({ text: goalFailure(reason), failed: true }); }
    finally { setBusy(false); await reload(); settle(); }
  }
  /** For dialogs and forms: a refusal is shown inside them, over what was typed. */
  async function finish(work: () => Promise<unknown>, success: string) {
    setFeedback(null);
    try { await work(); }
    catch (reason) { void reload(); throw reason; }
    setDialog(null);
    setEditing(null);
    setFeedback({ text: success, failed: false });
    await reload();
    settle();
  }
  const ask = (request: Omit<ReasonRequest, "run">, work: (reason: string | undefined) => Promise<unknown>, success: string) => {
    setFeedback(null);
    setDialog({ kind: "reason", request: { ...request, run: (reason) => finish(() => work(reason), success) } });
  };
  const versions = () => ({ expectedRevision: goal.revision, planVersion: record!.plan.version, definitionVersion: goal.definitionVersion });

  function reopen(to: "planning" | "draft") {
    const words = to === "planning" ? { title: "Replanejar", confirm: "Voltar ao planejamento", success: "A meta voltou ao planejamento. Escreva ou gere a próxima versão." }
      : { title: "Editar definição", confirm: "Voltar para rascunho", success: "A meta voltou para rascunho." };
    if (!reopenNeedsReason.has(status)) { void act(() => api.move(goalId, to, goal.revision), words.success); return; }
    ask({ title: words.title, confirm: words.confirm, required: true, intro: "A aprovação atual deixa de valer. O histórico e os arquivos da worktree ficam como estão." },
      (reason) => to === "planning" && stopped ? api.replan(goalId, goal.revision, reason ?? "") : api.move(goalId, to, goal.revision, reason), words.success);
  }
  function decidePlan(decision: "approved" | "rejected") {
    const input = { ...versions(), decision };
    ask(decision === "approved"
      ? { title: `Aprovar a versão ${input.planVersion}`, intro: "Aprovar não inicia nada. A execução é outro pedido.", confirm: "Aprovar plano", required: false }
      : { title: `Rejeitar a versão ${input.planVersion}`, intro: "A meta volta ao planejamento, e esta versão fica no histórico.", confirm: "Rejeitar plano", required: true },
    (reason) => api.decidePlan(goalId, { ...input, ...(reason ? { reason } : {}) }), decision === "approved" ? "Plano aprovado. Nada foi iniciado." : "Plano rejeitado.");
  }
  function cancelGoal() {
    ask({ title: "Cancelar meta", intro: "O cancelamento é definitivo. Um envio em andamento é interrompido, e o consumo dele ainda conta. A worktree não é apagada.", confirm: "Cancelar meta", required: false, danger: true },
      (reason) => status === "running" || stopped ? api.cancelRun(goalId, reason) : api.cancel(goalId, goal.revision, reason), "Meta cancelada.");
  }
  function launch({ attended, acceptChanges, retryAttemptId, memories }: LaunchChoice) {
    const input = { ...versions(), confirmExternal: true as const, ...(attended ? { confirmAttended: true as const } : {}), ...(memories.length ? { memories } : {}) };
    // The host keeps the choice of the first request, so another choice is never sent as a repetition of it.
    return finish(() => once(`launch:${goal.revision}:${JSON.stringify(memories)}`, (requestId) => {
      if (status === "ready") return api.start(goalId, { requestId, ...input });
      const resume = { requestId, ...input, confirmResume: true as const, ...(acceptChanges.length ? { acceptChanges } : {}) };
      return retryAttemptId ? api.retry(goalId, { ...resume, retryAttemptId }) : api.resume(goalId, resume);
    }), "Execução solicitada. Acompanhe aqui.");
  }
  async function generate({ planner, agent, replaceManualPlan, ceiling }: GenerateChoice) {
    setDialog(null);
    setFeedback(null);
    setGenerating(true);
    const { revision: expectedRevision } = goal;
    window.setTimeout(() => void reload(), 500);
    try {
      await once(`generate:${expectedRevision}`, (requestId) => api.generatePlan(goalId, { requestId, expectedRevision, confirmExternal: true, ceiling,
        ...(planner ? { planner } : {}), ...(agent ? { agent } : {}), ...(replaceManualPlan ? { replaceManualPlan: true as const } : {}) }));
      setFeedback({ text: "Plano gerado. Revise antes de aprovar.", failed: false });
    } catch (reason) { setFeedback({ text: goalFailure(reason), failed: true }); }
    finally { setGenerating(false); await reload(); }
  }
  const decideApproval = (approval: GoalApprovalView, decision: GoalApprovalDecision) => act(
    () => once(`approval:${approval.id}:${decision}`, (requestId) => api.decideApproval(goalId, approval.id, { requestId, fingerprint: approval.fingerprint, decision })),
    decision === "allow_once" ? "Ação permitida uma vez." : decision === "deny" ? "Ação negada. O agente continua sem ela." : "A meta será pausada.");
  const review = ({ attemptId, source, criterionId }: GoalPendingDecision, accepted: boolean, reason: string | undefined) => act(
    () => once(`review:${attemptId}:${source}:${criterionId}:${accepted}:${reason ?? ""}`, (requestId) => api.review(goalId, { requestId, expectedRevision: goal.revision, attemptId, source, criterionId, accepted, ...(reason ? { reason } : {}) })),
    "Decisão registrada. Retome a meta quando terminar.");
  const grantQuota = (hours: number) => act(() => api.grantQuotaResume(goalId, { ...versions(), confirmExternal: true, confirmAttended: true, confirmQuotaResume: true,
    expiresAt: new Date(Math.min(Date.now() + hours * 3_600_000, Date.parse(definition.limits.deadline) - 1_000)).toISOString() }), "Autorização registrada para uma retomada.");

  if (editing === "goal") return <GoalForm client={client} api={api} goal={goal} projects={projects} providers={providers} providersError={providersError}
    onCancel={() => { setEditing(null); settle(); }} onSaved={() => { setEditing(null); setFeedback({ text: "Meta salva.", failed: false }); void reload().then(settle); }} />;

  return <>
    {back}
    <header className="orchestration-item">
      <div className="orchestration-heading"><h2 ref={heading} tabIndex={-1}>{definition.title}</h2><span className={`chat-tag goal-status-${status}`}>{goalStatusLabel[status]}</span>
        {details.archived && <span className="chat-tag">Arquivada</span>}{run.active && status !== "running" && <span className="chat-tag">Encerrando o envio</span>}</div>
      <p className="orchestration-meta">{project?.name ?? "Projeto indisponível"} · Prioridade {priorityLabel[definition.priority].toLowerCase()} · Alterada em {dateTime(goal.updatedAt)}</p>
      <p className="goal-objective">{definition.objective}</p>
      {goal.statusReason && <p className={stopped || status === "failed" || status === "expired" ? "orchestration-warning" : undefined}><strong>Motivo:</strong> {goal.statusReason}</p>}
      {run.next && !terminal && <p><strong>Próximo passo:</strong> {nextActionText(run.next, title)}</p>}
      <div className="orchestration-actions">
        {status === "draft" && <><button type="button" className="primary" disabled={busy} onClick={() => reopen("planning")}>Ir para o planejamento</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => { setFeedback(null); setEditing("goal"); }}>Editar definição</button></>}
        {canLaunch && <button type="button" className="primary" disabled={busy} onClick={() => { setFeedback(null); setDialog({ kind: "launch" }); }}>{status === "ready" ? "Iniciar" : run.next?.action === "retry" ? "Repetir etapa" : "Retomar"}</button>}
        {(status === "running" || status === "ready" && run.active) && <button type="button" className="primary" disabled={busy} onClick={() => void act(() => api.pause(goalId), "Pausa solicitada. O envio em andamento é interrompido.")}>Pausar</button>}
        {(status === "ready" || stopped) && !run.active && <button type="button" className="secondary" disabled={busy} onClick={() => reopen("planning")}>Replanejar</button>}
        {(status === "planning" || status === "waiting_approval" || status === "ready" || stopped) && !run.active && <button type="button" className="secondary" disabled={busy || planning} onClick={() => reopen("draft")}>Voltar para rascunho</button>}
        {!terminal && <button type="button" className="secondary danger" disabled={busy} onClick={cancelGoal}>Cancelar meta</button>}
        {terminal && !details.archived && !run.active && <button type="button" className="secondary" disabled={busy} onClick={() => void act(() => api.archive(goalId, goal.revision), "Meta arquivada.")}>Arquivar</button>}
      </div>
    </header>
    <div className="orchestration-feedback">{feedback && <p role={feedback.failed ? "alert" : "status"}>{feedback.text}</p>}</div>
    {error && <p role="alert">{error} A última leitura foi mantida e pode estar desatualizada.</p>}
    {disconnected && !terminal && <p className="orchestration-warning" role="status">A conexão com os eventos caiu. Tentando de novo; o estado abaixo pode estar atrasado.</p>}
    {details.referenceIssue && <p className="orchestration-warning">{details.referenceIssue}</p>}
    {details.limitReached && !terminal && <p className="orchestration-warning">A meta atingiu {limitLabel[details.limitReached]}. Nenhuma etapa nova será enviada.</p>}
    {night && !terminal && <p className="orchestration-warning">Perfil Madrugada: alguém precisa acompanhar. A execução desacompanhada continua desligada.</p>}

    <p className="sr-only" role="status">{needs ? `${needs} item(ns) aguardam você nesta meta.` : ""}</p>
    {needs > 0 && <section className="goal-section needs-you" aria-labelledby="goal-needs">
      <h2 id="goal-needs">Precisa de você ({needs})</h2>
      <GoalApprovals approvals={approvals} record={record} onDecide={decideApproval} />
      <GoalDecisions api={api} goalId={goalId} decisions={decisions} record={record} onReview={review} />
      {stopped && run.changes.map((change) => <p key={`${change.directoryId}:${change.digest}`} className="orchestration-warning">A worktree {run.worktrees.find(({ directoryId }) => directoryId === change.directoryId)?.branch ?? ""} mudou fora da meta em {dateTime(change.foundAt)}. Confira os arquivos; o aceite é pedido ao retomar.</p>)}
      {status === "waiting_approval" && record && <>
        <p>Revise a versão {record.plan.version} do plano, logo abaixo, e decida.</p>
        <div className="orchestration-actions">
          <button type="button" className="primary" disabled={busy || plan.obsolete || Boolean(plan.analysis?.issues.some(({ severity }) => severity === "error"))} onClick={() => decidePlan("approved")}>Aprovar versão {record.plan.version}</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => decidePlan("rejected")}>Rejeitar</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => reopen("planning")}>Alterar plano</button>
        </div></>}
    </section>}

    <section className="goal-section" aria-labelledby="goal-progress">
      <h2 id="goal-progress">Progresso e consumo</h2>
      <GoalMeters run={run} record={record} />
      <NightSummary run={run} />
      {status === "paused" && !run.active && !night && run.next?.action === "send" && record && quota && <GoalQuotaPanel quota={quota} onGrant={grantQuota} onRevoke={() => act(() => api.revokeQuotaResume(goalId), "Autorização revogada.")} />}
    </section>

    <GoalPlanPanel api={api} view={plan} attempts={run.attempts} areas={areas} project={project} providers={providers}>
      {planning && <div className="orchestration-actions"><p role="status">Gerando o plano. Isso pode levar alguns minutos.</p>
        <button type="button" className="secondary" onClick={() => void act(() => api.cancelPlanning(goalId), "Cancelamento solicitado. O que já foi enviado pode ter consumido cota.")}>Cancelar geração</button></div>}
      {status === "planning" && editing !== "plan" && !planning && <div className="orchestration-actions">
        <button type="button" className="primary" disabled={busy} onClick={() => { setFeedback(null); setEditing("plan"); }}>{record ? "Editar plano" : "Escrever plano"}</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => { setFeedback(null); setDialog({ kind: "generate" }); }}>Gerar com IA</button></div>}
      {editing === "plan" && <GoalPlanEditor goal={goal} record={record} project={project} areas={areas} providers={providers} onCancel={() => { setEditing(null); settle(); }}
        onSave={(input) => finish(() => api.savePlan(goalId, input), "Versão salva. Revise e decida.")} />}
    </GoalPlanPanel>

    {(run.run !== null || run.attempts.length > 0) && <GoalEvidence api={api} run={run} record={record} />}
    <GoalWorktreeList run={run} project={project} />
    {run.run !== null && !run.active && <GoalDeliveryPanel api={api} goalId={goalId} projectId={definition.projectId} />}
    {run.run !== null && <GoalRecords api={api} run={run} record={record} events={events} />}
    <DefinitionPanel api={api} plan={plan} goal={goal} areas={areas} />

    {dialog?.kind === "reason" && <GoalReasonDialog request={dialog.request} onClose={() => setDialog(null)} />}
    {dialog?.kind === "launch" && <GoalLaunchDialog client={client} run={run} record={record} stepTitle={title} onLaunch={launch} onClose={() => setDialog(null)} />}
    {dialog?.kind === "generate" && <GoalGenerateDialog plan={plan} providers={providers} onGenerate={(choice) => void generate(choice)} onClose={() => setDialog(null)} />}
  </>;
}

function NightSummary({ run }: { run: GoalRunView }) {
  const { night } = run;
  if (!night) return null;
  const { summary, window: hours } = night;
  return <div className="orchestration-review">
    <p><strong>Madrugada:</strong> sem novas etapas a partir de {dateTime(hours.prepareAt)} e corte em {dateTime(hours.cutoffAt)}. O uso de créditos extras não pode ser confirmado.</p>
    {summary && <p>Resumo: {summary.steps.completed} de {summary.steps.total} etapas, {summary.attempts.sent} envio(s), {summary.attempts.failed} com falha, {summary.tokens.complete ? "" : "ao menos "}{count(summary.tokens.reported)} tokens.{summary.reason && ` ${summary.reason}`}</p>}
  </div>;
}

function DefinitionPanel({ api, plan, goal, areas }: { api: GoalClient; plan: GoalPlanView; goal: Goal; areas: ProjectAreaStatus[] }) {
  const { definition } = goal;
  const [history, setHistory] = useState<GoalHistory | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    let current = true;
    api.history(goal.id).then((value) => { if (current) { setHistory(value); setError(""); } }, (reason: unknown) => { if (current) setError(goalFailure(reason)); });
    return () => { current = false; };
  }, [api, goal.id, goal.revision, open]);
  const preset = definition.permissions?.preset;
  return <section className="goal-section" aria-labelledby="goal-definition">
    <h2 id="goal-definition">Definição</h2>
    <h3>Critérios de conclusão</h3>
    <ul className="goal-list">{definition.criteria.map((criterion) => <li key={criterion.id}>{criterionText(criterion)}</li>)}</ul>
    <p><strong>Áreas:</strong> {definition.areaIds.length ? definition.areaIds.map((id) => areas.find((area) => area.id === id)?.name ?? "Área indisponível").join(", ") : "projeto inteiro"}</p>
    <p><strong>Provedores:</strong> {definition.allowedProviders.map(providerLabel).join(", ")} · {strategies[definition.routingStrategy].label}</p>
    <p><strong>Permissões:</strong> {preset === "custom" ? "Personalizado" : goalPresets[preset ?? "reading"].label}. O agente não faz commit, push nem pull request.</p>
    <p className="orchestration-meta">Definição {goal.definitionVersion}, revisão {goal.revision}{plan.record && `, plano ${plan.record.plan.version}`}.</p>
    <details onToggle={(event) => setOpen(event.currentTarget.open)}><summary>Histórico da meta</summary>
      {error && <p role="alert">{error}</p>}
      {!history ? !error && <p role="status">Consultando o histórico…</p> : <ol className="goal-list">{[...history.events].reverse().map((event) => <li key={event.revision}>{dateTime(event.at)} · {goalStatusLabel[event.to]} · {event.actor === "operator" ? "você" : "host"}{event.reason && `: ${event.reason}`}</li>)}</ol>}
    </details>
  </section>;
}
