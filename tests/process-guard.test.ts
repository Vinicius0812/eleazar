import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentProcessGuard, familyOf, type EndedProcess, type FamilyMember, type ProcessIdentity, type ProcessRow, type ProcessSystem } from "../src/adapters/process-guard.js";
import { ProcessRegistry } from "../src/adapters/process-tree.js";
import { containHost, WindowsProcesses } from "../src/adapters/windows-processes.js";

let directory: string;
let journalPath: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "eleazar-guard-")); journalPath = join(directory, "agent-processes.json"); });
afterEach(() => { rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

/** FILETIME of a moment relative to now, as the system reports it. */
const at = (offsetMs: number) => String((BigInt(Date.now() + offsetMs) + 11_644_473_600_000n) * 10_000n);
const row = (pid: number, parent: number, startedAt: string): ProcessRow => ({ pid, parent, startedAt });
const member = (pid: number, startedAt: string, extra: Partial<FamilyMember> = {}): FamilyMember =>
  ({ pid, startedAt, since: BigInt(startedAt), reserved: false, until: null, ...extra });

class FakeSystem implements ProcessSystem {
  rows: ProcessRow[] = [];
  readonly ended: ProcessIdentity[] = [];
  readonly resists = new Set<number>();
  failing = false;
  released = 0;
  onEnd: ((pid: number) => void) | undefined;
  async snapshot(): Promise<ProcessRow[]> {
    if (this.failing) throw new Error("indisponível");
    return this.rows.map((item) => ({ ...item }));
  }
  async end(_key: string, targets: readonly ProcessIdentity[]): Promise<EndedProcess[]> {
    return targets.map(({ pid, startedAt }) => {
      const found = this.rows.find((item) => item.pid === pid && item.startedAt === startedAt);
      if (!found) return { pid, startedAt, state: "gone" };
      if (this.resists.has(pid)) return { pid, startedAt, state: "alive" };
      this.rows = this.rows.filter((item) => item !== found);
      this.ended.push({ pid, startedAt });
      this.onEnd?.(pid);
      return { pid, startedAt, state: "ended" };
    });
  }
  release(): void { this.released += 1; }
  close(): void {}
}

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kill = vi.fn(() => { this.exit(); return true; });
  constructor(readonly pid: number) { super(); }
  exit(): void { if (this.exitCode === null) { this.exitCode = 1; this.emit("exit", 1, null); } }
}
const asChild = (child: FakeChild) => child as unknown as ChildProcess;
const guardWith = (system: ProcessSystem, contained = false, warn = vi.fn()) => new AgentProcessGuard({ system, journalPath, contained, warn });
const journal = () => JSON.parse(readFileSync(journalPath, "utf8")) as { agents: Array<{ pid: number; startedAt: string | null; descendants: ProcessIdentity[] }>; lastRecovery: unknown };

describe("family of an agent", () => {
  it("accepts a child only while the PID of its parent belonged to the family", () => {
    const rows = [
      row(100, 1, "1000"), row(101, 100, "1100"), row(102, 101, "1200"),
      row(103, 100, "900"), // older than the agent: child of whoever had this PID before
      row(200, 1, "5000"), row(201, 200, "5100") // the PID 200 was reused by a stranger, which has its own child
    ];
    expect(familyOf(rows, [member(100, "1000")]).map(({ pid }) => pid)).toEqual([100, 101, 102]);
    expect(familyOf(rows, [member(200, "2000")])).toEqual([]);
  });

  it("finds what an exited agent left, but not children of a later owner of its PID", () => {
    const rows = [row(301, 300, "1500"), row(300, 1, "3000"), row(302, 300, "3100")];
    expect(familyOf(rows, [member(300, "1000", { until: 2000n })]).map(({ pid }) => pid)).toEqual([301]);
  });
});

describe("agent process guard", () => {
  it("ends the whole tree by identity, including what is started meanwhile, and leaves strangers alone", async () => {
    const system = new FakeSystem();
    const guard = guardWith(system);
    const child = new FakeChild(500);
    const stranger = row(900, 1, at(-60_000));
    system.rows = [stranger, row(500, 1, at(0)), row(501, 500, at(10))];
    system.onEnd = (pid) => {
      if (pid === 500) child.exit();
      if (pid === 501) system.rows.push(row(502, 501, at(20)));
    };
    guard.track(asChild(child));
    expect(await guard.end(asChild(child))).toEqual({ verified: true, survivors: [] });
    expect(system.ended.map(({ pid }) => pid)).toEqual([500, 501, 502]);
    expect(system.rows).toEqual([stranger]);
    expect(system.released).toBe(1);
    expect(journal().agents).toEqual([]);
    guard.close();
  });

  it("remembers a descendant whose parent already ended and reports the one that resists", async () => {
    const system = new FakeSystem();
    const guard = guardWith(system);
    const registry = new ProcessRegistry();
    registry.useGuard(guard);
    const child = new FakeChild(600);
    const orphan = row(602, 601, at(20));
    system.rows = [row(600, 1, at(0)), row(601, 600, at(10)), orphan];
    registry.track(asChild(child), false);
    await vi.waitFor(() => expect(journal().agents[0]?.descendants).toHaveLength(2));
    system.rows = [orphan]; // the agent and the shell in the middle are gone
    child.exit();
    system.resists.add(602);
    await expect(registry.confirmEnd(asChild(child))).rejects.toThrow("PID 602");
    expect(journal().agents[0]?.descendants).toEqual([{ pid: 602, startedAt: orphan.startedAt }]);
    system.resists.clear();
    await registry.whenEnded(asChild(child));
    expect(system.rows).toEqual([]);
    guard.close();
  });

  it("claims nothing when the processes cannot be read, and keeps the record for the next start", async () => {
    const system = new FakeSystem();
    const warn = vi.fn();
    const guard = guardWith(system, false, warn);
    const child = new FakeChild(700);
    system.rows = [row(700, 1, at(0))];
    guard.track(asChild(child));
    await vi.waitFor(() => expect(journal().agents[0]?.startedAt).toBeTruthy());
    system.failing = true;
    expect(await guard.end(asChild(child))).toEqual({ verified: false, survivors: [] });
    expect(system.ended).toEqual([]);
    expect(journal().agents).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
    guard.close();
  });

  it("does not enumerate on the shutdown of a contained host", async () => {
    const system = new FakeSystem();
    const guard = guardWith(system, true);
    const registry = new ProcessRegistry();
    registry.useGuard(guard);
    const child = new FakeChild(800);
    system.rows = [row(800, 1, at(0))];
    registry.track(asChild(child), false);
    expect(await registry.close(200)).toEqual([]);
    expect(child.kill).toHaveBeenCalled();
    expect(system.ended).toEqual([]);
    guard.close();
  });
});

describe("recovery after a crash", () => {
  const record = (agents: unknown) => { writeFileSync(journalPath, JSON.stringify({ version: 1, agents, lastRecovery: null })); };

  it("ends only the recorded identities and leaves the evidence on record", async () => {
    const system = new FakeSystem();
    record([{ pid: 50, startedAt: "1000", descendants: [{ pid: 51, startedAt: "1100" }, { pid: 52, startedAt: "1200" }] }, { pid: 60, startedAt: null, descendants: [] }]);
    const reused = row(52, 1, "9000");
    const unidentified = row(60, 1, "1000");
    system.rows = [row(51, 50, "1100"), row(53, 51, "1300"), reused, unidentified];
    const guard = guardWith(system);
    expect(await guard.recover()).toMatchObject({ recorded: 3, ended: 2, survivors: [], unidentified: 1, verified: true });
    expect(system.ended.map(({ pid }) => pid).sort()).toEqual([51, 53]);
    expect(system.rows).toEqual([reused, unidentified]);
    expect(journal()).toMatchObject({ agents: [], lastRecovery: { ended: 2, verified: true } });
    guard.close();
  });

  it("keeps on record what resisted or could not be checked, and ends nothing from an invalid record", async () => {
    const system = new FakeSystem();
    system.rows = [row(51, 1, "1100")];
    system.resists.add(51);
    record([{ pid: 51, startedAt: "1100", descendants: [] }]);
    expect(await guardWith(system).recover()).toMatchObject({ ended: 0, survivors: [51] });
    expect(journal().agents).toEqual([{ pid: 51, startedAt: "1100", descendants: [] }]);

    system.failing = true;
    expect(await guardWith(system).recover()).toMatchObject({ verified: false });
    expect(journal().agents).toHaveLength(1);

    system.failing = false;
    system.resists.clear();
    const warn = vi.fn();
    record([{ pid: "51", startedAt: "1100", descendants: [] }]);
    expect(await guardWith(system, false, warn).recover()).toMatchObject({ recorded: 0, ended: 0 });
    expect(warn).toHaveBeenCalledOnce();
    expect(system.rows).toHaveLength(1);
  });
});

function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }
const idle = "setInterval(() => {}, 500)";

// Real Windows calls, only on processes created here.
describe.skipIf(process.platform !== "win32")("on Windows", () => {
  it("ends a real tree by identity and refuses a PID with another creation time", async () => {
    const system = new WindowsProcesses();
    const pidFile = join(directory, "child.pid");
    const agent = spawn(process.execPath, ["-e", `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(idle)}], { stdio: "ignore", windowsHide: true });
      require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); ${idle}`], { stdio: "ignore", windowsHide: true });
    const guard = guardWith(system);
    try {
      guard.track(agent);
      await vi.waitFor(() => expect(Number(readFileSync(pidFile, "utf8"))).toBeGreaterThan(0), { timeout: 10_000, interval: 50 });
      const command = Number(readFileSync(pidFile, "utf8"));
      expect(await system.end("other", [{ pid: command, startedAt: "1000" }])).toMatchObject([{ state: "gone" }]);
      expect(alive(command)).toBe(true);
      expect(await guard.end(agent)).toEqual({ verified: true, survivors: [] });
      await vi.waitFor(() => expect(alive(command)).toBe(false), { timeout: 5_000 });
    } finally { agent.kill(); guard.close(); }
  }, 60_000);

  it("lets no descendant outlive a contained host that is killed", async () => {
    const pidFile = join(directory, "orphan.pid");
    const go = join(directory, "go");
    // It stands for the host: it starts a detached command only after being contained.
    const host = spawn(process.execPath, ["-e", `const fs = require("node:fs"); const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(go)})) return; clearInterval(timer);
      const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(idle)}], { stdio: "ignore", windowsHide: true, detached: true });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); ${idle}; }, 50)`], { stdio: "ignore", windowsHide: true });
    try {
      expect(await containHost(host.pid)).toBeNull();
      expect(host.exitCode).toBeNull();
      writeFileSync(go, "");
      await vi.waitFor(() => expect(existsSync(pidFile) && Number(readFileSync(pidFile, "utf8"))).toBeGreaterThan(0), { timeout: 10_000, interval: 50 });
      const orphan = Number(readFileSync(pidFile, "utf8"));
      expect(alive(orphan)).toBe(true);
      host.kill("SIGKILL");
      await vi.waitFor(() => expect(alive(orphan)).toBe(false), { timeout: 5_000 });
    } finally { host.kill(); }
  }, 60_000);
});
