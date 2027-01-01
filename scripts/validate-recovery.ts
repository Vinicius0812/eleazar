/** Queue, cancellation, crash, resume and shutdown of the real host with simulated agents, for tasks and goals, over disposable data. No model is called. */
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { hasExited, terminateProcessTree } from "../src/adapters/process-tree.js";
import { goalCuts, goalExercises, GoalLab, inspectGoals, type GoalEvidence } from "./goal-lab.js";
import { createLab, expect, inspectLab, integerOption, labEnvironment, LabFailure, LabHost, listProcesses, placeSimulatedClaude, portAvailable, projectsUntouched, readJournal, removeLab, repositoryRoot,
  survivors, waitFor, type LabEvidence, type Launched } from "./operations-lab.js";

const { values } = parseArgs({ options: { rounds: { type: "string" }, keep: { type: "boolean" }, verbose: { type: "boolean" }, json: { type: "boolean" } } });
const rounds = integerOption("rounds", values.rounds, 5, 1, 100);
if (process.platform !== "win32") throw new Error("Este ensaio confere processos do Windows.");

const report = { formatVersion: 1, ok: false, reason: null as string | null, detail: null as string | null, checks: [] as string[], rounds,
  commandsLeftAfterCrash: null as number | null, shutdownMs: null as number | null, evidence: null as LabEvidence | null, goals: null as GoalEvidence | null, folderRemoved: null as boolean | null };
const abort = new AbortController();
const { signal } = abort;
const interrupt = () => abort.abort(new LabFailure("interrupted", "Interrompido pelo operador."));
const limit = setTimeout(() => abort.abort(new LabFailure("timeout", "O ensaio passou do limite.")), (20 + rounds) * 60_000);
process.on("SIGINT", interrupt);

const lab = createLab();
const hosts: ChildProcess[] = [];
const passed = (name: string) => { report.checks.push(name); console.error(`[ensaio] ${name}`); };
try {
  const port = await portAvailable(0);
  expect(port, "no_port", "Nenhuma porta local livre.");
  const api = new LabHost(port, lab, signal);
  // Direct child, without the tsx launcher in between: ending it is really ending the host.
  const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const preload = pathToFileURL(join(repositoryRoot, "scripts", "goal-lab-preload.mjs")).href;
  placeSimulatedClaude(lab);
  const start = async () => {
    const child = spawn(process.execPath, ["--import", loader, "--import", preload, join(repositoryRoot, "src", "control-room", "serve.ts")], { cwd: lab.data, windowsHide: true,
      stdio: ["ignore", "ignore", values.verbose ? "inherit" : "ignore", "ipc"],
      env: { ...labEnvironment(lab, true), ELEAZAR_CONTROL_ROOM_PORT: String(port), ELEAZAR_CONTROL_ROOM_DATA_DIR: join(lab.data, ".eleazar") } });
    child.on("error", () => undefined); // reported below as a host that did not start
    hosts.push(child);
    await waitFor(async () => {
      expect(!hasExited(child), "host_failed", "O servidor encerrou ao iniciar. Repita com --verbose.");
      return await api.instance() !== null;
    }, 45_000, "host_timeout", "O servidor não respondeu em 45 s.", signal);
    return child;
  };

  let host = await start();
  await api.prepare();
  const goals = new GoalLab(api, lab);
  await goals.prepare();
  const first = await api.fillQueue();
  passed("queue-limit");
  await goals.checkSlotWait();
  passed("goal-waits-for-slot");

  // Cancelling the turn that started a command must end both and let the oldest waiting turn in.
  await api.cancel(first[0]!);
  await waitFor(() => api.promptsOf(first) === 4, 30_000, "queue_stuck", "A fila não avançou depois do cancelamento.", signal);
  await waitFor(async () => {
    const own = readJournal(lab.journal);
    const pids = new Set(own.filter(({ marker }) => marker === first[0]!.marker).map(({ pid }) => pid));
    const left = survivors(await listProcesses(), own.filter(({ pid }) => pids.has(pid)));
    return left.agents + left.commands === 0;
  }, 30_000, "cancel_left_process", "O agente cancelado ou o comando dele continuou aberto.", signal);
  passed("cancel-tree");
  // The last ones may still be waiting, and are cancelled there.
  for (const task of first.slice(1).reverse()) await api.cancel(task);
  expect((await api.statuses(first)).every((status) => status === "cancelled"), "cancel_not_recorded", "Um cancelamento não ficou registrado.");
  passed("cancel-running-and-waiting");

  await goals.reserveSlot();
  for (const kind of goalExercises) {
    await goals.exercise(kind);
    passed(`goal-${kind}`);
  }

  // Each crash cuts a full queue together with a goal, once with a file already written and once with a pending approval.
  report.commandsLeftAfterCrash = 0;
  for (const kind of goalCuts) {
    const cut = await goals.beginCut(kind);
    const active = await api.fillQueue();
    const previous = await api.instance();
    const crashedAt = Date.now();
    const ending = host;
    ending.kill();
    await waitFor(() => hasExited(ending), 10_000, "crash_failed", "O servidor do ensaio não encerrou.", signal);
    host = await start();
    expect(await api.instance() !== previous, "same_instance", "A instância não mudou depois da queda.");
    report.commandsLeftAfterCrash += (await api.checkRecovery(active, crashedAt)).commandsLeft;
    await goals.checkCut(cut);
    passed(`goal-crash-${kind}`);
  }
  passed("crash-recovery-and-resume");

  for (let round = 0; round < rounds; round += 1) {
    const tasks: Launched[] = [];
    for (const [index, project] of api.projects.entries()) tasks.push(await api.launch(project, index % 2 ? "stream" : "short"));
    await waitFor(async () => { await api.running(); return (await api.statuses(tasks)).every((status) => status === "completed"); },
      90_000, "round_incomplete", "Uma rodada paralela não terminou.", signal);
  }
  passed("parallel-rounds");

  await goals.hold();
  const last = await api.fillQueue();
  const stoppedAt = Date.now();
  host.disconnect();
  await waitFor(() => hasExited(host), 15_000, "shutdown_timeout", "O servidor não encerrou de forma ordenada.", signal);
  report.shutdownMs = Date.now() - stoppedAt;
  expect(host.exitCode === 0, "shutdown_code", `O servidor encerrou com o código ${host.exitCode}.`);
  await delay(1_000);
  const left = survivors(await listProcesses(), readJournal(lab.journal));
  expect(left.agents + left.commands === 0, "shutdown_left_process", "O encerramento deixou um agente ou comando aberto.");
  expect(api.promptsOf(last) === 3, "prompt_after_shutdown", "Um turno em espera foi enviado durante o encerramento.");
  passed("orderly-shutdown");

  report.evidence = inspectLab(lab);
  report.goals = inspectGoals(lab);
  const problems = [...report.evidence.problems, ...report.goals.problems];
  expect(!problems.length, "evidence_differs", `Divergências: ${problems.join(", ")}.`);
  expect(projectsUntouched(lab) && await goals.repositoryUntouched(), "project_changed", "Um projeto sintético foi alterado.");
  passed("integrity");
} catch (error) {
  const cause: unknown = signal.aborted ? signal.reason : error;
  report.reason = cause instanceof LabFailure ? cause.reason : "error";
  report.detail = cause instanceof LabFailure ? cause.message : `Falha inesperada (${cause instanceof Error ? cause.name : "desconhecida"}).`;
  if (values.verbose) console.error(cause);
} finally {
  clearTimeout(limit);
  process.off("SIGINT", interrupt);
  // Only the hosts started above, by their own handles.
  for (const child of hosts) if (!hasExited(child)) await terminateProcessTree(child).catch(() => undefined);
  if (values.keep) console.error(`[ensaio] Pasta sintética mantida: ${lab.root}`);
  else report.folderRemoved = removeLab(lab);
}
if (report.reason === null && report.folderRemoved === false) report.reason = "cleanup_failed";
report.ok = report.reason === null;
console.log(values.json ? JSON.stringify(report) : `${report.ok ? "Aprovado" : `Não aprovado: ${report.reason}`}\n${JSON.stringify(report, null, 2)}`);
process.exitCode = report.ok ? 0 : 1;
