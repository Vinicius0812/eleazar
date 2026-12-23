import { useEffect, useState } from "react";
import type { ControlRoomClient, OperationChoice, ProviderStatus, Purpose, PurposeChoice } from "../services/contracts.js";
import { effectiveLabel, supportsPurpose, usePurposeDefaults } from "../services/purpose-defaults.js";
import { Select } from "./Select.js";
import "./purpose-defaults.css";

type Model = { id: string; name: string };
const pending = new WeakMap<ControlRoomClient, Map<string, Promise<Model[]>>>();
function discover(client: ControlRoomClient, provider: string, directoryId: string) {
  const requests = pending.get(client) ?? new Map<string, Promise<Model[]>>();
  pending.set(client, requests);
  const key = JSON.stringify([provider, directoryId]);
  const request = requests.get(key) ?? client.getProviderConfig(provider, directoryId)
    .then(({ models }) => models).finally(() => requests.delete(key));
  requests.set(key, request);
  return request;
}

export function PurposeFields({ client, directoryId, providers, purpose, value, onChange, disabled, label, placeholder }: {
  client: ControlRoomClient; directoryId: string | undefined; providers: ProviderStatus[]; purpose: Purpose;
  value: PurposeChoice | undefined; onChange(next: PurposeChoice | undefined): void;
  disabled: boolean; label: string; placeholder: string;
}) {
  const id = value?.provider ?? "";
  const eligible = providers.filter((item) => supportsPurpose(item, purpose));
  const selected = eligible.find((item) => item.provider === id);
  const [catalog, setCatalog] = useState<{ key: string; models: Model[]; failed: boolean }>();
  const key = directoryId && selected?.available && selected.authenticated !== false && selected.transport === "acp"
    ? JSON.stringify([id, directoryId]) : "";
  useEffect(() => {
    if (!key || !directoryId || !client.getProviderConfig) return;
    let alive = true;
    void discover(client, id, directoryId).then((models) => { if (alive) setCatalog({ key, models, failed: false }); },
      () => { if (alive) setCatalog({ key, models: [], failed: true }); });
    return () => { alive = false; };
  }, [client, key, id, directoryId]);
  const current = key && catalog?.key === key ? catalog : null;
  const model = value?.model ?? "";
  const manual = id && id !== "auto";
  const missing = manual && !selected;
  const auto = purpose === "conversation" ? "Automático · padrão do Code" : "Automático";
  return <div className="purpose-fields">
    <label>Provedor<Select aria-label={label ? "Provedor · " + label : "Provedor"} disabled={disabled} value={id}
      onChange={(provider) => onChange(provider ? { provider, model: null } : undefined)}
      options={[{ value: "", label: placeholder }, { value: "auto", label: auto },
        ...(missing ? [{ value: id, label: id + " (incompatível)", disabled: true }] : []),
        ...eligible.map((item) => ({ value: item.provider, label: item.label + (!item.available ? " (indisponível)" : item.authenticated === false ? " (sem login)" : ""),
          disabled: !item.available || item.authenticated === false }))]} /></label>
    {manual && selected?.transport !== "legacy" && <label>Modelo (opcional)
      {current?.models.length ? <Select aria-label={label ? "Modelo · " + label : "Modelo (opcional)"} value={model} disabled={disabled}
        searchable={current.models.length > 8} onChange={(next) => onChange({ provider: id, model: next || null })}
        options={[{ value: "", label: selected?.preferences.defaultModel ?? "Padrão do provedor" },
          ...(model && !current.models.some((item) => item.id === model) ? [{ value: model, label: model + " (fora do catálogo)" }] : []),
          ...current.models.map(({ id, name }) => ({ value: id, label: name }))]} />
        : <input aria-label={label ? "Modelo · " + label : "Modelo (opcional)"} maxLength={160} disabled={disabled || Boolean(key && !current)}
          value={model} placeholder={key && !current ? "Consultando modelos…" : "Padrão do provedor"}
          onChange={(event) => onChange({ provider: id, model: event.target.value || null })} />}
      {current?.failed && <small>Catálogo indisponível. Informe o identificador ou deixe vazio.</small>}
    </label>}
  </div>;
}

export interface SuggestionScope { client: ControlRoomClient; projectId: string | undefined; directoryId: string | undefined; }
export function SuggestionChoice({ scope, purpose, disabled, value, onChange }: {
  scope: SuggestionScope; purpose: "editor" | "commit"; disabled: boolean; value: OperationChoice; onChange(next: OperationChoice): void;
}) {
  const { client, projectId, directoryId } = scope;
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [failed, setFailed] = useState(false);
  const defaults = usePurposeDefaults(client, projectId);
  useEffect(() => {
    let current = true;
    void client.getProviderStatuses?.().then((items) => { if (current) setProviders(items); }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [client]);
  return <div className="suggestion-choice">
    <PurposeFields client={client} providers={providers} directoryId={directoryId} purpose={purpose}
      value={value.provider ? { provider: value.provider, model: value.model ?? null } : undefined}
      onChange={(choice) => onChange(choice ? { provider: choice.provider, ...(choice.model ? { model: choice.model } : {}) } : {})}
      disabled={disabled} label="" placeholder="Usar padrão" />
    {!value.provider && <small>{defaults?.error ?? effectiveLabel(defaults?.data, purpose, providers)}</small>}
    {failed && <small>Lista de provedores indisponível.</small>}
  </div>;
}
