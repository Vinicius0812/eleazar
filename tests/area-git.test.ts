import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runProcess } from "../src/adapters/process-runner.js";
import { GhPullRequestInspector } from "../src/adapters/gh-pull-requests.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { TaskFileExplorer } from "../src/control-room/file-explorer.js";
import { ProjectGit } from "../src/control-room/project-git.js";
import { CommitSuggestionService } from "../src/control-room/commit-suggestion.js";
import type { RepositoryPublisher } from "../src/core/control-room.js";
import type { Orchestrator } from "../src/core/orchestrator.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0)) await close(); });

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "eleazar-area-git-"));
  const repo = join(home, "repo");
  const remote = join(home, "origin.git");
  await mkdir(join(repo, "area"), { recursive: true });
  const store = new SqliteControlRoomStore(join(home, "test.sqlite"));
  cleanup.push(async () => { store.close(); await rm(home, { recursive: true, force: true, maxRetries: 3 }); });
  const service = createLocalControlRoomService(store);
  const run = vi.fn(async (_input: { prompt: string }) => ({ route: { selected: "fake" },
    result: { status: "success", response: JSON.stringify({ type: "fix", scope: "", summary: "ajuste", details: [] }) } }));
  const suggestions = new CommitSuggestionService(store, {} as RepositoryPublisher, { run } as unknown as Orchestrator);
  const areas = new ProjectAreas(service);
  const api = new ProjectGit(store, new TaskFileExplorer(service), suggestions, areas);
  async function git(...args: string[]) {
    const result = await runProcess("git", args, { cwd: repo, env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" } });
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  }
  const write = (file: string, content: string) => writeFile(join(repo, file), content + "\n");
  await git("init", "-b", "main");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "Teste");
  await git("config", "commit.gpgsign", "false");
  await write("area/a.txt", "base");
  await write("area/b.txt", "other");
  await write("outside.txt", "foreign");
  await git("add", ".");
  await git("commit", "-m", "mixed");
  const project = service.registerProject({ path: repo, name: "Repo", isolation: "direct" });
  const directory = project.directories[0]!.id;
  const area = areas.create(project.id, directory, "area", "Area");
  const target = [project.id, directory] as const;
  const commit = (...files: string[]) => api.preview(...target, "commit", files, "limited", "", area.id);
  const push = () => api.preview(...target, "push", [], "", "", area.id);
  const confirm = (id: string) => api.confirm(...target, id, area.id);
  return { git, api, target, area, repo, remote, write, store, run, commit, push, confirm };
}

it("limits selection, generated prompt, history and approval to one Area and preserves unrelated staged entries", async () => {
  const { git, api, target, area, write, run, commit, confirm, store } = await fixture();
  await write("outside.txt", "excluded");
  await git("add", "outside.txt");
  await write("area/[a].txt", "literal");
  await write("area/a.txt", "different");
  await git("rm", "area/b.txt");
  const files = ["[a].txt", "b.txt"];
  await api.suggest(...target, files, "", undefined, area.id);
  expect(run.mock.calls[0]![0].prompt).not.toMatch(/outside|excluded|literal|b\.txt/);
  const preview = await commit(...files);
  expect(preview.files).toEqual(files);
  await expect(api.confirm(...target, preview.id)).rejects.toThrow(/inválida/);
  await expect(api.confirm(...target, preview.id, "different")).rejects.toThrow(/inválida/);
  await confirm(preview.id);
  expect(await git("diff", "--cached", "--name-only")).toBe("outside.txt");
  expect(await git("diff", "--name-only", "--no-renames", "HEAD^", "HEAD")).toBe("area/[a].txt\narea/b.txt");
  expect((await api.history(...target, area.id)).commits.map(c => c.subject)).toEqual(["limited"]);
  const stale = await commit("a.txt");
  store.saveAreaAutonomy(area.id, { profile: "advanced", rules: { edit: "deny" }, paths: [] });
  await expect(confirm(stale.id)).rejects.toThrow(/mudaram/);
  await expect(commit("a.txt")).rejects.toThrow(/bloqueado/);
}, 60000);

it("blocks cross-boundary moves and requires both ends of an internal rename", async () => {
  const { git, commit, confirm } = await fixture();
  await git("mv", "outside.txt", "area/in.txt");
  await expect(commit("in.txt")).rejects.toThrow();
  await git("mv", "area/a.txt", "area/out.txt");
  await expect(commit("out.txt")).rejects.toThrow();
  await confirm((await commit("a.txt", "out.txt")).id);
  expect(await git("diff", "--cached", "--no-renames", "--name-only")).toBe("area/in.txt\noutside.txt");
}, 60000);

it("requires the project flow for active Git hooks even when installed after review", async () => {
  const { repo, git, write, commit, confirm, push } = await fixture();
  await write("area/a.txt", "updated");
  const preview = await commit("a.txt");
  await git("config", "core.hooksPath", "custom-hooks");
  await mkdir(join(repo, "custom-hooks"));
  for (const name of ["pre-commit", "pre-push"]) {
    await writeFile(join(repo, "custom-hooks", name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  }
  await expect(confirm(preview.id)).rejects.toThrow(/hooks Git ativos/);
  await expect(commit("a.txt")).rejects.toThrow(/hooks Git ativos/);
  await expect(push()).rejects.toThrow(/hooks Git ativos/);
  expect(await git("rev-parse", "HEAD")).toBe(preview.head);
}, 60000);

it("pins the remote tip, permits linear Area-only pushes and blocks even reverted external changes", async () => {
  const { git, api, target, area, remote, write, push, confirm } = await fixture();
  await git("init", "--bare", remote);
  await git("remote", "add", "origin", remote);
  await expect(push()).rejects.toThrow(/branch existente/);
  await git("push", "origin", "main");
  await write("area/a.txt", "updated");
  await git("commit", "-am", "only area");
  const preview = await push();
  await git("push", "origin", "main");
  await expect(confirm(preview.id)).rejects.toThrow();
  await write("area/a.txt", "updated again");
  await git("commit", "-am", "area again");
  await confirm((await push()).id);
  expect(await git("--git-dir", remote, "rev-parse", "main")).toBe(await git("rev-parse", "HEAD"));
  await write("outside.txt", "new");
  await write("area/a.txt", "mixed");
  await git("commit", "-am", "mixed change");
  await write("outside.txt", "foreign");
  await git("commit", "-am", "restore");
  await expect(push()).rejects.toThrow(/autorizados/);
  vi.spyOn(GhPullRequestInspector.prototype, "find").mockResolvedValue({
    url: "https://github.com/example/test/pull/1", number: 1, state: "open", isDraft: false, title: "private",
    reviewDecision: null, mergeable: "unknown", checks: { total: 0, passed: 0, failed: 0, pending: 0, failing: [] }
  });
  expect(await api.pullRequest(...target, area.id)).toEqual({ branch: "main", pullRequest: {
    url: "https://github.com/example/test/pull/1", number: 1, state: "open", isDraft: false
  } });
}, 60000);
