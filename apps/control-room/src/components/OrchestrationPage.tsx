import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { Budgets } from "./Budgets.js";
import { resultLabel, runLabel, statusLabel } from "./Coordination.js";
import { decisionLabel, participantLabel, statusLabel as reviewStatusLabel, verdictLabel } from "./CoordinationReview.js";
import { PermissionCard } from "./ExecutionSession.js";
import { gitHash } from "./GitPage.js";
import { RoutingIntelligence } from "./RoutingIntelligence.js";
import { Select } from "./Select.js";
import { hostReadError, usageFields, UsageHistory } from "./UsageHistory.js";
import { useProjectAreas } from "../services/project-areas.js";
import type { ControlRoomClient, CoordinationIndex, CoordinationRunSummary, CoordinationStep, CoordinationSummary, Project, TokenUsage } from "../services/contracts.js";
import "./orchestration.css";

const runningMs = 2_000;
/** Nothing runs: only plans, decisions and reviewed files can change. */
const idleMs = 15_000;
const pageSize = 20;
const maxItems = 100;

type OrchestrationView = "usage" | "budgets" | "routing";
interface OrchestrationLocation { projectId: string; areaId: string; /** Absent for the coordinations. */ view?: OrchestrationView }
export function orchestrationRoute(hash: string): OrchestrationLocation {
  const query = new URLSearchParams(hash.split("?")[1]);
  const projectId = query.get("project") ?? "";
  const view = query.get("view");
  return { projectId, areaId: projectId ? query.get("area") ?? "" : "", ...(view === "usage" || view === "budgets" || view === "routing" ? { view } : {}) };
}
export function orchestrationHash(projectId = "", areaId = "", view?: OrchestrationView) {
  const query = new URLSearchParams({ ...(projectId ? { project: projectId } : {}), ...(areaId ? { area: areaId } : {}), ...(view ? { view } : {}) }).toString();
  return "#/orchestration" + (query && `?${query}`);
}
const conversationLink = (item: CoordinationSummary) => `#/chat/${encodeURIComponent(item.conversationId)}?coordination=${encodeURIComponent(item.id)}`;
const inProgress = (item: CoordinationSummary) => item.status === "planning" || item.status === "running";
const messageOf = (reason: unknown, fallback: string) => reason instanceof Error ? reason.message : fallback;

/** Coordinations of every conversation, or the history of executions. Plans, answers and diffs stay in the conversation. */
export function OrchestrationPage({ client, projects, revision, location = orchestrationRoute(window.location.hash) }: {
  client: ControlRoomClient; projects: Project[]; revision: number; location?: OrchestrationLocation;
}) {
  const { projectId, areaId, view } = location;
  const areas = useProjectAreas(client, projectId || undefined);
  const known = !projectId || projects.some((project) => project.id === projectId);
  return <div className="orchestration-page">
    <nav className="orchestration-views" aria-label="Visões da orquestração">
      <a href={orchestrationHash(projectId, areaId)} aria-current={view ? undefined : "page"}>Coordenações</a>
      <a href={orchestrationHash(projectId, areaId, "usage")} aria-current={view === "usage" ? "page" : undefined}>Execuções e consumo</a>
      <a href={orchestrationHash(projectId, areaId, "budgets")} aria-current={view === "budgets" ? "page" : undefined}>Orçamentos</a>
      <a href={orchestrationHash(projectId, areaId, "routing")} aria-current={view === "routing" ? "page" : undefined}>Inteligência de roteamento</a>
    </nav>
    {/* A budget has its own scope, so the filters of the page would only suggest a narrower list. */}
    {view === "budgets" ? <Budgets client={client} projects={projects} revision={revision} /> : <>
    <div className="orchestration-filters">
      <label>Projeto<Select aria-label="Projeto da orquestração" value={projectId} searchable={projects.length > 8}
        options={[{ value: "", label: "Todos os projetos" }, ...projects.map(({ id, name }) => ({ value: id, label: name }))]}
        onChange={(id) => { window.location.hash = orchestrationHash(id, "", view); }} /></label>
      <label>Área<Select aria-label="Área da orquestração" value={areaId} disabled={!projectId || !areas} searchable={(areas?.areas.length ?? 0) > 8}
        options={[{ value: "", label: "Todas as Áreas" }, ...(areas?.areas ?? []).map(({ id, name, path }) => ({ value: id, label: name, description: path }))]}
        onChange={(id) => { window.location.hash = orchestrationHash(projectId, id, view); }} /></label>
    </div>
    {areas?.error && <p role="alert">{areas.error}</p>}
    {!known ? <p role="alert">Projeto indisponível. Selecione outro projeto.</p>
      : view === "usage" ? <UsageHistory client={client} projects={projects} projectId={projectId} areaId={areaId} revision={revision} />
      : view === "routing" ? <RoutingIntelligence client={client} projects={projects} projectId={projectId} areaId={areaId} revision={revision} />
      : !client.listCoordinationIndex ? <p role="status">O painel de orquestração não está disponível neste servidor.</p>
      // The key drops everything read under another filter.
      : <Coordinations key={JSON.stringify([projectId, areaId])} client={client} projects={projects} projectId={projectId} areaId={areaId} revision={revision} />}
    </>}
  </div>;
}

function Coordinations({ client, projects, projectId, areaId, revision }: { client: ControlRoomClient; projects: Project[]; projectId: string; areaId: string; revision: number }) {
  const [active, setActive] = useState<CoordinationIndex | null>(null);
  const [history, setHistory] = useState<CoordinationIndex | null>(null);
  const [limit, setLimit] = useState(pageSize);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; failed: boolean } | null>(null);
  const feedbackRef = useRef<HTMLDivElement>(null);
  /** Only the newest read may change the screen. */
  const turn = useRef(0);
  const running = useRef(false);
  const historyRead = useRef({ ids: "", at: 0 });

  const load = useCallback(async (full: boolean) => {
    const started = ++turn.current;
    const filter = { ...(projectId ? { projectId } : {}), ...(areaId ? { areaId } : {}) };
    try {
      const nextActive = await client.listCoordinationIndex!({ ...filter, state: "active", limit: maxItems });
      const ids = nextActive.items.map((item) => item.id).sort().join();
      const readHistory = full || ids !== historyRead.current.ids || Date.now() - historyRead.current.at >= idleMs;
      const nextHistory = readHistory ? await client.listCoordinationIndex!({ ...filter, state: "history", limit }) : null;
      if (started !== turn.current) return;
      running.current = nextActive.items.some(inProgress);
      setActive(nextActive);
      if (nextHistory) {
        historyRead.current = { ids, at: Date.now() };
        setHistory(nextHistory);
      }
      setError("");
    } catch (reason) {
      if (started !== turn.current) return;
      setError(hostReadError(reason, "Não foi possível consultar as coordenações."));
    }
  }, [client, projectId, areaId, limit]);

  // One loop for the whole panel, whatever the number of coordinations.
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (full: boolean) => {
      if (full || document.visibilityState !== "hidden") await load(full);
      if (alive) timer = setTimeout(() => void tick(false), running.current ? runningMs : idleMs);
    };
    const onVisible = () => { if (document.visibilityState !== "hidden") void load(false); };
    void tick(true);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      turn.current += 1;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load, revision]);

  // The control that was used may be gone, so keyboard users land on the outcome.
  useEffect(() => {
    if (!busy && feedback && (!document.activeElement || document.activeElement === document.body)) feedbackRef.current?.focus();
  }, [busy, feedback]);

  async function act(operation: () => Promise<unknown>, done: string) {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      await operation();
      setFeedback({ text: done, failed: false });
    } catch (reason) { setFeedback({ text: messageOf(reason, "Não foi possível concluir a ação."), failed: true }); }
    finally {
      await load(true);
      setBusy(false);
    }
  }
  const cancel = (item: CoordinationSummary, subtaskId?: string) => void act(async () => {
    if (!client.cancelCoordination) throw new Error("Este servidor não permite cancelar coordenações.");
    await client.cancelCoordination(item.conversationId, item.id, subtaskId);
  }, "Cancelamento solicitado. O que já terminou foi mantido, e o consumo de um pedido já recebido pelo provedor não é desfeito.");

  const alert = error && <p role="alert">{error}{active && " A última leitura foi mantida e pode estar desatualizada."}</p>;
  if (!active || !history) return alert || <p role="status">Consultando as coordenações…</p>;

  const activeIds = new Set(active.items.map((item) => item.id));
  const finished = history.items.filter((item) => !activeIds.has(item.id));
  const ongoing = active.items.filter(inProgress);
  const drafts = active.items.filter((item) => item.status === "draft");
  const permissions = ongoing.flatMap((item) => (item.run?.steps ?? []).flatMap((step) => step.permissions.map((permission) => ({ item, step, permission }))));
  const undecided = [...drafts, ...finished].flatMap((item) => (item.run?.steps ?? []).flatMap((step) =>
    step.review?.status === "done" && step.review.state === "current" && !step.review.decision ? [{ item, step }] : []));
  const projectName = (item: CoordinationSummary) => projects.find((project) => project.id === item.projectId)?.name ?? "Projeto indisponível";
  const card = (item: CoordinationSummary, children: ReactNode) => <CoordinationItem key={item.id} item={item} project={projectName(item)}>{children}</CoordinationItem>;

  return <>
    {alert}
    <div ref={feedbackRef} tabIndex={-1} className="orchestration-feedback">{feedback && <p role={feedback.failed ? "alert" : "status"}>{feedback.text}</p>}</div>
    <ul className="orchestration-counts" aria-label="Resumo da orquestração">
      <li><strong>{ongoing.length}</strong> em andamento</li>
      <li><strong>{drafts.length}</strong> aguardando aprovação</li>
      <li><strong>{permissions.length}</strong> permissões pendentes</li>
      <li><strong>{undecided.length}</strong> pareceres sem decisão</li>
    </ul>
    {active.more && <p>O painel mostra {maxItems} coordenações ativas. Use os filtros para ver as demais.</p>}

    {permissions.length > 0 && <section aria-labelledby="orchestration-permissions">
      <h2 id="orchestration-permissions">Permissões pendentes</h2>
      {permissions.map(({ item, step, permission }) => <div key={permission.id} className="orchestration-permission">
        <p>{step.title} ({participantLabel(step.participant)}), em <a href={conversationLink(item)}>{item.title}</a></p>
        <PermissionCard permission={permission} busy={busy} onChoose={(optionId) => void act(() => client.respondPermission(permission.executionId, permission.id, optionId), "Resposta enviada ao agente.")} />
      </div>)}
    </section>}

    <section aria-labelledby="orchestration-drafts">
      <h2 id="orchestration-drafts">Planos aguardando aprovação</h2>
      {!drafts.length && <p>Nenhum plano aguardando aprovação.</p>}
      {drafts.map((item) => card(item, <>
        <p>{item.plan.length} subtarefa(s), {item.plan.filter((step) => step.areaId).length} com escrita e {item.plan.filter((step) => step.review).length} com revisão. Coordenador: {participantLabel(item.coordinator)}.</p>
        <details><summary>Subtarefas da revisão {item.revision}</summary><Steps item={item} steps={item.plan} /></details>
        {item.run && <details><summary>Execução da revisão {item.run.revision}: {runLabel[item.run.status]}</summary><Run item={item} run={item.run} /></details>}
        <p>Os escopos e os envios são conferidos e aprovados na conversa. <a href={conversationLink(item)}>Revisar e aprovar a revisão {item.revision}</a></p>
      </>))}
    </section>

    <section aria-labelledby="orchestration-ongoing">
      <h2 id="orchestration-ongoing">Em andamento</h2>
      {!ongoing.length && <p>Nenhuma coordenação em andamento.</p>}
      {ongoing.map((item) => card(item, <>
        {item.status === "planning" && <p>O coordenador {participantLabel(item.coordinator)} está preparando um plano. Nenhuma subtarefa foi enviada.</p>}
        {item.status === "running" && item.run && <Run item={item} run={item.run} busy={busy} onCancel={(subtaskId) => cancel(item, subtaskId)} />}
        <div className="orchestration-actions">
          <a href={conversationLink(item)}>Abrir na conversa</a>
          <button type="button" className="secondary" disabled={busy} onClick={() => cancel(item)}>{item.status === "planning" ? "Cancelar planejamento" : "Cancelar coordenação"}</button>
        </div>
      </>))}
    </section>

    {undecided.length > 0 && <section aria-labelledby="orchestration-reviews">
      <h2 id="orchestration-reviews">Pareceres sem decisão</h2>
      <ul>{undecided.map(({ item, step }) => <li key={`${item.id}:${step.id}`}>{step.title}: {step.review?.verdict ? verdictLabel[step.review.verdict].toLowerCase() : "parecer recebido"}.{" "}
        <a href={conversationLink(item)}>Conferir e decidir em {item.title}</a></li>)}</ul>
    </section>}

    <section aria-labelledby="orchestration-history">
      <h2 id="orchestration-history">Histórico</h2>
      {!finished.length && <p>Nenhuma coordenação encerrada.</p>}
      {finished.map((item) => card(item, <>
        {item.run && <details><summary>{doneCount(item.run)} de {item.run.steps.length} subtarefas concluídas</summary><Run item={item} run={item.run} /></details>}
        {item.runs > 1 && <p>{item.runs} execuções. As anteriores estão na conversa.</p>}
        <a href={conversationLink(item)}>Abrir na conversa</a>
      </>))}
      {history.more && (limit < maxItems
        ? <button type="button" className="secondary" disabled={busy} onClick={() => setLimit((value) => Math.min(value + pageSize, maxItems))}>Carregar mais</button>
        : <p>O painel mostra as {maxItems} coordenações encerradas mais recentes. Use os filtros ou abra a conversa para ver as demais.</p>)}
    </section>
  </>;
}

function CoordinationItem({ item, project, children }: { item: CoordinationSummary; project: string; children: ReactNode }) {
  const shown = item.status === "running" || item.status === "finished" ? item.run : null;
  return <article className="orchestration-item" aria-label={`Coordenação: ${item.title}`}>
    <div className="orchestration-heading">
      <h3>{item.title}</h3>
      <span className="chat-tag">{shown ? runLabel[shown.status] : statusLabel[item.status]}</span>
      <span className="chat-tag">Revisão {item.revision}</span>
    </div>
    <p className="orchestration-meta">{project}{item.areas.length > 0 && ` · ${item.areas.map((area) => area.name ?? "Área removida").join(", ")}`} · Atualizada em{" "}
      <time dateTime={item.updatedAt}>{new Date(item.updatedAt).toLocaleString("pt-BR")}</time></p>
    {item.notice && <p>{item.notice}</p>}
    {children}
  </article>;
}

const doneCount = (run: CoordinationRunSummary) => run.steps.filter((step) => step.status === "done").length;

function Run({ item, run, busy = false, onCancel }: { item: CoordinationSummary; run: CoordinationRunSummary; busy?: boolean; onCancel?: (subtaskId: string) => void }) {
  const done = doneCount(run);
  return <div className="orchestration-run">
    <div className="orchestration-progress">
      <progress aria-label={`Subtarefas concluídas de ${item.title}`} max={run.steps.length} value={done} />
      <span>{done} de {run.steps.length} subtarefas concluídas{run.status === "consolidating" && ". O coordenador está consolidando as respostas"}</span>
    </div>
    <Steps item={item} steps={run.steps} busy={busy} onCancel={run.status === "running" ? onCancel : undefined} />
    <Usage steps={run.steps} />
  </div>;
}

const stepLabel = (step: CoordinationStep) => step.status === "planned" ? "Planejada" : step.status === "running" && step.areaId ? "Editando" : resultLabel[step.status];

function Steps({ item, steps, busy = false, onCancel }: { item: CoordinationSummary; steps: CoordinationStep[]; busy?: boolean; onCancel?: ((subtaskId: string) => void) | undefined }) {
  return <ol className="orchestration-steps">{steps.map((step) => {
    const dependencies = step.dependsOn.flatMap((id) => steps.find((other) => other.id === id) ?? []);
    const area = item.areas.find((entry) => entry.id === step.areaId);
    const live = step.status === "pending" || step.status === "running";
    return <li key={step.id}>
      <div className="orchestration-heading"><strong>{step.title}</strong><span className="chat-tag">{stepLabel(step)}</span></div>
      <p>{participantLabel(step.participant)}{step.areaId ? ` · Edita ${area?.name ?? "uma Área removida"}` : " · Somente texto"}</p>
      {dependencies.length > 0 && <p>{step.status === "pending" ? "Aguarda" : "Depende de"}: {dependencies.map((other) => `${other.title} (${stepLabel(other).toLowerCase()})`).join(", ")}</p>}
      {step.reason && <p className="orchestration-warning">{step.reason}</p>}
      {step.status === "failed" && <p className="orchestration-warning">O motivo da falha está na conversa.</p>}
      {step.permissions.length > 0 && <p className="orchestration-warning">Aguardando sua resposta a {step.permissions.length} permissão(ões).</p>}
      {step.conflicts > 0 && <p className="orchestration-warning">{step.conflicts} mudança(s) não autorizada(s) encontrada(s).</p>}
      {step.areaId && step.status !== "planned" && <p>{step.files} arquivo(s) afetado(s).</p>}
      {step.review && <ReviewState review={step.review} />}
      <div className="orchestration-actions">
        {step.areaId && area?.name && item.projectId && <a href={gitHash(item.projectId, "", step.areaId)} aria-label={`Abrir ${area.name} na Central Git, subtarefa ${step.title}`}>Abrir na Central Git</a>}
        {onCancel && live && <button type="button" className="text-button" disabled={busy} aria-label={`Cancelar subtarefa ${step.title}`} onClick={() => onCancel(step.id)}>Cancelar subtarefa</button>}
        {onCancel && !live && step.review?.status === "running" && <button type="button" className="text-button" disabled={busy} aria-label={`Cancelar revisão de ${step.title}`} onClick={() => onCancel(step.id)}>Cancelar revisão</button>}
      </div>
    </li>;
  })}</ol>;
}

function ReviewState({ review }: { review: NonNullable<CoordinationStep["review"]> }) {
  const { reviewer, status, verdict, state, decision, error } = review;
  return <div className="orchestration-review">
    <p>Revisor: {participantLabel(reviewer)}. {reviewStatusLabel[status]}{verdict && `: ${verdictLabel[verdict].toLowerCase()}`}.</p>
    {error && <p className="orchestration-warning">{error}</p>}
    {status === "done" && (state === "current" ? <p>Parecer vigente: os arquivos têm o conteúdo revisado.</p>
      : <p className="orchestration-warning"><strong>Parecer obsoleto.</strong> Os arquivos não têm mais o conteúdo revisado, ou a Área não pôde ser conferida.</p>)}
    {status === "done" && (decision ? <p>Decisão: <strong>{decisionLabel[decision.decision]}</strong> em <time dateTime={decision.at}>{new Date(decision.at).toLocaleString("pt-BR")}</time>
      {state !== "current" && ". Ela vale somente para o diff anterior"}.</p> : <p>Sem decisão registrada.</p>)}
  </div>;
}

/** Sums only what providers reported. A field missing from some executions says how many reported it. */
function Usage({ steps }: { steps: CoordinationStep[] }) {
  const byAgent = new Map<string, TokenUsage[]>();
  for (const { participant, usage } of steps) {
    if (!usage || !usageFields.some(([field]) => usage[field] !== undefined)) continue;
    const label = participantLabel(participant);
    byAgent.set(label, [...(byAgent.get(label) ?? []), usage]);
  }
  const measured = [...byAgent.values()].flat().length;
  return <details><summary>Consumo medido: {measured} de {steps.length} subtarefas com medição</summary>
    {measured > 0 && <ul>{[...byAgent].map(([label, usages]) => <li key={label}>{label}: {usageFields.flatMap(([field, name]) => {
      const values = usages.flatMap((usage) => usage[field] ?? []);
      if (!values.length) return [];
      const total = values.reduce((sum, value) => sum + value, 0).toLocaleString("pt-BR");
      return [`${total} tokens ${name}${values.length < usages.length ? ` (${values.length} de ${usages.length} medições)` : ""}`];
    }).join(", ")}</li>)}</ul>}
    <p>São os números informados pelos provedores nas subtarefas, e nada é estimado. Pareceres, planejamento e consolidação aparecem em Execuções e consumo.</p>
  </details>;
}
