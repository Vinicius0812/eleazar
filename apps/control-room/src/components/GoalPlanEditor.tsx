import { useEffect, useRef, useState, type FormEvent } from "react";
import { Plus } from "lucide-react";

import type { GoalPlanProposal, GoalPlanRecord, GoalStepDefinition, GoalStepStatus, GoalWriteTarget } from "../../../../src/core/goal-plan-types.js";
import type { Goal } from "../../../../src/core/goal-types.js";
import type { ProjectAreaStatus } from "../../../../src/core/project-area.js";
import type { Priority, Project, ProviderStatus } from "../services/contracts.js";
import { cleanCriteria, freeId, GoalCriteriaFields } from "./GoalCriteriaFields.js";
import { goalFailure, priorityLabel } from "./goal-labels.js";
import { Select } from "./Select.js";

const maxSteps = 30;
interface Draft { step: GoalStepDefinition; /** Completed under this definition: it must go back exactly as it came. */ locked: boolean }

function newStep(goal: Goal, used: readonly string[]): GoalStepDefinition {
  const { definition } = goal;
  return {
    id: freeId("etapa", used), title: "", description: "", instructions: "", projectId: definition.projectId, areaIds: definition.areaIds.slice(0, 1), dependsOn: [],
    // The first step answers for everything, so a simple goal needs no extra work.
    goalCriterionIds: used.length ? [] : definition.criteria.map(({ id }) => id), criteria: [], suggested: null, estimates: { tokens: null, durationMinutes: null },
    limits: { maxTokens: Math.min(50_000, definition.limits.maxTokens), maxDurationMinutes: 15, maxAttempts: Math.min(2, definition.limits.maxAttempts) },
    permissions: { create: false, edit: false, targets: [] }, priority: definition.priority
  };
}
const withoutStatus = ({ status: _status, ...step }: GoalStepDefinition & { status: GoalStepStatus }): GoalStepDefinition => step;

/** A manual version. The host checks everything again and answers with each problem. */
export function GoalPlanEditor({ goal, record, project, areas, providers, onSave, onCancel }: {
  goal: Goal; record: GoalPlanRecord | null; project: Project | undefined; areas: ProjectAreaStatus[]; providers: ProviderStatus[];
  onSave(input: { expectedRevision: number; previousVersion: number | null; reason?: string; plan: GoalPlanProposal }): Promise<void>; onCancel(): void;
}) {
  // The versions of when it was opened: a change made meanwhile is refused by the host instead of being overwritten.
  const [base] = useState({ goal, record });
  const { definition } = base.goal;
  const [summary, setSummary] = useState(record?.plan.summary ?? "");
  const [reason, setReason] = useState("");
  const [drafts, setDrafts] = useState<Draft[]>(() => record
    ? record.plan.steps.map((stored) => {
      const step = withoutStatus(stored);
      if (stored.status === "completed" && record.plan.goalDefinitionVersion === goal.definitionVersion) return { step, locked: true };
      // A previous definition may have had criteria and Areas that this one does not.
      return { locked: false, step: { ...step, goalCriterionIds: step.goalCriterionIds.filter((id) => goal.definition.criteria.some((item) => item.id === id)),
        areaIds: step.areaIds.filter((id) => !goal.definition.areaIds.length || goal.definition.areaIds.includes(id)) } };
    })
    : [{ step: newStep(goal, []), locked: false }]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const summaryRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { summaryRef.current?.focus(); }, []);

  const change = (id: string, patch: Partial<GoalStepDefinition>) => setDrafts((items) => items.map((item) => item.step.id === id ? { ...item, step: { ...item.step, ...patch } } : item));
  const remove = (id: string) => setDrafts((items) => items.filter(({ step }) => step.id !== id)
    .map((item) => item.locked ? item : { ...item, step: { ...item.step, dependsOn: item.step.dependsOn.filter((other) => other !== id) } }));
  const toggle = (list: string[], id: string, on: boolean) => on ? [...list, id] : list.filter((item) => item !== id);
  const choices = areas.filter(({ id, state }) => definition.areaIds.length ? definition.areaIds.includes(id) : state === "active");
  const agents = definition.allowedProviders.map((id) => ({ value: id, label: providers.find(({ provider }) => provider === id)?.label ?? id }));

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const unverifiable = drafts.findIndex(({ step, locked }) => !locked && !step.goalCriterionIds.length && !step.criteria.length);
      if (unverifiable >= 0) throw new Error(`Etapa ${unverifiable + 1}: marque um critério da meta ou crie um critério próprio.`);
      const steps = drafts.map(({ step, locked }): GoalStepDefinition => locked ? step : {
        ...step, title: step.title.trim(), description: step.description.trim() || step.title.trim(), instructions: step.instructions.trim(), criteria: cleanCriteria(step.criteria),
        suggested: step.suggested && { ...step.suggested, model: step.suggested.model?.trim() || null },
        permissions: { ...step.permissions, targets: step.permissions.targets.map((target) => ({ ...target, path: target.path.trim().replaceAll("\\", "/") || "." })) }
      });
      await onSave({ expectedRevision: base.goal.revision, previousVersion: base.record?.plan.version ?? null, ...(reason.trim() ? { reason: reason.trim() } : {}), plan: { summary: summary.trim(), steps } });
    } catch (failure) {
      setError(goalFailure(failure));
      setSaving(false);
    }
  }

  return <form className="catalog-form automation-form" aria-label="Editar plano" onSubmit={(event) => void submit(event)}>
    <h3>{base.record ? `Nova versão a partir da ${base.record.plan.version}` : "Primeira versão do plano"}</h3>
    <p className="orchestration-meta">O plano manual não usa IA. Salvar cria uma versão para você revisar; nada é executado.</p>
    <label>Resumo do plano<textarea ref={summaryRef} required rows={2} maxLength={4_000} value={summary} onChange={(event) => setSummary(event.target.value)} /></label>
    {drafts.map(({ step, locked }, index) => {
      const { id, permissions, limits } = step;
      const name = `Etapa ${index + 1}`;
      const writes = permissions.create || permissions.edit;
      const others = drafts.filter((item) => item.step.id !== id);
      if (locked) return <div key={id} className="orchestration-item"><strong>{name}: {step.title}</strong><p className="orchestration-meta">Já concluída. Ela é mantida sem mudanças.</p></div>;
      const roots = [...choices.filter((area) => step.areaIds.includes(area.id)).map((area) => ({ value: `area:${area.id}`, label: `Área ${area.name}` })),
        ...(step.areaIds.length ? [] : (project?.directories ?? []).map((directory, position) => ({ value: position ? `directory:${directory.id}` : "", label: directory.name })))];
      const target = (root: string, path: string): GoalWriteTarget => ({ areaId: root.startsWith("area:") ? root.slice(5) : null, directoryId: root.startsWith("directory:") ? root.slice(10) : null, path });
      const rootOf = ({ areaId, directoryId }: GoalWriteTarget) => areaId ? `area:${areaId}` : directoryId && directoryId !== project?.directories[0]?.id ? `directory:${directoryId}` : "";
      const permit = (patch: Partial<typeof permissions>) => {
        const next = { ...permissions, ...patch };
        const on = next.create || next.edit;
        change(id, { permissions: { ...next, targets: !on ? [] : next.targets.length ? next.targets : [target(roots[0]?.value ?? "", "")] } });
      };
      const scope = (areaIds: string[]) => change(id, { areaIds, permissions: { create: false, edit: false, targets: [] } });
      return <fieldset key={id}>
        <legend>{name}</legend>
        <label>Título<input required maxLength={160} aria-label={`${name}: título`} value={step.title} onChange={(event) => change(id, { title: event.target.value })} /></label>
        <label>Descrição (opcional)<input maxLength={2_000} aria-label={`${name}: descrição`} value={step.description} onChange={(event) => change(id, { description: event.target.value })} /></label>
        <label>Instruções para o agente<textarea required rows={4} maxLength={8_000} aria-label={`${name}: instruções`} value={step.instructions} onChange={(event) => change(id, { instructions: event.target.value })} /></label>
        <div role="group" aria-label={`${name}: critérios da meta`} className="automation-days"><span>Atende aos critérios:</span>{definition.criteria.map((criterion) =>
          <label key={criterion.id} className="automation-check"><input type="checkbox" checked={step.goalCriterionIds.includes(criterion.id)} onChange={(event) => change(id, { goalCriterionIds: toggle(step.goalCriterionIds, criterion.id, event.target.checked) })} /> {criterion.description}</label>)}</div>
        {others.length > 0 && <div role="group" aria-label={`${name}: depende de`} className="automation-days"><span>Depende de:</span>{others.map((other) =>
          <label key={other.step.id} className="automation-check"><input type="checkbox" checked={step.dependsOn.includes(other.step.id)} onChange={(event) => change(id, { dependsOn: toggle(step.dependsOn, other.step.id, event.target.checked) })} /> {other.step.title || other.step.id}</label>)}</div>}
        {choices.length > 0 && <div role="group" aria-label={`${name}: Áreas`} className="automation-days"><span>Áreas:</span>{choices.map((area) =>
          <label key={area.id} className="automation-check"><input type="checkbox" checked={step.areaIds.includes(area.id)} onChange={(event) => scope(toggle(step.areaIds, area.id, event.target.checked))} /> {area.name}</label>)}</div>}
        <p className="orchestration-meta">Cada etapa roda em uma única pasta. Divida o trabalho se ele usa mais de uma Área.</p>
        <div className="automation-grid">
          <label>Tokens<input type="number" required min={1} max={1_000_000_000} aria-label={`${name}: tokens`} value={limits.maxTokens} onChange={(event) => change(id, { limits: { ...limits, maxTokens: Number(event.target.value) } })} /></label>
          <label>Minutos<input type="number" required min={1} max={43_200} aria-label={`${name}: minutos`} value={limits.maxDurationMinutes} onChange={(event) => change(id, { limits: { ...limits, maxDurationMinutes: Number(event.target.value) } })} /></label>
          <label>Tentativas<input type="number" required min={1} max={1_000} aria-label={`${name}: tentativas`} value={limits.maxAttempts} onChange={(event) => change(id, { limits: { ...limits, maxAttempts: Number(event.target.value) } })} /></label>
          <label>Prioridade<Select<Priority> aria-label={`${name}: prioridade`} value={step.priority} options={(["low", "normal", "high", "critical"] as const).map((value) => ({ value, label: priorityLabel[value] }))} onChange={(priority) => change(id, { priority })} /></label>
          <label>Agente<Select aria-label={`${name}: agente`} value={step.suggested?.provider ?? ""} options={[{ value: "", label: "Automático" }, ...agents]} onChange={(provider) => change(id, { suggested: provider ? { provider, model: null } : null })} /></label>
          {step.suggested && <label>Modelo (opcional)<input maxLength={200} aria-label={`${name}: modelo`} value={step.suggested.model ?? ""} onChange={(event) => change(id, { suggested: { ...step.suggested!, model: event.target.value || null } })} /></label>}
        </div>
        <div role="group" aria-label={`${name}: escrita`} className="automation-days">
          <label className="automation-check"><input type="checkbox" checked={permissions.create} onChange={(event) => permit({ create: event.target.checked })} /> Criar arquivos</label>
          <label className="automation-check"><input type="checkbox" checked={permissions.edit} onChange={(event) => permit({ edit: event.target.checked })} /> Editar arquivos</label>
        </div>
        {writes && <>
          <p className="orchestration-meta">A escrita acontece só na worktree da meta e nos destinos abaixo. Use "." para a pasta inteira.</p>
          {permissions.targets.map((item, position) => <div key={position} className="automation-grid">
            <label>Local<Select aria-label={`${name}: local ${position + 1}`} value={rootOf(item)} options={roots}
              onChange={(root) => change(id, { permissions: { ...permissions, targets: permissions.targets.map((current, at) => at === position ? target(root, current.path) : current) } })} /></label>
            <label>Arquivo ou pasta<input required aria-label={`${name}: destino ${position + 1}`} placeholder="docs/guia.md" value={item.path}
              onChange={(event) => change(id, { permissions: { ...permissions, targets: permissions.targets.map((current, at) => at === position ? { ...current, path: event.target.value } : current) } })} /></label>
            {permissions.targets.length > 1 && <button type="button" className="secondary danger" aria-label={`${name}: remover destino ${position + 1}`} onClick={() => change(id, { permissions: { ...permissions, targets: permissions.targets.filter((_, at) => at !== position) } })}>Remover destino</button>}
          </div>)}
          {permissions.targets.length < 20 && <div className="orchestration-actions"><button type="button" className="secondary" aria-label={`${name}: adicionar destino`} onClick={() => change(id, { permissions: { ...permissions, targets: [...permissions.targets, target(roots[0]?.value ?? "", "")] } })}>Adicionar destino</button></div>}
        </>}
        <details><summary>Critérios próprios da etapa ({step.criteria.length})</summary>
          <GoalCriteriaFields legend={`Critérios da etapa ${index + 1}`} criteria={step.criteria} onChange={(criteria) => change(id, { criteria })} project={project} minimum={0} maximum={10} /></details>
        {drafts.length > 1 && <div className="orchestration-actions"><button type="button" className="secondary danger" aria-label={`Remover ${name.toLowerCase()}`} onClick={() => remove(id)}>Remover etapa</button></div>}
      </fieldset>;
    })}
    {drafts.length < maxSteps && <div className="orchestration-actions"><button type="button" className="secondary" onClick={() => setDrafts((items) => [...items, { step: newStep(base.goal, items.map(({ step }) => step.id)), locked: false }])}><Plus size={15} aria-hidden="true" /> Adicionar etapa</button></div>}
    {base.record && <label>O que mudou (opcional)<input maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} /></label>}
    {error && <p role="alert">{error}</p>}
    <div className="form-actions">
      <button type="button" className="secondary" disabled={saving} onClick={onCancel}>Descartar edição</button>
      <button className="primary" disabled={saving}>{saving ? "Salvando…" : "Salvar versão"}</button>
    </div>
  </form>;
}
