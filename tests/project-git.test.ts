import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runProcess } from "../src/adapters/process-runner.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { CommitSuggestionService } from "../src/control-room/commit-suggestion.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import type { RepositoryPublisher } from "../src/core/control-room.js";
import type { Orchestrator } from "../src/core/orchestrator.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0)) await close(); });

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "eleazar-git-"));
  const repo = join(home, "repo");
  const remote = join(home, "origin.git");
  await mkdir(repo);
  const store = new SqliteControlRoomStore(join(home, "test.sqlite"));
  const service = createLocalControlRoomService(store);
  const run = vi.fn(async (_input: { prompt: string }) => ({ route: { selected: "fake" },
    result: { status: "success", response: JSON.stringify({ type: "fix", scope: "", summary: "ajuste", details: [] }) } }));
  const suggestions = new CommitSuggestionService(store, {} as RepositoryPublisher, { run } as unknown as Orchestrator);
  const server = createControlRoomServer(service, undefined, undefined, undefined, undefined, undefined, undefined, suggestions);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  });
  async function git(...args: string[]) {
    const result = await runProcess("git", args, { cwd: repo, env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" } });
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  }
  await git("init", "-b", "main");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "Teste");
  await git("config", "commit.gpgsign", "false");
  await writeFile(join(repo, "initial.txt"), "base\n");
  await git("add", ".");
  await git("commit", "-m", "base");
  const project = service.registerProject({ path: repo, name: "Repo", isolation: "direct" });
  const directoryId = project.directories[0]!.id;
  const { port } = server.address() as { port: number };
  const post = async (route: string, body: Record<string, unknown>, status = 200) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/control-room/projects/${project.id}/git/${route}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ directoryId, ...body })
    });
    const data = await response.json() as { id: string; error?: string };
    expect(response.status, data.error).toBe(status);
    return data;
  };
  return { service, store, project, directoryId, git, repo, remote, post, run };
}

describe("Central Git", () => {
  it("aprova uma seleção literal e renomeada sem tocar no índice alheio", async () => {
    const { repo, git, post } = await fixture();
    await git("mv", "initial.txt", "novo.txt");
    await writeFile(join(repo, "x.txt"), "alheio");
    await git("add", "x.txt");
    const staged = await git("ls-files", "-s", "x.txt");
    await writeFile(join(repo, "[x].txt"), "incluído");
    const files = ["initial.txt", "novo.txt", "[x].txt"];
    const data = { kind: "commit", title: "alteração", body: "detalhe", files };
    await post("preview", { ...data, files: ["novo.txt"] }, 400);
    const preview = await post("preview", data);
    expect(preview).toMatchObject({ ...data, branch: "main", head: await git("rev-parse", "HEAD") });
    await post("confirm", { id: preview.id, directoryId: "outro" }, 409);
    await post("confirm", { id: preview.id });
    await post("confirm", { id: preview.id }, 409);
    expect(await git("ls-files", "-s", "x.txt")).toBe(staged);
    expect(await git("ls-tree", "--name-only", "HEAD")).toBe("[x].txt\nnovo.txt");
    expect(await git("log", "-1", "--format=%B")).toBe("alteração\n\ndetalhe");
  }, 60_000);

  it("recusa alterações posteriores, expiração, concorrência e tarefa direta", async () => {
    const { repo, post, store, service, project, directoryId } = await fixture();
    const data = { kind: "commit", title: "teste", files: ["initial.txt"] };
    await writeFile(join(repo, "initial.txt"), "um");
    const preview = await post("preview", data);
    await writeFile(join(repo, "initial.txt"), "dois");
    await post("confirm", { id: preview.id }, 400);
    await post("confirm", { id: preview.id }, 409);
    const expires = await post("preview", data);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301_000);
    await post("confirm", { id: expires.id }, 409);
    clock.mockRestore();
    await store.withProjectPublication(directoryId, () => post("preview", data, 409));
    const task = service.createTask({ projectId: project.id, title: "Teste", prompt: "Teste" });
    await service.dispatch(task.id, { selectedProvider: "claude", reason: "test", candidates: [], requestedActions: [] });
    await post("preview", data, 409);
  }, 60_000);

  it("envia apenas contagens selecionadas e contexto filtrado ao Automático", async () => {
    const { repo, post, run } = await fixture();
    await writeFile(join(repo, "privado.ts"), "segredo");
    await writeFile(join(repo, "initial.txt"), "não selecionado");
    const files = ["privado.ts"];
    await post("suggest", { files, context: "a".repeat(281) }, 400);
    await post("suggest", { files: ["fora"] }, 400);
    expect(await post("suggest", { files, context: "Corrige login token=abc src/privado.ts" })).toMatchObject({ provider: "fake" });
    expect(run).toHaveBeenCalledTimes(1);
    const request = run.mock.calls[0]![0];
    expect(request).toMatchObject({ tools: "deny" });
    expect(request.prompt).toContain("Corrige login");
    expect(request.prompt).toContain('"untracked":1');
    expect(request.prompt).toContain('"modified":0');
    expect(request.prompt).not.toMatch(/privado|segredo|initial|abc|não selecionado/);
  });

  it("cria uma branch, envia vários commits e bloqueia mudanças de destino ou divergência", async () => {
    const { git, remote, post } = await fixture();
    await git("init", "--bare", remote);
    await git("remote", "add", "origin", remote);
    const data = { kind: "push" };
    const first = await post("preview", data);
    expect(first).toMatchObject({ newBranch: true, commits: 1 });
    await post("confirm", { id: first.id });
    const base = await git("rev-parse", "HEAD");
    await git("commit", "--allow-empty", "-m", "a");
    await git("commit", "--allow-empty", "-m", "b");
    const second = await post("preview", data);
    expect(second).toMatchObject({ commits: 2 });
    await git("remote", "set-url", "origin", remote + ".outro");
    await post("confirm", { id: second.id }, 400);
    await git("remote", "set-url", "origin", remote);
    await post("confirm", { id: (await post("preview", data)).id });
    const tip = await git("rev-parse", "HEAD");
    expect(await git("--git-dir", remote, "rev-parse", "refs/heads/main")).toBe(tip);
    await git("commit", "--allow-empty", "-m", "c");
    const pending = await post("preview", data);
    await git("--git-dir", remote, "update-ref", "refs/heads/main", base);
    await post("confirm", { id: pending.id }, 400);
    await git("--git-dir", remote, "update-ref", "refs/heads/main", tip);
    await git("checkout", "-b", "outra", base);
    await git("commit", "--allow-empty", "-m", "divergente");
    await git("branch", "-M", "main");
    await post("preview", data, 400);
    expect(await git("--git-dir", remote, "rev-parse", "refs/heads/main")).toBe(tip);
  }, 60_000);
});
