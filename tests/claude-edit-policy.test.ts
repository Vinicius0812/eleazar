import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeEditDecision } from "../src/adapters/claude-edit-policy.js";
import { ClaudeAcpClient } from "../src/adapters/claude-acp.js";
import type { AgentUpdate } from "../src/core/contracts.js";

const temporary: string[] = [];
const cleanup = vi.hoisted(() => ({ report: "" }));
vi.mock("../src/adapters/process-tree.js", async (original) => {
  const actual = await original<typeof import("../src/adapters/process-tree.js")>();
  const { existsSync } = await import("node:fs");
  return { ...actual, terminateProcessTree: async (...args: Parameters<typeof actual.terminateProcessTree>) => {
    for (let waited = 0; cleanup.report && !existsSync(cleanup.report) && waited < 3_000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
    return actual.terminateProcessTree(...args);
  } };
});
afterEach(async () => { cleanup.report = ""; await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))); });
async function fixture() { const root = await mkdtemp(join(tmpdir(), "eleazar-policy-")); temporary.push(root); const path = join(root, "sample.ts"); await writeFile(path, "old\n"); return { root, path }; }
const writeTool = (path: string) => ({ name: "Write", kind: "edit", title: "Not an authorization signal", rawInput: { file_path: path, content: "PRIVATE_FILE_CONTENT" }, locations: [{ path }] });
const client = () => new ClaudeAcpClient({ entryPath: fileURLToPath(new URL("./fixtures/fake-claude-acp-agent.mjs", import.meta.url)), resolveRuntime: async () => ({ path: process.execPath, version: "2.1.322", source: "user" }) });

describe("Claude scoped edit policy", () => {
  it("accepts pinned Write aliases and valid Edit, while review remains manual", async () => {
    const { root, path } = await fixture();
    expect(claudeEditDecision(writeTool(path), [root], "scope").decision).toBe("approve");
    expect(claudeEditDecision({ ...writeTool(path), rawInput: { path, file_text: "novo" } }, [root], "scope").decision).toBe("approve");
    expect(claudeEditDecision({ ...writeTool(path), name: "Edit", rawInput: { file_path: path, old_string: "old", new_string: "new" } }, [root], "scope").decision).toBe("approve");
    expect(claudeEditDecision(writeTool(path), [root], "review").decision).toBe("manual");
    expect(claudeEditDecision({ ...writeTool(path), rawInput: { file_path: path, content: "" } }, [root], "scope").decision).toBe("manual");
  });

  it("refuses mismatched metadata, missing/multiple locations, escalation and unknown tools", async () => {
    const { root, path } = await fixture(); const other = join(root, "other.ts");
    for (const tool of [
      { ...writeTool(path), name: null }, { ...writeTool(path), name: "Bash" }, { ...writeTool(path), kind: "execute" },
      { ...writeTool(path), locations: [] }, { ...writeTool(path), locations: [{ path }, { path: other }] },
      { ...writeTool(path), rawInput: { file_path: path, path: other, content: "new" } },
      { ...writeTool(path), rawInput: { file_path: path, content: "new", command: "rm" } },
      { ...writeTool(path), rawInput: { file_path: path, content: "a", file_text: "b" } },
      { ...writeTool(path), _meta: { requiresElevation: true } }, { ...writeTool(path), rawInput: null }
    ]) expect(claudeEditDecision(tool, [root], "scope").decision).toBe("deny");
  });

  it("refuses protected paths, traversal, Win32 aliases and destinations outside the roots", async () => {
    const { root } = await fixture(); const outside = await fixture();
    for (const path of [join(root, ".git", "config"), join(root, ".eleazar", "state.sqlite"), join(root, ".env.local"), join(root, ".ssh", "id_rsa"), join(root, "x:stream"), join(root, ".git. ", "config"), join(root, "NUL.txt"), root + "/sub/../sample.ts", "sample.ts", outside.path]) {
      expect(claudeEditDecision(writeTool(path), [root], "scope").decision).toBe("deny");
    }
  });

  it("refuses symlink/junction/hardlink paths, including links to files inside the same root", async () => {
    const { root, path } = await fixture();
    await mkdir(join(root, "real")); await writeFile(join(root, "real", "file.ts"), "old");
    await symlink(join(root, "real"), join(root, "linked"), "junction");
    expect(claudeEditDecision(writeTool(join(root, "linked", "file.ts")), [root], "scope").decision).toBe("deny");
    const outside = await fixture(); await link(outside.path, join(root, "hard.ts"));
    expect(claudeEditDecision(writeTool(join(root, "hard.ts")), [root], "scope").decision).toBe("deny");
    expect(claudeEditDecision(writeTool(path), [root], "scope").decision).toBe("approve");
  });

  it("allows a provisioned worktree under .eleazar without allowing project metadata", async () => {
    const { root } = await fixture(); const worktree = join(root, ".eleazar", "worktrees", "task", "0-app");
    await mkdir(worktree, { recursive: true }); const path = join(worktree, "app.ts"); await writeFile(path, "old");
    expect(claudeEditDecision(writeTool(path), [worktree], "scope").decision).toBe("deny");
    expect(claudeEditDecision(writeTool(path), [worktree], "scope", [worktree]).decision).toBe("approve");
    expect(claudeEditDecision(writeTool(path), [root, worktree], "scope", [worktree]).decision).toBe("approve");
    expect(claudeEditDecision(writeTool(path), [root], "scope").decision).toBe("deny");
    expect(claudeEditDecision(writeTool(join(worktree, ".git")), [worktree], "scope", [worktree]).decision).toBe("deny");
  });

  it("keeps a scoped folder narrower than its host-provisioned worktree", async () => {
    const { root } = await fixture();
    const worktree = join(root, ".eleazar", "worktrees", "task", "0-app");
    const area = join(worktree, "area-a");
    const sibling = join(worktree, "area-b");
    const protectedArea = join(area, ".eleazar");
    for (const folder of [protectedArea, sibling]) await mkdir(folder, { recursive: true });
    const internal = join(area, "app.ts");
    expect(claudeEditDecision(writeTool(internal), [area], "scope", [worktree]).decision).toBe("approve");
    expect(claudeEditDecision(writeTool(internal), [area], "scope").decision).toBe("deny");
    expect(claudeEditDecision(writeTool(join(sibling, "app.ts")), [area], "scope", [worktree]).decision).toBe("deny");
    expect(claudeEditDecision(writeTool(join(protectedArea, "state.sqlite")), [protectedArea], "scope", [worktree]).decision).toBe("deny");
  });

  it("answers each repeated ACP edit with allow_once and records automatic decisions", async () => {
    const { root, path } = await fixture(); const onPermission = vi.fn(() => "always"); const updates: AgentUpdate[] = [];
    const result = await client().run({ cwd: root, editPolicy: "scope", prompt: "POLICY_REQUESTS\n" + JSON.stringify({ spoof: true, requests: [{ tool: writeTool(path) }, { tool: writeTool(path) }] }), onPermission, onUpdate: (event) => updates.push(event) });
    expect(result.status).toBe("success"); expect(JSON.parse(result.response)).toEqual([{ outcome: "selected", optionId: "once" }, { outcome: "selected", optionId: "once" }]);
    expect(onPermission).not.toHaveBeenCalled();
    expect(JSON.stringify(updates)).not.toContain("SPOOFED");
    expect(updates.filter((event) => event.kind === "permission_auto_decision")).toMatchObject([{ payload: { decision: "approved", optionId: "once", toolName: "Write" } }, { payload: { decision: "approved", optionId: "once", toolName: "Write" } }]);
  });

  it("keeps valid review requests manual and never accepts a persistent approval", async () => {
    const { root, path } = await fixture(); const onPermission = vi.fn(() => "once"); const updates: AgentUpdate[] = [];
    const request = { cwd: root, editPolicy: "review" as const, prompt: "POLICY_REQUESTS\n" + JSON.stringify({ requests: [{ tool: writeTool(path) }] }), onUpdate: (event: AgentUpdate) => updates.push(event) };
    expect(JSON.parse((await client().run({ ...request, onPermission })).response)).toEqual([{ outcome: "selected", optionId: "once" }]);
    expect(onPermission).toHaveBeenCalledOnce(); expect(updates.filter((event) => event.kind === "permission_auto_decision")).toEqual([]);
    expect(JSON.parse((await client().run({ ...request, onPermission: () => "always" })).response)).toEqual([{ outcome: "cancelled" }]);
  });

  it("never approves replayed or late traffic outside the active scoped turn", async () => {
    const { root, path } = await fixture(); cleanup.report = join(root, "late-report.json");
    const updates: AgentUpdate[] = []; const onPermission = vi.fn(() => "always");
    const result = await client().run({ cwd: root, sessionId: "replay-session", editPolicy: "scope", prompt: "POLICY_REQUESTS\n" + JSON.stringify({ late: true, requests: [{ tool: writeTool(path) }] }), onPermission, onUpdate: (event) => updates.push(event) });
    expect(result.status).toBe("success"); expect(onPermission).not.toHaveBeenCalled();
    expect(updates.filter((event) => event.kind === "permission_auto_decision")).toHaveLength(1);
    expect(JSON.stringify(updates)).not.toMatch(/OLD_|LATE_/);
    expect(JSON.parse(readFileSync(cleanup.report, "utf8"))).toEqual({ outcome: "cancelled" });
  });

  it("denies unsafe ACP requests and missing/ambiguous allow_once options without asking the operator", async () => {
    const { root, path } = await fixture(); const outside = await fixture(); const updates: AgentUpdate[] = []; const onPermission = vi.fn(() => "once");
    const requests = [
      { tool: { ...writeTool(path), locations: [] } }, { tool: { ...writeTool(path), locations: [{ path }, { path: outside.path }] } },
      { tool: writeTool(outside.path) }, { tool: writeTool(join(root, ".git", "config")) },
      { tool: { ...writeTool(path), name: "Bash", kind: "execute" } }, { tool: { ...writeTool(path), _meta: { requiresElevation: true } } },
      { tool: writeTool(path), options: [{ optionId: "always", name: "Always", kind: "allow_always" }] },
      { tool: writeTool(path), options: [{ optionId: "ambiguous", name: "Once", kind: "allow_once" }, { optionId: "ambiguous", name: "Always", kind: "allow_always" }] }
    ];
    const result = await client().run({ cwd: root, editPolicy: "scope", prompt: "POLICY_REQUESTS\n" + JSON.stringify({ requests }), onPermission, onUpdate: (event) => updates.push(event) });
    expect(result.status).toBe("success"); expect(JSON.parse(result.response)).toEqual(requests.map(() => ({ outcome: "cancelled" })));
    expect(onPermission).not.toHaveBeenCalled(); expect(updates.filter((event) => event.kind === "permission_auto_decision")).toHaveLength(requests.length);
  });
});
