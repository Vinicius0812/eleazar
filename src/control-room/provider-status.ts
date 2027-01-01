import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";

import type { ProviderQuotaReading, QuotaWindow } from "../core/automations.js";
import type { ProviderName, ProviderPreferences, ProviderQuotaSignal } from "../core/contracts.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import type { Orchestrator } from "../core/orchestrator.js";
import type { ProviderRegistration } from "../core/provider-registry.js";
import { budgetApplies, budgetName, budgetPeriodBounds, emptyLocalUsage, tightestBudget, type BudgetCall, type BudgetStatus } from "../core/consumption-budget.js";
import type { ProviderCredits, ProviderPreferencesPatch, ProviderQuotaStatus, ProviderStatus, ProviderUsageStatus } from "../core/control-room.js";
import { accountReading, currentQuota, needsReading, type AccountReading } from "../core/quota-windows.js";
import { quotaWarningPercent } from "../core/router.js";
import { resolveCodexRuntime } from "../adapters/codex-runtime.js";
import { availableUpdateCommand, nativeUpdateCommand, updateNativeCli } from "./provider-update.js";
import { ProviderLogin } from "./provider-login.js";
import { ProviderReleases } from "./provider-releases.js";

interface CodexAccountUsage {
  usedPercent: number | null;
  resetAt: string | null;
  windowDurationMins: number | null;
  lifetimeTokens: number | null;
  todayTokens: number | null;
  /** Every window the account reported; null when one of them could not be understood. */
  windows?: QuotaWindow[] | null;
  /** Null when the account did not report its extra credits, which is not the same as having none. */
  credits?: ProviderCredits | null;
}

export interface CodexUsageReader { read(): Promise<CodexAccountUsage | null>; }

/** Provider health, connection checks, operator choices and locally observed token figures. Never holds credentials. */
export class ProviderStatusService {
  #cached: ProviderStatus[] | null = null;
  #cachedAt = 0;
  /** Last understood reading of the Codex account. It outlives the status cache, because a spent quota stays spent until it renews. */
  #account: AccountReading | null = null;
  #accountTriedAt = 0;
  #refreshing: Promise<unknown> | null = null;
  #updating = false;
  #preparingLogin = false;

  /** Antigravity --version does not say whether the current account is signed in. */
  async listForSetup(force = false): Promise<ProviderStatus[]> {
    // The CLI may have been updated in a terminal a moment ago, so this screen never starts from the cache.
    let statuses = await this.list(true);
    const antigravity = statuses.find((item) => item.provider === "antigravity");
    const adapter = this.orchestrator.registry.get("antigravity")?.adapter;
    if (!this.#updating && !this.login.active && !this.#preparingLogin && adapter?.verify && antigravity?.preferences.enabled && antigravity.available &&
        (force || antigravity.authenticated !== true)) {
      const verification = await adapter.verify(force);
      if (antigravity.verification?.checkedAt !== verification.checkedAt) statuses = await this.list(true);
    }
    if (!this.#updating) await Promise.all(statuses.map((status) => this.releases.refresh(status, force)));
    return this.withReleaseAvailability(statuses);
  }

  constructor(
    private readonly orchestrator: Orchestrator,
    private readonly controlRoom: ControlRoomService,
    private readonly codexUsage: CodexUsageReader = new CodexAppServerUsageReader(() => orchestrator.registry.preferences("codex").executablePath),
    private readonly performUpdate: typeof updateNativeCli = updateNativeCli,
    readonly login = new ProviderLogin(),
    private readonly releases = new ProviderReleases()
  ) {}

  async list(force = false): Promise<ProviderStatus[]> {
    if (!force && this.#cached && Date.now() - this.#cachedAt < 60_000) return this.withReleaseAvailability(this.#cached);
    const { registry } = this.orchestrator;
    const codexEnabled = registry.get("codex") !== null && registry.preferences("codex").enabled;
    const [health, codexAccount] = await Promise.all([this.orchestrator.health(), codexEnabled ? this.readAccount() : null]);
    const installations = new Map(await Promise.all(health.map(async (item) => [item.provider, await registry.get(item.provider)?.installations?.(
      item.executablePath ? { path: item.executablePath, version: item.version ?? null, source: item.executableSource ?? null } : null
    ).catch(() => []) ?? []] as const)));
    const observed = observedTokens(this.controlRoom);
    const unified = this.controlRoom.store.localUsage?.() ?? null;
    const budgets = this.activeBudgets();
    const fetchedAt = new Date().toISOString();
    this.#cached = await Promise.all(health.map(async (item) => {
      const { descriptor, adapter } = registry.get(item.provider)!;
      const seen = observed.get(item.provider) ?? { total: 0, today: 0 };
      const local = unified && (unified.get(item.provider) ?? emptyLocalUsage());
      // Calls whose total nobody reported are not zero tokens.
      const known = ({ tokens, calls }: { tokens: number | null; calls: number }) => tokens ?? (calls ? null : 0);
      const account = item.provider === "codex" ? codexAccount : null;
      const base = account ? codexUsage(account)
        : local ? observedUsage(known(local.total), known(local.daily), item.available) : observedUsage(seen.total, seen.today, item.available);
      // The tightest window, so the card and the router agree on when the account is exhausted.
      const accountPercent = account ? currentQuota(readingOf(account, Date.now()), Date.now()).usedPercent : null;
      const own = budgets?.filter((budget) => budgetApplies(budget, { provider: item.provider, projectId: null }));
      const usage: ProviderUsageStatus = {
        ...base, ...(local ? { local, credits: account?.credits ?? null } : {}), ...(own ? { budgets: own } : {}),
        quota: own ? unifiedQuota(accountPercent, own) : quotaFor(accountPercent, registry.preferences(item.provider).dailyTokenBudget ?? null, seen.today)
      };
      const verification = adapter.lastVerification?.() ?? null;
      const executable = item.executablePath ? { path: item.executablePath, source: item.executableSource ?? "path" } : null;
      const updateCommand = await availableUpdateCommand({ ...item, executable, version: item.version ?? null });
      return {
        ...(updateCommand ? { updateCommand } : {}),
        ...(updateCommand && item.provider === "antigravity" ? { interactiveLogin: true } : {}),
        provider: item.provider, label: descriptor.label, available: item.available, authenticated: item.authenticated,
        version: item.version ?? null, detail: item.detail,
        executable,
        installations: installations.get(item.provider) ?? [],
        transport: descriptor.transport, roles: descriptor.roles, supportedTasks: [...adapter.supportedTasks],
        ...(descriptor.supportsToolDenial ? { supportsToolDenial: true as const } : {}),
        ...(descriptor.leanExecution ? { leanExecution: true as const } : {}),
        ...(descriptor.supportsAutonomy ? { supportsAutonomy: true as const } : {}),
        ...(descriptor.areaExecution ? { areaExecution: true as const } : {}),
        ...(descriptor.editPolicies ? { editPolicies: descriptor.editPolicies } : {}),
        login: { command: descriptor.loginCommand, hint: descriptor.loginHint },
        preferences: registry.preferences(item.provider),
        verification: verification && { connected: verification.connected, authenticated: verification.authenticated, detail: verification.detail,
          models: verification.models, defaultModel: verification.defaultModel, checkedAt: verification.checkedAt },
        fetchedAt, usage
      };
    }));
    this.#cachedAt = Date.now();
    return this.withReleaseAvailability(this.#cached);
  }

  private withReleaseAvailability(statuses: ProviderStatus[]): ProviderStatus[] {
    return statuses.map((status) => {
      const updateAvailability = this.releases.availability(status);
      return updateAvailability ? { ...status, updateAvailability } : status;
    });
  }

  /**
   * Cheap reading for the router: the account windows still in force since the last reading and the tokens seen today
   * against the operator's budget. It never starts a provider process, and never presumes that a balance came back.
   */
  quotaSignal(provider: ProviderName): ProviderQuotaSignal | null {
    const known = provider === "codex" && this.#account ? currentQuota(this.#account, Date.now()) : null;
    const signal = this.limitSignal(provider, known?.usedPercent ?? null, known?.resetAt ?? null);
    const windows: Pick<ProviderQuotaSignal, "windows"> = known?.windows.length ? { windows: known.windows } : {};
    if (known?.unconfirmed && !signal?.blocked && (signal?.usedPercent ?? 0) < 100) return { usedPercent: 100, source: "account", unconfirmed: true, resetAt: null, ...windows };
    return signal && { ...signal, ...windows };
  }

  /** Reads the account again when the last reading is old, exhausted or past a renewal; at most once a minute, without a prompt. */
  async refreshQuota(providers: readonly ProviderName[]): Promise<void> {
    const { registry } = this.orchestrator;
    if (this.#updating || !providers.includes("codex") || !registry.get("codex") || !registry.preferences("codex").enabled) return;
    if (!this.#refreshing) {
      const now = Date.now();
      if (now - this.#accountTriedAt < 60_000 || !needsReading(this.#account, now)) return;
      this.#refreshing = this.readAccount().finally(() => { this.#refreshing = null; });
    }
    await this.#refreshing;
  }

  /** Null when the account could not be read; what was known before is kept. */
  private async readAccount(): Promise<CodexAccountUsage | null> {
    this.#accountTriedAt = Date.now();
    const account = await this.codexUsage.read().catch(() => null);
    const reading = account && readingOf(account, Date.now());
    if (reading?.windows.length) this.#account = reading;
    return account;
  }

  private limitSignal(provider: ProviderName, account: number | null, accountResetAt: string | null): ProviderQuotaSignal | null {
    const budgets = this.activeBudgets()?.filter((item) => budgetApplies(item, { provider, projectId: null }));
    if (budgets) {
      const quota = unifiedQuota(account, budgets);
      return quota && { usedPercent: quota.usedPercent, source: quota.source, ...(budgets.some(({ state }) => state === "blocked") ? { blocked: true as const } : {}),
        resetAt: (quota.source === "account" ? accountResetAt : quota.budget?.renewsAt) ?? null };
    }
    const budget = this.orchestrator.registry.preferences(provider).dailyTokenBudget ?? null;
    const today = observedTokens(this.controlRoom).get(provider)?.today ?? 0;
    const quota = quotaFor(account, budget, today);
    return quota && { usedPercent: quota.usedPercent, source: quota.source,
      resetAt: quota.source === "account" ? accountResetAt :budgetPeriodBounds("daily", new Date()).renewsAt };
  }

  /** Null while the unified budgets are not active. */
  private activeBudgets(): BudgetStatus[] | null {
    const view = this.controlRoom.store.consumptionView?.();
    return view?.stage === "budget" ? view.budgets : null;
  }

  /**
   * Fresh reading for a run nobody is watching, never from the cache. Only Codex reports its account; for the others
   * `windows` is null, and a local budget is not a replacement for it. With the unified budgets, the one closest to its
   * limit counts, among those that apply to the project and the automation.
   */
  async quotaReading(provider: ProviderName, scope: Omit<BudgetCall, "provider"> = { projectId: null }): Promise<ProviderQuotaReading> {
    const account = provider === "codex" ? await this.readAccount() : null;
    const budgets = this.activeBudgets();
    if (budgets) {
      const worst = tightestBudget(budgets.filter((item) => budgetApplies(item, { ...scope, provider })));
      // Not rounded: the reserve of the automation must not be passed by a fraction.
      return { windows: account?.windows?.length ? account.windows : null, budgetUsedPercent: worst && worst.used * 100 / worst.limit, ...(worst ? { budgetName: budgetName(worst) } : {}) };
    }
    const budget = this.orchestrator.registry.preferences(provider).dailyTokenBudget ?? null;
    const today = observedTokens(this.controlRoom).get(provider)?.today ?? 0;
    return { windows: account?.windows?.length ? account.windows : null, budgetUsedPercent: quotaFor(null, budget, today)?.usedPercent ?? null };
  }

  /** Fresh reading of the account, without a prompt. Null when the provider does not report it: a local budget proves nothing about it. */
  async accountAvailability(provider: ProviderName): Promise<{ windows: QuotaWindow[] | null; credits: ProviderCredits | null } | null> {
    const { registry } = this.orchestrator;
    if (this.#updating || provider !== "codex" || !registry.get(provider) || !registry.preferences(provider).enabled) return null;
    const account = await this.readAccount();
    return account && { windows: account.windows ?? null, credits: account.credits ?? null };
  }

  async startAntigravityLogin(): Promise<void> {
    if (this.#updating || this.#preparingLogin || this.login.active) throw new Error("Já existe uma operação do CLI em andamento.");
    const provider = "antigravity";
    const { adapter } = this.require(provider);
    const verify = adapter.verify?.bind(adapter);
    if (!verify || !this.orchestrator.registry.preferences(provider).enabled) throw new Error("Ative o Antigravity antes de entrar.");
    this.#preparingLogin = true;
    try {
      const health = await adapter.health();
      if (health.authenticated === true) throw new Error("O Antigravity já tem uma conta conectada.");
      const path = health.executablePath;
      const executable = path && health.executableSource ? { path, source: health.executableSource } : null;
      if (!path || !nativeUpdateCommand({ provider, executable, available: health.available, version: health.version ?? null })) {
        throw new Error("O login pelo painel exige a instalação nativa do Antigravity no Windows. Use o fluxo manual nesta instalação.");
      }
      this.login.start(path, async () => {
        this.#cachedAt = 0;
        const current = await adapter.health();
        if (!current.available || current.executablePath !== path || current.version !== health.version) return false;
        const checked = await verify(true);
        this.#cachedAt = 0;
        return checked.connected && checked.authenticated === true;
      });
    } finally { this.#preparingLogin = false; }
  }

  /** Opens and closes one session, without a prompt, to confirm connection and login. */
  async verify(provider: ProviderName): Promise<ProviderStatus[]> {
    if (provider === "antigravity" && (this.#preparingLogin || this.login.active)) throw new Error("Aguarde a tentativa de login terminar.");
    const { adapter } = this.require(provider);
    if (!adapter.verify) throw new Error("Este provedor nao oferece verificacao de conexao.");
    await adapter.verify(true);
    return this.list(true);
  }

  async updateCli(provider: ProviderName, expectedVersion: string, expectedRelease: string): Promise<{ statuses: ProviderStatus[]; before: string; after: string | null }> {
    if (this.#updating || this.#preparingLogin || this.login.active) throw new Error("Uma operação de CLI já está em andamento.");
    if (provider !== "antigravity" && provider !== "claude" && provider !== "codex") throw new Error("Este CLI não tem atualização pelo Eleazar.");
    const { adapter } = this.require(provider);
    this.#updating = true;
    try {
      const before = await adapter.health();
      if (before.version !== expectedVersion) throw new Error("A versão mudou. Atualize o status e confira antes de continuar.");
      if (this.controlRoom.store.hasRunningExecution(provider)) throw new Error("Espere a tarefa desse provedor terminar antes de atualizar.");
      const executable = before.executablePath && before.executableSource ? { path: before.executablePath, source: before.executableSource } : null;
      const target = { provider, version: expectedVersion, available: before.available, executable };
      const updateCommand = nativeUpdateCommand(target);
      if (!updateCommand) throw new Error("Não há um atualizador compatível para esta instalação.");
      const release = this.releases.availability({ ...target, updateCommand });
      if (release?.state !== "available" || release.version !== expectedRelease) {
        throw new Error("A versão disponível mudou ou expirou. Consulte as versões antes de continuar.");
      }
      await this.performUpdate({ ...target, updateVersion: release.version });
      if (provider === "antigravity" && this.orchestrator.registry.preferences(provider).enabled) await adapter.verify?.(true).catch(() => undefined);
      const statuses = await this.list(true);
      const after = statuses.find((entry) => entry.provider === provider);
      return { statuses, before: expectedVersion, after: after?.executable?.path === executable?.path ? after?.version ?? null : null };
    } finally {
      this.#cachedAt = 0;
      this.#updating = false;
    }
  }

  async updatePreferences(provider: ProviderName, patch: ProviderPreferencesPatch): Promise<ProviderStatus[]> {
    if (this.#updating || (provider === "antigravity" && (this.#preparingLogin || this.login.active))) throw new Error("Aguarde a operação do CLI terminar antes de alterar os ajustes.");
    const registration = this.require(provider);
    const current = this.orchestrator.registry.preferences(provider);
    const next: ProviderPreferences = { ...current, ...patch };
    if (next.executablePath !== null && next.executablePath !== current.executablePath) {
      await assertExecutable(next.executablePath, registration.descriptor.executableNames);
    }
    if (next.defaultModel !== null && next.defaultModel !== current.defaultModel) {
      const models = registration.adapter.lastVerification?.()?.models ?? [];
      if (!models.some((model) => model.id === next.defaultModel)) {
        throw new Error("Modelo nao anunciado por este provedor. Verifique a conexao e escolha um modelo da lista.");
      }
    }
    this.controlRoom.store.saveProviderPreferences(provider, next, new Date().toISOString());
    return this.list(true);
  }

  private require(provider: ProviderName): ProviderRegistration {
    const registration = this.orchestrator.registry.get(provider);
    if (!registration) throw Object.assign(new Error("Provedor nao registrado neste host."), { statusCode: 404 });
    return registration;
  }
}

/** The override can only point at the provider's own program, on a local disk. */
async function assertExecutable(path: string, names: readonly string[]): Promise<void> {
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) throw new Error("Informe o caminho local absoluto do executavel.");
  const name = basename(path);
  const matches = names.some((accepted) => process.platform === "win32" ? accepted.toLowerCase() === name.toLowerCase() : accepted === name);
  if (!matches) throw new Error(`O executavel deve se chamar ${names.join(" ou ")}.`);
  const file = await stat(path).catch(() => null);
  if (!file?.isFile()) throw new Error("O executavel informado nao existe.");
}

/** Tokens the Eleazar saw per provider: in total, and in executions that finished today (host's local day). */
function observedTokens(controlRoom: ControlRoomService, now = new Date()): Map<ProviderStatus["provider"], { total: number; today: number }> {
  // The calendar arithmetic of Date keeps days of 23 and 25 hours right.
  const midnight = (days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days).toISOString();
  return new Map([...controlRoom.store.tokensByProvider(midnight(0), midnight(1))].map(([provider, tokens]) => [provider, { total: tokens.total, today: tokens.period }]));
}

/** The tighter of the account's limit and the operator's daily budget; null when neither applies. */
export function quotaFor(accountPercent: number | null, dailyTokenBudget: number | null, todayTokens: number): ProviderQuotaStatus | null {
  const fromBudget = dailyTokenBudget && dailyTokenBudget > 0 ? Math.round((todayTokens / dailyTokenBudget) * 1000) / 10 : null;
  if (accountPercent === null && fromBudget === null) return null;
  const useAccount = fromBudget === null || (accountPercent !== null && accountPercent >= fromBudget);
  const usedPercent = useAccount ? accountPercent! : fromBudget!;
  return { usedPercent, source: useAccount ? "account" : "budget", dailyTokenBudget: dailyTokenBudget ?? null, todayTokens: dailyTokenBudget ? todayTokens : null,
    state: usedPercent >= 100 ? "exhausted" : usedPercent >= quotaWarningPercent ? "low" : "ok" };
}

/** The tighter of the account's limit and the local budgets that apply to every call of the provider. */
export function unifiedQuota(accountPercent: number | null, budgets: readonly BudgetStatus[]): ProviderQuotaStatus | null {
  const budget = tightestBudget(budgets);
  const useAccount = !budget || (accountPercent !== null && accountPercent >= budget.percent);
  const usedPercent = useAccount ? accountPercent : budget.percent;
  if (usedPercent === null) return null;
  const card = budgets.find(({ source }) => source === "card");
  return { usedPercent, source: useAccount ? "account" : "budget", dailyTokenBudget: card?.limit ?? null, todayTokens: card?.used ?? null, ...(useAccount ? {} : { budget }),
    state: budgets.some(({ state }) => state === "blocked") || usedPercent >= 100 ? "exhausted" : usedPercent >= quotaWarningPercent ? "low" : "ok" };
}

/** Without readable windows, the main one still counts. */
function readingOf({ windows, usedPercent, resetAt, windowDurationMins }: CodexAccountUsage, at: number): AccountReading {
  return accountReading(windows?.length ? windows : usedPercent === null ? []
    : [{ name: "conta, janela principal", usedPercent, resetAt, durationMinutes: windowDurationMins }], at);
}

function codexUsage(account: CodexAccountUsage): Omit<ProviderUsageStatus, "quota"> {
  return { source: "codex_account", usedPercent: account.usedPercent, resetAt: account.resetAt, windowDurationMins: account.windowDurationMins, totalTokens: null, lifetimeTokens: account.lifetimeTokens, todayTokens: account.todayTokens };
}
function observedUsage(total: number | null, today: number | null, available: boolean): Omit<ProviderUsageStatus, "quota"> {
  return { source: available ? "eleazar_executions" : "unavailable", usedPercent: null, resetAt: null, windowDurationMins: null, totalTokens: available ? total : null, lifetimeTokens: null, todayTokens: available ? today : null };
}

/** Minimal JSON-RPC client for the official local Codex App Server. It never invokes auth mutations. */
export class CodexAppServerUsageReader implements CodexUsageReader {
  constructor(private readonly executablePath: () => string | null = () => null) {}

  async read(): Promise<CodexAccountUsage | null> {
    const client = new AppServerClient(this.executablePath());
    try {
      await client.start();
      await client.request("initialize", { clientInfo: { name: "eleazar", version: "0.1.0" }, capabilities: {} });
      const [limits, usage] = await Promise.all([
        client.request("account/rateLimits/read", {}),
        client.request("account/usage/read", {})
      ]);
      return parseCodexUsage(limits, usage);
    } catch { return null; }
    finally { client.close(); }
  }
}

class AppServerClient {
  constructor(private readonly executablePath: string | null) {}

  #child: ReturnType<typeof spawn> | null = null;
  #nextId = 1;
  #pending = new Map<number, { resolve(value: unknown): void; reject(reason: Error): void }>();
  #buffer = "";
  #timeout: ReturnType<typeof setTimeout> | null = null;

  async start(): Promise<void> {
    const runtime = await resolveCodexRuntime(this.executablePath);
    const isJs = runtime.path.endsWith(".js");
    const child = spawn(isJs ? process.execPath : runtime.path, isJs ? [runtime.path, "app-server", "--stdio"] : ["app-server", "--stdio"], { stdio: "pipe", windowsHide: true, shell: false });
    this.#child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.receive(chunk));
    child.once("error", (error) => this.failAll(error));
    child.once("close", () => this.failAll(new Error("Codex App Server encerrou antes de responder.")));
    this.#timeout = setTimeout(() => this.failAll(new Error("Tempo esgotado ao consultar o Codex App Server.")), 5_000);
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const child = this.#child;
    const stdin = child?.stdin;
    if (!stdin || !stdin.writable) return Promise.reject(new Error("Codex App Server indisponivel."));
    const id = this.#nextId++;
    const request = new Promise<unknown>((resolve, reject) => this.#pending.set(id, { resolve, reject }));
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return request;
  }

  close(): void {
    if (this.#timeout) clearTimeout(this.#timeout);
    this.#timeout = null;
    this.#child?.kill(); this.#child = null;
  }

  private receive(chunk: string): void {
    this.#buffer += chunk;
    let separator = this.#buffer.indexOf("\n");
    while (separator >= 0) {
      const line = this.#buffer.slice(0, separator).trim(); this.#buffer = this.#buffer.slice(separator + 1);
      if (line) this.handle(line);
      separator = this.#buffer.indexOf("\n");
    }
  }
  private handle(line: string): void {
    try {
      const message = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
      if (typeof message.id !== "number") return;
      const pending = this.#pending.get(message.id); if (!pending) return;
      this.#pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message ?? "Erro no Codex App Server.")); else pending.resolve(message.result);
    } catch { /* Ignore non-protocol output. */ }
  }
  private failAll(error: Error): void { for (const pending of this.#pending.values()) pending.reject(error); this.#pending.clear(); }
}

function parseCodexUsage(limitsResult: unknown, usageResult: unknown): CodexAccountUsage | null {
  const limits = objectValue(limitsResult); const usage = objectValue(usageResult); if (!limits) return null;
  const rateLimits = objectValue(limits.rateLimits) ?? objectValue(objectValue(limits.rateLimitsByLimitId)?.codex);
  const primary = objectValue(rateLimits?.primary); if (!primary) return null;
  const summary = objectValue(usage?.summary); const buckets = Array.isArray(usage?.dailyUsageBuckets) ? usage.dailyUsageBuckets : [];
  const today = new Date().toISOString().slice(0, 10);
  const todayBucket = buckets.map(objectValue).find((item) => item?.startDate === today);
  return {
    usedPercent: numberValue(primary.usedPercent), resetAt: unixDate(primary.resetsAt), windowDurationMins: numberValue(primary.windowDurationMins),
    lifetimeTokens: numberValue(summary?.lifetimeTokens), todayTokens: numberValue(todayBucket?.tokens),
    windows: codexQuotaWindows(limitsResult), credits: codexCredits(rateLimits?.credits)
  };
}

/** Extra credits as the account described them. An answer that cannot be understood is unknown, never "no credits". */
export function codexCredits(value: unknown): ProviderCredits | null {
  const credits = objectValue(value);
  if (typeof credits?.hasCredits !== "boolean" || typeof credits.unlimited !== "boolean") return null;
  const { balance } = credits;
  return { hasCredits: credits.hasCredits, unlimited: credits.unlimited, balance: typeof balance === "string" && /^\d{1,15}(\.\d{1,10})?$/.test(balance) ? balance : null };
}

/** Short and long windows of every limit of the account. One unreadable window makes the whole reading unreliable. */
export function codexQuotaWindows(limitsResult: unknown): QuotaWindow[] | null {
  const limits = objectValue(limitsResult);
  const buckets = new Map<string, unknown>(Object.entries(objectValue(limits?.rateLimitsByLimitId) ?? {}));
  if (limits?.rateLimits !== undefined && limits.rateLimits !== null) buckets.set("conta", limits.rateLimits);
  const windows: QuotaWindow[] = [];
  for (const [name, value] of buckets) {
    const bucket = objectValue(value);
    if (!bucket) return null;
    for (const [key, label] of [["primary", "janela principal"], ["secondary", "janela secundária"]] as const) {
      if (bucket[key] === undefined || bucket[key] === null) continue;
      const window = objectValue(bucket[key]);
      const usedPercent = numberValue(window?.usedPercent);
      if (!window || usedPercent === null || usedPercent < 0) return null;
      windows.push({ name: `${name}, ${label}`, usedPercent, resetAt: unixDate(window.resetsAt), durationMinutes: numberValue(window.windowDurationMins) });
    }
  }
  return windows.length ? windows : null;
}
function objectValue(value: unknown): Record<string, unknown> | null { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function numberValue(value: unknown): number | null { return typeof value === "number" && Number.isFinite(value) ? value : null; }
function unixDate(value: unknown): string | null { const seconds = numberValue(value); return seconds === null ? null : new Date(seconds * 1_000).toISOString(); }
