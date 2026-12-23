import { useId } from "react";
import type { EditPolicy } from "../services/contracts.js";
import { Select } from "./Select.js";

/** Plain-language names of the two edit approval modes; the API keeps `scope` and `review`. */
export const editPolicyLabel: Record<EditPolicy, string> = { scope: "Automático", review: "Uma a uma" };

/**
 * How the agent's file edits are approved during one round. Meant to live inside "Opções avançadas":
 * the default (Automático) is what most rounds need.
 */
export function EditPolicyFields({ value, onChange, busy, profile = false, supportsScope = "auto", roots = [], worktree = false }: {
  profile?: boolean;
  value: EditPolicy; onChange(value: EditPolicy): void; busy: boolean; supportsScope?: boolean | "auto";
  roots?: Array<{ name: string; path: string }>; worktree?: boolean;
}) {
  const id = useId();
  const explanation = profile
    ? value === "review" ? "Criações e edições permitidas também exigem aprovação. Os bloqueios do perfil continuam valendo." : "As regras do perfil definem quando pedir aprovação."
    : value === "review"
    ? supportsScope === false ? "Este provedor segue o próprio jeito de pedir permissão; a escolha vale para o Claude." : "Cada edição de arquivo espera a sua decisão."
    : supportsScope === true ? "O Eleazar aprova sozinho as edições de arquivos dentro das pastas da tarefa."
    : supportsScope === "auto" ? "Se o Automático escolher o Claude, o Eleazar aprova sozinho as edições dentro das pastas da tarefa; os outros provedores seguem o próprio jeito de pedir permissão."
    : "Este provedor segue o próprio jeito de pedir permissão; a aprovação automática vale para o Claude.";
  return <fieldset className="edit-policy-fields" disabled={busy}>
    <legend>Edições de arquivos</legend>
    <label>Aprovar edições<Select<EditPolicy> value={value} aria-describedby={id} disabled={busy} onChange={onChange}
      options={[{ value: "scope", label: profile ? "Seguir perfil" : `${editPolicyLabel.scope} (padrão)` }, { value: "review", label: editPolicyLabel.review }]} /></label>
    <p id={id}>{explanation} Vale só para esta rodada.{!profile && " Comandos, internet e outras ferramentas continuam pedindo a sua permissão."}</p>
    {roots.length > 0 && <details><summary>Pastas desta tarefa ({roots.length})</summary><ul>{roots.map((root) => <li key={root.path}><strong>{root.name}</strong> <code>{root.path}</code></li>)}</ul>{worktree && <p>Na cópia separada, o agente trabalha numa cópia dessas pastas, não nos seus arquivos.</p>}</details>}
  </fieldset>;
}
