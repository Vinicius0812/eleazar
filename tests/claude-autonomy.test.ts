import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { ClaudeAcpClient } from "../src/adapters/claude-acp.js";
import { claudeAutonomyDecision } from "../src/adapters/claude-edit-policy.js";
import { CodexAcpClient } from "../src/adapters/codex-acp.js";
import type { EffectiveAutonomy } from "../src/core/autonomy.js";
import type { AgentPermissionRequest, AgentUpdate, AgentWriteReviewRequest } from "../src/core/contracts.js";

const dirs: string[] = [];
async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), "eleazar-autonomy-"));
  dirs.push(cwd);
  const file = join(cwd, "sample.ts");
  await writeFile(file, "old");
  return { cwd, file };
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true, maxRetries: 5 })));
});
const read = (path: string) => ({ name: "Read", kind: "read", rawInput: { file_path: path }, locations: [{ path }] });
const write = (path: string, content = "PRIVATE_CONTENT") => ({ name: "Write", kind: "edit", title: "PRIVATE_TITLE",
  rawInput: { file_path: path, content }, locations: [{ path }] });
const automatic: EffectiveAutonomy = { profile: "automatic", rules: { read: "allow", create: "allow", edit: "allow" }, paths: [] };
const client = () => new ClaudeAcpClient({ entryPath: fileURLToPath(new URL("./fixtures/fake-claude-acp-agent.mjs", import.meta.url)),
  resolveRuntime: async () => ({ path: process.execPath, version: "fixture", source: "user" }) });
const prompt = (requests: object[]) => "POLICY_REQUESTS\n" + JSON.stringify({ autonomy: true, requests });
const once = { outcome: "selected", optionId: "once" };
const denied = { outcome: "cancelled" };

it("distinguishes creates and overwrites and combines rules across all roots by whole path segments", async () => {
  const { cwd, file } = await fixture();
  const nested = join(cwd, "src");
  await mkdir(nested);
  const target = join(nested, "sample.ts");
  await writeFile(target, "old");
  const policy: EffectiveAutonomy = { profile: "advanced", rules: { read: "ask", create: "allow", edit: "deny" }, paths: [] };
  const check = (tool: ReturnType<typeof read>, paths: EffectiveAutonomy["paths"]) =>
    claudeAutonomyDecision(tool, [cwd, nested], "scope", { ...automatic, paths }).decision;
  expect(claudeAutonomyDecision(write(file), [cwd], "scope", policy).decision).toBe("deny");
  expect(claudeAutonomyDecision(write(join(cwd, "missing")), [cwd], "scope", policy).decision).toBe("approve");
  expect(claudeAutonomyDecision(read(file), [cwd], "scope", policy).decision).toBe("manual");
  expect(claudeAutonomyDecision(write(file), [cwd], "review", automatic).decision).toBe("manual");
  expect(check(write(file, ""), [])).toBe("manual");
  expect(check(write(target), [{ path: "src", access: "review" }])).toBe("manual");
  expect(check(read(target), [{ path: "src", access: "read-only" }])).toBe("approve");
  expect(check(write(target), [{ path: "src", access: "review" }, { path: "sample.ts", access: "read-only" }])).toBe("deny");
  expect(check(read(target), [{ path: "src/sample.ts", access: "deny" }, { path: "sample.ts", access: "review" }])).toBe("deny");
  expect(check(write(join(cwd, "src2", "a")), [{ path: "src", access: "deny" }])).toBe("approve");
  if (process.platform === "win32") expect(check(read(target), [{ path: "SRC", access: "deny" }])).toBe("deny");
});

it("protects managed worktrees, metadata, links and reads just like writes", async () => {
  const { cwd, file } = await fixture();
  const worktree = join(cwd, ".eleazar", "worktrees", "task");
  await mkdir(worktree, { recursive: true });
  const target = join(worktree, "file.ts");
  await writeFile(target, "old");
  expect(claudeAutonomyDecision(read(target), [worktree], "scope", automatic).decision).toBe("deny");
  expect(claudeAutonomyDecision(read(target), [worktree], "scope", automatic, [worktree]).decision).toBe("approve");
  const secret = join(cwd, ".env");
  await writeFile(secret, "fixture");
  const alias = join(cwd, "alias");
  await symlink(worktree, alias, process.platform === "win32" ? "junction" : "dir");
  for (const tool of [read(secret), read(join(alias, "file.ts")), read(join(cwd, "missing")), read(target),
    { ...read(file), _meta: { requiresElevation: true } }, { ...read(file), rawInput: { file_path: file, command: "x" } },
    { ...read(file), locations: [{ path: secret }] }, { ...read(file), name: "Grep" }, { ...write(file), name: "Delete" }]) {
    expect(claudeAutonomyDecision(tool, [cwd], "scope", automatic).decision).toBe("deny");
  }
  await link(file, join(cwd, "hard"));
  expect(claudeAutonomyDecision(read(file), [cwd], "scope", automatic).decision).toBe("deny");
});

it("asks for each read and limits choices to this use while auditing automatic decisions without raw contents", async () => {
  const { cwd, file } = await fixture();
  const other = await fixture();
  const events: AgentUpdate[] = [];
  const decisions = vi.fn((input: AgentPermissionRequest) => input.toolKind === "read" ? "once" : "always");
  const result = await client().run({ cwd, additionalDirectories: [other.cwd], editPolicy: "scope",
    autonomy: { profile: "advanced", rules: { read: "ask", create: "allow", edit: "ask" }, paths: [] },
    onPermission: decisions, onUpdate: event => events.push(event), prompt: prompt([
      { tool: read(other.file) }, { tool: read(other.file) }, { tool: write(file) }, { tool: write(join(cwd, "new.ts")) },
      { tool: { ...write(file), kind: "execute", name: "Bash" } }, { tool: read(file), options: [
        { optionId: "once", kind: "allow_once", name: "Once" }, { optionId: "once", kind: "allow_always", name: "Always" }] }
    ]) });
  expect(result.status).toBe("success");
  expect(JSON.parse(result.response)).toEqual([once, once, denied, once, denied, denied]);
  expect(decisions).toHaveBeenCalledTimes(3);
  for (const [request] of decisions.mock.calls) expect(request.options.map(item => item.kind)).toEqual(["allow_once", "reject_once"]);
  expect(JSON.stringify([events, decisions.mock.calls])).not.toMatch(/PRIVATE_|SPOOFED/);
  expect(events.filter(event => event.kind === "permission_auto_decision").map(event => event.payload.decision))
    .toEqual(["approved", "denied", "denied"]);
});

it("shows the content of a write only to the opt-in review, never to the general callback or the events", async () => {
  const { cwd, file } = await fixture();
  const events: AgentUpdate[] = [];
  const general = vi.fn((_request: AgentPermissionRequest) => "once");
  const review = vi.fn((_request: AgentWriteReviewRequest) => "once");
  const run = (extra: object) => client().run({ cwd, editPolicy: "scope", onPermission: general, onUpdate: event => events.push(event),
    autonomy: { profile: "supervised", rules: { read: "ask", create: "ask", edit: "ask" }, paths: [] },
    prompt: prompt([{ tool: read(file) }, { tool: write(join(cwd, "new.ts")) }]), ...extra });
  expect(JSON.parse((await run({ onWriteReview: review })).response)).toEqual([once, once]);
  expect(general.mock.calls.map(([request]) => request.toolKind)).toEqual(["read"]);
  expect(review.mock.calls.map(([request]) => request.change)).toMatchObject([{ before: null, after: "PRIVATE_CONTENT" }]);
  expect(JSON.parse((await run({})).response)).toEqual([once, once]);
  expect(general.mock.calls.map(([request]) => request.toolKind)).toEqual(["read", "read", "edit"]);
  expect(review).toHaveBeenCalledOnce();
  for (const [request] of general.mock.calls) expect(request).not.toHaveProperty("change");
  expect(JSON.stringify([events, general.mock.calls])).not.toMatch(/PRIVATE_|SPOOFED/);
});

it("offers a local refusal and names read, create and edit decisions when the provider omits reject_once", async () => {
  const { cwd, file } = await fixture();
  const requests: AgentPermissionRequest[] = [];
  const result = await client().run({ cwd, editPolicy: "scope",
    autonomy: { profile: "supervised", rules: { read: "ask", create: "ask", edit: "ask" }, paths: [] },
    prompt: prompt([read(file), write(join(cwd, "new.ts")), write(file)].map(tool => ({ tool,
      options: [{ optionId: "once", kind: "allow_once", name: "Allow once" }] }))),
    onPermission: input => { requests.push(input); return input.options.find(option => option.kind === "reject_once")?.id ?? null; } });
  expect(result.status).toBe("success");
  expect(JSON.parse(result.response)).toEqual([denied, denied, denied]);
  expect(requests.map(request => request.title)).toEqual(["Ler arquivo", "Criar arquivo", "Alterar arquivo"]);
  expect(requests.map(request => request.options.map(option => option.name))).toEqual([
    ["Permitir uma vez", "Recusar"], ["Permitir uma vez", "Recusar"], ["Permitir uma vez", "Recusar"]
  ]);
});

it("rechecks the actual target after waiting for review, even if both operations are manual", async () => {
  const { cwd, file } = await fixture();
  const path = join(cwd, "missing");
  const result = await client().run({ cwd, editPolicy: "review", autonomy: automatic,
    prompt: prompt([{ tool: write(path) }, { tool: write(file) }]),
    onPermission: async () => { await writeFile(path, "created elsewhere"); return "once"; } });
  expect(JSON.parse(result.response)).toEqual([denied, once]);
});

it("combines an Area's file restrictions and rebased autonomy paths, including after manual review", async () => {
  const { cwd, file } = await fixture();
  const hidden = join(cwd, ".hidden");
  await writeFile(hidden, "secret");
  let valid = true;
  const result = await client().run({ cwd, editPolicy: "scope",
    assertAreaScope() { if (!valid) throw Error("Área alterada"); },
    autonomy: { ...automatic, paths: [{ path: "sample.ts", access: "read-only" }, { path: "manual", access: "review" }] },
    prompt: prompt([{ tool: read(file) }, { tool: write(file) }, { tool: read(hidden) }, { tool: write(join(cwd, "dist", "file")) },
      { tool: write(join(cwd, "new.ts")) }, { tool: write(join(cwd, "manual")) }]),
    onPermission: () => { valid = false; return "once"; } });
  expect(valid).toBe(false);
  expect(JSON.parse(result.response)).toEqual([once, denied, denied, denied, once, denied]);
});

it("rejects an incompatible or resumed session before launching a provider", async () => {
  const resolveRuntime = vi.fn(async () => { throw Error("unexpected launch"); });
  const claude = new ClaudeAcpClient({ entryPath: "unused", resolveRuntime });
  const request = { cwd: process.cwd(), prompt: "fixture", autonomy: automatic, editPolicy: "scope" as const };
  for (const extra of [{ sessionId: "prior" }, { tools: "read" as const }, { assertAreaScope() {}, additionalDirectories: [process.cwd()] }]) {
    expect(await claude.run({ ...request, ...extra })).toMatchObject({ status: "error" });
  }
  expect(await new CodexAcpClient({ entryPath: "unused", resolveRuntime }).run(request)).toMatchObject({ status: "error" });
  expect(resolveRuntime).not.toHaveBeenCalled();
});
