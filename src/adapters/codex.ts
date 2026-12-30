import { Codex, type ThreadOptions, type Usage } from "@openai/codex-sdk";
import { createRequire } from "node:module";

import { uncachedInput } from "../core/consumption.js";
import type {
  AgentAdapter,
  AgentHealth,
  AgentRunRequest,
  AgentRunResult,
  TaskKind,
  TokenUsage
} from "../core/contracts.js";
import { runProcess } from "./process-runner.js";
import { CodexAcpClient } from "./codex-acp.js";
import { resolveCodexRuntime } from "./codex-runtime.js";

const require = createRequire(import.meta.url);
const codexCliPath = require.resolve("@openai/codex/bin/codex.js");

const supportedTasks = new Set<TaskKind>([
  "implementation",
  "review",
  "planning",
  "research",
  "testing",
  "documentation",
  "unknown"
]);

const crossReviewThread = {
  sandboxMode: "workspace-write",
  approvalPolicy: "never",
  networkAccessEnabled: false,
  webSearchMode: "disabled"
} satisfies ThreadOptions;

const crossReviewConfig = [
  'model_provider="openai"',
  "mcp_servers={}",
  "features.apps=false",
  "features.plugins=false",
  "features.hooks=false",
  "features.browser_use=false",
  "features.browser_use_external=false",
  "features.in_app_browser=false",
  "features.computer_use=false",
  "features.multi_agent=false",
  "features.multi_agent_v2=false",
  "features.memories=false",
  "features.js_repl=false",
  'shell_environment_policy.inherit="none"',
  "sandbox_workspace_write.writable_roots=[]",
  "sandbox_workspace_write.exclude_tmpdir_env_var=true",
  "sandbox_workspace_write.exclude_slash_tmp=true",
  ...(process.platform === "win32" ? ['windows.sandbox="unelevated"'] : [])
];

/** The SDK counts the cache inside the input and reports no total, which stays unknown instead of being calculated. */
function sdkUsage(raw: Partial<Usage> | null | undefined): TokenUsage | undefined {
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const input = uncachedInput(raw?.input_tokens, raw?.cached_input_tokens, raw?.cache_write_input_tokens);
  const [cacheRead, cacheWrite, output, thinking] = [count(raw?.cached_input_tokens), count(raw?.cache_write_input_tokens),
    count(raw?.output_tokens), count(raw?.reasoning_output_tokens)];
  const usage: TokenUsage = {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}), ...(thinking !== undefined ? { thinking } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}), ...(cacheWrite !== undefined ? { cacheWrite } : {})
  };
  return Object.keys(usage).length ? usage : undefined;
}

export class CodexAdapter implements AgentAdapter {
  readonly provider = "codex" as const;
  readonly supportedTasks = supportedTasks;

  constructor(
    private readonly mode: "default" | "cross-review" = "default",
    private readonly resolveRuntime: () => ReturnType<typeof resolveCodexRuntime> = () => resolveCodexRuntime(),
    private readonly client?: Pick<CodexAcpClient, "run">
  ) {}

  async health(): Promise<AgentHealth> {
    try {
      const runtime = this.mode === "cross-review" ? null : await this.resolveRuntime();
      const executable = runtime?.path ?? codexCliPath;
      const isJs = executable.endsWith(".js");
      const version = await runProcess(isJs ? process.execPath : executable, isJs ? [executable, "--version"] : ["--version"], { timeoutMs: 5_000 });
      if (version.exitCode !== 0) {
        return {
          provider: this.provider,
          available: false,
          authenticated: null,
          detail: version.stderr.trim() || "Codex CLI nao respondeu corretamente."
        };
      }

      const auth = await runProcess(isJs ? process.execPath : executable, isJs ? [executable, "login", "status"] : ["login", "status"], { timeoutMs: 5_000 });
      const authenticated = auth.exitCode === 0;
      const authDetail = auth.stdout.trim() || auth.stderr.trim();

      return {
        provider: this.provider,
        available: true,
        authenticated,
        version: version.stdout.trim(),
        ...(runtime ? { executablePath: runtime.path, executableSource: runtime.source } : {}),
        detail: `${runtime ? `ACP ${runtime.source}: ${runtime.path}. ` : "SDK cross-review. "}${authenticated ? authDetail || "Autenticado." : authDetail || "Nao autenticado."}`
      };
    } catch (error) {
      return {
        provider: this.provider,
        available: false,
        authenticated: null,
        detail: error instanceof Error ? error.message : String(error)
      };
    }
  }

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    const startedAt = Date.now();
    const crossReview = this.mode === "cross-review";

    if (!crossReview) return (this.client ?? new CodexAcpClient()).run(request);

    try {
      if (crossReview && request.sessionId !== undefined) {
        throw new Error("Revisao cruzada requer uma sessao nova.");
      }
      const codex = crossReview ? new Codex({ configOverrides: crossReviewConfig }) : new Codex();
      const thread = request.sessionId
        ? codex.resumeThread(request.sessionId)
        : codex.startThread({
            workingDirectory: request.cwd,
            skipGitRepoCheck: false,
            ...(crossReview ? crossReviewThread : {}),
            ...(request.model ? { model: request.model } : {})
          });
      const result = crossReview
        ? await thread.run(request.prompt, { signal: AbortSignal.timeout(5 * 60_000) })
        : await thread.run(request.prompt);
      const usage = sdkUsage(result.usage);

      return {
        provider: this.provider,
        status: "success",
        response: result.finalResponse,
        durationMs: Date.now() - startedAt,
        ...(thread.id ? { sessionId: thread.id } : {}),
        ...(usage ? { usage } : {})
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        provider: this.provider,
        status: "error",
        response: "",
        durationMs: Date.now() - startedAt,
        error: crossReview ? "Falha na execucao restrita do Codex." : message
      };
    }
  }
}
