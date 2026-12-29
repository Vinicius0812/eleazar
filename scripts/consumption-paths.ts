import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { builtInProviders } from "../src/adapters/built-in-providers.js";
import { claudeAcpEnvironment } from "../src/adapters/claude-runtime.js";
import { leanCodexFeatures } from "../src/adapters/codex-runtime.js";
import { versionNumber } from "../src/adapters/compatibility.js";
import type { runProcess } from "../src/adapters/process-runner.js";
import { operationalEnvironment } from "../src/adapters/runtime-environment.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProviderStatusService } from "../src/control-room/provider-status.js";
import { AdmissionRefused, ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import { assessQuota, defaultAutomationLimits, type ProviderQuotaReading } from "../src/core/automations.js";
import type { AgentAdapter, AgentRunRequest, AgentRunResult, ProviderName, TokenUsage } from "../src/core/contracts.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { ProviderRegistry, type ProviderRegistration } from "../src/core/provider-registry.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { probePrompt, type ProbeWorkspace } from "../src/provider-probe.js";

/** `cli`: official CLI alone. `acp`: the same CLI behind the adapter. `eleazar`: a restricted task through the executor. */
export const benchmarkPaths = ["cli", "acp", "eleazar"] as const;
export type BenchmarkPath = (typeof benchmarkPaths)[number];
/** `lean` is the smaller context an automation can ask for, through the same adapter and executor. */
export type BenchmarkVariant = "current" | "lean";

export type BenchmarkReason =
  | "cli_unavailable" | "connection_failed" | "login_unconfirmed" | "model_not_announced" | "workspace_unavailable"
  | "unsupported" | "previous_not_measured" | "cancelled" | "quota" | "quota_unverified"
  | "timeout" | "tool_activity" | "turn_failed" | "usage_missing" | "unexpected_answer" | "workspace_changed" | "cleanup_failed";

/** Reported numbers only; what the provider does not report stays null. */
export interface BenchmarkTokens {
  uncachedInput: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  output: number | null;
  thinking: number | null;
  total: number | null;
  /** Whole input, cached or not. The figure to compare, because it does not depend on what was in the cache. */
  context: number | null;
}

export interface BenchmarkMeasure {
  path: BenchmarkPath;
  status: "measured" | "failed" | "skipped";
  reason: BenchmarkReason | null;
  /** The turn was started, even if it failed before the provider received it. */
  turnStarted: boolean;
  durationMs: number | null;
  /** Length of the text this path sends as the prompt. */
  promptChars: number | null;
  tokens: BenchmarkTokens | null;
}

export interface BenchmarkReport {
  schemaVersion: 1;
  ok: boolean;
  reason: BenchmarkReason | null;
  provider: ProviderName;
  model: string;
  variant: BenchmarkVariant;
  cliVersion: string | null;
  turnsStarted: number;
  paths: BenchmarkMeasure[];
  /** Differences of `context`; null when one side was not measured. */
  contextDelta: { acpMinusCli: number | null; eleazarMinusAcp: number | null };
}

export interface BenchmarkOptions {
  provider: ProviderName;
  model: string;
  paths: readonly BenchmarkPath[];
  variant: BenchmarkVariant;
  allowUnverifiedQuota: boolean;
  signal: AbortSignal;
}

export interface BenchmarkDeps {
  registration: ProviderRegistration;
  runner: typeof runProcess;
  createWorkspace: () => Promise<ProbeWorkspace>;
  /** Disposable folder of the synthetic database, outside the project of the turns. */
  stateFolder: string;
  quota?: (provider: ProviderName) => Promise<ProviderQuotaReading>;
}

const turnTimeoutMs = 90_000;
const quotaFreshMs = 60_000;

/** Built-in provider with default preferences. Neither the operator's preferences nor custom providers are read. */
export function benchmarkRegistration(provider: ProviderName, variant: BenchmarkVariant): ProviderRegistration {
  const builtIn = builtInProviders().find(({ descriptor }) => descriptor.id === provider);
  if (!builtIn) throw new Error("Provedor desconhecido.");
  if (variant === "lean" && !builtIn.descriptor.leanExecution) throw new Error("A variante lean existe somente para o Codex.");
  return builtIn;
}

/** Official command of each CLI for one text answer, or null when no command that reports usage is known. */
export function cliArguments(provider: ProviderName, model: string, variant: BenchmarkVariant): string[] | null {
  if (provider === "codex") {
    return ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "--model", model,
      "--config", 'web_search="disabled"', "--config", 'approval_policy="never"',
      ...(variant === "lean" ? leanCodexFeatures.flatMap((name) => ["--config", `features.${name}=false`]) : []), "-"];
  }
  if (provider === "claude") {
    // The same tools and settings the adapter asks for in a restricted turn.
    return ["--print", "--output-format", "json", "--setting-sources", "", "--settings", '{"disableClaudeAiConnectors":true}',
      "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--tools", "Read,Glob,Grep", "--permission-mode", "default",
      "--no-chrome", "--max-turns", "1", "--no-session-persistence", `--model=${model}`];
  }
  return null;
}

interface ObservedTurn { request: AgentRunRequest; result: AgentRunResult | null; toolActivity: boolean }
interface CliOutcome { reply: string; toolActivity: boolean; tokens: BenchmarkTokens | null; completed: boolean }

/** Reads only counters, kinds and the short answer; nothing else of the output leaves this function. */
export function parseCliOutput(provider: ProviderName, stdout: string): CliOutcome {
  const outcome: CliOutcome = { reply: "", toolActivity: false, tokens: null, completed: false };
  if (provider === "claude") {
    const result = record(parseJson(stdout));
    const usage = record(result?.usage);
    outcome.completed = result?.type === "result" && result.subtype === "success" && result.is_error === false;
    outcome.reply = typeof result?.result === "string" ? result.result : "";
    if (usage) {
      const [input, cacheRead, cacheWrite, output] = [count(usage.input_tokens), count(usage.cache_read_input_tokens), count(usage.cache_creation_input_tokens), count(usage.output_tokens)];
      const context = sum(input, cacheRead, cacheWrite);
      outcome.tokens = { uncachedInput: input, cacheRead, cacheWrite, output, thinking: null, total: sum(context, output), context };
    }
    return outcome;
  }
  for (const line of stdout.split("\n")) {
    const event = record(parseJson(line));
    const item = record(event?.item);
    if (item) {
      if (item.type === "agent_message") outcome.reply = typeof item.text === "string" ? item.text : "";
      else if (item.type !== "reasoning" && item.type !== "error" && item.type !== "todo_list") outcome.toolActivity = true;
    }
    if (event?.type !== "turn.completed") continue;
    outcome.completed = true;
    const usage = record(event.usage);
    if (!usage) continue;
    // Codex counts the cache inside input_tokens; the ACP bridge subtracts it.
    const [context, cacheRead, cacheWrite, output] = [count(usage.input_tokens), count(usage.cached_input_tokens), count(usage.cache_write_input_tokens), count(usage.output_tokens)];
    outcome.tokens = { uncachedInput: context === null || cacheRead === null ? null : Math.max(0, context - cacheRead - (cacheWrite ?? 0)), cacheRead, cacheWrite,
      output, thinking: count(usage.reasoning_output_tokens), total: sum(context, output), context };
  }
  return outcome;
}

/** In the Codex and Claude bridges `total` is the whole input plus the output. That was not confirmed for Antigravity. */
export function acpTokens(provider: ProviderName, usage: TokenUsage | null | undefined): BenchmarkTokens | null {
  if (!usage) return null;
  const { input = null, cacheRead = null, output = null, thinking = null, total = null } = usage;
  return { uncachedInput: input, cacheRead, cacheWrite: null, output, thinking, total,
    context: provider === "antigravity" || total === null || output === null ? null : total - output };
}

/** At most one turn per path, one after the other, never repeated. The first path that is not measured ends the round. */
export async function runBenchmark(options: BenchmarkOptions, deps: BenchmarkDeps): Promise<BenchmarkReport> {
  const { provider, model, signal } = options;
  const report: BenchmarkReport = { schemaVersion: 1, ok: false, reason: null, provider, model, variant: options.variant, cliVersion: null,
    turnsStarted: 0, paths: [], contextDelta: { acpMinusCli: null, eleazarMinusAcp: null } };
  const lean = options.variant === "lean" ? { lean: true as const } : {};
  const stop = (reason: BenchmarkReason) => { report.reason = reason; return report; };

  // Before any prompt: version, login and announced models, through a session that sends nothing.
  const { adapter: base, descriptor } = deps.registration;
  const health = await base.health();
  report.cliVersion = versionNumber(health.version);
  if (!health.available || !health.executablePath) return stop("cli_unavailable");
  const executable = health.executablePath;
  const verification = await base.verify?.(true);
  if (!verification?.connected) return stop("connection_failed");
  if (verification.authenticated !== true) return stop("login_unconfirmed");
  if (!verification.models.some(({ id }) => id === model)) return stop("model_not_announced");

  let observed: ObservedTurn | null = null;
  const run = async (request: AgentRunRequest): Promise<AgentRunResult> => {
    if (observed) throw new Error("Cada caminho aceita um único turno.");
    const current: ObservedTurn = { request, result: null, toolActivity: false };
    observed = current;
    const undue = new AbortController();
    current.result = await base.run({ ...request, timeoutMs: turnTimeoutMs, idleTimeoutMs: turnTimeoutMs,
      signal: AbortSignal.any([signal, undue.signal, ...(request.signal ? [request.signal] : [])]),
      onUpdate: (update) => {
        if (["tool_call", "tool_call_update", "permission_denied"].includes(update.kind)) { current.toolActivity = true; undue.abort(); }
        request.onUpdate?.(update);
      } });
    return current.result;
  };
  const adapter: AgentAdapter = { provider: base.provider, supportedTasks: base.supportedTasks, health: () => base.health(), run,
    ...(base.verify ? { verify: (force?: boolean) => base.verify!(force) } : {}),
    ...(base.catalog ? { catalog: (cwd: string, tools?: "deny") => base.catalog!(cwd, tools) } : {}) };

  const store = new SqliteControlRoomStore(join(deps.stateFolder, "benchmark.sqlite"));
  try {
    const service = createLocalControlRoomService(store);
    const orchestrator = new Orchestrator(new ProviderRegistry([{ descriptor, adapter }]));
    const status = new ProviderStatusService(orchestrator, service);
    const readQuota = deps.quota ?? ((id: ProviderName) => status.quotaReading(id));
    const limits = { ...defaultAutomationLimits, allowUnverifiedQuota: options.allowUnverifiedQuota };
    let known: { at: number; refusal: ReturnType<typeof assessQuota> } | null = null;
    /** The reserve of the automations also protects this benchmark. */
    const refusal = async () => {
      if (!known || Date.now() - known.at > quotaFreshMs) {
        const reading = await readQuota(provider).catch((): ProviderQuotaReading => ({ windows: null, budgetUsedPercent: null }));
        known = { at: Date.now(), refusal: assessQuota(descriptor.label, reading, limits) };
      }
      return known.refusal;
    };

    const runTask = async (cwd: string) => {
      const executor = new ControlRoomTaskExecutor(service, orchestrator, orchestrator.registry);
      try {
        const project = service.registerProject({ name: "Benchmark sintético", path: cwd, isolation: "direct" });
        const task = service.createTask({ projectId: project.id, title: "Benchmark de consumo", prompt: probePrompt, kind: "research" });
        // The path of the automations: always restricted, with the quota asked again right before the prompt.
        await executor.startUnattended(task.id, provider, model, { admit: async () => (await refusal())?.reason ?? null, permissionTimeoutMs: 1_000, permissionExpired: () => {}, ...lean });
        while (executor.hasActiveRuns() && !signal.aborted) await delay(50);
        const execution = store.listExecutions(task.id)[0];
        return { completed: execution?.status === "completed", tokens: acpTokens(provider, execution?.usage) };
      } finally { await executor.closeAll("Fim do benchmark."); }
    };

    const measure = async (path: BenchmarkPath): Promise<BenchmarkMeasure> => {
      const value: BenchmarkMeasure = { path, status: "skipped", reason: null, turnStarted: false, durationMs: null, promptChars: null, tokens: null };
      const end = (status: BenchmarkMeasure["status"], reason: BenchmarkReason | null = null) => Object.assign(value, { status, reason });
      if (signal.aborted) return end("skipped", "cancelled");
      const args = path === "cli" ? cliArguments(provider, model, options.variant) : [];
      if (!args) return end("skipped", "unsupported");
      const refused = await refusal();
      if (refused) return end("skipped", refused.code);
      if (signal.aborted) return end("skipped", "cancelled");
      let workspace: ProbeWorkspace;
      try { workspace = await deps.createWorkspace(); } catch { return end("failed", "workspace_unavailable"); }

      observed = null;
      let reply = "";
      let completed = false;
      let toolActivity = false;
      let timedOut = false;
      let quotaRefused = false;
      let unchanged = false;
      let removed = false;
      const startedAt = Date.now();
      try {
        if (path === "cli") {
          value.turnStarted = true;
          value.promptChars = probePrompt.length;
          const script = executable.endsWith(".js");
          const result = await deps.runner(script ? process.execPath : executable, script ? [executable, ...args] : args, {
            cwd: workspace.cwd, stdin: probePrompt, timeoutMs: turnTimeoutMs, maxOutputBytes: 2_000_000,
            env: provider === "claude" ? claudeAcpEnvironment(executable) : operationalEnvironment()
          });
          const outcome = parseCliOutput(provider, result.stdout);
          ({ reply, toolActivity } = outcome);
          value.tokens = outcome.tokens;
          timedOut = result.timedOut;
          completed = outcome.completed && result.exitCode === 0;
        } else if (path === "acp") {
          const result = await run({ cwd: workspace.cwd, prompt: probePrompt, taskKind: "research", model, restricted: true, ...lean, onPermission: () => null });
          value.tokens = acpTokens(provider, result.usage);
          completed = result.status === "success";
        } else {
          const outcome = await runTask(workspace.cwd);
          value.tokens = outcome.tokens;
          completed = outcome.completed;
        }
      } catch (error) {
        // The message may quote paths or the CLI, so only a code is kept.
        completed = false;
        quotaRefused = error instanceof AdmissionRefused;
      } finally {
        value.durationMs = Date.now() - startedAt;
        unchanged = await workspace.unchanged().catch(() => false);
        removed = await workspace.remove().catch(() => false);
      }
      const seen = observed as ObservedTurn | null;
      if (seen) {
        value.turnStarted = true;
        value.promptChars = seen.request.prompt.length;
        reply = seen.result?.response ?? "";
        toolActivity = seen.toolActivity;
        timedOut = /tempo acp esgotado/i.test(seen.result?.error ?? "");
      }
      if (quotaRefused) return end("skipped", "quota");
      if (toolActivity) return end("failed", "tool_activity");
      if (!unchanged) return end("failed", "workspace_changed");
      if (signal.aborted) return end("failed", "cancelled");
      if (timedOut) return end("failed", "timeout");
      if (!completed) return end("failed", "turn_failed");
      if (!value.tokens) return end("failed", "usage_missing");
      if (!/^ok[.!]?$/i.test(reply.trim())) return end("failed", "unexpected_answer");
      return removed ? end("measured") : end("failed", "cleanup_failed");
    };

    let blocked = false;
    for (const path of benchmarkPaths.filter((item) => options.paths.includes(item))) {
      const value: BenchmarkMeasure = blocked
        ? { path, status: "skipped", reason: "previous_not_measured", turnStarted: false, durationMs: null, promptChars: null, tokens: null }
        : await measure(path);
      report.paths.push(value);
      if (value.status !== "measured" && value.reason !== "unsupported") blocked = true;
    }
  } finally { store.close(); }

  const context = (path: BenchmarkPath) => report.paths.find((item) => item.path === path && item.status === "measured")?.tokens?.context ?? null;
  const difference = (a: number | null, b: number | null) => a === null || b === null ? null : a - b;
  report.contextDelta = { acpMinusCli: difference(context("acp"), context("cli")), eleazarMinusAcp: difference(context("eleazar"), context("acp")) };
  report.turnsStarted = report.paths.filter(({ turnStarted }) => turnStarted).length;
  report.reason = report.paths.find(({ status, reason }) => status !== "measured" && reason !== "unsupported")?.reason ?? null;
  report.ok = report.reason === null && report.paths.some(({ status }) => status === "measured");
  if (!report.ok && report.reason === null) report.reason = "unsupported";
  return report;
}

function parseJson(text: string): unknown { try { return JSON.parse(text); } catch { return null; } }
function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function count(value: unknown): number | null { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null; }
function sum(...values: Array<number | null>): number | null {
  return values.reduce<number | null>((total, value) => total === null || value === null ? null : total + value, 0);
}
