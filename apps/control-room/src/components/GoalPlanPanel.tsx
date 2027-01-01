import { useEffect, useState, type ReactNode } from "react";

import type { GoalPlanHistory, GoalPlanRecord, GoalPlanView } from "../../../../src/core/goal-plan-types.js";
import type { GoalStepAttempt } from "../../../../src/core/goal-run-types.js";
import type { GoalCriterion } from "../../../../src/core/goal-types.js";
import type { ProjectAreaStatus } from "../../../../src/core/project-area.js";
import type { Project, ProviderStatus } from "../services/contracts.js";
import type { GoalClient } from "../services/goal-client.js";
import { providerLabel } from "./CoordinationReview.js";
import { actionLabel, attemptLabel, count, criterionKindLabel, dateTime, goalFailure, permissionLabel, stepStatusLabel } from "./goal-labels.js";

export function criterionText(criterion: GoalCriterion): string {
  const how = criterion.kind === "file" ? `${criterion.path} ${criterion.expectation === "exists" ? "deve existir" : "não deve existir"}`
    : criterion.kind === "command" ? `${[criterion.executable, ...criterion.args].join(" ")} deve sair com ${criterion.expectedExitCode}` : null;
  return `${criterion.description} (${criterionKindLabel[criterion.kind]}${how ? `: ${how}` : ""})`;
}

/** Read-only steps of one version. `attempts` and `view` only for the current one. */
export function GoalSteps({ record, criteria, areas, project, attempts = [], view }: {
  record: GoalPlanRecord; criteria: readonly GoalCriterion[]; areas: ProjectAreaStatus[]; project: Project | undefined; attempts?: readonly GoalStepAttempt[]; view?: GoalPlanView;
}) {
  const { plan, review } = record;
  const title = (id: string) => plan.steps.find((step) => step.id === id)?.title ?? id;
  const area = (id: string) => areas.find((item) => item.id === id)?.name ?? "Área indisponível";
  return <ol className="orchestration-steps" aria-label={`Etapas da versão ${plan.version}`}>{plan.steps.map((step, index) => {
    const latest = attempts.filter(({ stepId }) => stepId === step.id).at(-1);
    const advice = review.recommendations.find(({ stepId }) => stepId === step.id);
    const agent = step.suggested ?? (advice?.provider ? { provider: advice.provider, model: advice.model } : null);
    const { targets } = step.permissions;
    const scopes = view?.permissions?.find(({ stepId }) => stepId === step.id)?.scopes ?? [];
    return <li key={step.id}>
      <div className="orchestration-heading"><strong>{index + 1}. {step.title}</strong>
        <span className="chat-tag">{latest && step.status !== "completed" ? attemptLabel[latest.state] : stepStatusLabel[step.status]}</span>
        {targets.length > 0 && <span className="chat-tag">Escreve</span>}</div>
      {step.description !== step.title && <p>{step.description}</p>}
      <p className="orchestration-meta">Até {count(step.limits.maxTokens)} tokens, {count(step.limits.maxDurationMinutes)} min e {count(step.limits.maxAttempts)} tentativa(s)
        {step.dependsOn.length > 0 && ` · Depois de: ${step.dependsOn.map(title).join(", ")}`}{step.areaIds.length > 0 && ` · ${step.areaIds.map(area).join(", ")}`}
        {agent ? ` · ${providerLabel(agent.provider)}${agent.model ? ` · ${agent.model}` : ""}` : " · Automático"}</p>
      {targets.length > 0 && <p><strong>{[step.permissions.create && "Cria", step.permissions.edit && "Edita"].filter(Boolean).join(" e ")}:</strong> {targets.map((target) =>
        `${target.areaId ? area(target.areaId) : project?.directories.find(({ id }) => id === target.directoryId)?.name ?? "Pasta principal"}: ${target.path}`).join("; ")}</p>}
      <details><summary>Instruções e critérios</summary>
        <p className="goal-text">{step.instructions}</p>
        <ul className="goal-list">{[...criteria.filter(({ id }) => step.goalCriterionIds.includes(id)), ...step.criteria].map((criterion, position) => <li key={position}>{criterionText(criterion)}</li>)}</ul>
        {scopes.map(({ areaId, actions }) => <p key={areaId ?? "project"} className="orchestration-meta">Permissões {areaId ? `em ${area(areaId)}` : "no projeto"}: {(["read", "create", "edit"] as const).map((action) => `${actionLabel[action]}: ${permissionLabel[actions[action].decision].toLowerCase()}`).join(" · ")}</p>)}
        {advice && advice.reasons.length > 0 && <p className="orchestration-meta">Por que este agente: {advice.reasons.join(" ")}</p>}
      </details>
    </li>;
  })}</ol>;
}

export function GoalPlanPanel({ api, view, attempts, areas, project, providers, children }: {
  api: GoalClient; view: GoalPlanView; attempts: readonly GoalStepAttempt[]; areas: ProjectAreaStatus[]; project: Project | undefined; providers: ProviderStatus[]; children?: ReactNode;
}) {
  const { goal, record, analysis } = view;
  const planner = record?.review.planner;
  return <section className="goal-section" aria-labelledby="goal-plan">
    <h2 id="goal-plan">Plano{record && `, versão ${record.plan.version}`}</h2>
    {!record ? <p>Nenhum plano ainda.{goal.status === "draft" && " Leve a meta ao planejamento para criar o primeiro."}</p> : <>
      <p className="orchestration-meta">{record.plan.origin === "planner" ? "Gerado com IA" : "Escrito por você"} em {dateTime(record.plan.createdAt)}
        {view.approval && ` · Aprovado em ${dateTime(view.approval.at)}`}{record.reason && ` · ${record.reason}`}</p>
      {view.obsolete && <p className="orchestration-warning">A definição da meta mudou depois desta versão. Ela não pode ser executada.</p>}
      {goal.approval && !view.approval && !view.obsolete && <p className="orchestration-warning">Uma política mudou depois da aprovação, que deixou de valer. Replaneje e aprove de novo.</p>}
      <p className="goal-text">{record.plan.summary}</p>
      {planner && <p className="orchestration-meta">Planejado por {providers.find(({ provider }) => provider === planner.provider)?.label ?? providerLabel(planner.provider)} · {planner.model}: {planner.tokens === null ? "consumo não informado, com o teto comprometido" : `${count(planner.tokens)} tokens`}.</p>}
      {(analysis?.issues ?? []).map((issue, index) => <p key={index} className={issue.severity === "error" ? "error-text" : "orchestration-warning"}>{issue.severity === "error" ? "Impede: " : "Atenção: "}{issue.message}</p>)}
      {record.review.warnings.length > 0 && <details><summary>Avisos de quando foi salvo ({record.review.warnings.length})</summary><ul className="goal-list">{record.review.warnings.map((text, index) => <li key={index}>{text}</li>)}</ul></details>}
      <GoalSteps record={record} criteria={goal.definition.criteria} areas={areas} project={project} attempts={attempts} view={view} />
    </>}
    {children}
    {record && <GoalPlanVersions key={goal.id} api={api} view={view} areas={areas} project={project} />}
  </section>;
}

function GoalPlanVersions({ api, view, areas, project }: { api: GoalClient; view: GoalPlanView; areas: ProjectAreaStatus[]; project: Project | undefined }) {
  const { id, revision, definition } = view.goal;
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState<GoalPlanHistory | null>(null);
  const [shown, setShown] = useState<GoalPlanRecord | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    let current = true;
    api.planHistory(id).then((value) => { if (current) { setHistory(value); setError(""); } }, (reason: unknown) => { if (current) setError(goalFailure(reason)); });
    return () => { current = false; };
  }, [api, id, revision, open]);
  async function show(version: number) {
    if (shown?.plan.version === version) { setShown(null); return; }
    try { setShown(await api.planVersion(id, version)); setError(""); }
    catch (reason) { setError(goalFailure(reason)); }
  }
  return <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}><summary>Versões e decisões</summary>
    {error && <p role="alert">{error}</p>}
    {!history ? !error && <p role="status">Consultando as versões…</p> : <ul className="orchestration-steps">{[...history.versions].reverse().map((item) => <li key={item.version}>
      <div className="orchestration-heading"><strong>Versão {item.version}</strong><span className="chat-tag">{item.origin === "planner" ? "IA" : "Manual"}</span>
        <button type="button" className="secondary" aria-expanded={shown?.plan.version === item.version} aria-label={`Ver a versão ${item.version}`} onClick={() => void show(item.version)}>{shown?.plan.version === item.version ? "Ocultar" : "Ver"}</button></div>
      <p className="orchestration-meta">{dateTime(item.createdAt)} · {item.stepCount} etapa(s){item.reason && ` · ${item.reason}`}</p>
      {history.decisions.filter(({ planVersion }) => planVersion === item.version).map((decision) => <p key={decision.goalRevision}>{decision.decision === "approved" ? "Aprovada" : "Rejeitada"} em {dateTime(decision.at)}{decision.reason && `: ${decision.reason}`}</p>)}
      {shown?.plan.version === item.version && <><p className="goal-text">{shown.plan.summary}</p>
        <GoalSteps record={shown} criteria={shown.plan.goalDefinitionVersion === view.goal.definitionVersion ? definition.criteria : []} areas={areas} project={project} /></>}
    </li>)}</ul>}
  </details>;
}
