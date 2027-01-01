import { useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";

import type { Goal, GoalStatus } from "../../../../src/core/goal-types.js";
import type { ControlRoomClient, Project, ProviderStatus } from "../services/contracts.js";
import type { GoalClient } from "../services/goal-client.js";
import { GoalDetail } from "./GoalDetail.js";
import { GoalForm } from "./GoalForm.js";
import { count, dateTime, goalFailure, goalStatusLabel, priorityLabel } from "./goal-labels.js";
import { Select } from "./Select.js";
import "./orchestration.css";
import "./automations.css";
import "./goals.css";

const pollMs = 15_000;
const listLimit = 100;
const groups = {
  open: { label: "Em aberto", statuses: ["draft", "planning", "waiting_approval", "ready", "running", "paused", "blocked"] },
  waiting: { label: "Esperando você", statuses: ["waiting_approval", "paused", "blocked"] },
  running: { label: "Em execução", statuses: ["running"] },
  finished: { label: "Encerradas", statuses: ["completed", "failed", "cancelled", "expired"] },
  all: { label: "Todas", statuses: [] },
  archived: { label: "Arquivadas", statuses: [] }
} as const satisfies Record<string, { label: string; statuses: readonly GoalStatus[] }>;
type Group = keyof typeof groups;

export const goalHash = (id: string) => `#/goals/${encodeURIComponent(id)}`;
export function goalRoute(hash: string): string | null {
  const [section, id, ...others] = hash.replace(/^#\/?/, "").split("/");
  if (section !== "goals" || !id || others.length) return null;
  try { return decodeURIComponent(id); } catch { return null; }
}

interface PageProps { client: ControlRoomClient; projects: Project[]; providers: ProviderStatus[]; providersError?: string; revision: number }

export function GoalsPage({ goalId, ...props }: PageProps & { goalId: string | null }) {
  const api = props.client.goals;
  if (!api) return <p role="status">As metas não estão disponíveis neste servidor.</p>;
  return <div className="orchestration-page goals-page">
    {goalId ? <GoalDetail key={goalId} {...props} api={api} goalId={goalId} providersError={props.providersError ?? ""} /> : <GoalList {...props} api={api} />}
  </div>;
}

function GoalList({ client, api, projects, providers, providersError = "", revision }: PageProps & { api: GoalClient }) {
  const [group, setGroup] = useState<Group>("open");
  const [projectId, setProjectId] = useState("");
  const [goals, setGoals] = useState<Goal[] | null>(null);
  /** Actions waiting for an answer, only for what is running: it stays "running" while it waits. */
  const [approvals, setApprovals] = useState<Record<string, number>>({});
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const createRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let current = true;
    let timer: number | undefined;
    setGoals(null);
    async function read() {
      if (document.visibilityState !== "hidden") {
        try {
          const list = await api.list({ limit: listLimit, statuses: groups[group].statuses, ...(projectId ? { projectId } : {}), ...(group === "archived" ? { archived: true } : {}) });
          const waiting = await Promise.all(list.filter(({ status }) => status === "running").map(async ({ id }) => [id, await api.run(id).then((run) => run.approvals.length, () => 0)] as const));
          if (!current) return;
          setGoals(list);
          setApprovals(Object.fromEntries(waiting));
          setError("");
        } catch (reason) { if (current) setError(goalFailure(reason)); }
      }
      if (current) timer = window.setTimeout(() => void read(), pollMs);
    }
    void read();
    return () => { current = false; window.clearTimeout(timer); };
  }, [api, group, projectId, revision]);

  return <>
    <div className="catalog-intro">
      <p>Defina o objetivo, revise o plano e acompanhe cada etapa. Nada começa sem a sua confirmação, e só uma meta roda por vez.</p>
      <button ref={createRef} type="button" className="primary" disabled={creating || !projects.length} onClick={() => setCreating(true)}><Plus size={15} aria-hidden="true" /> Nova meta</button>
    </div>
    {creating && <GoalForm client={client} api={api} goal={null} projects={projects} providers={providers} providersError={providersError}
      onSaved={(goal) => { window.location.hash = goalHash(goal.id).slice(1); }} onCancel={() => { setCreating(false); createRef.current?.focus(); }} />}
    <div className="orchestration-filters">
      <label>Situação<Select<Group> aria-label="Filtrar por situação" value={group} onChange={setGroup} options={(Object.keys(groups) as Group[]).map((value) => ({ value, label: groups[value].label }))} /></label>
      <label>Projeto<Select aria-label="Filtrar metas por projeto" value={projectId} onChange={setProjectId} options={[{ value: "", label: "Todos os projetos" }, ...projects.map(({ id, name }) => ({ value: id, label: name }))]} /></label>
    </div>
    {error && <p role="alert">{error}{goals && " A última leitura foi mantida e pode estar desatualizada."}</p>}
    {!goals ? !error && <p role="status">Consultando as metas…</p>
      : !goals.length ? <div className="empty">{projects.length ? "Nenhuma meta nesta situação." : "Cadastre um projeto antes de criar uma meta."}</div>
      : <section aria-labelledby="goals-list"><h2 id="goals-list">{groups[group].label} ({goals.length})</h2>
        {goals.map(({ id, status, statusReason, definition, usage }) => {
          const { title, limits, priority } = definition;
          const pending = approvals[id] ?? 0;
          return <article key={id} className="orchestration-item" aria-label={`Meta: ${title}`}>
            <div className="orchestration-heading"><h3><a href={goalHash(id)}>{title}</a></h3><span className={`chat-tag goal-status-${status}`}>{goalStatusLabel[status]}</span></div>
            <p className="orchestration-meta">{projects.find((project) => project.id === definition.projectId)?.name ?? "Projeto indisponível"} · Prioridade {priorityLabel[priority].toLowerCase()} · Prazo {dateTime(limits.deadline)}</p>
            <p>{usage.tokensComplete ? "" : "Ao menos "}{count(usage.tokens)} de {count(limits.maxTokens)} tokens · {count(usage.attempts)} de {count(limits.maxAttempts)} tentativas</p>
            {pending > 0 && <p className="orchestration-warning"><strong>{pending} ação(ões) aguardando a sua aprovação.</strong></p>}
            {statusReason && <p>{statusReason}</p>}
          </article>;
        })}
        {goals.length === listLimit && <p className="orchestration-meta">Só as {listLimit} alteradas mais recentemente aparecem. Use os filtros para achar as outras.</p>}
      </section>}
  </>;
}
