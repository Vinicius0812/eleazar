import { PathPicker } from "./PathPicker.js";
import { useState, type FormEvent } from "react";
import { Copy, PlugZap, TriangleAlert } from "lucide-react";

import { budgetName } from "../../../../src/core/consumption-budget.js";
import type { ControlRoomClient, ProviderInstallation, ProviderPreferencesPatch, ProviderStatus } from "../services/contracts.js";
import { AntigravityLogin } from "./AntigravityLogin.js";
import { AgentGlyph } from "./AgentGlyph.js";
import { LoadingOverlay } from "./LoadingOverlay.js";
import { Select } from "./Select.js";

type Tone = "completed" | "failed" | "waiting_approval" | "queued";

/** One word of state for a provider, from the facts the host reported. */
export function providerState(status: ProviderStatus): { label: string; tone: Tone } {
  if (!status.preferences.enabled) return { label: "Desativado", tone: "queued" };
  if (!status.available) return { label: "Não encontrado", tone: "failed" };
  if (status.authenticated === false) return { label: "Falta entrar na conta", tone: "failed" };
  if (status.verification && !status.verification.connected) return { label: "Conexão falhou", tone: "failed" };
  if (status.authenticated === null) return { label: "Login não confirmado", tone: "waiting_approval" };
  return { label: "Pronto", tone: "completed" };
}

const loginText = (value: boolean | null) => value === true ? "Confirmado" : value === false ? "Sem login" : "Não confirmado";
const displayVersion = (version: string | null) => version?.replace(/^codex(?:-cli)? /, "") ?? "Não informada";
const sources: Record<string, string> = { override: "caminho configurado", user: "instalação do usuário", path: "PATH", desktop: "aplicativo desktop", bundled: "incluído no Eleazar", descriptor: "arquivo de provedores" };

interface Props {
  pickPath?: import("../services/contracts.js").ControlRoomClient["pickPath"];
  providers: ProviderStatus[];
  loading: boolean;
  error: string;
  /** Provider whose check or change is running; other cards stay usable only after it ends. */
  pending: string | null;
  onVerify(provider: string): void;
  loginRequest?: ControlRoomClient["antigravityLogin"];
  onLoginConfirmed?: (() => void) | undefined;
  onUpdate?: ((provider: string, version: string, release: string) => void) | undefined;
  onChange(provider: string, patch: ProviderPreferencesPatch): void;
}

/** Each person connects their own account here: the screen shows the official command and checks the result. */
export function ProvidersPage({ pickPath, providers, loading, error, pending, onVerify, onChange, onUpdate, loginRequest, onLoginConfirmed }: Props) {
  return (
    <section className="providers-page" aria-label="Provedores">
      {error && <div className="error" role="alert">{error}</div>}
      {!providers.length && !loading && <div className="empty" role="status">Nenhum provedor registrado.</div>}
      <div className={`provider-cards loading-host${loading && !providers.length ? " loading-area" : ""}`}>
        {loading && <LoadingOverlay label="Consultando os provedores…" />}
        {providers.map((status) => (
          <ProviderCard pickPath={pickPath} key={status.provider} status={status} busy={pending !== null || loading} checkingLogin={loading && status.provider === "antigravity" && status.authenticated === null && status.available && status.preferences.enabled} verifying={pending === status.provider} onVerify={onVerify} onChange={onChange} onUpdate={onUpdate} loginRequest={loginRequest} onLoginConfirmed={onLoginConfirmed} />
        ))}
      </div>
    </section>
  );
}

function ProviderCard({ pickPath, status, busy, checkingLogin, verifying, onVerify, onChange, onUpdate, loginRequest, onLoginConfirmed }: { status: ProviderStatus; busy: boolean; checkingLogin: boolean; verifying: boolean } & Pick<Props, "pickPath" | "onVerify" | "onChange" | "onUpdate" | "loginRequest" | "onLoginConfirmed">) {
  const { provider, label, preferences, verification } = status;
  const state = checkingLogin ? { label: "Verificando login…", tone: "queued" } : providerState(status);
  const needsLogin = !checkingLogin && preferences.enabled && status.available && status.authenticated !== true;
  const models = verification?.models ?? [];
  const savedModel = preferences.defaultModel;
  return (
    <article className="panel provider-card loading-host" aria-labelledby={`provider-${provider}`}>
      {verifying && <LoadingOverlay label={`Aguardando o ${label}…`} />}
      <header>
        <AgentGlyph provider={provider} size={22} />
        <h2 id={`provider-${provider}`}>{label}</h2>
        <span className={`status ${state.tone}`}>{state.label}</span>
      </header>
      <p className="provider-version">Versão em uso <strong>{displayVersion(status.version)}</strong></p>

      {(verification && !verification.connected || !status.available) && <p className="provider-problem">{verification && !verification.connected ? verification.detail : status.detail}</p>}

      {provider === "antigravity" && status.interactiveLogin && loginRequest && onLoginConfirmed && <AntigravityLogin
        request={loginRequest} onConfirmed={onLoginConfirmed} disabled={busy} needsLogin={needsLogin} />}
      <ProviderSetupActions status={status} needsLogin={needsLogin} busy={busy} onUpdate={onUpdate} />
      <DuplicateInstallations status={status} />

      <div className="provider-options">
        <label className="scope-option">
          <input type="checkbox" checked={preferences.enabled} disabled={busy} onChange={(event) => onChange(provider, { enabled: event.target.checked })} />
          Ativo
        </label>
        <button className="secondary" disabled={busy || !preferences.enabled} onClick={() => onVerify(provider)}><PlugZap size={16} aria-hidden="true" /> {verifying ? "Aguarde…" : "Verificar conexão"}</button>
      </div>

      {/* Second level: what most people never change. */}
      <details className="provider-settings">
        <summary>Ajustes{preferences.automatic && preferences.enabled ? " · no Automático" : ""}</summary>
        <label className="scope-option">
          <input type="checkbox" checked={preferences.automatic} disabled={busy || !preferences.enabled} onChange={(event) => onChange(provider, { automatic: event.target.checked })} />
          Participa do Automático
        </label>
        <QuotaPanel key={String(preferences.dailyTokenBudget ?? "")} status={status} busy={busy} onChange={onChange} />
        <dl className="provider-facts">
          <div><dt>Login</dt><dd>{loginText(status.authenticated)}</dd></div>
          <div><dt>Conexão</dt><dd>{!verification ? "Não verificada" : verification.connected ? `Responde · ${new Date(verification.checkedAt).toLocaleTimeString("pt-BR")}` : "Falhou"}</dd></div>
          <div><dt>Uso</dt><dd>{usageText(status)}</dd></div>
          <div className="wide"><dt>Executável</dt><dd>{status.executable ? <><code>{status.executable.path}</code> ({sources[status.executable.source] ?? status.executable.source})</> : "Não encontrado"}</dd></div>
        </dl>
        <label>
          Modelo padrão
          <Select value={savedModel ?? ""} disabled={busy || (!models.length && !savedModel)} onChange={(value) => onChange(provider, { defaultModel: value || null })}
            searchable={models.length > 8}
            options={[{ value: "", label: "Padrão do provedor" },
              ...(savedModel && !models.some((model) => model.id === savedModel) ? [{ value: savedModel, label: savedModel }] : []),
              ...models.map((model) => ({ value: model.id, label: model.name }))]} />
        </label>
        {!models.length && <small>Verifique a conexão para carregar os modelos desta conta.</small>}
        <ExecutableForm pickPath={pickPath} key={preferences.executablePath ?? ""} status={status} busy={busy} onChange={onChange} />
      </details>
    </article>
  );
}

const installationMethods: Record<ProviderInstallation["method"], string> = {
  npm: "npm", native: "Instalador nativo", winget: "WinGet", scoop: "Scoop", homebrew: "Homebrew", desktop: "Aplicativo desktop", bundled: "Incluída no Eleazar", other: "Outro método"
};

/** Copies of one CLI are updated separately, which is how the terminal and the Eleazar end up on different versions. */
function DuplicateInstallations({ status }: { status: ProviderStatus }) {
  const installations = status.installations ?? [];
  if (installations.length < 2) return null;
  const inUse = installations.some((item) => item.active);
  const removable = installations.filter((item) => !item.active && item.method !== "desktop" && item.method !== "bundled").length;
  return (
    <details className="provider-installations">
      <summary><TriangleAlert size={14} aria-hidden="true" /> {installations.length} instalações do {status.label}</summary>
      <p>Cada cópia tem a própria versão, e atualizar uma não atualiza as outras. Isso pode gerar conflito: o terminal e outros programas podem usar versões diferentes.</p>
      <ul>
        {installations.map((item) => (
          <li key={item.path}>
            <span className="provider-installation-facts">
              <b>{item.version ?? "Versão não informada"}</b>
              <span>{installationMethods[item.method] ?? item.method}</span>
              {item.active && <span className="status completed">Em uso pelo Eleazar</span>}
            </span>
            <code>{item.path}</code>
          </li>
        ))}
      </ul>
      {inUse && removable > 0 && <p>Sugestão: mantenha a que está em uso e remova {removable === 1 ? "a outra" : "as outras"}, se você não precisar {removable === 1 ? "dela" : "delas"}, pelo mesmo método da instalação. O Eleazar não remove nada por você.</p>}
      {!inUse && <p>O Eleazar não conseguiu usar nenhuma delas.</p>}
      {installations.some((item) => item.method === "desktop" && !item.active) && <p>A cópia do aplicativo desktop é mantida pelo próprio aplicativo e não precisa ser removida.</p>}
    </details>
  );
}

export const quotaStateLabel: Record<"ok" | "low" | "exhausted", string> = { ok: "Dentro da cota", low: "Cota quase no fim", exhausted: "Cota esgotada · fora do Automático" };

/** Account limit or daily budget, how much of it is spent, and the budget the operator gives the Automatico mode. */
function QuotaPanel({ status, busy, onChange }: { status: ProviderStatus; busy: boolean } & Pick<Props, "onChange">) {
  const { usage, preferences, provider, label } = status;
  const quota = usage.quota ?? null;
  const saved = preferences.dailyTokenBudget ?? null;
  const [budget, setBudget] = useState(saved ? String(saved) : "");
  const parsed = budget.trim() ? Number(budget.replace(/\D/g, "")) : null;
  function submit(event: FormEvent) {
    event.preventDefault();
    if (parsed !== null && (!Number.isSafeInteger(parsed) || parsed <= 0)) return;
    onChange(provider, { dailyTokenBudget: parsed });
  }
  return (
    <section className="provider-quota" aria-label={`Uso e cota do ${label}`}>
      <div className="provider-quota-heading">
        <strong>Uso e cota</strong>
        {quota && <span className={`quota-state ${quota.state}`}>{quotaStateLabel[quota.state]}</span>}
      </div>
      {quota ? <>
        <progress className={`provider-progress ${quota.state}`} max={100} value={Math.min(quota.usedPercent, 100)} aria-label={`Cota usada do ${label}`} />
        <small>{quota.usedPercent.toLocaleString("pt-BR")}% {quota.source === "account" ? "do limite informado pela conta" : quota.budget
          ? `do ${budgetName(quota.budget)} (${quota.budget.used.toLocaleString("pt-BR")} de ${quota.budget.limit.toLocaleString("pt-BR")} tokens)` : `do orçamento diário (${(quota.todayTokens ?? 0).toLocaleString("pt-BR")} de ${(quota.dailyTokenBudget ?? 0).toLocaleString("pt-BR")} tokens hoje)`}</small>
      </> : <small>{usage.todayTokens !== null ? `${usage.todayTokens.toLocaleString("pt-BR")} tokens hoje no Eleazar. ` : ""}Sem limite conhecido: defina um orçamento para o Automático considerar o consumo.</small>}
      {usage.local && <LocalConsumption usage={usage} local={usage.local} label={label} />}
      <form onSubmit={submit} className="provider-budget">
        <label>
          Orçamento diário do Automático (tokens)
          <input inputMode="numeric" value={budget} disabled={busy} placeholder="Sem limite" maxLength={12} onChange={(event) => setBudget(event.target.value)} />
        </label>
        <button className="secondary" disabled={busy || parsed === saved || (parsed !== null && parsed <= 0)}>Salvar orçamento</button>
      </form>
      {usage.budgets ? <small>Este orçamento inclui o chat e todos os usos do {label} no Eleazar. A partir de 80% o Automático prefere os outros provedores; no percentual de bloqueio, qualquer novo envio ao {label} é recusado, mesmo com escolha manual.{" "}
        <a href="#/orchestration?view=budgets">Ver todos os orçamentos</a></small>
        : <small>A partir de 80% o Automático prefere os outros provedores; com 100% ele deixa de escolher este até o dia seguinte. Escolher o {label} manualmente continua possível.</small>}
    </section>
  );
}

const localPeriods = [["daily", "Hoje"], ["weekly", "Nesta semana"], ["monthly", "Neste mês"], ["total", "Em todo o registro"]] as const;
/** Three different things, never added up: what Eleazar recorded, the quota of the account and its extra credits. */
function LocalConsumption({ usage, local, label }: { usage: ProviderStatus["usage"]; local: NonNullable<ProviderStatus["usage"]["local"]>; label: string }) {
  const { credits } = usage;
  const count = (value: number) => value.toLocaleString("pt-BR");
  return <dl className="provider-consumption" aria-label={`Consumo local, cota e créditos do ${label}`}>
    <div><dt>Consumo local no Eleazar, com chat</dt>{localPeriods.map(([period, name]) => {
      const { tokens, calls, withoutTotal, apiTokens } = local[period];
      return <dd key={period}>{name}: {tokens === null ? calls ? "tokens não informados" : "nenhuma chamada" : `${count(tokens)} tokens`}
        {withoutTotal > 0 && ` · mínimo, ${count(withoutTotal)} sem total`}{apiTokens !== null && ` · ${count(apiTokens)} por chave de API`}</dd>;
    })}</div>
    <div><dt>Cota da conta</dt><dd>{usage.source === "codex_account" && usage.usedPercent !== null
      ? `${usage.usedPercent.toLocaleString("pt-BR")}% usada${usage.resetAt ? `, renova em ${new Date(usage.resetAt).toLocaleString("pt-BR")}` : ""}. Inclui usos fora do Eleazar.` : "Não informada pelo provedor."}</dd></div>
    <div><dt>Créditos extras</dt><dd>{!credits ? "Não informados." : credits.unlimited ? "Ilimitados, segundo a conta." : !credits.hasCredits ? "Nenhum, segundo a conta."
      : credits.balance === null ? "Disponíveis; saldo não informado." : `Saldo informado pela conta: ${credits.balance}.`} O Eleazar não os usa como orçamento.</dd></div>
  </dl>;
}

type SetupStep = "install" | "update" | "login";
const officialGuides: Record<string, { install: string; update: string; auth: string; installCommand: string; loginCommand: string }> = {
  codex: { install: "https://learn.chatgpt.com/docs/codex/cli", update: "https://learn.chatgpt.com/docs/codex/cli", auth: "https://learn.chatgpt.com/docs/auth", installCommand: "npm install -g @openai/codex", loginCommand: "codex login" },
  claude: { install: "https://code.claude.com/docs/en/setup", update: "https://code.claude.com/docs/en/setup", auth: "https://code.claude.com/docs/en/cli-reference", installCommand: "winget install Anthropic.ClaudeCode", loginCommand: "claude auth login" },
  antigravity: { install: "https://antigravity.google/docs/cli/install/", update: "https://antigravity.google/docs/cli/reference?app=antigravity", auth: "https://antigravity.google/docs/getting-started", installCommand: "irm https://antigravity.google/cli/install.ps1 | iex", loginCommand: "agy acp --login" },
};

function ProviderSetupActions({ status, needsLogin, busy, onUpdate }: { status: ProviderStatus; needsLogin: boolean; busy: boolean; onUpdate?: Props["onUpdate"] }) {
  const [step, setStep] = useState<SetupStep | null>(null);
  const [copied, setCopied] = useState(false);
  const guide = officialGuides[status.provider];
  const update = status.updateAvailability;
  const release = update?.state === "available" && status.updateCommand && status.version && onUpdate ? update.version : null;
  const isCurrent = update?.state === "current";
  const action = !status.available ? "install" : step;
  const command = action === "install" ? guide?.installCommand : action === "login" ? guide?.loginCommand : null;
  const link = action === "install" ? guide?.install : action === "login" ? guide?.auth : action === "update" ? guide?.update : null;
  function choose(next: SetupStep) { setStep(step === next ? null : next); setCopied(false); }
  async function copy(value: string) {
    try { await navigator.clipboard.writeText(value); setCopied(true); } catch { setCopied(false); }
  }
  return (
    <div className="provider-setup">
      {status.available && update && <p className="provider-release">{update.state === "available" ? `Versão ${update.version} disponível` : isCurrent ? "Versão atualizada" : "Consulta de versões indisponível"}</p>}
      <div className="provider-setup-actions">
        {!status.available && <button className="secondary" type="button" aria-expanded={action === "install"} onClick={() => choose("install")}>Instalar / Baixar</button>}
        {status.available && !isCurrent && <button className={release ? "secondary" : "text-button"} type="button" disabled={busy} aria-expanded={step === "update"} onClick={() => choose("update")}>{release ? "Atualizar CLI" : "Como atualizar"}</button>}
        {needsLogin && <button className="secondary" type="button" aria-expanded={step === "login"} onClick={() => choose("login")}>{status.interactiveLogin ? "Como entrar manualmente" : "Entrar na conta"}</button>}
      </div>
      {action && !(action === "update" && isCurrent) && <div className="provider-login" role="region" aria-label={`${action === "install" ? "Instalação" : action === "update" ? "Atualização" : "Login"} do ${status.label}`}>
        <strong>{action === "install" ? "Instale o CLI no seu computador" : action === "update" ? (release ? "Confirme a atualização" : "Atualize pelo método de instalação") : "Entre pelo próprio CLI"}</strong>
        {!guide ? <p>Este provedor é personalizado. Consulte a documentação de quem forneceu o executável; o Eleazar não conhece um comando oficial para instalá-lo, atualizá-lo ou entrar na conta.</p>
          : <>
            {action === "install" && <p>{status.provider === "codex" ? "No terminal com Node.js e npm instalados:" : status.provider === "claude" ? "No Windows, com WinGet instalado:" : "No PowerShell do Windows:"} Para outros métodos ou sistemas, consulte a documentação oficial.</p>}
            {action === "update" && (release
              ? <><p>Atualização de <strong>{displayVersion(status.version)}</strong> para <strong>{release}</strong>. Destino <code>{status.executable?.path}</code>. Feche outras sessões deste provedor antes de continuar.</p>
                <p><code>{status.updateCommand?.replace(/@latest$/, `@${release}`)}</code></p>
                <button type="button" className="secondary" disabled={busy} onClick={() => { onUpdate?.(status.provider, status.version!, release); setStep(null); }}>Confirmar atualização</button></>
              : <p>{update?.state === "unavailable" ? "A versão mais recente não pôde ser confirmada." : status.provider === "codex" && status.executable?.source === "desktop" ? "Esta cópia acompanha o app Codex." : status.provider === "codex" && status.executable?.source === "bundled" ? "Esta cópia acompanha as dependências do Eleazar." : "O atualizador desta instalação não está confirmado."} Use o mesmo método de instalação para não atualizar outra cópia.</p>)}
            {action === "login" && <p>{status.provider === "antigravity" ? "Execute no terminal e siga as instruções exibidas pelo Antigravity." : "Execute no terminal. O CLI abrirá o fluxo oficial de autenticação no navegador."} Abrir a documentação, por si só, não conecta o CLI.</p>}
            {command && <div className="provider-command"><code>{command}</code><button className="text-button" type="button" onClick={() => void copy(command)}><Copy size={14} aria-hidden="true" /> {copied ? "Copiado" : "Copiar comando"}</button></div>}
            {link && <a href={link} target="_blank" rel="noopener noreferrer">Abrir documentação oficial ↗</a>}
          </>}
        {!(action === "update" && release) && <p>Depois de concluir, volte aqui e use Consultar versões ou Verificar conexão.</p>}
      </div>}
    </div>
  );
}
function ExecutableForm({ pickPath, status, busy, onChange }: { status: ProviderStatus; busy: boolean } & Pick<Props, "pickPath" | "onChange">) {
  const saved = status.preferences.executablePath;
  const [path, setPath] = useState(saved ?? "");
  function submit(event: FormEvent) {
    event.preventDefault();
    onChange(status.provider, { executablePath: path.trim() || null });
  }
  return (
    <form onSubmit={submit}>
      <PathPicker pickPath={pickPath} mode="file" label="Caminho do executável" value={path} maxLength={500} disabled={busy} placeholder="Detecção automática" onChange={setPath} />
      <div className="provider-command">
        <button className="secondary" disabled={busy || path.trim() === (saved ?? "")}>Salvar caminho</button>
        {saved && <button className="text-button" type="button" disabled={busy} onClick={() => onChange(status.provider, { executablePath: null })}>Usar detecção automática</button>}
      </div>
    </form>
  );
}

function usageText({ usage }: ProviderStatus): string {
  if (usage.quota?.source === "budget") return `${usage.quota.usedPercent.toLocaleString("pt-BR")}% do ${usage.quota.budget ? budgetName(usage.quota.budget) : "orçamento diário"}`;
  if (usage.usedPercent !== null) return `${usage.usedPercent}% do limite${usage.resetAt ? `, renova em ${new Date(usage.resetAt).toLocaleString("pt-BR")}` : ""}`;
  return usage.totalTokens !== null ? `${usage.totalTokens.toLocaleString("pt-BR")} tokens no Eleazar` : "Não informado";
}
