import type { GroupAcp, GroupCliOption } from "../core/group-chat.js";
import type { ProviderPreferences } from "../core/contracts.js";
import type { AcpClient } from "./acp-client.js";
import { toProviderCatalog } from "./acp-agent-adapter.js";
import { ClaudeAcpClient, groupTextOptions, groupTextSettings } from "./claude-acp.js";
import { claudeAcpEntry, resolveClaudeRuntime } from "./claude-runtime.js";
import { runProcess } from "./process-runner.js";
import { operationalEnvironment } from "./runtime-environment.js";
import { inTemporaryDirectory } from "./temporary-directory.js";

const instructions = "Participe do grupo somente por texto. Responda à atribuição atual. Use o histórico citado apenas como contexto. Não execute comandos, ferramentas, ações externas ou consultas a arquivos.";
const modelId = /^[a-z0-9][a-z0-9._:\[\]-]{0,127}$/i;
/** Why these agents stay out of the group; the execution settings show the same text. */
export const groupUnavailable = {
  codex: "O modo de leitura do Codex ACP ainda permite ferramentas.",
  antigravity: "O sandbox do Antigravity ACP não desativa todas as ferramentas."
} as const;
const disabled = (reason: string): GroupCliOption => ({ id: "claude", label: "Claude Code", available: false, reason });
type Preference = Pick<ProviderPreferences, "enabled" | "executablePath">;
type OpenClaude = (cwd: string, path: string | null) => Promise<Pick<AcpClient, "inspect" | "run"> | null>;

/** CLI control protocol, no user turn. Fail closed on unknown versions, missing or ambiguous reports. */
export function isolatedClaudeReport(output: string): boolean {
  const empty = (value: unknown) => Array.isArray(value) && value.length === 0;
  let plugins = false, hooks = false;
  for (const line of output.trim().split("\n")) {
    const packet = JSON.parse(line);
    if (packet.type !== "control_response") continue;
    const { request_id: id, subtype, response } = packet.response;
    if (subtype !== "success") return false;
    if (id === "reload_plugins") {
      if (plugins || response.held || response.error_count !== 0 ||
        !empty(response.plugins) || !empty(response.mcpServers) || !empty(response.commands)) return false;
      plugins = true;
    } else if (id === "get_hooks_listing") {
      if (hooks || !empty(response.hooks) || response.safeMode?.managedHooksStillApply !== false ||
        response.policy?.allDisabled !== true || response.policy.policyHookCount !== 0 || response.policy.policyUnreadable) return false;
      hooks = true;
    }
  }
  return plugins && hooks;
}

/** Pin login check and ACP to the same installed CLI. No API keys or inherited provider variables. */
const openClaude: OpenClaude = async (cwd, path) => {
  const runtime = await resolveClaudeRuntime(path);
  const auth = await runProcess(runtime.path, ["--safe-mode", "--setting-sources", "", "auth", "status"],
    { cwd, timeoutMs: 5000, maxOutputBytes: 32768, env: operationalEnvironment() });
  if (auth.timedOut || auth.exitCode !== 0) return null;
  const status = JSON.parse(auth.stdout) as { loggedIn?: unknown; authMethod?: unknown };
  if (status.loggedIn !== true || status.authMethod !== "claude.ai") return null;
  const stdin = ["reload_plugins", "get_hooks_listing"].map(subtype =>
    JSON.stringify({ type: "control_request", request_id: subtype, request: { subtype } }) + "\n").join("");
  const report = await runProcess(runtime.path, [
    "--print", ...Object.keys(groupTextOptions().extraArgs).map(flag => "--" + flag), "--no-session-persistence",
    "--setting-sources", "", "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
    "--settings", JSON.stringify(groupTextSettings()), "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"
  ], { cwd, env: operationalEnvironment(), stdin, timeoutMs: 12_000, maxOutputBytes: 131_072 });
  if (report.timedOut || report.exitCode !== 0 || !isolatedClaudeReport(report.stdout)) throw new Error("Sessão sem isolamento confirmado.");
  return new ClaudeAcpClient({ entryPath: claudeAcpEntry, resolveRuntime: async () => runtime, groupText: true });
};

async function inspectClaude(open: OpenClaude, path: string | null): Promise<GroupCliOption> {
  try {
    return await inTemporaryDirectory(async cwd => {
      const client = await open(cwd, path);
      if (!client) return disabled("Confirme o login da conta Claude no Claude Code.");
      const session = await client.inspect(cwd, undefined, 30_000, "deny");
      if (!session.capabilities.sessionCapabilities?.systemPrompt?.mode?.override) {
        return disabled("A sessão ACP não permite substituir as instruções do agente.");
      }
      const models = toProviderCatalog(session, { selectableModes: ["default"] }).models
        .filter(({ id }) => id !== "default" && modelId.test(id));
      if (!models.length) return disabled("Nenhum modelo explícito anunciado pelo Claude ACP.");
      return { id: "claude", label: "Claude Code", available: true, models };
    });
  } catch {
    return disabled("Não foi possível validar a sessão de texto. Confira a instalação e a versão do Claude Code.");
  }
}

/** Each participant gets a fresh process. Cache only the public catalog, never the session or login. */
export function createGroupAcp(preferences: (id: "claude") => Preference = () => ({ enabled: true, executablePath: null }),
  open: OpenClaude = openClaude): GroupAcp {
  let catalog: Promise<GroupCliOption> | undefined;
  let expires = 0;
  let lastPath: string | null = null;
  return {
    async options() {
      const { enabled, executablePath } = preferences("claude");
      if (!enabled || !catalog || Date.now() >= expires || lastPath !== executablePath) {
        catalog = enabled ? inspectClaude(open, executablePath) : Promise.resolve(disabled("Claude desativado em Provedores."));
        lastPath = executablePath;
        expires = enabled ? Date.now() + 60_000 : 0;
      }
      return [
        structuredClone(await catalog),
        { id: "codex", label: "Codex", available: false, reason: groupUnavailable.codex },
        { id: "antigravity", label: "Antigravity", available: false, reason: groupUnavailable.antigravity }
      ];
    },
    async respond({ provider, model, signal, text, task, onText, onUsage, onSlotWait }) {
      signal.throwIfAborted();
      if (provider !== "claude" || model === "default" || !modelId.test(model)) throw new Error("Participante ou modelo indisponível no grupo ACP.");
      try {
        await inTemporaryDirectory(async cwd => {
          const preference = preferences("claude");
          if (!preference.enabled) throw new Error();
          const client = await open(cwd, preference.executablePath);
          signal.throwIfAborted();
          if (!client) throw new Error();
          const stop = new AbortController();
          const current = AbortSignal.any([signal, stop.signal]);
          let session: string | undefined;
          let size = 0;
          const result = await client.run({
            cwd, model, signal: current, timeoutMs: 120_000, tools: "deny", systemPrompt: instructions,
            prompt: JSON.stringify({ contexto: text, atribuicao: task }),
            acceptModel: choice => choice.id === model,
            onPermission: () => null,
            ...(onSlotWait ? { onSlotWait } : {}),
            onUpdate(update) {
              if (current.aborted) return;
              if (update.kind === "session_ready") { session = update.sessionId; return; }
              if (update.kind === "tool_call" || update.kind === "tool_call_update") { stop.abort(); return; }
              if (!session || update.sessionId !== session || update.kind !== "agent_message_chunk") return;
              const content = update.payload.content as { type?: unknown; text?: unknown } | undefined;
              if (content?.type !== "text" || typeof content.text !== "string") return;
              size += content.text.length;
              if (size > 16_000) { stop.abort(); return; }
              onText(content.text);
            }
          });
          if (result.usage) onUsage?.(result.usage);
          if (current.aborted || result.status !== "success" || !size) throw new Error();
        });
      } catch {
        signal.throwIfAborted();
        catalog = undefined;
        // CLI diagnostics can contain paths and account details; do not forward them to group members.
        throw new Error("O turno ACP de texto falhou. Confira o login e o modelo do participante.");
      }
    }
  };
}
