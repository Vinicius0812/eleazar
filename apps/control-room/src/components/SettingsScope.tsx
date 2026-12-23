import type { Project } from "../services/contracts.js";
import { Select } from "./Select.js";

export function SettingsScope({ projects, value, disabled, dirty, label, onChange }: {
  projects: Project[]; value: string; disabled: boolean; dirty: boolean; label: string; onChange(next: string): void;
}) {
  return <label>Escopo<Select aria-label={label} value={value} disabled={disabled} searchable={projects.length > 8}
    options={[{ value: "", label: "Global" }, ...projects.map((item) => ({ value: item.id, label: item.name, description: item.path }))]}
    onChange={(next) => {
      if (next === value || (dirty && !window.confirm("Descartar as mudanças não salvas deste escopo?"))) return;
      onChange(next);
    }} /></label>;
}
