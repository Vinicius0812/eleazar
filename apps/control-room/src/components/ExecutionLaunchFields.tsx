import type { ProviderStatus } from "../services/contracts.js";
import type { ExecutionLaunch } from "./useExecutionLaunch.js";
import { EditPolicyFields } from "./EditPolicyFields.js";

function choiceLabel({ label, available, authenticated }: ProviderStatus): string {
  if (!available) return `${label} (não encontrado)`;
  return authenticated === false ? `${label} (falta entrar na conta)` : label;
}

/** Provider, model and resume fields of the execution dialog; identical for every ACP provider. */
export function ExecutionLaunchFields({ launch, busy, roots = [], worktree = false }: { launch: ExecutionLaunch; busy: boolean; roots?: Array<{ name: string; path: string }>; worktree?: boolean }) {
  const { acp, config, choices, chosen } = launch;
  const name = chosen?.label ?? "";
  const automatic = choices.filter((item) => item.preferences.automatic && item.usage.quota?.state !== "exhausted");
  const exhausted = choices.filter((item) => item.preferences.automatic && item.usage.quota?.state === "exhausted");
  const modelName = (id: string | null | undefined) => config?.models.find((item) => item.id === id)?.name;
  const saved = modelName(chosen?.preferences.defaultModel);
  const announced = modelName(config?.defaultModel) ?? config?.defaultModel;
  const defaultText = saved ? `Seu padrão (${saved})` : announced ? `Padrão anunciado (${announced})` : `Padrão do ${name}`;
  return (
    <>
      <label>
        Agente
        <select value={launch.provider} onChange={(event) => launch.setProvider(event.target.value)} disabled={busy}>
          <option value="auto">Automático (recomendado)</option>
          {choices.map((item) => <option key={item.provider} value={item.provider} disabled={!item.available || item.authenticated === false}>{choiceLabel(item)}</option>)}
        </select>
      </label>
      {launch.provider === "auto" && choices.length > 0 && (
        <small>{automatic.length
          ? `Escolhe entre ${automatic.map((item) => item.label).join(", ")} conforme o tipo da tarefa e a cota disponível, e só usa quem já entrou na conta.`
          : exhausted.length ? "Todos os agentes do Automático estão com a cota esgotada hoje. Escolha um acima ou ajuste o orçamento em Agentes."
          : "Nenhum agente participa do Automático. Ajuste em Agentes ou escolha um acima."}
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
                <select value={launch.model} onChange={(event) => launch.setModel(event.target.value)} disabled={busy}>
                  <option value="">{defaultText}</option>
                  {config.models.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
                </select>
              </label>
            </>
          )}
        </div>
      )}
      <details className="advanced-options">
        <summary>Opções avançadas</summary>
        <EditPolicyFields value={launch.editPolicy} onChange={launch.setEditPolicy} busy={busy} supportsScope={launch.provider === "auto" ? "auto" : Boolean(chosen?.editPolicies?.includes("scope"))} roots={roots} worktree={worktree} />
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
      <small>{chosen ? `O ${name} usa a conta em que você já entrou` : "O agente usa a conta em que você já entrou"} e trabalha só nas pastas desta tarefa. O título e o pedido vão para o agente: inclua apenas o que pode compartilhar. Enviar para o GitHub, fazer merge ou deploy continua bloqueado.</small>
    </>
  );
}
