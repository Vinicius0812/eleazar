import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { hasExited, type AgentTreeGuard, type TreeEnd } from "./process-tree.js";

/** `startedAt` is the creation time in 100 ns units since 1601 (FILETIME), as text: it does not fit a number. */
export interface ProcessIdentity { pid: number; startedAt: string }
export interface ProcessRow extends ProcessIdentity { parent: number }
export interface EndedProcess extends ProcessIdentity {
  /** `ended`: this call saw it end. `gone`: no process has this identity any more. `alive`: it resisted or was denied. */
  state: "ended" | "gone" | "alive";
}

/** What the guard needs from the operating system. Tests replace it. */
export interface ProcessSystem {
  snapshot(): Promise<ProcessRow[]>;
  /**
   * Ends exactly these identities: each is opened, compared and ended through the same handle. The PIDs of the ended
   * ones stay reserved until `release`, so no other process can take one while the tree is being checked.
   */
  end(key: string, targets: readonly ProcessIdentity[]): Promise<EndedProcess[]>;
  release(key: string): void;
  close(): void;
}

/** What is known about a process of the agent, used to accept its children. */
export interface FamilyMember {
  pid: number;
  startedAt: string | null;
  /** Children created before this moment belong to an older owner of the PID. */
  since: bigint;
  /** The PID is still reserved for this process, running or not. */
  reserved: boolean;
  /** Moment of its exit. Later children belong to a newer owner of the PID. */
  until: bigint | null;
}

const identityKey = ({ pid, startedAt }: ProcessIdentity): string => `${pid}:${startedAt}`;
const fileTime = (ms: number): bigint => (BigInt(Math.floor(ms)) + 11_644_473_600_000n) * 10_000n;

/**
 * The running processes that provably belong to the family. A parent PID alone proves nothing, since Windows keeps it
 * after the parent ends and reuses it: a child is only accepted if it was created while that PID belonged to a member.
 */
export function familyOf(rows: readonly ProcessRow[], members: readonly FamilyMember[]): ProcessRow[] {
  const found = new Map<string, ProcessRow>();
  const lineage = [...members];
  for (let index = 0; index < lineage.length; index += 1) {
    const member = lineage[index]!;
    const own = rows.find(({ pid }) => pid === member.pid);
    const running = own !== undefined && (member.startedAt === null ? member.reserved : own.startedAt === member.startedAt);
    if (running) found.set(identityKey(own), own);
    const until = running || member.reserved ? null : member.until;
    if (!running && !member.reserved && until === null) continue;
    for (const row of rows) {
      const createdAt = BigInt(row.startedAt);
      if (row.parent !== member.pid || row.pid === member.pid || createdAt < member.since || (until !== null && createdAt > until)) continue;
      if (found.has(identityKey(row))) continue;
      found.set(identityKey(row), row);
      lineage.push({ pid: row.pid, startedAt: row.startedAt, since: createdAt, reserved: false, until: null });
    }
  }
  return [...found.values()];
}

interface JournalAgent { pid: number; startedAt: string | null; descendants: ProcessIdentity[] }
export interface ProcessRecovery {
  at: string;
  /** Identities the previous host left on record. */
  recorded: number;
  /** Still running, and ended now. */
  ended: number;
  survivors: number[];
  /** Agents that never had their creation time read. Their PID proves nothing, so it is never touched. */
  unidentified: number;
  verified: boolean;
}
interface Entry {
  child: ChildProcess;
  pid: number;
  trackedAt: bigint;
  startedAt: string | null;
  exitedAt: bigint | null;
  descendants: ProcessIdentity[];
  /** The turn already ended: it stays on record only because the end was not confirmed. */
  settled: boolean;
  ending: Promise<TreeEnd> | null;
}

export interface ProcessGuardOptions {
  system: ProcessSystem;
  journalPath: string;
  contained: boolean;
  observeMs?: number;
  warn?: (message: string) => void;
}

const maxRounds = 4;
/** Unconfirmed agents kept on record for the next start, the newest ones. */
const maxUnconfirmed = 100;

/**
 * Follows the agents of this host and what they start. The identities go to a local file with nothing else: no command
 * line, path or prompt. After a crash the next host uses it to end, and to prove ended, what was left.
 */
export class AgentProcessGuard implements AgentTreeGuard {
  readonly contained: boolean;
  readonly #entries = new Map<ChildProcess, Entry>();
  readonly #system: ProcessSystem;
  readonly #warn: (message: string) => void;
  /** Read before the first write replaces it. */
  readonly #previous: JournalAgent[];
  #carried: ProcessIdentity[] = [];
  #lastRecovery: ProcessRecovery | null = null;
  #timer: ReturnType<typeof setInterval> | undefined;
  #observing = false;
  #closed = false;
  #sequence = 0;
  readonly #warned = new Set<string>();

  constructor(private readonly options: ProcessGuardOptions) {
    this.contained = options.contained;
    this.#system = options.system;
    this.#warn = options.warn ?? console.warn;
    this.#previous = this.#read();
  }

  track(child: ChildProcess): void {
    const { pid } = child;
    if (!pid || this.#closed) return;
    const entry: Entry = { child, pid, trackedAt: fileTime(Date.now()), startedAt: null, exitedAt: null, descendants: [], settled: false, ending: null };
    child.once("exit", () => { entry.exitedAt = fileTime(Date.now()); });
    this.#entries.set(child, entry);
    this.#save();
    this.#timer ??= setInterval(() => void this.#observe(), this.options.observeMs ?? 15_000).unref();
    void this.#observe();
  }

  end(child: ChildProcess): Promise<TreeEnd> {
    const entry = this.#entries.get(child);
    // Forgotten only after a confirmed end; a child that never started has nothing to end.
    if (!entry) return Promise.resolve({ verified: true, survivors: [] });
    // Already given up in this turn: the next start of the host tries again.
    if (entry.settled) return Promise.resolve({ verified: false, survivors: [] });
    entry.ending ??= this.#end(entry).finally(() => { entry.ending = null; });
    return entry.ending;
  }

  /** Ends what the previous host left running. It never fails: without proof it says so and keeps the record. */
  async recover(): Promise<ProcessRecovery> {
    const identities = this.#previous.flatMap(({ pid, startedAt, descendants }) => [...(startedAt === null ? [] : [{ pid, startedAt }]), ...descendants]);
    const report: ProcessRecovery = { at: new Date().toISOString(), recorded: identities.length, ended: 0, survivors: [],
      unidentified: this.#previous.filter(({ startedAt }) => startedAt === null).length, verified: true };
    if (identities.length) {
      try {
        const { left, ended } = await this.#sweep(() => identities.map(asMember));
        report.ended = ended;
        report.survivors = left.map(({ pid }) => pid);
        this.#carried = left.map(({ pid, startedAt }) => ({ pid, startedAt }));
      } catch (error) {
        report.verified = false;
        this.#carried = identities;
        this.#warnOnce("recover", `Não foi possível conferir os processos da execução anterior: ${describe(error)}`);
      }
    }
    if (this.#previous.length) {
      this.#lastRecovery = report;
      this.#save();
    }
    return report;
  }

  close(): void {
    this.#closed = true;
    clearInterval(this.#timer);
    this.#system.close();
  }

  async #end(entry: Entry): Promise<TreeEnd> {
    try {
      const { left } = await this.#sweep(() => membersOf(entry));
      if (!left.length) {
        this.#entries.delete(entry.child);
        this.#stopWhenIdle();
        this.#save();
        return { verified: true, survivors: [] };
      }
      entry.descendants = left.filter(({ pid }) => pid !== entry.pid).map(({ pid, startedAt }) => ({ pid, startedAt }));
      this.#save();
      return { verified: true, survivors: left.map(({ pid }) => pid) };
    } catch (error) {
      entry.settled = true;
      const settled = [...this.#entries.values()].filter((item) => item.settled && item.exitedAt !== null);
      for (const old of settled.slice(0, Math.max(0, settled.length - maxUnconfirmed))) this.#entries.delete(old.child);
      this.#stopWhenIdle();
      this.#save();
      this.#warnOnce("end", `Não foi possível conferir os processos iniciados pelos agentes: ${describe(error)}`);
      return { verified: false, survivors: [] };
    }
  }

  /** Ends and reads again until nothing of the family is left: a process may start another one while it is being ended. */
  async #sweep(members: () => FamilyMember[]): Promise<{ left: ProcessRow[]; ended: number }> {
    const key = String(this.#sequence += 1);
    const done = new Set<string>();
    const reserved: FamilyMember[] = [];
    try {
      for (let round = 1; ; round += 1) {
        const rows = await this.#system.snapshot();
        // The members are read after the snapshot: an agent still running now had its PID reserved all along.
        const left = familyOf(rows, [...members(), ...reserved]).filter((row) => row.pid !== process.pid && !done.has(identityKey(row)));
        if (!left.length || round === maxRounds) return { left, ended: reserved.length };
        for (const item of await this.#system.end(key, left)) {
          if (item.state === "alive") continue;
          done.add(identityKey(item));
          if (item.state === "ended") reserved.push({ ...asMember(item), reserved: true });
        }
      }
    } finally { this.#system.release(key); }
  }

  /** Keeps the descendants known, so one whose parent already ended is still recognised later. */
  async #observe(): Promise<void> {
    const entries = [...this.#entries.values()].filter(({ settled }) => !settled);
    if (this.#observing || this.#closed || !entries.length) return;
    this.#observing = true;
    try {
      const rows = await this.#system.snapshot();
      for (const entry of entries) {
        if (!this.#entries.has(entry.child)) continue;
        if (entry.startedAt === null && !hasExited(entry.child)) entry.startedAt = rows.find(({ pid }) => pid === entry.pid)?.startedAt ?? null;
        entry.descendants = familyOf(rows, membersOf(entry)).filter(({ pid, startedAt }) => pid !== process.pid && !(pid === entry.pid && startedAt === entry.startedAt))
          .map(({ pid, startedAt }) => ({ pid, startedAt }));
      }
      this.#save();
    } catch (error) {
      if (!this.#closed) this.#warnOnce("observe", `Não foi possível acompanhar os processos dos agentes: ${describe(error)}`);
    } finally {
      this.#observing = false;
      // An agent that started during this reading is not in it.
      if ([...this.#entries.values()].some((entry) => !entries.includes(entry) && !entry.settled)) void this.#observe();
    }
  }

  #stopWhenIdle(): void {
    if ([...this.#entries.values()].some(({ settled }) => !settled)) return;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  #save(): void {
    const { journalPath } = this.options;
    const agents: JournalAgent[] = [
      ...[...this.#entries.values()].map(({ pid, startedAt, descendants }) => ({ pid, startedAt, descendants })),
      ...this.#carried.map((identity) => ({ ...identity, descendants: [] }))
    ];
    try {
      mkdirSync(dirname(journalPath), { recursive: true });
      const partial = `${journalPath}.tmp`;
      writeFileSync(partial, JSON.stringify({ version: 1, agents, lastRecovery: this.#lastRecovery }), { mode: 0o600 });
      renameSync(partial, journalPath);
    } catch (error) { this.#warnOnce("save", `Não foi possível gravar o registro de processos dos agentes: ${describe(error)}`); }
  }

  #read(): JournalAgent[] {
    let text: string;
    try { text = readFileSync(this.options.journalPath, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.#warnOnce("read", `Não foi possível ler o registro de processos dos agentes: ${describe(error)}`);
      return [];
    }
    try {
      const { version, agents } = JSON.parse(text) as { version?: unknown; agents?: unknown };
      if (version !== 1 || !Array.isArray(agents)) throw new Error("formato desconhecido");
      return agents.map((item: unknown): JournalAgent => {
        const { pid, startedAt, descendants } = (item ?? {}) as Record<string, unknown>;
        const valid = validPid(pid) && (startedAt === null || validIdentity({ pid, startedAt })) && Array.isArray(descendants) && descendants.every(validIdentity);
        if (!valid) throw new Error("registro inválido");
        return { pid: pid as number, startedAt: startedAt as string | null,
          descendants: (descendants as ProcessIdentity[]).map((known) => ({ pid: known.pid, startedAt: known.startedAt })) };
      });
    } catch (error) {
      // Nothing is ended from a record that cannot be trusted.
      this.#warnOnce("read", `O registro de processos dos agentes foi ignorado: ${describe(error)}`);
      return [];
    }
  }

  #warnOnce(kind: string, message: string): void {
    if (this.#warned.has(kind)) return;
    this.#warned.add(kind);
    this.#warn(message);
  }
}

function validPid(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value > 4; }
function validIdentity(value: unknown): value is ProcessIdentity {
  if (!value || typeof value !== "object") return false;
  const { pid, startedAt } = value as Partial<ProcessIdentity>;
  return validPid(pid) && typeof startedAt === "string" && /^\d{1,19}$/.test(startedAt);
}
function describe(error: unknown): string { return error instanceof Error ? error.message : String(error); }

function asMember({ pid, startedAt }: ProcessIdentity): FamilyMember {
  return { pid, startedAt, since: BigInt(startedAt), reserved: false, until: null };
}
/** Node keeps the handle of a child until its exit is announced, so the PID cannot be reused before that. */
function membersOf({ child, pid, startedAt, trackedAt, exitedAt, descendants }: Entry): FamilyMember[] {
  return [{ pid, startedAt, since: startedAt === null ? trackedAt : BigInt(startedAt), reserved: !hasExited(child), until: exitedAt }, ...descendants.map(asMember)];
}
