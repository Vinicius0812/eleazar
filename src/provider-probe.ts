import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";

import { providerCompatibility, versionNumber, type ProviderCompatibility } from "./adapters/compatibility.js";
import { findOnPath } from "./adapters/executable-path.js";
import { runProcess } from "./adapters/process-runner.js";
import { operationalEnvironment } from "./adapters/runtime-environment.js";
import type { ConsumptionSink } from "./core/consumption.js";
import { runAdapterRecorded } from "./core/consumption-recorder.js";
import type { AgentRunResult, ProviderName, TokenUsage } from "./core/contracts.js";
import type { ProviderRegistration, ProviderRegistry } from "./core/provider-registry.js";

/** Bump only for incompatible changes of the JSON below; new fields keep it. */
export const probeSchemaVersion = 1;
export const probePrompt = "Responda somente com a palavra OK. Não use ferramentas e não leia, crie ou altere arquivos.";
const promptTimeoutMs = 90_000;
const promptIdleTimeoutMs = 60_000;

/** `ready`: connected and signed in, no prompt sent. `passed`: the single prompt was answered under the restrictions. */
export type ProbeStatus = "ready" | "passed" | "skipped" | "unavailable" | "failed";
export type ProbeReason =
  | "disabled" | "cancelled" | "cli_unavailable" | "version_unsupported" | "connection_failed" | "connection_timeout" | "mode_unavailable"
  | "login_required" | "login_unconfirmed" | "quota_exhausted" | "model_not_announced" | "no_economical_model"
  | "workspace_unavailable" | "workspace_changed" | "tool_activity" | "timeout" | "model_unconfirmed" | "empty_reply" | "prompt_failed" | "probe_error";

export interface ProbeCommunication {
  model: string;
  /** `tools_denied`: the adapter opens a session without tools. `restricted_mode`: tools exist, limited by the agent. */
  restriction: "tools_denied" | "restricted_mode";
  durationMs: number;
  usage: TokenUsage | null;
  replyMatched: boolean;
  toolCalls: number;
  permissionsDenied: number;
  workspaceUnchanged: boolean;
  workspaceRemoved: boolean;
  processEnded: boolean;
}

export interface ProviderProbe {
  provider: ProviderName;
  status: ProbeStatus;
  reason: ProbeReason | null;
  /** What the operator can do next. Never carries CLI output, paths or account data. */
  action: string | null;
  cliVersion: string | null;
  compatibility: ProviderCompatibility;
  connected: boolean | null;
  authenticated: boolean | null;
  models: Array<{ id: string; name: string; economical: boolean }>;
  defaultModel: string | null;
  /** Null when no prompt was sent. */
  communication: ProbeCommunication | null;
}

export interface ProbeReport {
  schemaVersion: typeof probeSchemaVersion;
  command: "probe";
  promptsEnabled: boolean;
  promptsSent: number;
  ok: boolean;
  providers: ProviderProbe[];
}

export interface ProbeOptions {
  providers: readonly ProviderName[];
  /** Explicit opt-in. Without it no prompt is ever sent. */
  sendPrompt: boolean;
  /** Exact announced id. Without it only a model recognized as economical is used. */
  model?: string;
  signal?: AbortSignal;
}

export interface ProbeWorkspace { cwd: string; unchanged(): Promise<boolean>; remove(): Promise<boolean>; }

/** Conservative on purpose: an unknown name is never taken as cheap, the operator names it with `--model`. */
export function isEconomicalModel({ id, name }: { id: string; name: string }): boolean {
  return /(?:^|[^a-z])(?:haiku|mini|nano|flash|lite)(?:$|[^a-z])/i.test(`${id} ${name}`);
}

/** An explicit id only has to be announced. Without it, only a model recognized as economical is used. */
export function chooseProbeModel<T extends { id: string; name: string }>(models: readonly T[], requested: string | undefined): T | undefined {
  return requested ? models.find(({ id }) => id === requested) : models.find((model) => isEconomicalModel(model));
}

/** One provider at a time and at most one prompt each. Nothing is retried. */
export async function probeProviders(registry: ProviderRegistry, options: ProbeOptions, deps: {
  createWorkspace: () => Promise<ProbeWorkspace>;
  quotaExhausted?: (provider: ProviderName) => boolean;
  /** Where each prompt sent is recorded. A diagnosis without prompts writes nothing. */
  consumption?: ConsumptionSink;
}): Promise<ProbeReport> {
  const providers: ProviderProbe[] = [];
  for (const id of options.providers) {
    const registration = registry.get(id);
    if (!registration) throw new Error(`Provedor nao registrado: ${id}`);
    providers.push(await probeOne(registration, registry.preferences(id).enabled, options, deps));
  }
  return {
    schemaVersion: probeSchemaVersion, command: "probe", promptsEnabled: options.sendPrompt,
    promptsSent: providers.filter((item) => item.communication).length,
    ok: providers.every((item) => item.status === (options.sendPrompt ? "passed" : "ready")), providers
  };
}

async function probeOne({ descriptor, adapter }: ProviderRegistration, enabled: boolean, options: ProbeOptions,
  deps: Parameters<typeof probeProviders>[2]): Promise<ProviderProbe> {
  const probe: ProviderProbe = {
    provider: descriptor.id, status: "failed", reason: null, action: null, cliVersion: null,
    compatibility: providerCompatibility(descriptor.id, null), connected: null, authenticated: null,
    models: [], defaultModel: null, communication: null
  };
  const end = (status: ProbeStatus, reason: ProbeReason | null = null): ProviderProbe =>
    Object.assign(probe, { status, reason, action: reason ? actionFor(reason, descriptor.loginCommand) : null });
  try {
    if (options.signal?.aborted) return end("skipped", "cancelled");
    if (!enabled) return end("skipped", "disabled");

    const health = await adapter.health();
    probe.cliVersion = versionNumber(health.version);
    probe.compatibility = providerCompatibility(descriptor.id, probe.cliVersion);
    if (!health.available) return end("unavailable", /nao e suportado/i.test(health.detail) ? "version_unsupported" : "cli_unavailable");

    // The same check as "Verificar conexão": it opens and closes a session, without a prompt.
    const verification = await adapter.verify?.(true);
    if (!verification) return end("failed", "connection_failed");
    probe.connected = verification.connected;
    probe.authenticated = verification.authenticated;
    probe.models = verification.models.map(({ id, name }) => ({ id, name, economical: isEconomicalModel({ id, name }) }));
    probe.defaultModel = verification.defaultModel;
    if (!verification.connected) {
      const reason = failureReason(verification.detail);
      return end("failed", reason === "timeout" ? "connection_timeout" : reason === "mode_unavailable" ? reason : "connection_failed");
    }
    if (verification.authenticated !== true) return end("skipped", verification.authenticated === false ? "login_required" : "login_unconfirmed");
    if (!options.sendPrompt) return end("ready");

    if (deps.quotaExhausted?.(descriptor.id)) return end("skipped", "quota_exhausted");
    const model = chooseProbeModel(probe.models, options.model);
    if (!model) return end("skipped", options.model ? "model_not_announced" : "no_economical_model");
    if (options.signal?.aborted) return end("skipped", "cancelled");

    let workspace: ProbeWorkspace;
    try { workspace = await deps.createWorkspace(); } catch { return end("failed", "workspace_unavailable"); }
    const stop = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
    const deniesTools = descriptor.supportsToolDenial === true;
    let toolCalls = 0;
    let permissionsDenied = 0;
    let result: AgentRunResult;
    let unchanged = false;
    let removed = false;
    try {
      result = await runAdapterRecorded(adapter, {
        cwd: workspace.cwd, prompt: probePrompt, taskKind: "planning", model: model.id, acceptModel: ({ id }) => id === model.id,
        restricted: true, ...(deniesTools ? { tools: "deny" as const } : {}),
        thoughtLevel: "low", thoughtLevelOptional: true,
        timeoutMs: promptTimeoutMs, idleTimeoutMs: promptIdleTimeoutMs, signal,
        onPermission: () => null,
        onUpdate: ({ kind }) => {
          if (kind === "tool_call") toolCalls += 1;
          else if (kind === "permission_denied") permissionsDenied += 1;
          else if (kind !== "tool_call_update") return;
          stop.abort(); // a text answer needs no tool: end the turn instead of spending more quota
        }
        // Only the operator cancels: a turn stopped for using a tool is recorded as failed.
      }, { origin: "cli_probe" }, deps.consumption, options.signal ?? new AbortController().signal);
      unchanged = await workspace.unchanged().catch(() => false);
    } finally {
      removed = await workspace.remove().catch(() => false);
    }

    const reply = result.response.trim();
    probe.communication = {
      model: model.id, restriction: deniesTools ? "tools_denied" : "restricted_mode",
      durationMs: result.durationMs, usage: result.usage ?? null, replyMatched: /^ok[.!]?$/i.test(reply),
      toolCalls, permissionsDenied, workspaceUnchanged: unchanged, workspaceRemoved: removed, processEnded: !result.warnings?.length
    };
    if (!unchanged) return end("failed", "workspace_changed");
    if (toolCalls || permissionsDenied || stop.signal.aborted) return end("failed", "tool_activity");
    if (options.signal?.aborted) return end("failed", "cancelled");
    if (result.status === "error") return end("failed", failureReason(result.error ?? ""));
    return reply ? end("passed") : end("failed", "empty_reply");
  } catch {
    return end("failed", "probe_error");
  }
}

/** Only a code leaves this function: the original text may carry local paths or account details. */
function failureReason(error: string): ProbeReason {
  if (/tempo acp esgotado/i.test(error)) return "timeout";
  if (/nao anuncia modo|nao confirmou modo|modo restrito/i.test(error)) return "mode_unavailable";
  if (/authentication required/i.test(error)) return "login_required";
  if (/modelo nao anunciado|nao confirmou o /i.test(error)) return "model_unconfirmed";
  return "prompt_failed";
}

function actionFor(reason: ProbeReason, loginCommand: string): string {
  const actions: Record<ProbeReason, string> = {
    disabled: "Ative o provedor em Configurações > Provedores.",
    cancelled: "O diagnóstico foi interrompido. Execute de novo quando quiser.",
    cli_unavailable: "Instale o CLI oficial ou confira o caminho em Provedores e no PATH.",
    version_unsupported: "Atualize o CLI para a versão mínima indicada em compatibility.minimumVersion.",
    connection_failed: "Abra o CLI no terminal para conferir se ele inicia e compare a versão com compatibility.referenceVersion.",
    connection_timeout: "O agente não respondeu a tempo. Confira a rede e se o CLI abre no terminal.",
    mode_unavailable: "A versão do CLI não anunciou ou não confirmou o modo de permissão exigido. Compare com compatibility.referenceVersion.",
    login_required: `Entre na sua conta pelo terminal: ${loginCommand}`,
    login_unconfirmed: `O agente não confirmou o login. Confira pelo terminal: ${loginCommand}`,
    quota_exhausted: "Aguarde a renovação da cota ou ajuste o orçamento em Provedores.",
    model_not_announced: "Escolha um id da lista models deste provedor.",
    no_economical_model: "Nenhum modelo foi reconhecido como econômico. Escolha um id de models com --provider e --model.",
    workspace_unavailable: "Confira se o Git está no PATH e se a pasta .eleazar permite escrita.",
    workspace_changed: "O agente alterou a pasta temporária ou ela não pôde ser conferida. Não o use em modo restrito com esta versão.",
    tool_activity: "O agente tentou usar uma ferramenta em um pedido só de texto. O turno foi interrompido.",
    timeout: "O prompt excedeu o limite. Parte da cota pode ter sido usada; não houve nova tentativa.",
    model_unconfirmed: "A sessão não confirmou o modelo escolhido. Consulte models de novo antes de repetir.",
    empty_reply: "O turno terminou sem texto. Confira a cota e o modelo no CLI.",
    prompt_failed: "O turno falhou. Confira a cota e a conta no próprio CLI antes de repetir.",
    probe_error: "Falha inesperada no diagnóstico. Execute `eleazar doctor` para os detalhes locais."
  };
  return actions[reason];
}

/**
 * Empty Git repository under `<root>/.eleazar`, which Git ignores. It is not in the system temporary folder because agy
 * 1.5.9 was seen editing there without asking. No user or system Git configuration is read.
 */
export async function createProbeRepository(root: string): Promise<ProbeWorkspace> {
  const git = findOnPath("git");
  if (!git) throw new Error("Git nao encontrado no PATH.");
  const parent = join(root, ".eleazar");
  await mkdir(parent, { recursive: true });
  const cwd = await realpath(await mkdtemp(join(parent, "probe-")));
  const remove = async () => {
    try { await rm(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }); return true; } catch { return false; }
  };
  try {
    const env = { ...operationalEnvironment(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(cwd, ".git", "eleazar-no-global-config") };
    const result = await runProcess(git, ["init", "--quiet", "--template="], { cwd, env, timeoutMs: 15_000 });
    if (result.exitCode !== 0 || result.timedOut) throw new Error("Nao foi possivel criar o repositorio temporario.");
  } catch (error) {
    await remove();
    throw error;
  }
  return { cwd, remove, unchanged: async () => (await readdir(cwd)).every((name) => name === ".git") };
}

export function describeProbe(report: ProbeReport): string {
  const lines = [report.promptsEnabled ? `Eleazar probe: ${report.promptsSent} prompt(s) enviado(s)` : "Eleazar probe: nenhum prompt enviado", ""];
  for (const item of report.providers) {
    lines.push(`[${item.status}] ${item.provider}${item.cliVersion ? ` ${item.cliVersion}` : ""} (versão: ${item.compatibility.coverage})`);
    if (item.models.length) lines.push(`  Modelos: ${item.models.map(({ id, economical }) => economical ? `${id} (econômico)` : id).join(", ")}`);
    if (item.communication) lines.push(`  Resposta de ${item.communication.model} em ${item.communication.durationMs} ms, ${item.communication.usage?.total ?? "?"} tokens`);
    if (item.reason) lines.push(`  ${item.reason}: ${item.action}`);
  }
  return lines.join("\n");
}
