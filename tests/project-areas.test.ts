import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AcpConversationAgent } from "../src/adapters/acp-conversation-agent.js";
import { createConversationService } from "../src/control-room/conversations.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import type { AgentRunRequest } from "../src/core/contracts.js";
import type { ProjectArea } from "../src/core/project-area.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { acpRegistry } from "./helpers.js";

it("keeps two pilot areas separate over HTTP, through context and after reopening SQLite", async () => {
  const temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-project-areas-"));
  const dbPath = join(temp, "control-room.sqlite");
  const root = join(temp, "project");
  const db = new SqliteControlRoomStore(dbPath);
  const service = createLocalControlRoomService(db);
  const run = vi.fn(async (_input: AgentRunRequest) => ({ provider: "claude" as const, status: "success" as const,
    response: "Resposta [[ELEAZAR:COORDENADOR]]", durationMs: 1 }));
  const agent = new AcpConversationAgent(() => ({ run }));
  const conversations = createConversationService(db, service, acpRegistry(), agent);
  const server = createControlRoomServer(service, undefined, undefined, undefined, undefined, undefined, undefined, undefined, conversations);
  try {
    await mkdir(join(root, "a", "nested"), { recursive: true });
    await mkdir(join(root, "b"), { recursive: true });
    await writeFile(join(root, "a", "note.txt"), "ONLY_AREA_A");
    await writeFile(join(root, "a", "nested", "small.txt"), "nested file");
    await writeFile(join(root, "b", "note.txt"), "ONLY_AREA_B");
    await writeFile(join(root, "external.txt"), "NOT_CONTEXT");
    await writeFile(join(root, "a", ".env"), "NOT_CONTEXT");
    await link(join(root, "external.txt"), join(root, "a", "alias.txt"));
    await symlink(join(root, "b"), join(root, "a", "linked"), "junction");
    const project = service.registerProject({ name: "Projeto piloto", path: root });
    const directoryId = project.directories[0]!.id;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room`;
    const post = (path: string, value: object) => fetch(base + path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value)
    });
    const get = (path: string) => fetch(base + path);
    const areas = `/projects/${project.id}/areas`;
    const create = (path: string, name = path) => post(areas, { directoryId, path, name });
    expect((await create(".")).status).toBe(400);
    expect((await create("../")).ok).toBe(false);
    const resultA = await create("a", "Área A");
    const resultB = await create("b", "Área B");
    expect([resultA.status, resultB.status]).toEqual([201, 201]);
    const a = await resultA.json() as ProjectArea;
    const b = await resultB.json() as ProjectArea;
    expect(a).not.toHaveProperty("rootIdentity");
    expect((await create("a/nested")).status).toBe(409);
    expect((await get(areas + `/${a.id}/files?path=linked`)).status).toBe(404);
    const listing = await (await get(areas + `/${a.id}/files`)).json() as { entries: Array<{ path: string; kind: string; revision: string }> };
    expect(listing.entries.map((row) => row.path)).toEqual(["nested", "note.txt"]);
    expect(await (await get(areas + `/${a.id}/files?q=small`)).json()).toMatchObject({ entries: [{ path: "nested/small.txt" }] });
    expect(await (await get(areas + `/${a.id}/files?q=linked`)).json()).toMatchObject({ entries: [] });
    const ref = { ...listing.entries.find((row) => row.path === "note.txt")!, areaId: a.id, directoryId, projectId: project.id };
    expect(await (await get(`/tasks?projectId=${project.id}&areaId=${a.id}`)).json()).toEqual([]);
    expect((await post("/tasks", { projectId: project.id, areaId: a.id, title: "Não pode ampliar", prompt: "Teste", directoryIds: ["other"] })).status).toBe(409);

    const general = conversations.create({ projectId: project.id });
    const ca = await (await post("/conversations", { projectId: project.id, areaId: a.id })).json() as { id: string };
    const cb = await (await post("/conversations", { projectId: project.id, areaId: b.id })).json() as { id: string };
    expect(await (await get("/conversations")).json()).toEqual([general]);
    expect(await (await get(`/conversations?projectId=${project.id}&areaId=${a.id}`)).json()).toEqual([expect.objectContaining({ id: ca.id })]);
    expect((await post("/conversations", { projectId: "other", areaId: a.id })).status).toBe(404);
    const send = (id: string, options: object = {}) => post(`/conversations/${id}/messages`, { text: "Explique_A", ...options });
    expect((await send(ca.id, { mode: "coordinator", images: [] })).status).toBe(400);
    expect((await send(ca.id, { projectBriefRevision: "global" })).status).toBe(400);
    expect((await send(ca.id, { areaId: b.id })).status).toBe(409);
    expect((await send(cb.id, { references: [ref] })).status).toBe(400);
    for (const path of ["../b/note.txt", "linked/note.txt", "alias.txt", ".env"]) {
      expect((await send(ca.id, { references: [{ ...ref, path }] })).ok).toBe(false);
    }
    expect(run).not.toHaveBeenCalled();
    expect((await send(ca.id, { references: [ref] })).status).toBe(202);
    await vi.waitFor(() => expect(conversations.isActive(ca.id)).toBe(false));
    expect(run.mock.calls[0]![0]).toMatchObject({ tools: "deny", additionalDirectories: [] });
    expect(run.mock.calls[0]![0].prompt).not.toContain("ONLY_AREA_A");
    expect((await send(ca.id, { references: [ref], includeReferenceContents: true })).status).toBe(202);
    await vi.waitFor(() => expect(conversations.isActive(ca.id)).toBe(false));
    const turn = run.mock.calls[1]![0];
    expect(turn.prompt).toContain("ONLY_AREA_A");
    expect(turn.prompt).not.toMatch(/ONLY_AREA_B|NOT_CONTEXT|Projetos cadastrados/);
    expect(turn.cwd).not.toContain(root);
    expect(conversations.get(ca.id).messages.at(-1)).toMatchObject({ kind: "text", proposals: [] });
    await writeFile(join(root, "a", "note.txt"), "changed after selection");
    expect((await send(ca.id, { references: [ref], includeReferenceContents: true })).status).toBe(409);

    // Recreate the service, as on a restarted local host, while retaining the SQLite binding.
    const reopened = new SqliteControlRoomStore(dbPath);
    try {
      const host = createLocalControlRoomService(reopened);
      const resumed = createConversationService(reopened, host, acpRegistry(), agent);
      expect(resumed.get(ca.id).conversation).toMatchObject({ areaId: a.id, projectId: project.id });
      const bFiles = await new ProjectAreas(host).files(project.id, b.id, "");
      await resumed.sendInput(cb.id, "Explique_B", "chat", { includeReferenceContents: true,
        references: [{ ...bFiles.entries[0], projectId: project.id, directoryId, areaId: b.id }] });
      await vi.waitFor(() => expect(resumed.isActive(cb.id)).toBe(false));
      expect(run.mock.calls.at(-1)![0].prompt).not.toMatch(/Explique_A|ONLY_AREA_A/);
      expect(run.mock.calls.at(-1)![0].prompt).toContain("ONLY_AREA_B");
      await resumed.sendInput(ca.id, "Continue_A", "chat", {});
      await vi.waitFor(() => expect(resumed.isActive(ca.id)).toBe(false));
      expect(run.mock.calls.at(-1)![0].prompt).toContain("Explique_A");
      expect(run.mock.calls.at(-1)![0].prompt).not.toMatch(/Explique_B|ONLY_AREA_A/);
      await rename(join(root, "a"), join(root, "old-a"));
      await mkdir(join(root, "a"));
      expect(() => new ProjectAreas(host).require(project.id, a.id)).toThrow("mudou");
      const count = run.mock.calls.length;
      await expect(resumed.sendInput(ca.id, "Não use a raiz maior", "chat", {})).rejects.toThrow("mudou");
      expect(run).toHaveBeenCalledTimes(count);
    } finally { reopened.close(); }
  } finally {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 20_000);
