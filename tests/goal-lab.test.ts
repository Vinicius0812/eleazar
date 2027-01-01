import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { compareGoalEvidence, type GoalAttemptEvidence } from "../scripts/goal-lab.js";
import { labEnvironment, readJournal, repositoryRoot, type JournalEntry, type LabFolders } from "../scripts/operations-lab.js";
import { ClaudeAcpClient } from "../src/adapters/claude-acp.js";
import { runProcess } from "../src/adapters/process-runner.js";
import type { AgentRunRequest } from "../src/core/contracts.js";

const folders: string[] = [];
const folder = () => { const path = realpathSync.native(mkdtempSync(join(tmpdir(), "eleazar-goal-lab-"))); folders.push(path); return path; };
afterEach(() => { for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 5 }); });
const script = (name: string) => join(repositoryRoot, "scripts", name);

describe("Claude simulado dos ensaios", () => {
  const run = (cwd: string, scenario: string, change: Partial<AgentRunRequest> = {}) => new ClaudeAcpClient({ entryPath: script("simulated-claude.mjs"),
    resolveRuntime: async () => ({ path: process.execPath, version: "2.1.358", source: "override" }) }).run({
    cwd, prompt: `Instruções: [meta:${scenario}:m1:novo.md]`, model: "haiku", editPolicy: "scope", assertAreaScope: () => undefined,
    autonomy: { profile: "automatic", rules: { read: "allow", create: "allow", edit: "allow" }, paths: [] }, ...change });

  it("só escreve o que o adaptador real autorizou", async () => {
    const cwd = folder();
    expect(await run(cwd, "write")).toMatchObject({ status: "success", usage: { total: 150 } });
    expect(readFileSync(join(cwd, "novo.md"), "utf8")).toContain("m1");
    const other = folder();
    expect(await run(other, "write", { guardWrite: () => "Fora do plano." })).toMatchObject({ status: "success" });
    expect(existsSync(join(other, "novo.md"))).toBe(false);
  }, 30_000);

  it("substitui a CLI e a ponte somente com o preload do ensaio", async () => {
    const journal = folder();
    const start = (code: string) => runProcess(process.execPath, ["--import", pathToFileURL(script("goal-lab-preload.mjs")).href, "--input-type=module", "-e",
      `import { spawn } from "node:child_process"; ${code}`], { timeoutMs: 15_000, env: { ...process.env, ELEAZAR_LAB_JOURNAL: journal } });
    expect((await start(`spawn("C:/perfil/claude.exe", ["--version"], { stdio: "inherit" });`)).stdout).toContain("2.1.358 (Claude Code)");
    await start(`spawn(process.execPath, ["C:/x/claude-agent-acp/dist/index.js"], { stdio: "pipe" }).stdin.end();`);
    expect(readJournal(journal).map(({ event }) => event)).toEqual(["start"]);
  }, 40_000);

  it("liga worktrees só no ensaio com metas", () => {
    const lab: LabFolders = { root: "r", data: "d", home: "h", temporary: "t", journal: "j", projects: [] };
    expect(labEnvironment(lab)).toMatchObject({ ELEAZAR_CONTROL_ROOM_WORKTREES: "off" });
    expect(labEnvironment(lab)).not.toHaveProperty("ELEAZAR_LAB_JOURNAL");
    expect(labEnvironment(lab, true)).toMatchObject({ ELEAZAR_LAB_JOURNAL: "j" });
    expect(labEnvironment(lab, true)).not.toHaveProperty("ELEAZAR_CONTROL_ROOM_WORKTREES");
  });
});

describe("evidência das metas", () => {
  const sent = (marker: string): JournalEntry => ({ at: "2026-12-30T12:00:00.000Z", pid: 10, event: "goal_prompt", marker });
  const done: GoalAttemptEvidence = { state: "completed", tokens: 120, records: 1, recorded: 120 };

  it("aceita envio concluído, interrompido sem consumo e não enviado", () => {
    expect(compareGoalEvidence([done, { ...done, state: "interrupted", tokens: null, recorded: null }, { state: "not_sent", tokens: null, records: 0, recorded: null }], [sent("a"), sent("b")])).toEqual([]);
  });

  it("nomeia cada divergência", () => {
    expect(compareGoalEvidence([done, done], [sent("a"), sent("a")])).toEqual(["goal_prompt_repeated"]);
    expect(compareGoalEvidence([done], [])).toEqual(["goal_prompts_differ"]);
    expect(compareGoalEvidence([{ ...done, state: "sending" }], [sent("a")])).toEqual(["goal_attempt_left_open"]);
    expect(compareGoalEvidence([{ ...done, records: 2 }], [sent("a")])).toEqual(["goal_consumption_count"]);
    expect(compareGoalEvidence([{ ...done, recorded: 121 }], [sent("a")])).toEqual(["goal_consumption_differs"]);
  });
});
