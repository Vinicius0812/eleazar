import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { hasExited, terminateProcessTree } from "../src/adapters/process-tree.js";
import { resolveDevCommands } from "../src/control-room/dev-commands.js";
import type { AutomationRun, AutomationView } from "../src/core/automations.js";
import type { ExecutionDetail, ExecutionHistoryPage, LocalProject, ProviderStatus } from "../src/core/control-room.js";
import { chooseProbeModel } from "../src/provider-probe.js";

/**
 * Manual smoke of the scheduled automations: the real host and the real interface over a disposable database and an empty
 * project. One automation waits for a real time, with a host restart before and another after it. Without --send-prompt it
 * targets Claude, whose account quota is never reported, so the host refuses the run before creating a task: no model is
 * called. With --send-prompt it is one restricted Codex turn, under the default quota reserve and without a retry; --lean
 * asks for the smaller context in that turn.
 */
const totalTimeoutMs = 8 * 60_000;
const runTimeoutMs = 4 * 60_000;
/** Time left for the restart before the scheduled minute. */
const leadMs = 60_000;
/** Longer than one tick of the scheduler (15 s). */
const afterTickMs = 20_000;

const { values } = parseArgs({ options: { "send-prompt": { type: "boolean" }, lean: { type: "boolean" }, model: { type: "string" }, "observe-minutes": { type: "string" }, json: { type: "boolean" } } });
const sendPrompt = values["send-prompt"] === true;
const lean = values.lean === true;
if (lean && !sendPrompt) throw new Error("--lean exige --send-prompt: só a chamada ao Codex usa o contexto reduzido.");
const observeMinutes = Number(values["observe-minutes"] ?? "10");
if (!Number.isInteger(observeMinutes) || observeMinutes < 0 || observeMinutes > 60) throw new Error("--observe-minutes deve ser um inteiro entre 0 e 60.");

const report = {
  schemaVersion: 1, ok: false, reason: null as string | null, detail: null as string | null, mode: sendPrompt ? "one_prompt" : "no_prompt",
  /** `leanRecorded` is what the execution event says was asked for; the agent does not confirm it. */
  lean, leanRecorded: null as boolean | null,
  uiUrl: null as string | null, scheduledAt: null as string | null, persistedAcrossRestart: false, noDuplicateAfterRestart: false,
  run: null as Pick<AutomationRun, "status" | "reasonCode" | "reason" | "provider" | "model" | "usage" | "quota"> | null,
  executions: null as number | null, projectUntouched: null as boolean | null, processesEnded: null as boolean | null, temporaryFolderRemoved: null as boolean | null
};

class Stop extends Error {
  constructor(readonly reason: string, detail: string) { super(detail); }
}
const say = (text: string) => console.error(`[smoke] ${text}`);
const expect = (condition: boolean, reason: string, detail: string) => { if (!condition) throw new Stop(reason, detail); };

const abort = new AbortController();
const { signal } = abort;
const onSignal = () => abort.abort(new Stop("interrupted", "Interrompido pelo operador."));
const children: Array<{ child: ChildProcess; graceful: boolean }> = [];
let base = "";

await smoke();
report.ok = report.reason === null;
if (values.json) console.log(JSON.stringify(report));
else {
  console.log(report.ok ? `Smoke de automações: aprovado (${sendPrompt ? "uma chamada ao Codex" : "sem chamada de modelo"}).` : `Smoke de automações: não aprovado (${report.reason}). ${report.detail ?? ""}`);
  console.log(JSON.stringify(report, null, 2));
}
process.exitCode = report.ok ? 0 : 1;

async function smoke(): Promise<void> {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const folder = await realpath(await mkdtemp(join(await realpath(tmpdir()), "eleazar-smoke-automations-")));
  const [project, state, temporary] = [join(folder, "project"), join(folder, "state"), join(folder, "tmp")];
  const timer = setTimeout(() => abort.abort(new Stop("timeout", `O limite de ${totalTimeoutMs / 60_000} min acabou.`)), totalTimeoutMs);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    for (const path of [project, state, temporary]) await mkdir(path);
    const [api, vite] = resolveDevCommands(root);
    const port = await freePort();
    // 4173 first: the everyday interface and its saved theme live in 5173. The API accepts only these two origins.
    const uiPort = await isFree(4173) ? 4173 : await isFree(5173) ? 5173 : null;
    if (uiPort === null) throw new Stop("ui_port_busy", "As portas 4173 e 5173 estão ocupadas. Feche uma delas.");
    base = `http://127.0.0.1:${port}/api/control-room`;
    const env = isolatedEnvironment(temporary);
    // Started in the disposable folder, so the custom providers of this checkout are not read either.
    const startHost = async () => {
      const child = launch(api!.command, [api!.args[0]!, join(root, "src", "control-room", "serve.ts")], state, { ...env,
        ELEAZAR_CONTROL_ROOM_PORT: String(port), ELEAZAR_CONTROL_ROOM_DATA_DIR: state, ELEAZAR_CONTROL_ROOM_WORKTREES: "off",
        ELEAZAR_CONTROL_ROOM_PR_POLL_SECONDS: "0", ELEAZAR_AGENT_TURN_TIMEOUT_MINUTES: "2" }, true);
      await ready(child, `${base}/host/status`);
      return child;
    };

    let host = await startHost();
    const ui = launch(vite!.command, vite!.args.map((arg) => arg === "5173" ? String(uiPort) : arg), vite!.cwd, { ...env, VITE_CONTROL_ROOM_API: base }, false);
    await ready(ui, `http://127.0.0.1:${uiPort}/`);
    report.uiUrl = `http://127.0.0.1:${uiPort}/#/automations`;
    say(`Host sintético: ${base}`);
    say(`Abra ${report.uiUrl} e confira nos temas claro e escuro. Não use "Executar agora" nem o chat: seriam ações suas neste host.`);

    const model = sendPrompt ? await announcedCodexModel() : null;
    const registered = await call<LocalProject>("/projects", { name: "Smoke sintético", path: project });
    const at = new Date(Math.ceil((Date.now() + leadMs) / 60_000) * 60_000);
    report.scheduledAt = at.toISOString();
    const pad = (value: number) => String(value).padStart(2, "0");
    const created = await call<AutomationView>("/automations", {
      name: "Smoke de automação", projectId: registered.id, directoryId: registered.directories[0]!.id,
      prompt: "Responda somente com a palavra OK. Não use ferramentas nem leia arquivos.", provider: sendPrompt ? "codex" : "claude", model, ...(lean ? { lean } : {}),
      schedule: { type: "once", date: `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`, time: `${pad(at.getHours())}:${pad(at.getMinutes())}`,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
      // The reserve (15%) and the refusal of an unknown quota keep their defaults.
      limits: { maxRunsPerDay: 1, maxConsecutiveFailures: 1 }
    });
    expect(created.status === "disabled", "created_active", "A automação deveria nascer desativada.");
    expect(created.limits.minQuotaPercent === 15 && !created.limits.allowUnverifiedQuota, "limits_changed", "Os limites padrão de cota mudaram. Revise o smoke antes de continuar.");
    expect(created.lean === lean, "wrong_context", "A automação não guardou a escolha de contexto pedida.");
    const path = `/automations/${created.id}`;
    const active = await call<AutomationView>(`${path}/activate`, {});
    expect(active.status === "active" && active.nextRunAt === report.scheduledAt, "wrong_schedule", "O próximo horário não é o agendado.");

    say("Reiniciando o host antes do horário.");
    await stopChild(host, true);
    host = await startHost();
    const restored = await call<AutomationView>(path);
    expect(Date.now() < at.getTime(), "restart_too_slow", "O host voltou depois do horário. Rode novamente.");
    expect(JSON.stringify(restored) === JSON.stringify(active) && (await runs(path)).length === 0, "not_persisted", "A automação voltou diferente depois do reinício.");
    report.persistedAcrossRestart = true;

    say(`Persistência confirmada. Aguardando ${at.toLocaleTimeString()}.`);
    const deadline = at.getTime() + runTimeoutMs;
    let history = await runs(path);
    while (!history[0]?.finishedAt) {
      expect(!hasExited(host), "host_ended", "O host encerrou antes do resultado.");
      expect(Date.now() < deadline, "run_timeout", "A execução não terminou no prazo.");
      await delay(2_000, undefined, { signal });
      history = await runs(path);
    }
    const run = history[0]!;
    const { status, reasonCode, reason, provider, usage, quota } = run;
    report.run = { status, reasonCode, reason, provider, model: run.model, usage, quota };
    report.executions = await executionCount();
    expect(history.length === 1 && run.trigger === "schedule" && run.scheduledAt === report.scheduledAt, "wrong_run", "O histórico não tem exatamente um disparo do horário agendado.");
    if (sendPrompt) {
      if (status === "skipped") throw new Stop("quota_blocked", `A proteção de cota recusou o disparo e nada foi enviado. ${reason ?? ""}`);
      expect(status === "completed" && provider === "codex" && run.model === model && run.executionId !== null, "run_failed", reason ?? "O resultado não é o esperado do Codex.");
      expect(quota?.verified === true, "quota_unverified", "O disparo não registrou uma cota confirmada.");
      const { execution, events, permissions } = await call<ExecutionDetail>(`/executions/${run.executionId}`);
      expect(report.executions === 1, "wrong_execution_count", "Deveria existir exatamente uma execução.");
      expect(execution.id === run.executionId && execution.taskId === run.taskId && execution.status === "completed" && execution.finishedAt !== null
        && execution.model === model && events.at(-1)?.kind === "completed", "wrong_execution", "O detalhe da execução não confirma o mesmo turno, modelo e encerramento.");
      const settings = events.find(({ kind }) => kind === "execution_settings")?.payload;
      report.leanRecorded = settings?.lean === true;
      expect(settings?.mode === "restricted", "not_restricted", "A execução não registrou o modo restrito.");
      expect(report.leanRecorded === lean, "wrong_context", "O evento da execução não registra a escolha de contexto pedida.");
      // The host does not record `permission_denied`; a refused tool shows up by its own call.
      expect(permissions.length === 0 && !events.some(({ kind }) => kind === "tool_call" || kind === "tool_call_update"), "tool_activity", "O agente tentou usar uma ferramenta.");
      expect(/\bOK\b/i.test(execution.output ?? ""), "unexpected_answer", "A resposta não contém OK.");
    } else {
      expect(status === "skipped" && reasonCode === "quota_unverified" && run.taskId === null && report.executions === 0, "not_blocked", "O disparo sem cota confirmada deveria ser recusado sem criar tarefa.");
    }

    say("Resultado registrado. Reiniciando para conferir duplicidade.");
    await stopChild(host, true);
    host = await startHost();
    await delay(afterTickMs, undefined, { signal });
    await assertNoDuplicate(path, run.id);
    report.noDuplicateAfterRestart = true;

    clearTimeout(timer);
    if (observeMinutes > 0) {
      await observe();
      // Ctrl+C also reaches the host, which then can no longer answer.
      if (!signal.aborted && !hasExited(host)) await assertNoDuplicate(path, run.id);
    }
  } catch (error) {
    const cause: unknown = signal.aborted ? signal.reason : error;
    report.reason = cause instanceof Stop ? cause.reason : "error";
    report.detail = cause instanceof Error ? cause.message : "Falha desconhecida.";
  } finally {
    clearTimeout(timer);
    for (const { child, graceful } of children) await stopChild(child, graceful).catch(() => {});
    report.processesEnded = children.every(({ child, graceful }) => hasExited(child) && (!graceful || child.exitCode === 0));
    report.projectUntouched = await readdir(project).then((items) => items.length === 0, () => null);
    // Only the folder created above.
    await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
    report.temporaryFolderRemoved = !existsSync(folder);
    if (!report.temporaryFolderRemoved) say(`Remova manualmente: ${folder}`);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  if (report.reason === null && !(report.processesEnded && report.projectUntouched && report.temporaryFolderRemoved)) {
    report.reason = "cleanup_failed";
    report.detail = "O fluxo passou, mas um processo, arquivo ou pasta temporária ficou para trás.";
  }
}

/** The options of this machine's Eleazar stay out, except the path of the Codex program. */
function isolatedEnvironment(temporary: string): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([name]) => {
    const key = name.toUpperCase();
    return key === "ELEAZAR_CODEX_PATH" || !(key.startsWith("ELEAZAR_") || key.startsWith("VITE_") || ["TEMP", "TMP", "TMPDIR"].includes(key));
  });
  return { ...Object.fromEntries(kept), TEMP: temporary, TMP: temporary, TMPDIR: temporary };
}

function launch(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, graceful: boolean): ChildProcess {
  signal.throwIfAborted();
  const child = spawn(command, args, { cwd, env, shell: false, windowsHide: true, detached: process.platform !== "win32",
    stdio: graceful ? ["ignore", "ignore", "inherit", "ipc"] : ["ignore", "ignore", "inherit"] });
  child.on("error", (error) => say(`Falha ao iniciar um processo: ${error.message}`));
  children.push({ child, graceful });
  return child;
}

/** The host ends by itself when its IPC channel closes. Its tree is ended by force only after the limit. */
async function stopChild(child: ChildProcess, graceful: boolean): Promise<void> {
  if (graceful) {
    if (child.connected) child.disconnect();
    for (let waited = 0; waited < 10_000 && !hasExited(child); waited += 100) await delay(100);
  }
  if (!hasExited(child)) await terminateProcessTree(child, { groupIsolated: process.platform !== "win32" });
}

async function ready(child: ChildProcess, url: string): Promise<void> {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline;) {
    expect(!hasExited(child), "start_failed", "Um processo encerrou ao iniciar. Veja a mensagem acima.");
    const response = await fetch(url, { signal }).catch(() => null);
    await response?.body?.cancel();
    if (response?.ok) return;
    await delay(250, undefined, { signal });
  }
  throw new Stop("start_timeout", "Um processo não respondeu em 30 s.");
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${base}${path}`, { signal, ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  const value = await response.json() as T & { error?: string };
  if (!response.ok) throw new Stop("api_error", `${path}: ${response.status} ${value.error ?? ""}`);
  return value;
}
// Declarations, not constants: the smoke starts before this point of the module is evaluated.
function runs(path: string): Promise<AutomationRun[]> { return call<AutomationRun[]>(`${path}/runs?limit=100`); }
async function executionCount(): Promise<number> { return (await call<ExecutionHistoryPage>("/executions?limit=200")).items.length; }

async function assertNoDuplicate(path: string, runId: string): Promise<void> {
  const [history, automation, executions] = [await runs(path), await call<AutomationView>(path), await executionCount()];
  expect(history.length === 1 && history[0]!.id === runId && executions === report.executions && automation.status === "disabled" && automation.nextRunAt === null,
    "duplicated", "O histórico, as execuções ou o estado mudaram depois do resultado.");
}

/** Opens a session without a prompt to read the announced models. The choice follows `eleazar probe`. */
async function announcedCodexModel(): Promise<string> {
  const codex = (await call<ProviderStatus[]>("/providers/codex/verify", {})).find(({ provider }) => provider === "codex")?.verification;
  if (!codex?.connected || codex.authenticated === false) throw new Stop("codex_unavailable", codex?.detail ?? "O Codex não está disponível.");
  const model = chooseProbeModel(codex.models, values.model);
  if (!model) {
    const announced = `Anunciados: ${codex.models.map(({ id }) => id).join(", ") || "nenhum"}`;
    throw values.model ? new Stop("model_not_announced", `O modelo ${values.model} não foi anunciado. ${announced}`)
      : new Stop("no_economical_model", `Nenhum modelo foi reconhecido como econômico. Escolha um com --model. ${announced}`);
  }
  say(`Modelo escolhido: ${model.id}`);
  return model.id;
}

async function observe(): Promise<void> {
  say(`Tudo conferido. A interface fica aberta por até ${observeMinutes} min. Pressione Enter para encerrar.`);
  // No terminal mode, so Ctrl+C is still delivered as a signal.
  const input = createInterface({ input: process.stdin, terminal: false });
  const done = new AbortController();
  const either = AbortSignal.any([signal, done.signal]);
  const waits = [delay(observeMinutes * 60_000, undefined, { signal: either }).catch(() => {})];
  if (process.stdin.isTTY) waits.push(input.question("", { signal: either }).then(() => {}, () => {}));
  await Promise.race(waits);
  done.abort();
  input.close();
}

async function isFree(port: number): Promise<boolean> { return await listenOnce(port) !== null; }
async function freePort(): Promise<number> {
  const port = await listenOnce(0);
  if (port === null) throw new Stop("no_port", "Nenhuma porta local livre.");
  return port;
}
function listenOnce(port: number): Promise<number | null> {
  return new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(null));
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => done(address && typeof address === "object" ? address.port : null));
    });
  });
}
