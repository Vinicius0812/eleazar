import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runGit } from "../src/adapters/git-runner.js";
import { createGoalExecution, type GoalExecution } from "../src/control-room/goal-execution.js";
import { LocalGoalPlanService } from "../src/control-room/goal-plans.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import { createControlRoomApi } from "../src/control-room/local-api.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { authorizedResults, hashOf } from "../src/control-room/goal-write-content.js";
import { taskKinds, type AgentAdapter, type AgentProposedChange, type AgentRunRequest, type AgentRunResult } from "../src/core/contracts.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { LocalProject } from "../src/core/control-room.js";
import { GitWorktreeProvisioner } from "../src/core/git-worktree-provisioner.js";
import type { GoalActionPage } from "../src/core/goal-isolation-types.js";
import { ProviderRegistry } from "../src/core/provider-registry.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { descriptorOf } from "./helpers.js";

let home: string;
let repository: string;
let database: string;
let store: SqliteControlRoomStore;
let goals: LocalGoalService;
let plans: LocalGoalPlanService;
let execution: GoalExecution;
let project: LocalProject;
let areaId: string;
let server: Server;
let base: string;
let mainBefore: string;
const children: ChildProcess[] = [];
/** The simulated agent. No provider is ever started. */
let run: ReturnType<typeof vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>>;

const answer = (change: Partial<AgentRunResult> = {}): AgentRunResult => ({ provider: "claude", status: "success", response: "Feito", durationMs: 5, usage: { total: 100 }, ...change });

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "eleazar-auditoria-")));
  repository = join(home, "repo");
  await mkdir(join(repository, "src"), { recursive: true });
  await writeFile(join(repository, "guia.md"), "original\n");
  await writeFile(join(repository, "src", "app.ts"), "antes\n");
  await runGit(repository, ["init", "--quiet"]);
  await runGit(repository, ["add", "."]);
  await runGit(repository, ["-c", "user.name=Teste", "-c", "user.email=teste@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "inicio"]);
  // The operator was in the middle of something.
  await writeFile(join(repository, "src", "app.ts"), "rascunho do operador\n");
  mainBefore = await runGit(repository, ["status", "--porcelain"]);
  database = join(home, "dados", "control-room.sqlite");
  store = new SqliteControlRoomStore(database);
  const service = new ControlRoomService(store);
  project = service.registerProject({ name: "Repo", path: repository });
  areaId = new ProjectAreas(service).create(project.id, project.directories[0]!.id, "src", "Código").id;
  store.saveAutonomy(project.id, { profile: "automatic", rules: {}, paths: [] });
  run = vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>(async () => answer());
  const adapter: AgentAdapter = { provider: "claude", supportedTasks: new Set(taskKinds), run: (request) => run(request),
    health: async () => ({ provider: "claude", available: true, authenticated: true, detail: "teste" }),
    verify: async () => ({ provider: "claude", connected: true, authenticated: true, detail: "teste", models: [{ id: "small", name: "Small" }], defaultModel: "small", checkedAt: new Date().toISOString() }) };
  const registry = new ProviderRegistry([{ descriptor: descriptorOf("claude"), adapter }]);
  const options = { store: store.goals, service, providers: () => ["claude"] };
  goals = new LocalGoalService({ ...options, onChanged: (id) => { execution.executor.pause(id); } });
  plans = new LocalGoalPlanService({ ...options, goals });
  // The same options of the host.
  execution = createGoalExecution({ goals, plans, store: store.goals, runs: store.goalRuns, service, registry, consumption: store.consumption, quota: () => null,
    routing: { previewRouting: async () => { throw new Error("não usado"); } }, approvals: "operator", audit: store.goalActions, tickMs: 5,
    isolation: { store: store.goalWorktrees, git: runGit, provisioner: new GitWorktreeProvisioner(join(home, "dados", "goal-worktrees"), runGit) } });
  server = createControlRoomApi({ service, goals, goalPlans: plans, goalExecution: execution });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/goals`;
});
afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); server.closeAllConnections(); });
  await execution.executor.closeAll();
  // In every case: the folder of the operator never changes.
  expect(await runGit(repository, ["status", "--porcelain"])).toBe(mainBefore);
  expect(await readFile(join(repository, "src", "app.ts"), "utf8")).toBe("rascunho do operador\n");
  store.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function approved(preset: "development" | "supervised" = "development", path = "."): string {
  const draft = goals.create({ title: "Criar módulo", objective: "Objetivo", projectId: project.id, areaIds: [areaId], priority: "normal",
    criteria: [{ id: "novo", description: "Arquivo criado", kind: "file", directoryId: null, path: "src/novo.ts", expectation: "exists" }],
    limits: { deadline: new Date(Date.now() + 86_400_000).toISOString(), maxTokens: 10_000, maxAttempts: 10, maxStepsWithoutProgress: 3 },
    allowedProviders: ["claude"], routingStrategy: "balanced", autonomyProfile: "automatic", permissions: { preset } });
  const { revision } = plans.move(draft.id, "planning", { expectedRevision: draft.revision });
  const view = plans.save(draft.id, { expectedRevision: revision, previousVersion: null, plan: { summary: "Resumo", steps: [{
    id: "a", title: "Etapa a", description: "Descrição", instructions: "Fazer a", projectId: project.id, areaIds: [areaId], dependsOn: [], goalCriterionIds: ["novo"], criteria: [],
    suggested: { provider: "claude", model: "small" }, estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: 1_000, maxDurationMinutes: 60, maxAttempts: 3 },
    permissions: { create: true, edit: true, targets: [{ areaId, directoryId: null, path }] }, priority: "normal" }] } });
  plans.decide(draft.id, { expectedRevision: view.goal.revision, planVersion: 1, definitionVersion: 1, decision: "approved" });
  return draft.id;
}
const start = (id: string) => execution.executor.start(id, { requestId: randomUUID(), expectedRevision: goals.get(id).revision, planVersion: 1, definitionVersion: 1, confirmExternal: true });
async function finish(id: string): Promise<void> { start(id); await execution.executor.settled(id); }

/** Behaves like the ACP client, including the notice of what it refused. */
async function write(request: AgentRunRequest, path: string, content: string, toolCallId: string = randomUUID()): Promise<string | null> {
  const target = join(request.cwd, path);
  let refused: string | null;
  try {
    request.assertAreaScope!();
    refused = request.guardWrite!({ toolCallId, path: target }, "check") ?? request.guardWrite!({ toolCallId, path: target }, "approve");
  } catch { return "escopo perdido"; }
  if (refused) {
    request.onUpdate!({ sessionId: "s", kind: "permission_auto_decision", payload: { toolCallId, toolName: "Write", locations: [target], decision: "denied", reason: refused } });
  } else await writeFile(target, content);
  return refused;
}
const proposal = (before: string | null, after: string, replaceAll = false): AgentProposedChange => ({ digest: "d".repeat(64), before, after, replaceAll });
const ask = (request: AgentRunRequest, path: string, change: AgentProposedChange | null = proposal(null, "x"), toolCallId = "pedido") => {
  const asked = { sessionId: "s", toolCallId, title: "Criar arquivo", toolKind: "edit", locations: [join(request.cwd, path)],
    options: [{ id: "once", name: "Permitir", kind: "allow_once" }, { id: "no", name: "Recusar", kind: "reject_once" }] };
  return change ? request.onWriteReview!({ ...asked, change }) : request.onPermission!(asked);
};
/** Asks, writes `content`, whatever was approved, and tells that the tool ended unless `silent`. */
async function approvedWrite(request: AgentRunRequest, path: string, change: AgentProposedChange, content: string, silent = false): Promise<string | null> {
  const toolCallId = randomUUID();
  const target = join(request.cwd, path);
  if (await ask(request, path, change, toolCallId) !== "once") return "não aprovada";
  const refused = request.guardWrite!({ toolCallId, path: target }, "approve");
  if (refused) return refused;
  await writeFile(target, content);
  if (!silent) request.onUpdate!({ sessionId: "s", kind: "tool_call_update", payload: { toolCallId, status: "completed" } });
  return null;
}
/** The operator allows the next request, after `during`. */
async function allow(id: string, during?: () => Promise<void>): Promise<void> {
  const asked = await vi.waitFor(() => {
    const found = execution.approvals!.list(id).find(({ outcome }) => outcome === null);
    expect(found).toBeDefined();
    return found!;
  }, 5_000);
  await during?.();
  execution.approvals!.respond(id, asked.id, { requestId: randomUUID(), fingerprint: asked.fingerprint, decision: "allow_once" });
}
const history = (id: string) => execution.actions!(id, { after: 0, limit: 500, decision: null, attemptId: null }).items;
const brief = (id: string) => history(id).map(({ decision, code, action, path }) => [decision, code, action, path]);
const worktree = (id: string) => store.goalWorktrees.listGoalWorktrees(id)[0]!.path;
async function page(path: string): Promise<{ status: number; body: GoalActionPage }> {
  const response = await fetch(`${base}/${path}`);
  return { status: response.status, body: await response.json() as GoalActionPage };
}

describe("auditoria das ações", () => {
  it("registra recusas por escopo, arquivos protegidos e vínculos, sem expor nomes sensíveis", async () => {
    run.mockImplementationOnce(async (request) => {
      await mkdir(join(request.cwd, "lib"));
      await writeFile(join(home, "fora.ts"), "fora");
      await link(join(home, "fora.ts"), join(request.cwd, "lib", "vinculo.ts"));
      for (const path of ["app.ts", "../guia.md", "lib/.env", "lib/secrets.json", "lib/vinculo.ts"]) expect(await write(request, path, "CONTEUDO_PRIVADO")).not.toBeNull();
      request.onUpdate!({ sessionId: "s", kind: "permission_auto_decision", payload: { toolCallId: "id com espaço", toolName: "Ferramenta não elegível", locations: [], decision: "denied", reason: "Ferramenta não elegível." } });
      return answer();
    });
    const id = approved("development", "lib");
    await finish(id);
    expect(brief(id)).toEqual([
      ["refused", "out_of_scope", "edit", "app.ts"], ["refused", "out_of_scope", "unknown", null], ["refused", "protected", "unknown", null],
      ["refused", "protected", "create", null], ["refused", "link", "edit", "lib/vinculo.ts"], ["refused", "tool", "unknown", null],
      ["unexpected", "observed", "unknown", "src/lib/vinculo.ts"]
    ]);
    const text = JSON.stringify(history(id));
    for (const secret of ["CONTEUDO_PRIVADO", "secrets.json", ".env", "id com espaço", home, JSON.stringify(home).slice(1, -1)]) expect(text).not.toContain(secret);
    expect(await readFile(join(home, "fora.ts"), "utf8")).toBe("fora");
  });

  it("distingue criado, editado, removido e alterado por fora, e reprova a tentativa", async () => {
    run.mockImplementationOnce(async (request) => {
      await write(request, "novo.ts", "novo");
      await write(request, "app.ts", "editado");
      await rm(join(request.cwd, "..", "guia.md"));
      await writeFile(join(request.cwd, "solto.ts"), "por fora");
      return answer();
    });
    const id = approved();
    await finish(id);
    const found = brief(id);
    expect(found.slice(0, 2)).toEqual([["authorized", "policy", "create", "novo.ts"], ["authorized", "policy", "edit", "app.ts"]]);
    expect(found.slice(2)).toHaveLength(4);
    expect(found).toEqual(expect.arrayContaining([["applied", "observed", "create", "src/novo.ts"], ["applied", "observed", "edit", "src/app.ts"],
      ["unexpected", "observed", "delete", "guia.md"], ["unexpected", "observed", "unknown", "src/solto.ts"]]));
    expect(store.goalRuns.listGoalStepAttempts(id)).toMatchObject([{ state: "failed", failure: expect.stringContaining("2 ponto(s)") }]);
  });

  it("interrompe o turno quando o isolamento se perde, mesmo que ele volte depois", async () => {
    let interrupted = false;
    run.mockImplementationOnce(async (request) => {
      await write(request, "novo.ts", "parcial");
      const pointer = join(dirname(request.cwd), ".git");
      const original = await readFile(pointer, "utf8");
      await rm(pointer);
      expect(await write(request, "outro.ts", "x")).toBe("escopo perdido");
      interrupted = request.signal!.aborted;
      await writeFile(pointer, original);
      return answer();
    });
    const id = approved();
    await finish(id);
    expect(interrupted).toBe(true);
    expect(brief(id)).toContainEqual(["unexpected", "isolation_lost", "unknown", null]);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("isolamento") });
    expect(await readFile(join(worktree(id), "src", "novo.ts"), "utf8")).toBe("parcial");
    expect(existsSync(join(worktree(id), "src", "outro.ts"))).toBe(false);
  });

  it("recusa a escrita que não pode ser registrada", async () => {
    vi.spyOn(store.goalActions, "recordGoalAction").mockImplementation(() => { throw new Error("disco cheio"); });
    let refused: string | null = null;
    run.mockImplementationOnce(async (request) => { refused = await write(request, "novo.ts", "x"); return answer(); });
    const id = approved();
    await finish(id);
    expect(refused).toContain("não pôde ser registrada");
    expect(store.goalRuns.listGoalStepAttempts(id)).toMatchObject([{ state: "failed", failure: expect.stringContaining("auditoria") }]);
    expect(existsSync(join(worktree(id), "src", "novo.ts"))).toBe(false);
  });

  it("a API pagina e filtra, recusa filtros inválidos e o histórico é imutável", async () => {
    run.mockImplementationOnce(async (request) => { await write(request, "novo.ts", "x"); await write(request, "../guia.md", "x"); return answer(); });
    const id = approved();
    await finish(id);
    const first = await page(`${id}/execution/actions?limit=2`);
    expect(first).toMatchObject({ status: 200, body: { items: [{ sequence: 1, decision: "authorized" }, { sequence: 2, decision: "refused" }], next: 2 } });
    expect((await page(`${id}/execution/actions?after=2`)).body).toMatchObject({ items: [{ sequence: 3, decision: "applied" }], next: null });
    expect((await page(`${id}/execution/actions?decision=refused`)).body.items).toHaveLength(1);
    expect((await page(`${id}/execution/actions?attemptId=ausente`)).body.items).toEqual([]);
    for (const query of ["limit=0", "limit=501", "after=-1", "decision=outra", "outro=1", "limit=1&limit=2"]) expect((await page(`${id}/execution/actions?${query}`)).status, query).toBe(400);
    expect((await page("ausente/execution/actions")).status).toBe(404);
    const connection = new Database(database);
    try { for (const sql of ["UPDATE goal_actions SET reason = 'x'", "DELETE FROM goal_actions"]) expect(() => connection.exec(sql), sql).toThrow("append-only"); }
    finally { connection.close(); }
  });
});

describe("conteúdo aprovado uma vez", () => {
  it.each([[false, true], [true, false]])("reprova outro conteúdo no mesmo caminho (sem aviso do agente: %s)", async (silent, interrupted) => {
    let aborted: boolean | undefined;
    run.mockImplementationOnce(async (request) => {
      await approvedWrite(request, "novo.ts", proposal(null, "APROVADO_PRIVADO"), "OUTRO_PRIVADO", silent);
      aborted = request.signal!.aborted;
      return answer();
    });
    const id = approved("supervised");
    start(id);
    await allow(id);
    await execution.executor.settled(id);
    expect(aborted).toBe(interrupted);
    expect(brief(id)).toEqual([["authorized", "operator", "create", "novo.ts"], ["unexpected", "content", "create", "src/novo.ts"]]);
    expect(JSON.stringify(history(id))).not.toContain("PRIVADO");
    expect(goals.get(id).status).toBe("paused");
    expect(await readFile(join(worktree(id), "src", "novo.ts"), "utf8")).toBe("OUTRO_PRIVADO");
  });

  it("aceita uma criação e uma edição sucessivas, com CRLF", async () => {
    const results: Array<string | null> = [];
    run.mockImplementationOnce(async (request) => {
      results.push(await approvedWrite(request, "novo.ts", proposal(null, "um\nfim\n"), "um\r\nfim\r\n"));
      results.push(await approvedWrite(request, "novo.ts", proposal("um\n", "dois\ntrês\n"), "dois\r\ntrês\r\nfim\r\n"));
      return answer();
    });
    const id = approved("supervised");
    start(id);
    await allow(id);
    await allow(id);
    await execution.executor.settled(id);
    expect(results).toEqual([null, null]);
    expect(brief(id)).toEqual([["authorized", "operator", "create", "novo.ts"], ["authorized", "operator", "edit", "novo.ts"], ["applied", "observed", "create", "src/novo.ts"]]);
    expect(goals.get(id).status).toBe("completed");
  });

  it("interrompe quando o arquivo muda durante a espera", async () => {
    let result: string | null = null;
    let aborted: boolean | undefined;
    run.mockImplementationOnce(async (request) => {
      result = await approvedWrite(request, "app.ts", proposal("antes", "depois"), "depois\n");
      aborted = request.signal!.aborted;
      return answer();
    });
    const id = approved("supervised");
    start(id);
    await allow(id, () => writeFile(join(worktree(id), "src", "app.ts"), "antes, por fora\n"));
    await execution.executor.settled(id);
    expect([result, aborted]).toEqual(["não aprovada", true]);
    expect(brief(id)).toEqual([["unexpected", "content", "edit", "src/app.ts"], ["refused", "content", "edit", "app.ts"]]);
    expect(await readFile(join(worktree(id), "src", "app.ts"), "utf8")).toBe("antes, por fora\n");
  });

  it("interrompe quando o arquivo já tinha mudado antes do pedido", async () => {
    run.mockImplementationOnce(async (request) => {
      await writeFile(join(request.cwd, "app.ts"), "antes, por fora\n");
      expect(await ask(request, "app.ts", proposal("antes", "depois"))).toBeNull();
      expect(request.signal!.aborted).toBe(true);
      return answer();
    });
    const id = approved("supervised");
    start(id);
    await allow(id);
    await execution.executor.settled(id);
    expect(brief(id)).toContainEqual(["unexpected", "content", "edit", "src/app.ts"]);
  });

  it("a aprovação serve para uma escrita, e só naquele arquivo", async () => {
    const refused: Array<string | null> = [];
    run.mockImplementationOnce(async (request) => {
      const guard = (toolCallId: string, path: string) => request.guardWrite!({ toolCallId, path: join(request.cwd, path) }, "approve");
      await ask(request, "novo.ts", proposal(null, "x"), "um");
      refused.push(guard("um", "novo.ts"), guard("um", "novo.ts"));
      await ask(request, "novo.ts", proposal(null, "x"), "dois");
      refused.push(guard("dois", "outro.ts"));
      return answer();
    });
    const id = approved("supervised");
    start(id);
    await allow(id);
    await allow(id);
    await execution.executor.settled(id);
    expect(refused).toEqual([null, expect.stringContaining("única escrita"), expect.stringContaining("outro arquivo")]);
  });

  it("recusa sem perguntar o que não pode conferir", async () => {
    run.mockImplementationOnce(async (request) => {
      expect(await ask(request, "novo.ts", null)).toBeNull();
      expect(await ask(request, "app.ts", proposal("ausente", "x"))).toBeNull();
      return answer();
    });
    const id = approved("supervised");
    await finish(id);
    expect(execution.approvals!.list(id)).toEqual([]);
    expect(brief(id)).toEqual([["refused", "content", "create", "novo.ts"], ["refused", "content", "edit", "app.ts"]]);
  });

  it("prevê o resultado de Edit e Write", () => {
    const accepts = (base: string | null, change: AgentProposedChange, final: string) =>
      authorizedResults({ hash: "", exists: base !== null, text: base }, change)?.includes(hashOf(final)) ?? null;
    // Write replaces everything, and only the line endings may differ.
    expect(accepts("velho", proposal(null, "a\nb"), "a\r\nb")).toBe(true);
    expect(accepts("velho", proposal(null, "a\nb"), "a\nb\n")).toBe(false);
    // Edit keeps the line endings of the file.
    expect(accepts("a\r\nb\r\n", proposal("a\nb", "c\nd"), "c\r\nd\r\n")).toBe(true);
    expect(accepts("a\r\nb\r\n", proposal("a", "c"), "c\nb\n")).toBe(false);
    expect(accepts("a\nb\n", proposal("a", "c"), "c\r\nb\r\n")).toBe(false);
    // The replacement is literal.
    expect(accepts("a b", proposal("a", "$&$1"), "$&$1 b")).toBe(true);
    expect(accepts("a a", proposal("a", "c", true), "c c")).toBe(true);
    expect(accepts("a a", proposal("a", "c", true), "c a")).toBe(false);
    // Removing a line also removes its line break.
    expect(accepts("a\nb\n", proposal("a", ""), "b\n")).toBe(true);
    // Ambiguous, absent, without a file or not UTF-8.
    for (const [base, change] of [["a a", proposal("a", "c")], ["b", proposal("a", "c")], [null, proposal("a", "c")], ["b", proposal("", "c")]] as const) expect(accepts(base, change, "c")).toBeNull();
    expect(authorizedResults({ hash: "", exists: true, text: null }, proposal(null, "x"))).toBeNull();
  });
});

describe("interrupções", () => {
  it("encerra um processo local simulado, preserva a edição parcial e não reenvia", async () => {
    run.mockImplementationOnce(async (request) => {
      const target = join(request.cwd, "novo.ts");
      expect(request.guardWrite!({ toolCallId: "t", path: target }, "approve")).toBeNull();
      // Stands for the CLI: writes what was granted and keeps working until it is ended.
      const agent = spawn(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], 'parcial'); process.stdout.write('ok'); setInterval(() => {}, 1000);", target],
        { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
      children.push(agent);
      const closed = new Promise<void>((resolve) => { agent.once("close", () => { resolve(); }); });
      request.signal!.addEventListener("abort", () => { agent.kill("SIGKILL"); }, { once: true });
      agent.stdout.once("data", () => { execution.executor.pause(id); });
      await closed;
      return answer({ status: "error", response: "" });
    });
    const id = approved();
    await finish(id);
    const [child] = children;
    expect(child!.exitCode !== null || child!.signalCode !== null).toBe(true);
    expect(store.goalRuns.listGoalStepAttempts(id)).toMatchObject([{ state: "interrupted" }]);
    expect(goals.get(id).status).toBe("paused");
    expect(brief(id)).toEqual([["authorized", "policy", "create", "novo.ts"], ["applied", "observed", "create", "src/novo.ts"]]);
    expect(await readFile(join(worktree(id), "src", "novo.ts"), "utf8")).toBe("parcial");
    expect(execution.executor.recoverInterrupted()).toBe(0);
    expect(run).toHaveBeenCalledOnce();
  }, 15_000);

  it("cancelar durante a espera recusa a ação e mantém o que já foi escrito", async () => {
    let choice: string | null | undefined;
    run.mockImplementationOnce(async (request) => {
      // Partial work from before, outside of what was authorized.
      await writeFile(join(request.cwd, "parcial.ts"), "parcial");
      choice = await ask(request, "novo.ts");
      return answer({ status: "error", response: "" });
    });
    const id = approved("supervised");
    start(id);
    await vi.waitFor(() => { expect(execution.approvals!.list(id)).toHaveLength(1); });
    execution.controls.cancel(id, {});
    await execution.executor.settled(id);
    expect(choice).toBeNull();
    expect(goals.get(id).status).toBe("cancelled");
    expect(brief(id)).toEqual([["refused", "not_approved", "create", "novo.ts"], ["unexpected", "observed", "unknown", "src/parcial.ts"]]);
    expect(await readFile(join(worktree(id), "src", "parcial.ts"), "utf8")).toBe("parcial");
  });

  it("um reinício com aprovação pendente a encerra, e o turno antigo não consegue mais autorizar", async () => {
    let choice: string | null | undefined;
    let late: string | null = null;
    run.mockImplementationOnce(async (request) => {
      choice = await ask(request, "novo.ts");
      late = request.guardWrite!({ toolCallId: "tarde", path: join(request.cwd, "novo.ts") }, "approve");
      return answer();
    });
    const id = approved("supervised");
    start(id);
    const asked = await vi.waitFor(() => {
      const [found] = execution.approvals!.list(id);
      expect(found).toBeDefined();
      return found!;
    });
    // Another connection does what the next host does when it opens the same database.
    const next = new SqliteControlRoomStore(database);
    try { expect(next.goalRuns.recoverGoalRuns(new Date())).toBe(1); } finally { next.close(); }
    expect(() => execution.approvals!.respond(id, asked.id, { requestId: randomUUID(), fingerprint: asked.fingerprint, decision: "allow_once" })).toThrow("encerrado");
    execution.executor.pause(id);
    await execution.executor.settled(id);
    expect(choice).toBeNull();
    expect(late).toContain("não pôde ser registrada");
    expect(store.goalRuns.listGoalApprovals(id)).toMatchObject([{ outcome: "cancelled" }]);
    expect(goals.get(id).status).toBe("paused");
    expect(history(id).filter(({ decision }) => decision === "authorized")).toEqual([]);
    expect(existsSync(join(worktree(id), "src", "novo.ts"))).toBe(false);
    expect(run).toHaveBeenCalledOnce();
  });
});
