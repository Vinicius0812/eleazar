/**
 * Long run of the real desktop process, server and interface in the local Electron, with simulated agents and disposable
 * data. The server is ended on purpose in the first third; the memory is judged in the rest. No model is called.
 * `--goals` also runs goals through the real engine, with a simulated Claude, and cuts one in each crash.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

import { hasExited, terminateProcessTree } from "../src/adapters/process-tree.js";
import { goalCuts, goalExercises, GoalLab, inspectGoals, type GoalEvidence } from "./goal-lab.js";
import { crashTimes, createLab, descendants, expect, growth, inspectLab, integerOption, labEnvironment, LabFailure, LabHost, listProcesses, placeSimulatedClaude, portAvailable, projectsUntouched, readJournal, removeLab,
  repositoryRoot, survivors, waitFor, type LabEvidence, type Launched, type Scenario } from "./operations-lab.js";

const { values } = parseArgs({ options: { minutes: { type: "string" }, "sample-seconds": { type: "string" }, "task-seconds": { type: "string" }, crashes: { type: "string" },
  "max-growth-mb": { type: "string" }, goals: { type: "boolean" }, keep: { type: "boolean" }, verbose: { type: "boolean" }, json: { type: "boolean" } } });
const minutes = integerOption("minutes", values.minutes, 10, 5, 480);
const sampleMs = integerOption("sample-seconds", values["sample-seconds"], 30, 10, 300) * 1_000;
const taskMs = integerOption("task-seconds", values["task-seconds"], 20, 5, 600) * 1_000;
const crashes = integerOption("crashes", values.crashes, 1, 0, 10);
const maxGrowthMb = integerOption("max-growth-mb", values["max-growth-mb"], 150, 10, 2_000);
const withGoals = values.goals === true;
const planned = crashTimes(minutes, crashes);
// The supervisor gives up at the fourth end within 10 minutes; that limit is not what this run measures.
if (crashes > 1 && planned[0]! < 4 * 60_000) throw new Error(`Com ${crashes} quedas, use --minutes ${12 * (crashes + 1)} ou mais.`);
if (process.platform !== "win32") throw new Error("Este ensaio confere o aplicativo e os processos do Windows.");
/** Below this the growth is only reported. */
const conclusiveMinutes = 60;

interface AppSample { loads: number; rendererGone: number; unresponsive: number; serverExits: number; dialogs: number; serverBytes: number | null; processes: number; appBytes: number }
interface Sample { minute: number; appMb: number; serverMb: number | null; treeProcesses: number; treeMb: number; running: number }
const report = { formatVersion: 1, ok: false, reason: null as string | null, detail: null as string | null, minutes, crashesPlanned: crashes, crashesRecovered: 0, recoveryMs: [] as number[],
  commandsLeftAfterCrash: [] as number[], turnsStarted: 0, turnsCancelled: 0, goals: null as (GoalLab["counts"] & { evidence: GoalEvidence | null }) | null, app: null as AppSample | null,
  memory: { conclusive: minutes >= conclusiveMinutes, limitMb: maxGrowthMb, appGrowthMb: null as number | null, serverGrowthMb: null as number | null, processGrowth: null as number | null },
  samples: [] as Sample[], closeMs: null as number | null, evidence: null as LabEvidence | null, folderRemoved: null as boolean | null };

const abort = new AbortController();
const { signal } = abort;
const interrupt = () => abort.abort(new LabFailure("interrupted", "Interrompido pelo operador."));
process.on("SIGINT", interrupt);
const limit = setTimeout(() => abort.abort(new LabFailure("timeout", "O ensaio passou do limite.")), (minutes + 15) * 60_000);
const say = (text: string) => console.error(`[ensaio] ${text}`);
const toMb = (bytes: number) => Math.round(bytes / 1_048_576);

const stage = join(repositoryRoot, "apps", "desktop", "stage");
const electron = join(repositoryRoot, "apps", "desktop", "node_modules", "electron", "dist", "electron.exe");
const lab = createLab();
const link = join(lab.root, "resources", "runtime");
let app: ChildProcess | undefined;
let goals: GoalLab | undefined;

try {
  assertCurrentStage();
  // main.cjs has fixed ports. Whoever uses them is left alone.
  for (const port of [4173, 4317]) expect(await portAvailable(port), "port_busy", `A porta ${port} está em uso. Feche o Eleazar aberto e repita.`);
  mkdirSync(join(lab.root, "resources"));
  symlinkSync(stage, link, "junction");
  if (withGoals) placeSimulatedClaude(lab);

  const child = app = spawn(electron, [join(repositoryRoot, "scripts", "endurance-electron.cjs"), lab.data, join(lab.root, "resources")], { cwd: lab.root, env: labEnvironment(lab, withGoals),
    stdio: ["ignore", "ignore", values.verbose ? "inherit" : "ignore", "ipc"] });
  const ask = commander(child);
  const api = new LabHost(4317, lab, signal);
  await waitFor(async () => await api.instance() !== null && (await ask<AppSample>("sample").catch(() => null))?.loads === 1, 90_000, "app_timeout", "O aplicativo não ficou pronto em 90 s.", signal);
  await ask("mark");
  await api.prepare();
  if (withGoals) {
    goals = new GoalLab(api, lab);
    await goals.prepare();
    await goals.reserveSlot();
  }
  say(`Aplicativo pronto. ${minutes} min, ${crashes} queda(s) provocada(s). Não use nem feche a janela.`);

  const startedAt = Date.now();
  const pending = planned.map((at) => startedAt + at);
  let [nextSample, nextTask, cycle] = [startedAt, startedAt, 0];
  while (Date.now() < startedAt + minutes * 60_000) {
    if (pending[0] !== undefined && Date.now() >= pending[0]) {
      pending.shift();
      await crash(api, ask);
    }
    if (Date.now() >= nextTask) {
      nextTask = Date.now() + taskMs;
      await activity(api, cycle += 1);
      // One short goal every third cycle, one kind after the other. It ends before the loop goes on.
      if (goals && cycle % 3 === 0) await goals.exercise(goalExercises[(cycle / 3 - 1) % goalExercises.length]!);
    }
    if (Date.now() >= nextSample) {
      nextSample = Date.now() + sampleMs;
      await sample(api, ask, child, startedAt);
    }
    await delay(500, undefined, { signal });
  }

  // The last exit happens with work in progress, by the same path of the operator.
  await goals?.hold();
  const last = await api.fillQueue();
  const closingAt = Date.now();
  await ask("quit");
  await waitFor(() => hasExited(child), 30_000, "close_timeout", "O aplicativo não encerrou.", signal);
  report.closeMs = Date.now() - closingAt;
  expect(child.exitCode === 0, "close_code", `O aplicativo encerrou com o código ${child.exitCode}.`);
  await delay(1_000);
  const left = survivors(await listProcesses(), readJournal(lab.journal));
  expect(left.agents + left.commands === 0, "close_left_process", "O encerramento deixou um agente ou comando aberto.");
  expect(api.promptsOf(last) === 3, "prompt_after_close", "Um turno em espera foi enviado durante o encerramento.");

  report.evidence = inspectLab(lab);
  if (goals) report.goals = { ...goals.counts, evidence: inspectGoals(lab) };
  const problems = [...report.evidence.problems, ...report.goals?.evidence?.problems ?? []];
  expect(!problems.length, "evidence_differs", `Divergências: ${problems.join(", ")}.`);
  expect(projectsUntouched(lab) && (!goals || await goals.repositoryUntouched()),"project_changed", "Um projeto sintético foi alterado.");
  judgeMemory();
} catch (error) {
  const cause: unknown = signal.aborted ? signal.reason : error;
  report.reason = cause instanceof LabFailure ? cause.reason : "error";
  report.detail = cause instanceof LabFailure ? cause.message : `Falha inesperada (${cause instanceof Error ? cause.name : "desconhecida"}).`;
  if (goals) report.goals ??= { ...goals.counts, evidence: null };
  if (values.verbose) console.error(cause);
} finally {
  clearTimeout(limit);
  process.off("SIGINT", interrupt);
  // Only the app started above: first by its own exit, then by its own handle.
  if (app && !hasExited(app)) {
    if (app.connected) app.disconnect();
    for (let waited = 0; waited < 20_000 && !hasExited(app); waited += 250) await delay(250);
    if (!hasExited(app)) await terminateProcessTree(app).catch(() => undefined);
  }
  // The link goes first and alone: `stage` belongs to the repository. `removeLab` refuses while it exists.
  try { unlinkSync(link); } catch { /* it was never created, or removeLab reports it */ }
  if (values.keep) say(`Pasta sintética mantida: ${lab.root}`);
  else report.folderRemoved = removeLab(lab);
}
if (report.reason === null && report.folderRemoved === false) report.reason = "cleanup_failed";
report.ok = report.reason === null;
console.log(values.json ? JSON.stringify(report) : `${report.ok ? "Aprovado" : `Não aprovado: ${report.reason}`}\n${JSON.stringify(report, null, 2)}`);
process.exitCode = report.ok ? 0 : 1;

/** An old build would validate another version. */
function assertCurrentStage(): void {
  expect(existsSync(electron), "electron_missing", "Execute npm --prefix apps/desktop ci.");
  const built = [join(stage, "package.json"), join(repositoryRoot, "dist", "src", "control-room", "serve.js"), join(repositoryRoot, "apps", "control-room", "dist", "index.html")];
  const newest = (path: string): number => readdirSync(path, { recursive: true, withFileTypes: true }).filter((item) => item.isFile())
    .reduce((latest, item) => Math.max(latest, statSync(join(item.parentPath, item.name)).mtimeMs), 0);
  const time = (path: string) => existsSync(path) ? statSync(path).mtimeMs : 0;
  const [server, ui] = [newest(join(repositoryRoot, "src")), newest(join(repositoryRoot, "apps", "control-room", "src"))];
  expect(time(built[1]!) >= server && time(built[2]!) >= ui && time(built[0]!) >= Math.max(time(built[1]!), time(built[2]!)), "stage_outdated",
    "Gere os arquivos atuais: npm run build; npm --prefix apps/control-room run build; node apps/desktop/stage.mjs");
}

function commander(child: ChildProcess) {
  const waiting = new Map<number, (reply: { value?: unknown; failed?: boolean }) => void>();
  let nextId = 0;
  const end = () => { for (const settle of waiting.values()) settle({ failed: true }); };
  child.once("error", end);
  child.once("exit", end);
  child.on("message", (received) => {
    const message = received as { id?: number; event?: string; value?: unknown; failed?: boolean };
    if (message.event === "fatal") abort.abort(new LabFailure("app_failed", "O aplicativo informou uma falha. Repita com --keep e leia logs/desktop.log na pasta mantida."));
    else if (message.id !== undefined) waiting.get(message.id)?.(message);
  });
  return async <T = unknown>(command: "mark" | "page" | "sample" | "crash" | "quit"): Promise<T> => {
    expect(!hasExited(child) && child.connected, "app_ended", "O aplicativo encerrou antes do fim do ensaio.");
    const id = nextId += 1;
    const reply = await new Promise<{ value?: unknown; failed?: boolean }>((settle) => {
      const timer = setTimeout(() => settle({ failed: true }), 20_000);
      waiting.set(id, (value) => { clearTimeout(timer); settle(value); });
      child.send({ id, command }, (error) => { if (error) settle({ failed: true }); });
    });
    waiting.delete(id);
    expect(!reply.failed, "app_no_answer", `O aplicativo não respondeu a ${command}.`);
    return reply.value as T;
  };
}

/** Up to three turns in free projects. Every sixth cycle also cancels one that has a simulated command. */
async function activity(api: LabHost, cycle: number): Promise<void> {
  const idle = (await api.idleProjects()).slice(0, 3);
  const scenarios: Scenario[] = cycle % 6 === 0 ? ["tree", "short", "stream"] : ["short", "stream", "short"];
  let cancelled: Launched | undefined;
  for (const [index, project] of idle.entries()) {
    const launched = await api.launch(project, scenarios[index]!);
    report.turnsStarted += 1;
    if (scenarios[index] === "tree") cancelled = launched;
  }
  if (!cancelled) return;
  const own = cancelled;
  await waitFor(() => api.promptsOf([own]) === 1, 30_000, "turn_not_sent", "Um turno simulado não chegou ao agente.", signal);
  await api.cancel(own);
  report.turnsCancelled += 1;
}

async function crash(api: LabHost, ask: ReturnType<typeof commander>): Promise<void> {
  const cut = await goals?.beginCut(goalCuts[report.crashesRecovered % goalCuts.length]!);
  const tasks = await api.fillQueue();
  const previous = await api.instance();
  const at = Date.now();
  expect(await ask<boolean>("crash"), "crash_failed", "O servidor do ensaio não pôde ser encerrado.");
  await waitFor(async () => { const now = await api.instance(); return now !== null && now !== previous; }, 60_000, "not_recovered", "O servidor não voltou em 60 s.", signal);
  report.recoveryMs.push(Date.now() - at);
  const page = await ask<{ kept: boolean; instance: string }>("page");
  expect(page.kept && page.instance === await api.instance(), "page_not_reconnected", "A página foi recarregada ou não alcança o servidor novo.");
  report.commandsLeftAfterCrash.push((await api.checkRecovery(tasks, at)).commandsLeft);
  if (cut) await goals!.checkCut(cut);
  report.crashesRecovered += 1;
  say(`Queda ${report.crashesRecovered} recuperada em ${report.recoveryMs.at(-1)} ms.`);
}

async function sample(api: LabHost, ask: ReturnType<typeof commander>, child: ChildProcess, startedAt: number): Promise<void> {
  const state = await ask<AppSample>("sample");
  report.app = state;
  expect(state.rendererGone === 0 && state.loads === 1, "renderer_failed", "A página caiu ou foi recarregada.");
  expect(state.serverExits === report.crashesRecovered, "server_crashed", "O servidor encerrou sem ser parte do ensaio.");
  const tree = descendants(await listProcesses(), child.pid!);
  const item: Sample = { minute: Math.round((Date.now() - startedAt) / 6_000) / 10, appMb: toMb(state.appBytes), serverMb: state.serverBytes === null ? null : toMb(state.serverBytes),
    treeProcesses: tree.length, treeMb: toMb(tree.reduce((sum, { bytes }) => sum + bytes, 0)), running: await api.running() };
  report.samples.push(item);
  say(`${item.minute} min: aplicativo ${item.appMb} MB, servidor ${item.serverMb ?? "?"} MB, ${item.treeProcesses} processos, ${item.running} em execução.`);
}

function judgeMemory(): void {
  const steady = report.samples.filter(({ minute }) => minute >= minutes / 3);
  const { memory } = report;
  memory.appGrowthMb = growth(steady.map(({ appMb }) => appMb));
  memory.serverGrowthMb = growth(steady.flatMap(({ serverMb }) => serverMb ?? []));
  // Turns come and go, so the count is compared by its medians too.
  memory.processGrowth = growth(steady.map(({ treeProcesses, running }) => treeProcesses - running));
  if (!memory.conclusive) return say(`Crescimento de memória só informativo: use --minutes ${conclusiveMinutes} ou mais para avaliar.`);
  expect(memory.appGrowthMb !== null && memory.serverGrowthMb !== null, "memory_unknown", "Faltaram amostras de memória.");
  expect(Math.max(memory.appGrowthMb, memory.serverGrowthMb) <= maxGrowthMb, "memory_growth", `A memória cresceu mais de ${maxGrowthMb} MB no trecho estável.`);
  expect((memory.processGrowth ?? 0) <= 3, "process_growth", "O número de processos cresceu no trecho estável.");
}
