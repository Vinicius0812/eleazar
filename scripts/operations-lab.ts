import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

import { findOnPath } from "../src/adapters/executable-path.js";
import { runProcess } from "../src/adapters/process-runner.js";
import type { ControlRoomHostInfo } from "../src/core/control-room-host.js";
import type { ControlRoomTask, ExecutionHistoryPage, LocalProject } from "../src/core/control-room.js";

/** Shared by the recovery and endurance validations: disposable folders, the simulated agent and the evidence they compare. */
export const labProviderId = "sim-ensaio";
export const labLimit = 3;
const folderPrefix = "eleazar-ensaio-";
export const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Carries a code for the report; the text never has the output of a process. */
export class LabFailure extends Error {
  constructor(readonly reason: string, detail: string) { super(detail); }
}
export function expect(condition: unknown, reason: string, detail: string): asserts condition {
  if (!condition) throw new LabFailure(reason, detail);
}

export interface LabFolders { root: string; data: string; home: string; temporary: string; journal: string; projects: string[] }
export function createLab(projects = 5): LabFolders {
  // The native path has no short names such as VINCIU~1, which the scope of a goal refuses.
  const root = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), folderPrefix)));
  const lab = { root, data: join(root, "data"), home: join(root, "home"), temporary: join(root, "tmp"), journal: join(root, "journal"),
    projects: Array.from({ length: projects }, (_, index) => join(root, `project-${index + 1}`)) };
  for (const path of [lab.data, lab.home, lab.temporary, lab.journal, ...lab.projects]) mkdirSync(path);
  for (const path of lab.projects) writeFileSync(join(path, "exemplo.txt"), "Conteúdo sintético.\n");
  // `serve.ts` reads its extra providers from the folder where it is started.
  mkdirSync(join(lab.data, ".eleazar"));
  writeFileSync(join(lab.data, ".eleazar", "providers.json"), JSON.stringify({ providers: [labProvider(lab.journal)] }));
  return lab;
}
export function labProvider(journal: string) {
  return { id: labProviderId, label: "Agente simulado", executable: process.execPath, args: [join(repositoryRoot, "scripts", "simulated-agent.mjs"), "--journal", journal],
    versionArgs: [join(repositoryRoot, "scripts", "simulated-agent.mjs"), "--version"], requiredMode: "ask", loginCommand: "nenhum", loginHint: "Agente local de teste, sem conta.",
    sessionConfirmsLogin: true };
}
/** Only a folder made by `createLab`, and only after any link inside it is gone. */
export function removeLab({ root }: LabFolders): boolean {
  if (dirname(root) !== realpathSync.native(tmpdir()) || !root.includes(folderPrefix)) return false;
  if (lstatSync(join(root, "resources", "runtime"), { throwIfNoEntry: false })) return false;
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* Reported below. */ }
  return !existsSync(root);
}

/** System variables only. The profile folders are empty, so no real CLI, login, key or option of this machine is found. */
export function labEnvironment(lab: LabFolders, goals = false): NodeJS.ProcessEnv {
  const names = ["SystemRoot", "windir", "SystemDrive", "ComSpec", "PATHEXT", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS"];
  const system = process.env.SystemRoot ?? "C:\\Windows";
  const git = findOnPath("git");
  return { ...Object.fromEntries(names.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]]])),
    PATH: [join(system, "System32"), system, ...(git ? [dirname(git)] : [])].join(";"),
    USERPROFILE: lab.home, HOME: lab.home, APPDATA: lab.home, LOCALAPPDATA: lab.home, TEMP: lab.temporary, TMP: lab.temporary,
    // Goals only write in worktrees. The folders of the simulated tasks have no Git, so they stay direct either way.
    ...(goals ? { ELEAZAR_LAB_JOURNAL: lab.journal } : { ELEAZAR_CONTROL_ROOM_WORKTREES: "off" }),
    ELEAZAR_CONTROL_ROOM_PR_POLL_SECONDS: "0", ELEAZAR_AGENT_TURN_TIMEOUT_MINUTES: "10" };
}
/** Lets the host find a Claude CLI in the empty profile. It is only a text: without the preload of the goals it cannot run. */
export function placeSimulatedClaude(lab: LabFolders): void {
  const folder = join(lab.home, ".local", "bin");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, process.platform === "win32" ? "claude.exe" : "claude"), "Marcador do ensaio do Eleazar.\n");
}

export async function waitFor(check: () => Promise<unknown> | unknown, ms: number, reason: string, detail: string, signal: AbortSignal): Promise<void> {
  for (const deadline = Date.now() + ms; ;) {
    signal.throwIfAborted();
    if (await check()) return;
    expect(Date.now() < deadline, reason, detail);
    await delay(250, undefined, { signal });
  }
}

export interface Launched { taskId: string; marker: string; projectId: string }
export type Scenario = "short" | "stream" | "hold" | "tree";
type Item = ExecutionHistoryPage["items"][number]["execution"];

export class LabHost {
  projects: LocalProject[] = [];
  constructor(private readonly port: number, private readonly lab: LabFolders, readonly signal: AbortSignal) {}

  #fetch(path: string, body?: unknown): Promise<Response> {
    return fetch(`http://127.0.0.1:${this.port}/api/control-room${path}`, { signal: AbortSignal.any([this.signal, AbortSignal.timeout(20_000)]),
      ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  }
  /** True only for a conflict: any other failure is not the refusal expected. */
  async refused(path: string, body: unknown): Promise<boolean> {
    const response = await this.#fetch(path, body);
    await response.arrayBuffer();
    return response.status === 409;
  }
  async call<T>(path: string, body?: unknown): Promise<T> {
    const response = await this.#fetch(path, body);
    const value = await response.json() as T & { error?: string };
    expect(response.ok, "api_error", `A API respondeu ${response.status} em ${path.split("?")[0]!.replace(/[\w-]{20,}/g, ":id")}.`);
    return value;
  }
  /** Null while nothing answers. */
  instance(): Promise<string | null> { return this.call<ControlRoomHostInfo>("/host/status").then(({ instanceId }) => instanceId, () => null); }

  async prepare(): Promise<void> {
    await this.call("/execution-limits", { global: labLimit, providers: { [labProviderId]: labLimit } });
    for (const [index, path] of this.lab.projects.entries()) this.projects.push(await this.call<LocalProject>("/projects", { name: `Sintético ${index + 1}`, path }));
  }
  async launch(project: LocalProject, scenario: Scenario): Promise<Launched> {
    const marker = randomUUID();
    const task = await this.call<ControlRoomTask & { executionError?: string }>("/tasks", { projectId: project.id, title: "Ensaio sintético", prompt: `[ensaio:${scenario}:${marker}]`,
      kind: "research", execute: { provider: labProviderId } });
    expect(!task.executionError, "launch_failed", "O host recusou uma tarefa simulada em um projeto livre.");
    return { taskId: task.id, marker, projectId: project.id };
  }
  async execution(taskId: string): Promise<Item> {
    const { items } = await this.call<ExecutionHistoryPage>(`/executions?limit=10&taskId=${encodeURIComponent(taskId)}`);
    expect(items[0], "execution_missing", "Uma tarefa iniciada não tem execução registrada.");
    return items[0].execution;
  }
  statuses(tasks: readonly Launched[]): Promise<string[]> { return Promise.all(tasks.map(async ({ taskId }) => (await this.execution(taskId)).status)); }
  /** Running executions among the newest 200, which always include the active ones here. */
  async running(): Promise<number> {
    const { items } = await this.call<ExecutionHistoryPage>("/executions?limit=200");
    const running = items.filter(({ execution }) => execution.status === "running").length;
    expect(running <= labLimit, "limit_exceeded", `Havia ${running} execuções simultâneas para um limite de ${labLimit}.`);
    return running;
  }
  async idleProjects(): Promise<LocalProject[]> {
    const busy = new Set((await this.call<ControlRoomTask[]>("/tasks")).filter(({ status }) => ["queued", "planning", "running", "waiting_approval"].includes(status)).map(({ projectId }) => projectId));
    return this.projects.filter(({ id }) => !busy.has(id));
  }
  async cancel({ taskId }: Launched): Promise<void> { await this.call(`/executions/${(await this.execution(taskId)).id}/cancel`, {}); }

  /** One turn per project, more than the limit: the rest must wait. The first one also has a simulated command. */
  async fillQueue(): Promise<Launched[]> {
    await waitFor(async () => (await this.idleProjects()).length === this.projects.length, 60_000, "not_idle", "Os turnos anteriores não terminaram.", this.signal);
    const tasks: Launched[] = [];
    for (const [index, project] of this.projects.entries()) tasks.push(await this.launch(project, index === 0 ? "tree" : "hold"));
    await waitFor(async () => {
      const statuses = await this.statuses(tasks);
      await this.running();
      return statuses.filter((item) => item === "running").length === labLimit && statuses.filter((item) => item === "planned").length === tasks.length - labLimit
        && this.promptsOf(tasks) === labLimit;
    }, 60_000, "queue_not_filled", "A fila não chegou ao limite com o restante esperando.", this.signal);
    return tasks;
  }
  promptsOf(tasks: readonly Launched[]): number {
    const markers = new Set(tasks.map(({ marker }) => marker));
    return readJournal(this.lab.journal).filter((entry) => entry.event === "prompt" && markers.has(entry.marker ?? "")).length;
  }

  /** After a crash: what was sent is interrupted, what waited is back in the queue, nothing is sent again by itself, the old agents are gone and one turn resumes. */
  async checkRecovery(tasks: readonly Launched[], crashedAt: number): Promise<{ commandsLeft: number }> {
    const statuses = await this.statuses(tasks);
    expect(statuses.filter((status) => status === "failed").length === labLimit, "not_interrupted", "Uma execução ativa na queda não foi registrada como interrompida.");
    const unsent = tasks.filter((_, index) => statuses[index] === "cancelled");
    const queued = new Set((await this.call<ControlRoomTask[]>("/tasks")).filter(({ status }) => status === "queued").map(({ id }) => id));
    expect(unsent.length === tasks.length - labLimit && unsent.every(({ taskId }) => queued.has(taskId)), "queue_lost", "Uma tarefa que nem tinha sido enviada não voltou para a fila.");
    const before = readJournal(this.lab.journal).filter(({ at }) => Date.parse(at) <= crashedAt);
    // What the first reading still found is reported; nothing may be left at the end, not even a command that lost its agent.
    let commandsLeft: number | null = null;
    await waitFor(async () => {
      const left = survivors(await listProcesses(), before);
      commandsLeft ??= left.commands;
      return left.agents + left.commands === 0;
    }, 30_000, "orphan_process", "Um agente ou comando do servidor que caiu continuou aberto.", this.signal);
    await delay(3_000, undefined, { signal: this.signal });
    expect(this.promptsOf(tasks) === labLimit, "prompt_repeated", "Um pedido interrompido foi reenviado sem ação do operador.");
    // Frees the projects for the next round.
    for (const { taskId } of unsent) await this.call(`/tasks/${taskId}/transition`, { status: "cancelled" });
    const [first] = tasks;
    await this.call(`/tasks/${first!.taskId}/resume`, {});
    await waitFor(async () => (await this.execution(first!.taskId)).status === "completed", 60_000, "resume_failed", "A retomada pedida não terminou.", this.signal);
    return { commandsLeft: commandsLeft ?? 0 };
  }
}

export interface JournalEntry { at: string; pid: number; event: "start" | "prompt" | "child" | "end" | "cancel" | "goal_prompt" | "goal_write" | "goal_end" | "goal_cancel"; session?: string; marker?: string; total?: number; child?: number }
export function readJournal(folder: string): JournalEntry[] {
  return readdirSync(folder).filter((name) => name.endsWith(".jsonl")).flatMap((name) => readFileSync(join(folder, name), "utf8").split("\n").flatMap((line): JournalEntry[] => {
    // A process ended by force may leave its last line incomplete.
    try { return line ? [JSON.parse(line) as JournalEntry] : []; } catch { return []; }
  }));
}

export interface ProcessRow { pid: number; parent: number; name: string; bytes: number; created: number | null }
const processQuery = "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; parent = $_.ParentProcessId; name = $_.Name; bytes = $_.WorkingSetSize; "
  + "created = $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }) } } | ConvertTo-Json -Compress";
/** Read only, without command lines. Only descendants and simulated agents ever reach a report. */
export async function listProcesses(): Promise<ProcessRow[]> {
  const shell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = await runProcess(shell, ["-NoProfile", "-NonInteractive", "-Command", processQuery], { timeoutMs: 30_000, maxOutputBytes: 8 * 1024 * 1024 });
  expect(result.exitCode === 0 && !result.timedOut, "process_list_failed", "O Windows não informou a lista de processos.");
  return JSON.parse(result.stdout) as ProcessRow[];
}
/** A PID can be reused: a real child is never older than its parent. */
export function descendants(rows: readonly ProcessRow[], root: number): ProcessRow[] {
  const found = new Map<number, ProcessRow>(rows.filter(({ pid }) => pid === root).map((row) => [row.pid, row]));
  for (let before = 0; before !== found.size;) {
    before = found.size;
    for (const row of rows) {
      const parent = found.get(row.parent);
      if (parent && !found.has(row.pid) && row.created !== null && parent.created !== null && row.created >= parent.created) found.set(row.pid, row);
    }
  }
  found.delete(root);
  return [...found.values()];
}
/** Simulated agents and commands still alive, recognized by PID, name and start time. Nothing is ever ended by PID here. */
export function survivors(rows: readonly ProcessRow[], journal: readonly JournalEntry[]): { agents: number; commands: number } {
  const alive = (pid: number | undefined, at: string) => rows.some((row) => row.pid === pid && row.name.toLowerCase() === "node.exe" && row.created !== null
    && row.created >= Date.parse(at) - 15_000 && row.created <= Date.parse(at) + 2_000);
  return { agents: journal.filter(({ event, pid, at }) => event === "start" && alive(pid, at)).length,
    commands: journal.filter(({ event, child, at }) => event === "child" && alive(child, at)).length };
}

export interface ExecutionEvidence { id: string; status: string; session: string | null; records: number; total: number | null }
/** What the agents say they received and used against what the host recorded. Returns codes, empty when everything matches. */
export function compareEvidence(executions: readonly ExecutionEvidence[], journal: readonly JournalEntry[]): string[] {
  const problems = new Set<string>();
  const sessions = new Set(journal.flatMap(({ event, session }) => event === "prompt" && session ? [session] : []));
  for (const session of sessions) {
    const own = executions.filter((item) => item.session === session);
    if (!own.length) problems.add("prompt_without_execution");
    else if (journal.filter((entry) => entry.event === "prompt" && entry.session === session).length > own.length) problems.add("prompt_repeated");
  }
  for (const item of executions) {
    if (item.status === "planned" || item.status === "running") problems.add("execution_left_open");
    if (item.records > 1) problems.add("consumption_duplicated");
    if (item.status !== "completed") continue;
    if (item.records !== 1) problems.add("consumption_missing");
    const completed = executions.filter((other) => other.session === item.session && other.status === "completed");
    const ended = journal.filter((entry) => entry.event === "end" && entry.session === item.session);
    if (item.session === null || ended.length < completed.length) problems.add("completed_without_answer");
    // A crash between the answer and its record leaves one more answer, which has no completed execution to compare.
    else if (ended.length === completed.length && ended.reduce((sum, { total }) => sum + (total ?? 0), 0) !== completed.reduce((sum, { total }) => sum + (total ?? 0), 0)) problems.add("consumption_differs");
  }
  return [...problems];
}

export interface LabEvidence { executions: Record<string, number>; prompts: number; answers: number; problems: string[] }
/** Read only, after the host ended. */
export function inspectLab(lab: LabFolders): LabEvidence {
  const db = new Database(join(lab.data, ".eleazar", "control-room.sqlite"), { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare(`SELECT id, status, session_id AS session, (SELECT COUNT(*) FROM consumption_records WHERE execution_id = executions.id) AS records,
      (SELECT total_tokens FROM consumption_records WHERE execution_id = executions.id LIMIT 1) AS total FROM executions`).all() as ExecutionEvidence[];
    const journal = readJournal(lab.journal);
    const problems = compareEvidence(rows, journal);
    if (db.pragma("integrity_check", { simple: true }) !== "ok") problems.push("sqlite_integrity");
    if ((db.pragma("foreign_key_check") as unknown[]).length) problems.push("sqlite_foreign_keys");
    const executions: Record<string, number> = {};
    for (const { status } of rows) executions[status] = (executions[status] ?? 0) + 1;
    return { executions, prompts: journal.filter(({ event }) => event === "prompt").length, answers: journal.filter(({ event }) => event === "end").length, problems };
  } finally { db.close(); }
}
/** The synthetic projects must end exactly as they were created. */
export function projectsUntouched({ projects }: LabFolders): boolean {
  return projects.every((path) => readdirSync(path).join() === "exemplo.txt" && readFileSync(join(path, "exemplo.txt"), "utf8") === "Conteúdo sintético.\n");
}

/** Null when the port is taken. 0 asks for any free one. */
export function portAvailable(port: number): Promise<number | null> {
  return new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(null));
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => done(address && typeof address === "object" ? address.port : null));
    });
  });
}

/** Difference between the medians of the last and the first third. Null with too few samples. */
export function growth(values: readonly number[]): number | null {
  const size = Math.floor(values.length / 3);
  if (size < 2) return null;
  const median = (items: readonly number[]) => [...items].sort((a, b) => a - b)[Math.floor(items.length / 2)]!;
  return median(values.slice(-size)) - median(values.slice(0, size));
}
/** Crashes only in the first third: the memory is measured in the rest, without a restart hiding a leak. */
export function crashTimes(minutes: number, crashes: number): number[] {
  return Array.from({ length: crashes }, (_, index) => minutes * 60_000 / 3 * (index + 1) / (crashes + 1));
}
export function integerOption(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
  const number = Number(value ?? fallback);
  if (!Number.isInteger(number) || number < min || number > max) throw new Error(`--${name} deve ser um inteiro entre ${min} e ${max}.`);
  return number;
}
