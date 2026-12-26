import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

it("previews only explicit Markdown notes in two fictitious brains without provider or persistence", async () => {
  const temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-brains-preview-"));
  const root = join(temp, "project");
  const db = new SqliteControlRoomStore(join(temp, "local.sqlite"));
  const service = createLocalControlRoomService(db);
  const server = createControlRoomServer(service); // intentionally no provider, conversation or runner
  try {
    await mkdir(join(root, "aurora", "Assistentes"), { recursive: true });
    await mkdir(join(root, "aurora", "Skills"), { recursive: true });
    await mkdir(join(root, "neblina"), { recursive: true });
    await writeFile(join(root, "aurora", "Inicio.md"), "A_ONLY");
    await writeFile(join(root, "aurora", "Assistentes", "Sol.md"), "A_PROFILE");
    await writeFile(join(root, "aurora", "Skills", "Verificar.md"), "A_SKILL");
    await writeFile(join(root, "aurora", "Outro.md"), "UNSELECTED");
    await writeFile(join(root, "aurora", "arquivo.txt"), "NOT_MARKDOWN");
    await writeFile(join(root, "aurora", ".hidden.md"), "HIDDEN");
    await writeFile(join(root, "aurora", "grande.md"), "x".repeat(17_000));
    await writeFile(join(root, "neblina", "Inicio.md"), "B_ONLY");
    await writeFile(join(root, "outside.md"), "OUTSIDE");
    await link(join(root, "outside.md"), join(root, "aurora", "alias.md"));
    await symlink(join(root, "neblina"), join(root, "aurora", "linked"), "junction");
    const project = service.registerProject({ name: "Projeto fictício", path: root });
    const dir = project.directories[0]!.id;
    const areas = new ProjectAreas(service);
    const a = areas.create(project.id, dir, "aurora", "Cofre Aurora");
    const b = areas.create(project.id, dir, "neblina", "Cofre Neblina");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/projects/${project.id}/areas/`;
    const get = async (areaId: string, q?: string) => {
      const result = await fetch(base + areaId + "/files" + (q ? "?" + new URLSearchParams({ q }) : ""));
      expect(result.status).toBe(200);
      return (await result.json() as { entries: Array<{ kind: string; path: string; revision: string }> }).entries;
    };
    const ref = async (areaId: string, path: string) => {
      const row = (await get(areaId, path.split("/").at(-1))).find(x => x.path === path);
      if (!row) throw new Error("Fixture ausente: " + path);
      return { ...row, projectId: project.id, areaId, directoryId: dir };
    };
    const post = (areaId: string, references: unknown, extra = {}) => fetch(base + areaId + "/brain-preview", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ references, ...extra })
    });
    const aNote = await ref(a.id, "Inicio.md");
    const aProfile = await ref(a.id, "Assistentes/Sol.md");
    const aSkill = await ref(a.id, "Skills/Verificar.md");
    const bNote = await ref(b.id, "Inicio.md");
    const response = await post(a.id, [aNote, aProfile, aSkill]);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const result = await response.json() as { context: string; digest: string; bytes: number; items: Array<{ kind: string }> };
    expect(result).toMatchObject({ projectId: project.id, areaId: a.id, mode: "preview-only", items: [
      { kind: "note", content: "A_ONLY" }, { kind: "profile", content: "A_PROFILE" }, { kind: "skill", content: "A_SKILL" }] });
    expect(result.context).not.toMatch(/B_ONLY|UNSELECTED|OUTSIDE|HIDDEN/);
    expect(result.digest).toBe(createHash("sha256").update(result.context).digest("hex"));
    expect(result.bytes).toBe(Buffer.byteLength(result.context));
    expect(await (await post(b.id, [bNote])).json()).toMatchObject({ items: [{ content: "B_ONLY" }] });
    // The newly introduced Area lifecycle must also fail closed for brain previews.
    areas.archive(project.id, b.id);
    expect((await post(b.id, [bNote])).status).toBe(409);
    await mkdir(join(root, "neblina-new"));
    await writeFile(join(root, "neblina-new", "Inicio.md"), "B_RELINKED");
    areas.relink(project.id, b.id, { path: "neblina-new" });
    expect((await post(b.id, [bNote])).status).toBe(409);
    const relinked = await ref(b.id, "Inicio.md");
    const relinkedPayload = await (await post(b.id, [relinked])).json();
    expect(relinkedPayload).toMatchObject({ items: [{ content: "B_RELINKED" }] });
    expect(JSON.stringify(relinkedPayload)).not.toMatch(/B_ONLY|A_ONLY/);
    for (const bad of [bNote, { ...aNote, projectId: "wrong" }, { ...aNote, directoryId: "wrong" },
      { ...aNote, path: "../neblina/Inicio.md" }, { ...aNote, path: "linked/Inicio.md" },
      { ...aNote, path: "alias.md" }, { ...aNote, path: ".hidden.md" },
      { ...aNote, kind: "folder" }, { ...aNote, path: "arquivo.txt" }, { ...aNote, revision: undefined }]) {
      expect((await post(a.id, [bad])).ok).toBe(false);
    }
    expect((await post(a.id, [aNote, aNote])).ok).toBe(false);
    expect((await post(a.id, [aNote, aProfile, aSkill, aNote])).ok).toBe(false);
    expect((await post(a.id, [] )).ok).toBe(false);
    expect((await post(a.id, [aNote], { send: true })).ok).toBe(false);
    expect((await post(a.id, [await ref(a.id, "grande.md")])).status).toBe(413);
    await writeFile(join(root, "aurora", "Inicio.md"), "changed");
    expect((await post(a.id, [aNote])).status).toBe(409);
    await rename(join(root, "aurora"), join(root, "aurora-old"));
    await mkdir(join(root, "aurora"));
    expect((await post(a.id, [aNote])).status).toBe(409);
    expect(service.listTasks(project.id)).toEqual([]);
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 20_000);
