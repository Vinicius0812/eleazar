import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CommitSuggestionService } from "../src/control-room/commit-suggestion.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { runGit } from "../src/adapters/git-runner.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import type { RepositoryPublisher } from "../src/core/control-room.js";
import type { Orchestrator } from "../src/core/orchestrator.js";

it("edita e cria arquivos da Área com revisão, sem expor caminhos negados ou sair da raiz", async () => {
  const home = await mkdtemp(join(tmpdir(), "eleazar-area-editor-"));
  const root = join(home, "project");
  const areaPath = join(root, "src");
  await mkdir(areaPath, { recursive: true });
  await writeFile(join(areaPath, "visible.ts"), "before\n");
  await writeFile(join(areaPath, "hidden.ts"), "secret\n");
  await writeFile(join(areaPath, "locked.ts"), "locked\n");
  await writeFile(join(root, "outside.ts"), "outside\n");
  const store = new SqliteControlRoomStore(join(home, "state.sqlite"));
  const service = createLocalControlRoomService(store);
  const project = service.registerProject({ name: "Fixture", path: root, isolation: "direct" });
  const directoryId = project.directories[0]!.id;
  const area = new ProjectAreas(service).create(project.id, directoryId, "src", "Fonte");
  store.saveAreaAutonomy(area.id, { profile: "advanced", rules: { read: "allow", create: "ask", edit: "ask" }, paths: [
    { path: "hidden.ts", access: "deny" }, { path: "locked.ts", access: "read-only" }
  ] });
  const run = vi.fn(async (_request: { prompt: string }) => ({ route: { selected: "fake" }, result: { status: "success", response: JSON.stringify({ replacement: "updated" }) } }));
  const suggestions = new CommitSuggestionService(store, {} as RepositoryPublisher, { run } as unknown as Orchestrator);
  const server = createControlRoomServer(service, undefined, undefined, undefined, undefined, undefined, undefined, suggestions);
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/projects/${project.id}`;
    const get = (route: string, path = "", reviewed = false) => fetch(`${base}/${route}?areaId=${area.id}&directoryId=${directoryId}&path=${encodeURIComponent(path)}${reviewed ? "&reviewed=true" : ""}`);
    const save = (path: string, content: string, revision: string | null, reviewed = false) => fetch(`${base}/files/content?areaId=${area.id}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ directoryId, path, content, revision, reviewed })
    });
    const roots = await (await get("files/roots")).json();
    expect(roots).toEqual([expect.objectContaining({ areaId: area.id, directoryId, path: expect.stringMatching(/src$/) })]);
    expect(roots[0]).not.toHaveProperty("gitRoot");
    const listing = await (await get("files")).json();
    expect(listing.entries.map((entry: { name: string }) => entry.name)).toEqual(["locked.ts", "visible.ts"]);
    const search = (query: string) => fetch(`${base}/files/search?areaId=${area.id}&directoryId=${directoryId}&q=${encodeURIComponent(query)}`);
    expect((await (await search("visible")).json()).paths).toEqual(["visible.ts"]);
    expect((await (await search("hidden")).json()).paths).toEqual([]);
    expect((await get("files/content", "hidden.ts")).status).toBe(409);
    expect((await get("files/content", "../outside.ts")).status).toBe(400);
    const visible = await (await get("files/content", "visible.ts")).json();
    expect(visible).toMatchObject({ path: "visible.ts", content: "before\n", revision: expect.any(String) });
    expect((await save("visible.ts", "after\n", visible.revision)).status).toBe(409);
    expect((await save("visible.ts", "after\nprivate\n", visible.revision, true)).status).toBe(200);
    expect((await save("visible.ts", "stale\n", visible.revision, true)).status).toBe(409);
    expect(await readFile(join(areaPath, "visible.ts"), "utf8")).toBe("after\nprivate\n");
    const current = await (await get("files/content", "visible.ts")).json();
    const suggest = (path: string, reviewed: boolean) => fetch(`${base}/edit-suggestion?areaId=${area.id}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ directoryId, path, revision: current.revision, selection: "after", instruction: "Ajuste", reviewed })
    });
    expect((await suggest("visible.ts", false)).status).toBe(409);
    expect((await suggest("hidden.ts", true)).status).toBe(409);
    expect((await suggest("visible.ts", true)).status).toBe(200);
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![0].prompt).toContain("after");
    expect(run.mock.calls[0]![0].prompt).not.toMatch(/private|secret|hidden\.ts/);
    expect((await save("new.ts", "new\n", null)).status).toBe(409);
    expect((await save("new.ts", "new\n", null, true)).status).toBe(200);
    expect((await save("new.ts", "overwrite\n", null, true)).status).toBe(409);
    expect(await readFile(join(areaPath, "new.ts"), "utf8")).toBe("new\n");
    const locked = await (await get("files/content", "locked.ts")).json();
    expect(locked.editUnavailable).toMatch(/somente leitura/);
    expect((await save("locked.ts", "write\n", locked.revision, true)).status).toBe(409);
    store.saveAreaAutonomy(area.id, { profile: "advanced", rules: { read: "ask", create: "allow", edit: "allow" }, paths: [] });
    expect((await get("files/content", "visible.ts")).status).toBe(409);
    expect((await get("files/content", "visible.ts", true)).status).toBe(200);
    expect((await (await get("files")).json()).entries).toEqual([]);
    expect((await (await get("files", "", true)).json()).entries.length).toBeGreaterThan(0);
    expect((await save("visible.ts", "blocked\n", current.revision)).status).toBe(409);
    await rename(areaPath, join(root, "moved")); await mkdir(areaPath);
    expect((await get("files/roots")).status).toBe(409);
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});

it("mostra busca, mudanças e diff Git só com caminhos relativos à Área", async () => {
  const home = await mkdtemp(join(tmpdir(), "eleazar-area-editor-git-"));
  const root = join(home, "project");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "other"));
  await writeFile(join(root, "src", "visible.ts"), "before\n");
  await writeFile(join(root, "src", "hidden.ts"), "hidden\n");
  await writeFile(join(root, "other", "outside.ts"), "outside\n");
  const git = (...args: string[]) => runGit(root, ["-c", "user.name=Eleazar Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", ...args]);
  await git("init", "--template="); await git("add", "--all"); await git("commit", "-m", "fixture");
  const store = new SqliteControlRoomStore(join(home, "state.sqlite"));
  const service = createLocalControlRoomService(store);
  const project = service.registerProject({ name: "Git", path: root, isolation: "direct" });
  const directoryId = project.directories[0]!.id;
  const area = new ProjectAreas(service).create(project.id, directoryId, "src", "Fonte");
  store.saveAreaAutonomy(area.id, { profile: "automatic", rules: {}, paths: [{ path: "hidden.ts", access: "deny" }] });
  await writeFile(join(root, "src", "visible.ts"), "after\n");
  await writeFile(join(root, "src", "hidden.ts"), "changed hidden\n");
  await writeFile(join(root, "other", "outside.ts"), "changed outside\n");
  const server = createControlRoomServer(service);
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/projects/${project.id}`;
    const get = (route: string, params = "") => fetch(`${base}/${route}?areaId=${area.id}&directoryId=${directoryId}${params}`);
    const changes = await (await get("changes")).json();
    expect(changes.changes).toEqual([expect.objectContaining({ path: "visible.ts", kind: "modified" })]);
    expect((await (await get("files/search", "&q=visible")).json()).paths).toEqual(["visible.ts"]);
    expect((await (await get("files/search", "&q=hidden")).json()).paths).toEqual([]);
    const file = await (await get("files/content", "&path=visible.ts")).json();
    expect(file.diff).toContain("+after");
    expect(JSON.stringify(file)).not.toMatch(/outside\.ts|hidden\.ts|changed hidden/);
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
