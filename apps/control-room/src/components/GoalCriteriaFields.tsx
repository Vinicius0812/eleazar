import { Plus } from "lucide-react";

import type { GoalCriterion } from "../../../../src/core/goal-types.js";
import type { Project } from "../services/contracts.js";
import { criterionKindLabel } from "./goal-labels.js";
import { Select } from "./Select.js";

const kinds = (["file", "operator_review", "command"] as const).map((value) => ({ value, label: criterionKindLabel[value] }));

/** First free `<prefix>-n`. Ids already in use never change, because decisions and plans point at them. */
export function freeId(prefix: string, used: readonly string[]): string {
  let index = used.length + 1;
  while (used.includes(`${prefix}-${index}`)) index += 1;
  return `${prefix}-${index}`;
}

/** Arguments are typed one by line, so blank lines are only typing. */
export const cleanCriteria = (criteria: readonly GoalCriterion[]): GoalCriterion[] => criteria.map((item) => {
  const description = item.description.trim();
  return item.kind === "command" ? { ...item, description, executable: item.executable.trim(), args: item.args.filter((arg) => arg.trim()) }
    : item.kind === "file" ? { ...item, description, path: item.path.trim().replaceAll("\\", "/") } : { ...item, description };
});

export function GoalCriteriaFields({ criteria, onChange, project, legend, minimum, maximum, disabled = false }: {
  criteria: GoalCriterion[]; onChange(criteria: GoalCriterion[]): void; project: Project | undefined; legend: string; minimum: number; maximum: number; disabled?: boolean;
}) {
  const directories = [{ value: "", label: "Pasta principal" }, ...(project?.directories ?? []).map(({ id, name, path }) => ({ value: id, label: name, description: path }))];
  const replace = (index: number, next: GoalCriterion) => onChange(criteria.map((item, position) => position === index ? next : item));
  const blank = (id: string, description: string, kind: GoalCriterion["kind"]): GoalCriterion => kind === "file" ? { id, description, kind, directoryId: null, path: "", expectation: "exists" }
    : kind === "command" ? { id, description, kind, directoryId: null, executable: "", args: [], expectedExitCode: 0 } : { id, description, kind };

  return <fieldset disabled={disabled}>
    <legend>{legend}</legend>
    {criteria.map((item, index) => {
      const name = `Critério ${index + 1}`;
      return <div key={item.id} className="orchestration-item" role="group" aria-label={`${legend}: ${name}`}>
        <div className="automation-grid">
          <label>{name}: o que precisa ser verdade<input required maxLength={300} value={item.description} onChange={(event) => replace(index, { ...item, description: event.target.value })} /></label>
          <label>Como conferir<Select aria-label={`${name}: como conferir`} value={item.kind} disabled={disabled} options={kinds} onChange={(kind) => replace(index, blank(item.id, item.description, kind))} /></label>
        </div>
        {item.kind !== "operator_review" && <div className="automation-grid">
          <label>Pasta<Select aria-label={`${name}: pasta`} value={item.directoryId ?? ""} disabled={disabled} options={directories} onChange={(id) => replace(index, { ...item, directoryId: id || null })} /></label>
          {item.kind === "file" ? <>
            <label>Caminho relativo<input required value={item.path} placeholder="docs/guia.md" onChange={(event) => replace(index, { ...item, path: event.target.value })} /></label>
            <label>Resultado esperado<Select aria-label={`${name}: resultado esperado`} value={item.expectation} disabled={disabled}
              options={[{ value: "exists", label: "O arquivo existe" }, { value: "absent", label: "O arquivo não existe" }] as const} onChange={(expectation) => replace(index, { ...item, expectation })} /></label>
          </> : <>
            <label>Programa<input required value={item.executable} placeholder="npm" onChange={(event) => replace(index, { ...item, executable: event.target.value })} /></label>
            <label>Código de saída esperado<input type="number" required min={0} max={255} value={item.expectedExitCode} onChange={(event) => replace(index, { ...item, expectedExitCode: Number(event.target.value) })} /></label>
          </>}
        </div>}
        {item.kind === "command" && <>
          <label>Argumentos, um por linha<textarea rows={2} value={item.args.join("\n")} onChange={(event) => replace(index, { ...item, args: event.target.value.split("\n") })} /></label>
          <p className="orchestration-meta">O Eleazar nunca roda este comando. Você roda e confirma o resultado.</p>
        </>}
        {criteria.length > minimum && <div className="orchestration-actions"><button type="button" className="secondary danger" aria-label={`Remover ${name.toLowerCase()} de ${legend}`} onClick={() => onChange(criteria.filter((_, position) => position !== index))}>Remover critério</button></div>}
      </div>;
    })}
    {criteria.length < maximum && <div className="orchestration-actions"><button type="button" className="secondary" aria-label={`Adicionar critério em ${legend}`}
      onClick={() => onChange([...criteria, blank(freeId("criterio", criteria.map(({ id }) => id)), "", "operator_review")])}><Plus size={15} aria-hidden="true" /> Adicionar critério</button></div>}
  </fieldset>;
}
