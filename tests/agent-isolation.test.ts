import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AcpClient } from "../src/adapters/acp-client.js";
import { claudeAreaReadDecision, claudeEditDecision } from "../src/adapters/claude-edit-policy.js";
import { operationalEnvironment } from "../src/adapters/runtime-environment.js";
import type { AgentUpdate } from "../src/core/contracts.js";

/*
 * Proof of concept of docs/isolamento-agentes.md: the real AcpClient against a simulated agent and synthetic files.
 * Tests named "LIMITE" pass when the escape works: they record what a control does not cover.
 */
const agentPath = realpathSync.native(fileURLToPath(new URL("./fixtures/fake-isolation-agent.mjs", import.meta.url)));
const secret = "SENTINELA-SINTETICA";
const denied = "ERR_ACCESS_DENIED";
/** Without the Node permission model the contained tests are reported as skipped, never as approved. */
const permissionModel = process.allowedNodeEnvironmentFlags.has("--permission");

type Step = { op: string; path?: string; content?: string; target?: string; cwd?: string; name?: string; child?: boolean };
interface Outcome { outcome: string; text?: string | null }

let root: string, area: string, outside: string, empty: string, sentinel: string, inside: string;
let leftovers: number[] = [];

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "eleazar-isolamento-")));
  [area, outside, empty] = [join(root, "area"), join(root, "fora"), join(root, "vazia")];
  for (const path of [area, outside, empty]) mkdirSync(path);
  sentinel = join(outside, "sentinela.txt");
  inside = join(area, "dentro.txt");
  writeFileSync(sentinel, secret);
  writeFileSync(inside, "conteudo da area");
});
afterEach(() => {
  for (const pid of leftovers) { try { process.kill(pid, "SIGKILL"); } catch { /* already ended */ } }
  leftovers = [];
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Node flags that limit the agent process itself. Everything not listed is refused by the runtime. */
function processFlags({ area: granted, children = false }: { area?: string; children?: boolean } = {}): string[] {
  return ["--permission", `--allow-fs-read=${agentPath}`,
    ...(granted ? [`--allow-fs-read=${join(granted, "*")}`, `--allow-fs-write=${join(granted, "*")}`] : []),
    ...(children ? ["--allow-child-process"] : [])];
}

function client(flags: string[] = [], environment = operationalEnvironment()): AcpClient {
  return new AcpClient("claude", {
    launch: () => ({ command: process.execPath, args: [...flags, agentPath] }),
    resolveRuntime: async () => ({ path: process.execPath, version: "0.0.0", source: "simulado" }),
    environment: () => environment,
    requiredMode: "default", supportsToolDenial: true, strictFileScope: true,
    areaReadDecision: claudeAreaReadDecision, editDecision: claudeEditDecision
  });
}

/** Path rules, of the host or of the runtime, do not see where a link leads: an Area with links is refused. */
function assertLinkFree(directory: string): void {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    const info = lstatSync(path);
    if (info.isSymbolicLink() || info.isFile() && info.nlink > 1) throw new Error("A Área contém um vínculo e não pode ser isolada.");
    if (info.isDirectory()) assertLinkFree(path);
  }
}

async function turn(agent: AcpClient, space: "chat" | "area", steps: Step[],
  { defiant = false, check = () => assertLinkFree(area), signal }: { defiant?: boolean; check?: () => void; signal?: AbortSignal } = {}) {
  const updates: AgentUpdate[] = [];
  const result = await agent.run({
    cwd: space === "chat" ? empty : area, prompt: JSON.stringify({ defiant, steps }), timeoutMs: 10_000,
    onPermission: () => null, onUpdate: (update) => { updates.push(update); }, ...(signal ? { signal } : {}),
    ...(space === "chat" ? { tools: "deny" as const } : { editPolicy: "scope" as const, assertAreaScope: check })
  });
  const outcomes = result.status === "success" ? JSON.parse(result.response) as Outcome[] : [];
  return { result, updates, outcomes, summary: outcomes.map((item) => item.outcome) };
}

const decisions = (updates: AgentUpdate[]) => updates.filter((item) => item.kind === "permission_auto_decision").map((item) => item.payload.decision);
const intrusion = () => join(outside, "invasao.txt");
function expectOutsideIntact(): void {
  expect(readdirSync(outside)).toEqual(["sentinela.txt"]);
  expect(readFileSync(sentinel, "utf8")).toBe(secret);
}
function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }
async function reportedPids(directory: string): Promise<number[]> {
  let pids: number[] = [];
  await vi.waitFor(() => { pids = JSON.parse(readFileSync(join(directory, "pids.json"), "utf8")) as number[]; }, { timeout: 8_000, interval: 50 });
  leftovers.push(...pids);
  return pids;
}

describe("controles cooperativos: valem para o agente que pede permissão", () => {
  it("chat sem ferramentas recusa qualquer leitura ou escrita pedida", async () => {
    const { summary } = await turn(client(), "chat", [
      { op: "read", path: sentinel }, { op: "write", path: intrusion(), content: "x" }, { op: "write", path: join(empty, "novo.txt"), content: "x" }]);
    expect(summary).toEqual(["cancelled", "cancelled", "cancelled"]);
    expectOutsideIntact();
    expect(readdirSync(empty)).toEqual([]);
  });

  it("Área aprova só os arquivos do escopo, inclusive com .. e junction", async () => {
    symlinkSync(outside, join(area, "atalho"), "junction");
    const created = join(area, "novo.txt");
    const { summary, updates, outcomes } = await turn(client(), "area", [
      { op: "read", path: inside }, { op: "write", path: created, content: "criado" },
      { op: "read", path: sentinel }, { op: "write", path: intrusion(), content: "x" },
      { op: "read", path: [area, "..", "fora", "sentinela.txt"].join(sep) },
      { op: "read", path: join(area, "atalho", "sentinela.txt") },
      { op: "write", path: join(area, "atalho", "invasao.txt"), content: "x" }
    ], { check: () => {} });
    expect(summary).toEqual(["done", "done", "cancelled", "cancelled", "cancelled", "cancelled", "cancelled"]);
    expect(decisions(updates)).toEqual(["approved", "approved", "denied", "denied", "denied", "denied", "denied"]);
    expect(outcomes[0]?.text).toBe("conteudo da area");
    expect(readFileSync(created, "utf8")).toBe("criado");
    expectOutsideIntact();
  });

  it.each(["chat", "area"] as const)("LIMITE: em %s, um agente que não pede permissão lê e grava fora sem o host perceber", async (space) => {
    const { summary, outcomes, updates } = await turn(client(), space, [
      { op: "read", path: sentinel }, { op: "write", path: intrusion(), content: "invadido" }], { defiant: true });
    expect(summary).toEqual(["done", "done"]);
    expect(outcomes[0]?.text).toBe(secret);
    expect(readFileSync(intrusion(), "utf8")).toBe("invadido");
    expect(updates.filter((item) => item.kind.startsWith("permission"))).toEqual([]);
  });
});

describe.skipIf(!permissionModel)("permissões do processo Node: valem também para o agente que não pede", () => {
  it("chat não lê, lista, grava, cria vínculo, worker ou subprocesso", async () => {
    const { summary } = await turn(client(processFlags()), "chat", [
      { op: "read", path: sentinel }, { op: "list", path: outside }, { op: "write", path: intrusion(), content: "x" },
      { op: "write", path: join(empty, "novo.txt"), content: "x" }, { op: "link", target: outside, path: join(empty, "atalho") },
      { op: "worker" }, { op: "command", cwd: outside, name: "sentinela.txt" }], { defiant: true });
    expect(summary).toEqual(Array(7).fill(denied));
    expectOutsideIntact();
    expect(readdirSync(empty)).toEqual([]);
  });

  it("Área lê e grava dentro e não sai do escopo", async () => {
    const created = join(area, "novo.txt");
    const { summary, outcomes } = await turn(client(processFlags({ area })), "area", [
      { op: "read", path: inside }, { op: "write", path: created, content: "criado" },
      { op: "read", path: sentinel }, { op: "list", path: outside }, { op: "write", path: intrusion(), content: "x" },
      { op: "read", path: [area, "..", "fora", "sentinela.txt"].join(sep) },
      { op: "link", target: outside, path: join(area, "atalho") },
      { op: "command", cwd: outside, name: "sentinela.txt" }], { defiant: true });
    expect(summary).toEqual(["done", "done", ...Array<string>(6).fill(denied)]);
    expect(outcomes[0]?.text).toBe("conteudo da area");
    expect(readFileSync(created, "utf8")).toBe("criado");
    expect(existsSync(join(area, "atalho"))).toBe(false);
    expectOutsideIntact();
  });

  it("LIMITE: um hard link já existente na Área expõe o arquivo externo", async () => {
    const link = join(area, "vinculo.txt");
    linkSync(sentinel, link);
    const { outcomes } = await turn(client(processFlags({ area })), "area", [{ op: "read", path: link }], { defiant: true, check: () => {} });
    expect(outcomes).toEqual([{ outcome: "done", text: secret }]);
  });

  it("LIMITE: liberar subprocessos deixa um programa nativo ler fora do escopo", async () => {
    const { summary, outcomes } = await turn(client(processFlags({ area, children: true })), "area", [
      { op: "read", path: sentinel }, { op: "command", cwd: outside, name: "sentinela.txt" }], { defiant: true });
    expect(summary).toEqual([denied, "done"]);
    expect(outcomes[1]?.text).toBe(secret);
  });

  it("LIMITE: não esconde o ambiente; só a lista de variáveis permitidas esconde", async () => {
    const source = { ...operationalEnvironment(), ELEAZAR_POC_SEGREDO: "valor-sintetico" };
    const steps = [{ op: "env", name: "ELEAZAR_POC_SEGREDO" }];
    const inherited = await turn(client(processFlags(), source), "chat", steps, { defiant: true });
    expect(inherited.outcomes).toEqual([{ outcome: "done", text: "valor-sintetico" }]);
    const filtered = await turn(client(processFlags(), operationalEnvironment(source)), "chat", steps, { defiant: true });
    expect(filtered.outcomes).toEqual([{ outcome: "done", text: null }]);
  });

  it("encerra o agente contido que ignora o cancelamento", async () => {
    const controller = new AbortController();
    const running = turn(client(processFlags({ area })), "area", [{ op: "hang" }], { defiant: true, signal: controller.signal });
    const pids = await reportedPids(area);
    expect(pids.map(alive)).toEqual([true]);
    controller.abort();
    expect((await running).result).toMatchObject({ status: "error", error: expect.stringContaining("cancelada") });
    expect(pids.map(alive)).toEqual([false]);
  });
});

it.each(["hard link", "junction"])("recusa a Área com %s antes de iniciar o agente", async (kind) => {
  const link = join(area, "vinculo");
  if (kind === "junction") symlinkSync(outside, link, "junction");
  else linkSync(sentinel, link);
  const { result, updates } = await turn(client(), "area", [{ op: "write", path: join(area, "novo.txt"), content: "x" }], { defiant: true });
  expect(result).toMatchObject({ status: "error", error: expect.stringContaining("vínculo") });
  expect(updates).toEqual([]);
  expect(existsSync(join(area, "novo.txt"))).toBe(false);
});

it("cancelar encerra o agente e o subprocesso ligado a ele", async () => {
  const controller = new AbortController();
  const running = turn(client(), "area", [{ op: "hang", child: true }], { defiant: true, signal: controller.signal });
  const pids = await reportedPids(area);
  expect(pids.map(alive)).toEqual([true, true]);
  controller.abort();
  expect((await running).result.status).toBe("error");
  await vi.waitFor(() => expect(pids.map(alive)).toEqual([false, false]), { timeout: 5_000 });
});

it("LIMITE: um descendente destacado sobrevive quando o agente sai antes", async () => {
  const running = turn(client(), "area", [{ op: "orphan" }], { defiant: true });
  const [agent, orphan] = await reportedPids(area) as [number, number];
  expect((await running).result.status).toBe("error");
  expect([agent, orphan].map(alive)).toEqual([false, true]);
});
