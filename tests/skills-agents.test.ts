import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentRunRequest, ProviderName, RouteDecision } from "../src/core/contracts.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import { applyImport, parseBundle, previewImport, type ImportPreview } from "../src/core/catalog-bundle.js";
import { CatalogUndo, undoLifetimeMs, type UndoPreview } from "../src/core/catalog-undo.js";
import { SkillCatalog } from "../src/core/skill-catalog.js";
import { diffLines } from "../src/core/text-diff.js";
import { discoverSkills, parseFrontmatter } from "../src/adapters/skill-importer.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { ControlRoomTaskExecutor, type ControlRoomTaskRunner } from "../src/control-room/task-executor.js";
import { readZip } from "../src/adapters/zip.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { acpRegistry } from "./helpers.js";

const temporaryDirectories: string[] = [];
afterEach(async () => { await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

async function home() {
  const directory = await mkdtemp(join(tmpdir(), "eleazar-skills-")); temporaryDirectories.push(directory);
  const claude = join(directory, ".claude", "skills"); const codex = join(directory, ".codex", "skills");
  await mkdir(join(claude, "gerar-prompts"), { recursive: true });
  await writeFile(join(claude, "gerar-prompts", "SKILL.md"), "---\nname: gerar-prompts\ndescription: \"Gera prompts por repositorio\"\n---\n\n# Gerar prompts\nUse um prompt por repositorio.\n");
  await mkdir(join(codex, "relatorio", "scripts"), { recursive: true });
  await writeFile(join(codex, "relatorio", "SKILL.md"), "# Relatorio\nSem cabecalho.\n");
  await writeFile(join(codex, "relatorio", "scripts", "gerar.py"), "print(1)\n");
  await mkdir(join(codex, ".system", "interna"), { recursive: true });
  await writeFile(join(codex, ".system", "interna", "SKILL.md"), "interna\n");
  const store = new SqliteControlRoomStore(join(directory, "control-room.sqlite"));
  return { directory, claude, codex, store, roots: [{ source: "claude" as const, directory: claude }, { source: "codex" as const, directory: codex }] };
}

describe("Skills", () => {
  it("le o cabecalho do SKILL.md", () => {
    expect(parseFrontmatter("---\nname: a\ndescription: 'b c'\n---\ncorpo")).toEqual({ fields: { name: "a", description: "b c" }, body: "corpo" });
    expect(parseFrontmatter("sem cabecalho")).toEqual({ fields: {}, body: "sem cabecalho" });
  });

  it("importa as skills do Claude e do Codex sem as de sistema, e preserva a edicao local ao reimportar", async () => {
    const { codex, store, roots } = await home();
    try {
      const catalog = new SkillCatalog(store);
      const first = catalog.importSkills(await discoverSkills(roots));
      expect(first.added.map((skill) => [skill.name, skill.source, skill.description])).toEqual([["gerar-prompts", "claude", "Gera prompts por repositorio"], ["relatorio", "codex", ""]]);
      expect(first.added[1]!.supportFiles).toEqual(["scripts"]);
      expect(first.added[0]!.content).toBe("# Gerar prompts\nUse um prompt por repositorio.");
      // The identical copy kept in Codex is not imported twice.
      await mkdir(join(codex, "gerar-prompts"), { recursive: true });
      await writeFile(join(codex, "gerar-prompts", "SKILL.md"), "---\nname: gerar-prompts\n---\n# Gerar prompts\nUse um prompt por repositorio.\n");
      expect(catalog.importSkills(await discoverSkills(roots)).added).toEqual([]);

      expect(catalog.importSkills(await discoverSkills(roots))).toMatchObject({ added: [], updated: [], unchanged: 3 });
      const relatorio = first.added[1]!;
      catalog.updateSkill(relatorio.id, { name: "relatorio", content: "Minha versao." });
      await writeFile(join(codex, "relatorio", "SKILL.md"), "# Relatorio\nNova versao do Codex.\n");
      const again = catalog.importSkills(await discoverSkills(roots));
      expect(again.keptLocalEdits.map((skill) => skill.name)).toEqual(["relatorio"]);
      expect(store.getSkill(relatorio.id)?.content).toBe("Minha versao.");
    } finally { store.close(); }
  });

  it("entrega o perfil do agente e as skills a qualquer provedor, que vem do perfil quando o operador nao escolhe", async () => {
    const { directory, store, roots } = await home();
    try {
      const service = new ControlRoomService(store, undefined, { useWorktrees: false });
      const catalog = new SkillCatalog(store);
      const [skill] = catalog.importSkills(await discoverSkills(roots)).added;
      const revisor = catalog.createAgent({ name: "Revisor", role: "Revisa codigo com rigor", instructions: "Aponte riscos antes de elogios.", skillIds: [skill!.id], provider: "claude" });
      const project = service.registerProject({ name: "Core", path: directory });
      const task = service.createTask({ projectId: project.id, title: "Revisar", prompt: "Revise o modulo", agentProfileId: revisor.id });
      expect(() => service.createTask({ projectId: project.id, title: "X", prompt: "Y", skillIds: ["nao-existe"] })).toThrow("Skill nao encontrada");

      const route = (provider: ProviderName): RouteDecision => ({ taskKind: "review", selected: provider, candidates: [{ provider, score: 1, reasons: [], health: { provider, available: true, authenticated: true, detail: "" } }] });
      const runner: ControlRoomTaskRunner = { router: { route: async (request) => route(request.preferredProvider ?? "codex") },
        run: vi.fn(async (_request: AgentRunRequest, provider?: ProviderName) => ({ route: route(provider ?? "codex"), result: { provider: provider ?? "codex", status: "success" as const, response: "ok", durationMs: 1 } })) };
      const executor = new ControlRoomTaskExecutor(service, runner, acpRegistry());
      await executor.start(task.id);
      await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"));
      const [request, provider] = vi.mocked(runner.run).mock.calls[0]!;
      expect(provider).toBe("claude");
      expect(request.prompt).toContain('Voce atua como o agente "Revisor"');
      expect(request.prompt).toContain("Aponte riscos antes de elogios.");
      expect(request.prompt).toContain("--- Skill: gerar-prompts · Gera prompts por repositorio ---");
      expect(request.prompt.indexOf("--- Fim das skills ---")).toBeLessThan(request.prompt.indexOf("Revise o modulo"));

      catalog.deleteSkill(skill!.id);
      expect(store.getAgentProfile(revisor.id)?.skillIds).toEqual([]);
      // A removed duplicate does not come back with the next import.
      expect(catalog.importSkills(await discoverSkills(roots)).added).toEqual([]);
      expect(catalog.listSkills().some((item) => item.id === skill!.id || item.sourcePath === skill!.sourcePath)).toBe(false);
    } finally { store.close(); }
  });

  it("serve skills e agentes pela API local", async () => {
    const { store } = await home();
    const service = new ControlRoomService(store);
    const server = createControlRoomServer(service);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address(); if (!address || typeof address === "string") throw new Error("Endereco ausente");
      const api = `http://127.0.0.1:${address.port}/api/control-room`;
      const post = (path: string, body: object) => fetch(`${api}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const own = await (await post("/skills", { name: "Commits curtos", content: "Mensagens de commit no imperativo." })).json() as { id: string; source: string };
      expect(own.source).toBe("eleazar");
      const agent = await post("/agents", { name: "Implementador", role: "Implementa", skillIds: [own.id], provider: "codex", model: "gpt-x" });
      expect(agent.status).toBe(201);
      const created = await agent.json() as { id: string };
      expect(await (await post(`/agents/${created.id}/update`, { name: "Implementador", provider: null })).json()).toMatchObject({ provider: null, model: null, skillIds: [] });
      expect((await post("/agents", { name: "X", provider: "!!" })).status).toBe(400);
      expect(await (await fetch(`${api}/agents`)).json()).toHaveLength(1);
      expect((await post(`/skills/${own.id}/delete`, {})).status).toBe(200);
      expect((await post(`/agents/${created.id}/delete`, {})).status).toBe(200);
      expect(await (await fetch(`${api}/agents`)).json()).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });

  it("exporta o catalogo em .zip e o importa de volta, com previa e escolha para conflitos", async () => {
    const { store } = await home();
    const service = new ControlRoomService(store);
    const catalog = new SkillCatalog(store);
    const skill = catalog.createSkill({ name: "Revisao: seguranca", description: "Riscos primeiro", content: "# Revisao\nComece pela seguranca." }, "claude");
    catalog.createAgent({ name: "Revisor", role: "Revisa", instructions: "Seja direto.", skillIds: [skill.id], provider: "claude" });
    const server = createControlRoomServer(service);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address(); if (!address || typeof address === "string") throw new Error("Endereco ausente");
      const api = `http://127.0.0.1:${address.port}/api/control-room`;
      const post = (path: string, body: object) => fetch(`${api}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const exported = await fetch(`${api}/catalog/export`);
      expect(exported.headers.get("content-type")).toBe("application/zip");
      const zip = Buffer.from(await exported.arrayBuffer());
      const entries = readZip(zip).map((entry) => [entry.path, entry.data.toString("utf8")] as const);
      expect(entries.map(([path]) => path)).toEqual(["eleazar-catalogo/eleazar.json", "eleazar-catalogo/skills/revisao-seguranca/SKILL.md", "eleazar-catalogo/agents/revisor.json"]);
      expect(entries[1]![1]).toContain('name: "Revisao: seguranca"');
      expect(JSON.parse(entries[2]![1])).toMatchObject({ name: "Revisor", skills: ["Revisao: seguranca"], provider: "claude" });

      // Same catalog back: everything is identical, nothing changes.
      const same = await (await post("/catalog/import/preview", { zipBase64: zip.toString("base64") })).json() as { skills: Array<{ status: string }>; agents: Array<{ status: string }> };
      expect([...same.skills, ...same.agents].map((item) => item.status)).toEqual(["same", "same"]);

      // A folder with an edited skill, a new one and a broken agent.
      const files = [
        { path: "minhas/skills/revisao-seguranca/SKILL.md", text: "---\nname: Revisao: seguranca\n---\nOutra versao." },
        { path: "minhas/skills/nova/SKILL.md", text: "Sem cabecalho, o nome vem da pasta." },
        { path: "minhas/agents/quebrado.json", text: "{" },
        { path: "minhas/README.txt", text: "ignorado" },
      ];
      const preview = await (await post("/catalog/import/preview", { files })).json() as { skills: Array<{ name: string; status: string }>; ignored: string[]; warnings: string[] };
      expect(preview.skills).toMatchObject([{ name: "Revisao: seguranca", status: "conflict" }, { name: "nova", status: "new" }]);
      expect(preview.ignored).toEqual(["minhas/README.txt"]);
      expect(preview.warnings[0]).toContain("agente invalido");

      const kept = await (await post("/catalog/import", { files, conflicts: "duplicate" })).json() as { skills: { added: string[] } };
      expect(kept.skills.added).toEqual(["Revisao: seguranca (importada)", "nova"]);
      expect(catalog.listSkills().find((item) => item.id === skill.id)?.content).toBe("# Revisao\nComece pela seguranca.");
      const replaced = await (await post("/catalog/import", { files, conflicts: "replace" })).json() as { skills: { replaced: string[]; skipped: string[] } };
      expect(replaced.skills).toMatchObject({ replaced: ["Revisao: seguranca"], skipped: ["nova"] });
      expect(catalog.listSkills().find((item) => item.id === skill.id)?.content).toBe("Outra versao.");
      expect((await post("/catalog/import", { files, conflicts: "tudo" })).status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });

  it("decide cada conflito, liga o agente a skill correspondente e recusa a previa obsoleta", async () => {
    const { store } = await home();
    const catalog = new SkillCatalog(store);
    const style = catalog.createSkill({ name: "Estilo", content: "Linha comum.\nFrases longas." });
    const checks = catalog.createSkill({ name: "Testes", content: "Teste tudo." });
    const reviewer = catalog.createAgent({ name: "Revisor", role: "Revisa", skillIds: [style.id, checks.id] });
    const server = createControlRoomServer(new ControlRoomService(store));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address(); if (!address || typeof address === "string") throw new Error("Endereco ausente");
      const post = (path: string, body: object) => fetch(`http://127.0.0.1:${address.port}/api/control-room/catalog/import${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const files = [
        { path: "skills/estilo/SKILL.md", text: "---\nname: Estilo\n---\nLinha comum.\nFrases curtas." },
        { path: "skills/testes/SKILL.md", text: "---\nname: Testes\n---\nTeste o que muda.\nSERVICE_TOKEN=valor-sintetico-123" },
        { path: "agents/revisor.json", text: JSON.stringify({ name: "Revisor", role: "Revisa com calma", skills: ["Estilo", "Testes"] }) },
      ];
      const text = await (await post("/preview", { files })).text();
      expect(text).not.toContain("valor-sintetico-123");
      const preview = JSON.parse(text) as ImportPreview;
      expect(preview.skills[0]).toMatchObject({ id: "skill:0", status: "conflict", duplicateName: "Estilo (importada)", changes: [{ field: "content", redacted: false,
        lines: [{ kind: "same", text: "Linha comum." }, { kind: "removed", text: "Frases longas." }, { kind: "added", text: "Frases curtas." }] }] });
      expect(preview.skills[1]!.changes).toMatchObject([{ field: "content", redacted: true }]);
      expect(preview.agents[0]!.changes).toMatchObject([{ field: "role" }]);

      const { revision } = preview;
      const decisions = { "skill:0": "duplicate", "skill:1": "replace", "agent:0": "duplicate" };
      expect((await post("", { files, conflicts: "skip", decisions })).status).toBe(400);
      expect((await post("", { files, conflicts: "skip", revision, decisions: { "skill:9": "replace" } })).status).toBe(400);
      expect((await post("", { files, conflicts: "skip", revision, decisions: { "skill:0": "tudo" } })).status).toBe(400);
      expect((await post("", { files: files.slice(0, 2), conflicts: "skip", revision })).status).toBe(409);
      expect(catalog.listSkills()).toHaveLength(2);

      expect(await (await post("", { files, conflicts: "skip", revision, decisions })).json()).toMatchObject({
        skills: { added: ["Estilo (importada)"], replaced: ["Testes"], skipped: [] }, agents: { added: ["Revisor (importada)"], replaced: [], skipped: [] } });
      const copy = catalog.listSkills().find((skill) => skill.name === "Estilo (importada)")!;
      expect(catalog.listAgents().find((agent) => agent.name === "Revisor (importada)")?.skillIds).toEqual([copy.id, checks.id]);
      expect(store.getAgentProfile(reviewer.id)).toEqual(reviewer);
      expect(store.getSkill(style.id)).toEqual(style);

      const before = [catalog.listSkills(), catalog.listAgents()];
      const stale = await post("", { files, conflicts: "replace", revision, decisions });
      expect(stale.status).toBe(409);
      expect(await stale.text()).toContain("mudaram desde a prévia");
      expect([catalog.listSkills(), catalog.listAgents()]).toEqual(before);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });

  it("desfaz a ultima importacao pela API so com a revisao da previa e restaura os originais", async () => {
    const { store } = await home();
    const catalog = new SkillCatalog(store);
    const style = catalog.createSkill({ name: "Estilo", content: "Original.\nSERVICE_TOKEN=valor-sintetico-123" });
    const reviewer = catalog.createAgent({ name: "Revisor", role: "Revisa", skillIds: [style.id] });
    const other = catalog.createAgent({ name: "Outro", skillIds: [style.id] });
    const before = [catalog.listSkills(), catalog.listAgents()];
    const server = createControlRoomServer(new ControlRoomService(store));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address(); if (!address || typeof address === "string") throw new Error("Endereco ausente");
      const api = `http://127.0.0.1:${address.port}/api/control-room/catalog/import`;
      const post = (path: string, body: object) => fetch(`${api}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const read = async () => await (await fetch(`${api}/undo`)).text();
      expect(JSON.parse(await read())).toEqual({ available: false });
      const files = [{ path: "skills/estilo/SKILL.md", text: "---\nname: Estilo\n---\nImportado." }, { path: "skills/nova/SKILL.md", text: "Nova." },
        { path: "agents/revisor.json", text: JSON.stringify({ name: "Revisor", role: "Outra", skills: ["Nova"] }) }, { path: "agents/novo.json", text: JSON.stringify({ name: "Novo", skills: ["Estilo"] }) }];
      expect((await post("", { files, conflicts: "replace" })).status).toBe(200);
      const imported = [catalog.listSkills(), catalog.listAgents()];

      const text = await read();
      expect(text).not.toContain("valor-sintetico-123");
      const preview = JSON.parse(text) as Extract<UndoPreview, { available: true }>;
      expect(preview).toMatchObject({ available: true, blocked: [], skills: { removed: [{ name: "nova" }], restored: [{ id: style.id, name: "Estilo" }] }, agents: { removed: [{ name: "Novo" }], restored: [{ id: reviewer.id, name: "Revisor" }] } });
      expect(preview.agents.restored[0]!.changes.map((change) => change.field)).toEqual(["role", "skills"]);
      expect((await post("/undo", {})).status).toBe(400);
      expect((await post("/undo", { revision: "outra" })).status).toBe(409);
      expect([catalog.listSkills(), catalog.listAgents()]).toEqual(imported);

      expect(await (await post("/undo", { revision: preview.revision })).json()).toEqual({ skills: { removed: 1, restored: 1 }, agents: { removed: 1, restored: 1 } });
      expect([catalog.listSkills(), catalog.listAgents()]).toEqual(before);
      expect(store.getAgentProfile(other.id)).toEqual(other);
      expect((await post("/undo", { revision: preview.revision })).status).toBe(409);
      expect(JSON.parse(await read())).toEqual({ available: false });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });

  it("nao desfaz sobre mudancas, tarefas ou citacoes posteriores, nem pela metade ou fora do prazo", async () => {
    const { directory, store } = await home();
    try {
      const service = new ControlRoomService(store, undefined, { useWorktrees: false });
      const catalog = new SkillCatalog(store);
      const style = catalog.createSkill({ name: "Estilo", content: "Original." });
      const linked = catalog.createAgent({ name: "Ligado", skillIds: [style.id] });
      const project = service.registerProject({ name: "Core", path: directory });
      const task = (input: { agentProfileId?: string; skillIds?: string[] }) => service.createTask({ projectId: project.id, title: "T", prompt: "P", ...input });
      const existing = task({ skillIds: [style.id] });
      let now = Date.now();
      const undo = new CatalogUndo(() => now);
      const bundle = (content: string) => parseBundle([{ path: "estilo/SKILL.md", text: `---\nname: Estilo\n---\n${content}` }]);
      const current = () => { const preview = undo.preview(catalog); if (!preview.available) throw new Error("Sem reversao"); return preview; };
      const refused = (reason: string) => {
        const { revision, blocked } = current();
        const before = [catalog.listSkills(), catalog.listAgents()];
        expect(blocked.join(" ")).toContain(reason);
        expect(() => undo.apply(catalog, revision)).toThrow(reason);
        expect([catalog.listSkills(), catalog.listAgents()]).toEqual(before);
      };

      undo.import(catalog, bundle("Um."), "replace");
      // The task that already used the skill does not block; one that got it later, even through an agent, does.
      expect(current().blocked).toEqual([]);
      const { revision: first } = current();
      undo.import(catalog, bundle("Um."), "replace");
      expect(current().revision).toBe(first);
      const later = task({ agentProfileId: linked.id });
      refused("1 tarefa(s) criada(s) depois");
      store.deleteTask(later.id);
      store.updateTask({ ...existing, status: "running" });
      refused("1 tarefa(s) em andamento");
      store.updateTask(existing);

      const at = new Date().toISOString();
      const conversationId = "c1";
      store.createConversation({ id: conversationId, title: "Conversa", space: "code", projectId: project.id, createdAt: at, updatedAt: at });
      const references = [{ kind: "skill" as const, id: style.id }];
      const message = { conversationId, role: "user" as const, mode: "chat" as const, content: "Oi", status: "done" as const, error: null, createdAt: at, updatedAt: at };
      store.saveConversationMessage({ ...message, id: "m1", kind: "text", proposals: [], references });
      store.saveConversationMessage({ ...message, id: "m2", role: "assistant", kind: "proposals",
        proposals: [{ id: "p1", projectId: project.id, targetDirectoryId: "d", directoryIds: ["d"], title: "T", prompt: "P", agent: "auto", status: "proposed", taskId: null, references }] });
      refused("2 mensagem(ns) ou proposta(s)");
      store.deleteConversation(conversationId);

      const save = vi.spyOn(store, "saveSkill").mockImplementation(() => { throw new Error("Falha simulada."); });
      expect(() => undo.apply(catalog, first)).toThrow("Falha simulada.");
      save.mockRestore();
      expect(store.getSkill(style.id)?.content).toBe("Um.");
      undo.apply(catalog, first);
      expect(store.getSkill(style.id)).toEqual(style);

      undo.import(catalog, bundle("Dois."), "replace");
      const { revision: second } = current();
      undo.import(catalog, bundle("Tres."), "replace");
      expect(() => undo.apply(catalog, second)).toThrow("houve outra depois");
      const extra = catalog.createSkill({ name: "Alheia", content: "Posterior." });
      refused("O catálogo mudou");
      catalog.deleteSkill(extra.id);
      expect(current().blocked).toEqual([]);

      const { revision: last } = current();
      now += undoLifetimeMs;
      expect(undo.preview(catalog)).toEqual({ available: false });
      expect(() => undo.apply(catalog, last)).toThrow("prazo");
      expect(store.getSkill(style.id)?.content).toBe("Tres.");
    } finally { store.close(); }
  });

  it("importa tudo ou nada e nao deixa dois itens sobrescreverem o mesmo", async () => {
    const { store } = await home();
    try {
      const catalog = new SkillCatalog(store);
      const current = catalog.createSkill({ name: "Estilo", content: "Atual." });
      const skill = (folder: string, content: string) => ({ path: `${folder}/estilo/SKILL.md`, text: `---\nname: Estilo\n---\n${content}` });
      const agent = { path: "agents/novo.json", text: JSON.stringify({ name: "Novo", skills: ["Estilo"] }) };
      const save = vi.spyOn(store, "saveAgentProfile").mockImplementation(() => { throw new Error("Falha simulada."); });
      expect(() => applyImport(catalog, parseBundle([skill("a", "Outra."), agent]), "replace")).toThrow("Falha simulada.");
      expect(catalog.listSkills()).toEqual([current]);
      save.mockRestore();

      const twins = parseBundle([skill("a", "Uma."), skill("b", "Outra.")]);
      expect(() => applyImport(catalog, twins, "replace")).toThrow("mais de um item");
      expect(catalog.listSkills()).toEqual([current]);
      const { revision } = previewImport(catalog, twins);
      expect(applyImport(catalog, twins, "duplicate", { revision, decisions: new Map([["skill:0", "replace"]]) }).skills).toEqual({ added: ["Estilo (importada)"], replaced: ["Estilo"], skipped: [] });
    } finally { store.close(); }
  });

  it("da a cada copia o primeiro nome livre conforme as decisoes, sem usar nomes do catalogo ou dos arquivos", async () => {
    const { store } = await home();
    try {
      const catalog = new SkillCatalog(store);
      const current = catalog.createSkill({ name: "Estilo", content: "Atual." });
      const reviewer = catalog.createAgent({ name: "Revisor", role: "Atual" });
      const skill = (folder: string, name: string, content: string) => ({ path: `${folder}/SKILL.md`, text: `---\nname: ${name}\n---\n${content}` });
      const agent = (file: string, role: string) => ({ path: `agents/${file}.json`, text: JSON.stringify({ name: "Revisor", role }) });
      const bundle = parseBundle([skill("a", "Estilo", "Uma."), skill("b", "Estilo", "Outra."), skill("c", "estilo (IMPORTADA)", "Nova."), agent("a", "Um"), agent("b", "Outro")]);
      const preview = previewImport(catalog, bundle);
      expect(preview.skills.map((item) => item.duplicateNames)).toEqual([["Estilo (importada 2)"], ["Estilo (importada 2)", "Estilo (importada 3)"], undefined]);
      expect(preview.agents.map((item) => item.duplicateNames)).toEqual([["Revisor (importada)"], ["Revisor (importada)", "Revisor (importada 2)"]]);

      const { revision } = preview;
      const outcome = applyImport(catalog, bundle, "duplicate", { revision, decisions: new Map([["skill:0", "skip"], ["agent:0", "skip"]]) });
      expect(outcome.skills).toEqual({ added: ["Estilo (importada 2)", "estilo (IMPORTADA)"], replaced: [], skipped: ["Estilo"] });
      expect(outcome.agents).toEqual({ added: ["Revisor (importada)"], replaced: [], skipped: ["Revisor"] });
      expect(store.getSkill(current.id)).toEqual(current);
      expect(store.getAgentProfile(reviewer.id)).toEqual(reviewer);

      const before = [catalog.listSkills(), catalog.listAgents()];
      expect(() => applyImport(catalog, bundle, "duplicate", { revision, decisions: new Map() })).toThrow("mudaram desde a prévia");
      expect([catalog.listSkills(), catalog.listAgents()]).toEqual(before);
    } finally { store.close(); }
  });

  it("duplica todos os itens de mesmo nome com nomes distintos, os mesmos da previa", async () => {
    const { store } = await home();
    try {
      const catalog = new SkillCatalog(store);
      catalog.createSkill({ name: "Estilo", content: "Atual." });
      const bundle = parseBundle(["Uma.", "Outra."].map((content, index) => ({ path: `${index}/estilo/SKILL.md`, text: content })));
      const names = previewImport(catalog, bundle).skills.map((item) => item.duplicateName);
      expect(names).toEqual(["estilo (importada)", "estilo (importada 2)"]);
      expect(applyImport(catalog, bundle, "duplicate").skills.added).toEqual(names);
    } finally { store.close(); }
  });

  it("limita o nome da copia e nao repete o conteudo de um JSON quebrado nos avisos", async () => {
    const { store } = await home();
    try {
      const catalog = new SkillCatalog(store);
      const name = "n".repeat(120);
      catalog.createSkill({ name, content: "Atual." });
      const [added] = applyImport(catalog, parseBundle([{ path: `skills/${name}/SKILL.md`, text: "Outra." }]), "duplicate").skills.added;
      expect(added).toHaveLength(120);
      expect(added).toMatch(/ \(importada\)$/);
      const { agents, warnings } = parseBundle([{ path: "agents/a.json", text: "valor-sintetico-123" }, { path: "agents/b.json", text: '{"name":"B","provider":"!!"}' }]);
      expect(agents).toEqual([]);
      expect(warnings).toHaveLength(2);
      expect(warnings.join()).not.toContain("valor");
    } finally { store.close(); }
  });

  it("compara por linha com contexto e resume o que nao mudou", () => {
    const lines = Array.from({ length: 20 }, (_, index) => `linha ${index}`);
    const diff = diffLines(lines.join("\n"), lines.map((line, index) => index === 10 ? "nova" : line).join("\r\n"));
    expect(diff.map((line) => line.kind)).toEqual(["gap", "same", "same", "same", "removed", "added", "same", "same", "same", "gap"]);
    expect(diff[0]!.text).toContain("7 linha(s)");
    expect(diffLines("igual", "igual")).toEqual([]);
    expect(diffLines("", "a")).toEqual([{ kind: "added", text: "a" }]);
  });
});
