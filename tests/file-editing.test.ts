import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskFileExplorer, maxPreviewBytes, safeSegments } from "../src/control-room/file-explorer.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { CommitSuggestionService } from "../src/control-room/commit-suggestion.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import type { RepositoryPublisher } from "../src/core/control-room.js";
import type { Orchestrator } from "../src/core/orchestrator.js";

const hooks = vi.hoisted(() => ({ failRename: false, staged: null as (() => Promise<void>) | null }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, renameSync: (...args: Parameters<typeof fs.renameSync>) => { if (hooks.failRename) throw new Error("rename recusado"); return fs.renameSync(...args); } };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, open: async (...args: Parameters<typeof fs.open>) => {
    const handle = await fs.open(...args);
    if (String(args[0]).includes(".eleazar-edit-")) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { await sync(); await hooks.staged?.(); };
    }
    return handle;
  } };
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { hooks.failRename = false; hooks.staged = null; for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "eleazar-edit-"));
  const directory = join(home, "files");
  await mkdir(directory);
  const store = new SqliteControlRoomStore(join(home, "state.sqlite"));
  cleanups.push(async () => { store.close(); await rm(home, { recursive: true, force: true, maxRetries: 3 }); });
  const service = createLocalControlRoomService(store);
  const project = service.registerProject({ name: "Arquivos", path: directory, isolation: "direct" });
  const task = service.createTask({ projectId: project.id, title: "Editar", prompt: "Editar" });
  const directoryId = project.directories[0]!.id;
  const explorer = new TaskFileExplorer(service, 0);
  return { home, directory, service, store, project, task, directoryId, explorer };
}

describe("Edição segura no explorador", () => {
  it("valida seleção e revisão antes e depois da sugestão sem escrever no arquivo", async () => {
    const f = await fixture();
    const path = "privado.ts";
    const file = join(f.directory, path);
    const content = "NAO_ENVIAR\r\n  um\r\n  dois\r\n";
    await writeFile(file, content);
    const { revision } = await f.explorer.file(f.task.id, f.directoryId, path);
    const input = { directoryId: f.directoryId, path, revision, selection: "  um\n  dois", instruction: "Compacte" };
    const output = { route: { selected: "fake" }, result: { status: "success", response: JSON.stringify({ replacement: "  três" }) } };
    const run = vi.fn(async (_request: { prompt: string }) => output);
    const suggestions = new CommitSuggestionService(f.store, {} as RepositoryPublisher, { run } as unknown as Orchestrator);
    const server = createControlRoomServer(f.service, undefined, undefined, undefined, undefined, f.explorer, undefined, suggestions);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as { port: number };
      const post = (scope: string, changes: object = {}) => fetch(`http://127.0.0.1:${port}/api/control-room/${scope}/edit-suggestion`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...input, ...changes })
      });
      const project = `projects/${f.project.id}`;
      const task = `tasks/${f.task.id}`;
      await mkdir(join(f.directory, "area"));
      const area = new ProjectAreas(f.service).create(f.project.id, f.directoryId, "area", "Área");
      const restricted = f.service.createTask({ projectId: f.project.id, areaId: area.id, title: "Área", prompt: "Editar" });
      expect((await post(`tasks/${restricted.id}`)).status).toBe(409);
      expect((await post(project, { revision: "0".repeat(64) })).status).toBe(409);
      expect((await post(task, { directoryId: "outro" })).status).toBe(404);
      expect((await post(project, { path: "../fora" })).status).toBe(400);
      expect((await post(task, { selection: "fora do arquivo" })).status).toBe(409);
      expect((await post(task, { instruction: "a".repeat(2001) })).status).toBe(400);
      expect(run).not.toHaveBeenCalled();
      for (const scope of [project, task]) {
        const response = await post(scope);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toEqual({ provider: "fake", replacement: "  três" });
      }
      const request = run.mock.calls[0]![0];
      expect(request.prompt).toContain(JSON.stringify({ selection: input.selection, instruction: input.instruction }));
      expect(request.prompt).not.toMatch(/privado|NAO_ENVIAR|eleazar-edit/);
      expect(await readFile(file, "utf8")).toBe(content);
      expect(f.store.listExecutions(f.task.id)).toHaveLength(0);
      run.mockImplementationOnce(async () => { await writeFile(file, "mudou"); return output; });
      expect((await post(task)).status).toBe(409);
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  });

  it("salva em ambos os escopos preservando BOM UTF-8, CRLF e permissões", async () => {
    const f = await fixture();
    const path = join(f.directory, "codigo.php");
    await writeFile(path, "\uFEFF<?php\r\necho 'olá';\r\n");
    await chmod(path, 0o640);
    const mode = (await stat(path)).mode & 0o777;
    const original = await f.explorer.file(f.task.id, f.directoryId, "codigo.php");
    expect(original.revision).toMatch(/^[a-f0-9]{64}$/);
    const saved = await f.explorer.save(f.task.id, f.directoryId, "codigo.php", { revision: original.revision!, content: "<?php\necho 'ação';\n" });
    expect(await readFile(path, "utf8")).toBe("\uFEFF<?php\r\necho 'ação';\r\n");
    expect((await stat(path)).mode & 0o777).toBe(mode);
    expect(saved.revision).not.toBe(original.revision);
    await f.explorer.save({ projectId: f.project.id }, f.directoryId, "codigo.php", { revision: saved.revision!, content: "<?php\necho 'projeto';\n" });
    expect(await readFile(path, "utf8")).toContain("'projeto';\r\n");
    expect((await readdir(f.directory)).filter((name) => name.startsWith(".eleazar-edit-"))).toEqual([]);
  });

  it("não sobrescreve mudanças externas nem uma pasta substituída com os mesmos bytes", async () => {
    const f = await fixture();
    const path = join(f.directory, "a.txt");
    await writeFile(path, "original\n");
    const original = await f.explorer.file(f.task.id, f.directoryId, "a.txt");
    await writeFile(path, "mudança externa\n");
    await expect(f.explorer.save(f.task.id, f.directoryId, "a.txt", { revision: original.revision!, content: "rascunho\n" })).rejects.toMatchObject({ statusCode: 409 });
    expect(await readFile(path, "utf8")).toBe("mudança externa\n");
    const current = await f.explorer.file(f.task.id, f.directoryId, "a.txt");
    await rename(f.directory, join(f.home, "anterior"));
    await mkdir(f.directory); await writeFile(path, "mudança externa\n");
    await expect(f.explorer.save(f.task.id, f.directoryId, "a.txt", { revision: current.revision!, content: "rascunho\n" })).rejects.toMatchObject({ statusCode: 409 });
    expect(await readFile(path, "utf8")).toBe("mudança externa\n");
  });

  it.each(["../fora", "sub/../../fora", "sub/.git/config", "sub/.GiT/config", "sub/.git. /config", "a.txt:stream", "sub./a", "sub /a", "NUL.txt"])("recusa caminho protegido %s", (path) => {
    expect(() => safeSegments(path)).toThrow();
  });

  it("recusa novos arquivos, binários, UTF-8 inválido, tamanho excessivo e quebras mistas", async () => {
    const f = await fixture();
    for (const [name, content] of [["bin", Buffer.from("a".repeat(9_000) + "\0")], ["latin", Buffer.from([0xe9])], ["grande", Buffer.alloc(maxPreviewBytes + 1, 97)], ["misto", Buffer.from("um\r\ndois\n")]] as const) {
      await writeFile(join(f.directory, name), content);
      const file = await f.explorer.file(f.task.id, f.directoryId, name);
      expect(file.revision).toBeNull();
      await expect(f.explorer.save(f.task.id, f.directoryId, name, { revision: "0".repeat(64), content: "novo" })).rejects.toThrow();
      expect(await readFile(join(f.directory, name))).toEqual(content);
    }
    await expect(f.explorer.save(f.task.id, f.directoryId, "novo.txt", { revision: "0".repeat(64), content: "novo" })).rejects.toThrow();
    expect(await readdir(f.directory)).not.toContain("novo.txt");
  });

  it("mantém leitura de links internos mas nunca permite salvar através deles ou do root vinculado", async () => {
    const f = await fixture();
    const sub = join(f.directory, "real"); await mkdir(sub); await writeFile(join(sub, "a.txt"), "original");
    await symlink(sub, join(f.directory, "alias"), "junction");
    const file = await f.explorer.file(f.task.id, f.directoryId, "alias/a.txt");
    expect(file.content).toBe("original"); expect(file.revision).toBeNull();
    await expect(f.explorer.save(f.task.id, f.directoryId, "alias/a.txt", { revision: "0".repeat(64), content: "outro" })).rejects.toThrow(/junctions/);
    expect(await readFile(join(sub, "a.txt"), "utf8")).toBe("original");
    const aliasRoot = join(f.home, "alias-root"); await symlink(f.directory, aliasRoot, "junction");
    const project = f.service.registerProject({ name: "Alias", path: aliasRoot });
    const rootFile = await f.explorer.file({ projectId: project.id }, project.directories[0]!.id, "real/a.txt");
    expect(rootFile.content).toBe("original"); expect(rootFile.revision).toBeNull();
  });

  it("preserva o original e limpa o estágio quando o rename falha", async () => {
    const f = await fixture(); await writeFile(join(f.directory, "a.txt"), "original");
    const file = await f.explorer.file(f.task.id, f.directoryId, "a.txt");
    hooks.failRename = true;
    await expect(f.explorer.save(f.task.id, f.directoryId, "a.txt", { revision: file.revision!, content: "novo" })).rejects.toThrow("rename recusado");
    expect(await readFile(join(f.directory, "a.txt"), "utf8")).toBe("original");
    expect(await readdir(f.directory)).toEqual(["a.txt"]);
  });

  it("recusa um arquivo de estágio alterado antes da substituição", async () => {
    const f = await fixture(); await writeFile(join(f.directory, "a.txt"), "original");
    const file = await f.explorer.file(f.task.id, f.directoryId, "a.txt");
    hooks.staged = async () => { const name = (await readdir(f.directory)).find((name) => name.startsWith(".eleazar-edit-"))!; await writeFile(join(f.directory, name), "alterado por fora"); };
    await expect(f.explorer.save(f.task.id, f.directoryId, "a.txt", { revision: file.revision!, content: "novo" })).rejects.toMatchObject({ statusCode: 409 });
    expect(await readFile(join(f.directory, "a.txt"), "utf8")).toBe("original");
    expect(await readdir(f.directory)).toEqual(["a.txt"]);
  });

  it("recusa salvar quando outro projeto ocupa um diretório sobreposto, inclusive durante o estágio", async () => {
    const f = await fixture(); await writeFile(join(f.directory, "a.txt"), "original");
    const file = await f.explorer.file(f.task.id, f.directoryId, "a.txt");
    const other = f.service.registerProject({ name: "Pai", path: f.home, isolation: "direct" });
    const running = f.service.createTask({ projectId: other.id, title: "Agente", prompt: "Agente" });
    hooks.staged = async () => { await f.service.dispatch(running.id, { selectedProvider: "codex", reason: "fake", candidates: [], requestedActions: ["read_project"] }); };
    await expect(f.explorer.save(f.task.id, f.directoryId, "a.txt", { revision: file.revision!, content: "novo" })).rejects.toMatchObject({ statusCode: 409 });
    expect(await readFile(join(f.directory, "a.txt"), "utf8")).toBe("original");
    expect(await readdir(f.directory)).toEqual(["a.txt"]);
    hooks.staged = null;
    await expect(f.explorer.save({ projectId: f.project.id }, f.directoryId, "a.txt", { revision: file.revision!, content: "novo" })).rejects.toThrow(/agente/);
  });

  it("expõe POST JSON para tarefa e projeto, mantém escopo e retorna conflito com revisão antiga", async () => {
    const f = await fixture(); await writeFile(join(f.directory, "a.txt"), "original");
    const server = createControlRoomServer(f.service);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as { port: number };
      const base = `http://127.0.0.1:${address.port}/api/control-room`;
      for (const scope of [`tasks/${f.task.id}`, `projects/${f.project.id}`]) {
        const file = await f.explorer.file(f.task.id, f.directoryId, "a.txt");
        const body = { directoryId: f.directoryId, path: "a.txt", revision: file.revision!, content: `salvo ${scope}\n` };
        const response = await fetch(`${base}/${scope}/files/content`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ content: body.content, revision: expect.any(String) });
        expect((await fetch(`${base}/${scope}/files/content`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status).toBe(409);
        expect((await fetch(`${base}/${scope}/files/content`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, directoryId: "fora" }) })).status).toBe(404);
        expect((await fetch(`${base}/${scope}/files/content`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, path: "a.txt " }) })).status).toBe(400);
        expect((await fetch(`${base}/${scope}/files/content`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status).toBe(415);
      }
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  });
});
