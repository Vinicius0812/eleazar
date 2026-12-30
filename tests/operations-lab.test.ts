import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { customProvider, parseCustomProvider } from "../src/adapters/custom-providers.js";
import { compareEvidence, crashTimes, descendants, growth, integerOption, labProvider, readJournal, survivors, type JournalEntry, type ProcessRow } from "../scripts/operations-lab.js";
import { compareUsage } from "../scripts/usage-comparison.js";

const folders: string[] = [];
const folder = () => { const path = mkdtempSync(join(tmpdir(), "eleazar-lab-test-")); folders.push(path); return path; };
afterEach(() => { for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 5 }); });

const at = "2026-12-30T12:00:00.000Z";
const row = (pid: number, parent: number, created: number | null = 1_000, name = "node.exe"): ProcessRow => ({ pid, parent, created, name, bytes: 1 });
const entry = (event: JournalEntry["event"], fields: Partial<JournalEntry> = {}): JournalEntry => ({ at, pid: 10, event, ...fields });

describe("processes of the lab", () => {
  it("follows the tree and ignores a reused parent PID", () => {
    const rows = [row(1, 0, 100), row(2, 1, 200), row(3, 2, 300), row(4, 1, 50), row(5, 9, 300), row(6, 1, null)];
    expect(descendants(rows, 1).map(({ pid }) => pid)).toEqual([2, 3]);
    expect(descendants(rows, 77)).toEqual([]);
  });

  it("recognizes a survivor by PID, name and start time", () => {
    const journal = [entry("start"), entry("child", { child: 11 })];
    const created = Date.parse(at) - 500;
    expect(survivors([row(10, 1, created), row(11, 10, created + 600)], journal)).toEqual({ agents: 1, commands: 1 });
    expect(survivors([row(10, 1, created - 60_000), row(11, 1, created, "other.exe")], journal)).toEqual({ agents: 0, commands: 0 });
  });
});

describe("evidence of the lab", () => {
  const done = { id: "e1", status: "completed", session: "s1", records: 1, total: 120 };
  const journal = [entry("prompt", { session: "s1" }), entry("end", { session: "s1", total: 120 })];

  it("accepts a matching record, a resumed session and an answer lost in a crash", () => {
    expect(compareEvidence([done], journal)).toEqual([]);
    expect(compareEvidence([{ ...done, id: "e0", status: "failed", total: null }, done], [entry("prompt", { session: "s1" }), ...journal])).toEqual([]);
    expect(compareEvidence([{ ...done, status: "failed", total: null }], journal)).toEqual([]);
  });

  it("names each divergence", () => {
    expect(compareEvidence([done], [entry("prompt", { session: "s1" }), ...journal])).toEqual(["prompt_repeated"]);
    expect(compareEvidence([], journal)).toEqual(["prompt_without_execution"]);
    expect(compareEvidence([{ ...done, total: 121 }], journal)).toEqual(["consumption_differs"]);
    expect(compareEvidence([{ ...done, records: 2 }], journal)).toContain("consumption_duplicated");
    expect(compareEvidence([{ ...done, records: 0, total: null }], journal)).toContain("consumption_missing");
    expect(compareEvidence([{ ...done, status: "running" }], journal)).toEqual(["execution_left_open"]);
    expect(compareEvidence([done], [])).toEqual(["completed_without_answer"]);
  });

  it("ignores an incomplete last line of the journal", () => {
    const path = folder();
    writeFileSync(join(path, "1.jsonl"), `${JSON.stringify(entry("start"))}\n{"at":"2026`);
    expect(readJournal(path)).toEqual([entry("start")]);
  });
});

describe("figures of the endurance run", () => {
  it("compares medians, so a peak is not growth", () => {
    expect(growth([100, 101, 100, 900, 100, 101, 100, 101, 100])).toBe(0);
    expect(growth([100, 100, 100, 150, 150, 150, 200, 200, 200])).toBe(100);
    expect(growth([1, 2, 3])).toBeNull();
  });
  it("keeps the crashes in the first third", () => {
    expect(crashTimes(120, 3)).toEqual([10, 20, 30].map((minute) => minute * 60_000));
    expect(crashTimes(120, 0)).toEqual([]);
  });
  it("refuses values out of range", () => {
    expect(integerOption("minutes", undefined, 10, 5, 480)).toBe(10);
    for (const value of ["4", "1.5", "abc"]) expect(() => integerOption("minutes", value, 10, 5, 480)).toThrow("--minutes");
  });
});

describe("usage informed and recorded", () => {
  const none = { total: null, input: null, output: null, thinking: null, cacheRead: null, cacheWrite: null };
  it("requires one closed record with the same figures", () => {
    const record = { tokens: { ...none, total: 42, input: 30, output: 12 }, coverage: "reported" as const, state: "completed" as const };
    const usage = { total: 42, input: 30, output: 12 };
    expect(compareUsage(usage, [record])).toBe("matches");
    expect(compareUsage({ ...usage, total: 43 }, [record])).toBe("differs");
    expect(compareUsage(usage, [])).toBe("differs");
    expect(compareUsage(usage, [record, record])).toBe("differs");
    expect(compareUsage(null, [{ ...record, tokens: none, coverage: "unavailable" }])).toBe("not_reported");
  });
});

describe("simulated agent", () => {
  it("answers through the generic ACP adapter, with its usage in the journal, and ends when cancelled", async () => {
    const [journal, cwd] = [folder(), folder()];
    const { adapter } = customProvider(parseCustomProvider(labProvider(journal)));
    const answered = await adapter.run({ cwd, prompt: "[ensaio:short:t1]" });
    expect(answered).toMatchObject({ status: "success", response: expect.stringContaining("Resposta simulada") });
    expect(readJournal(journal).find(({ event }) => event === "end")).toMatchObject({ marker: "t1", session: answered.sessionId, total: answered.usage?.total });

    const stop = new AbortController();
    const held = await adapter.run({ cwd, prompt: "[ensaio:hold:t2]", signal: stop.signal, onUpdate: ({ kind }) => { if (kind === "agent_message_chunk") stop.abort(); } });
    expect(held.status).toBe("error");
    expect(readJournal(journal).filter(({ event, marker }) => event === "end" && marker === "t2")).toEqual([]);
  }, 30_000);
});
