import { useId } from "react";
import type { EditPolicy } from "../services/contracts.js";

export function EditPolicyFields({ value, onChange, busy, supportsScope = "auto", roots = [], worktree = false }: {
  value: EditPolicy; onChange(value: EditPolicy): void; busy: boolean; supportsScope?: boolean | "auto";
  roots?: Array<{ name: string; path: string }>; worktree?: boolean;
}) {
  const id = useId();
  return <fieldset className="edit-policy-fields" disabled={busy}>
    <legend>Permissões deste turno</legend>
    <label>Política de edição<select value={value} aria-describedby={id} onChange={(event) => onChange(event.target.value as EditPolicy)}>
      <option value="scope">Editar no escopo (padrão)</option>
      <option value="review">Revisar edições</option>
    </select></label>
    <p id={id}>{value === "review" ? supportsScope === true ? "Cada edição válida do Claude aguarda sua decisão individual, como no fluxo atual." : supportsScope === "auto" ? "Se o Automático escolher Claude, cada edição válida aguarda sua decisão individual. Os demais provedores mantêm seu fluxo atual." : "Este provedor mantém seu fluxo atual; Revisar edições altera somente o comportamento do Claude." : supportsScope === true ? "O Eleazar aprova automaticamente edições verificadas do Claude (Edit/Write), uma vez e nas raízes autorizadas. As decisões ficam agrupadas por arquivo no histórico." : supportsScope === "auto" ? "Editar no escopo é aplicado pelo Eleazar se o Automático escolher Claude. Os demais provedores mantêm seu fluxo de permissões atual." : "Este provedor mantém seu fluxo atual de permissões; aprovação automática no escopo está disponível no Claude."} A escolha vale somente para este turno (até concluir, falhar ou cancelar); o próximo começa no padrão. Terminal, rede, MCP e permissões persistentes não recebem aprovação automática por esta política.</p>
    {roots.length > 0 && <details><summary>Diretórios já aprovados ({roots.length})</summary><ul>{roots.map((root) => <li key={root.path}><strong>{root.name}</strong> <code>{root.path}</code></li>)}</ul>{worktree && <p>Na execução, essas pastas são substituídas pelas worktrees isoladas da tarefa. As raízes efetivas aparecem na sessão.</p>}</details>}
    <p>Ampliação por caminho externo pendente e indisponível: a proteção contra execuções simultâneas e o histórico de arquivos só cobrem as pastas já aprovadas na tarefa. Para outro escopo, crie uma tarefa com as pastas desejadas; tarefas com múltiplas pastas continuam disponíveis.</p>
  </fieldset>;
}
