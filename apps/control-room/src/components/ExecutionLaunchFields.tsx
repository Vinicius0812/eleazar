import type { ProviderStatus } from "../services/contracts.js";
import type { ExecutionLaunch } from "./useExecutionLaunch.js";
import { AutonomySummary } from "./AutonomySummary.js";
import { EditPolicyFields } from "./EditPolicyFields.js";
import { ExecutionSettingsNotice } from "./ExecutionSettingsNotice.js";
import { Select } from "./Select.js";

function choiceLabel({ label, available, authenticated }: ProviderStatus): string {
  if (!available) return `${label} (não encontrado)`;
  return authenticated === false ? `${label} (falta entrar na conta)` : label;
}

/** Provider, model and resume fields of the execution dialog; identical for every ACP provider. */
export function ExecutionLaunchFields({ launch, busy, roots = [], worktree = false }: { launch: ExecutionLaunch; busy: boolean; roots?: Array<{ name: string; path: string }>; worktree?: boolean }) {
  const { acp, config, choices, chosen } = launch;
  const name = chosen?.label ?? "";
  const automatic = choices.filter((item) => item.preferences.automatic && (!launch.area || item.areaExecution) && (!launch.policy || item.supportsAutonomy) && item.usage.quota?.state !== "exhausted");
  const exhausted = choices.filter((item) => item.preferences.automatic && (!launch.area || item.areaExecution) && (!launch.policy || item.supportsAutonomy) && item.usage.quota?.state === "exhausted");
  const modelName = (id: string | null | undefined) => config?.models.find((item) => item.id === id)?.name;
  const saved = modelName(chosen?.preferences.defaultModel);
  const announced = modelName(config?.defaultModel) ?? config?.defaultModel;
  const defaultText = saved ? `Seu padrão (${saved})` : announced ? `Padrão anunciado (${announced})` : `Padrão do ${name}`;
  return (
    <>
      <label>
        Provedor
        <Select value={launch.provider} onChange={launch.setProvider} disabled={busy}
          options={[{ value: "", label: "Usar padrão" }, { value: "auto", label: "Automático" }, ...choices.map((item) => ({ value: item.provider, label: (launch.area && !item.areaExecution) || (launch.policy && !item.supportsAutonomy) ? item.label + " (incompatível)" : choiceLabel(item), disabled: (launch.area && !item.areaExecution) || (!!launch.policy && !item.supportsAutonomy) || !item.available || item.authenticated === false }))]} />
      </label>
      {!launch.provider && <small>{launch.inherited}</small>}
      {(launch.provider === "auto" || (!launch.provider && launch.inherited.endsWith("Automático"))) && choices.length > 0 && (
        <small>{automatic.length
          ? `Escolhe entre ${automatic.map((item) => item.label).join(", ")} conforme o tipo da tarefa e a cota disponível, e só usa quem já entrou na conta.`
          : exhausted.length ? "Todos os provedores do Automático estão com a cota esgotada hoje. Escolha um acima ou ajuste o orçamento em Provedores."
          : "Nenhum provedor participa do Automático. Ajuste em Provedores ou escolha um acima."}
          {automatic.length > 0 && exhausted.length > 0 && ` ${exhausted.map((item) => item.label).join(", ")} ${exhausted.length === 1 ? "está" : "estão"} fora por cota esgotada.`}</small>
      )}
      {acp && (
        <div className="model-picker">
          {launch.status === "loading" && <small role="status">Carregando modelos do {name}…</small>}
          {launch.status === "error" && <div className="error" role="alert">Não foi possível carregar a lista de modelos: {launch.error} A rodada usará o modelo padrão do {name}.</div>}
          {config && (
            <>
              <label>
                Modelo
                <Select value={launch.model} onChange={launch.setModel} disabled={busy} searchable={config.models.length > 8}
                  options={[{ value: "", label: defaultText }, ...config.models.map((model) => ({ value: model.id, label: model.name }))]} />
              </label>
            </>
          )}
        </div>
      )}
      <AutonomySummary policy={launch.policy} providers={choices} review={launch.editPolicy === "review"} error={launch.policyError} conflict={launch.policyConflict} />
      <ExecutionSettingsNotice summary={launch.executionSummary} conflict={launch.executionIssue} error={launch.executionError} />
      <details className="advanced-options">
        <summary>Opções avançadas</summary>
        <EditPolicyFields profile={!!launch.policy} value={launch.editPolicy} onChange={launch.setEditPolicy} busy={busy} supportsScope={!launch.provider || launch.provider === "auto" ? "auto" : Boolean(chosen?.editPolicies?.includes("scope"))} roots={roots} worktree={worktree} />
        {launch.resumableRun && (
          <div className="advanced-resume">
            <label className="scope-option">
              <input type="checkbox" checked={launch.resume} disabled={busy} onChange={(event) => launch.setResume(event.target.checked)} />
              Continuar a conversa anterior com o {name}
            </label>
            <small>Por padrão, o agente começa uma conversa nova. Se a anterior não puder ser retomada, o motivo aparece aqui.</small>
          </div>
        )}
        {config && (
          <dl className="model-runtime">
            <div><dt>Versão do {name}</dt><dd>{config.runtime.version}</dd></div>
            <div><dt>Origem</dt><dd>{config.runtime.source}</dd></div>
          </dl>
        )}
      </details>
      <small>{chosen ? `O ${name} usa a conta em que você já entrou` : "O provedor usa a conta em que você já entrou"} e trabalha só nas pastas desta tarefa. O título e o pedido vão para o agente: inclua apenas o que pode compartilhar. Enviar para o GitHub, fazer merge ou deploy continua bloqueado.</small>
    </>
  );
}
