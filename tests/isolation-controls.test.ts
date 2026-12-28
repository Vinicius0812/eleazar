import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AcpClient, nodeAcpLaunch } from "../src/adapters/acp-client.js";
import { claudeAreaReadDecision, claudeEditDecision } from "../src/adapters/claude-edit-policy.js";
import { agentProcesses } from "../src/adapters/process-tree.js";
import { operationalEnvironment } from "../src/adapters/runtime-environment.js";
import type { AgentRunRequest, AgentUpdate } from "../src/core/contracts.js";
import type { GroupAcp } from "../src/core/group-chat.js";
import { assessIsolation, isolatedGroup, isolationReader, type IsolationRole } from "../src/core/isolation.js";
import { acpRegistry, descriptorOf } from "./helpers.js";

/** The real termination always runs; `failure` only makes it report that the process did not confirm its end. */
const cleanup = vi.hoisted(() => ({ failure: "" }));
vi.mock("../src/adapters/process-tree.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/adapters/process-tree.js")>();
  return { ...actual, terminateProcessTree: async (...args: Parameters<typeof actual.terminateProcessTree>) => {
    await actual.terminateProcessTree(...args);
    if (cleanup.failure) throw new Error(cleanup.failure);
  } };
});

const agentPath = fileURLToPath(new URL("./fixtures/fake-tool-activity-agent.mjs", import.meta.url));
let root: string, area: string, inside: string, outside: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "eleazar-controles-")));
  area = join(root, "area");
  mkdirSync(area);
  inside = join(area, "dentro.txt");
  outside = join(root, "fora.txt");
  writeFileSync(inside, "sintético");
  writeFileSync(outside, "sintético");
});
afterEach(() => {
  cleanup.failure = "";
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const text = (value: string) => ({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } } });
const tool = (toolCallId: string, path: string) => ({ toolCallId, title: "Ler", name: "Read", kind: "read", rawInput: { file_path: path }, locations: [{ path }] });
const announce = (toolCallId: string, path: string) => ({ update: { sessionUpdate: "tool_call", status: "pending", ...tool(toolCallId, path) } });
const report = (toolCallId: string, status: string, name = "Read") => ({ update: { sessionUpdate: "tool_call_update", toolCallId, name, status } });

async function run(steps: object[], request: Partial<AgentRunRequest>) {
  const updates: AgentUpdate[] = [];
  const client = new AcpClient("claude", {
    launch: () => nodeAcpLaunch(agentPath), resolveRuntime: async () => ({ path: process.execPath, version: "0.0.0", source: "simulado" }),
    environment: () => operationalEnvironment(), requiredMode: "default", supportsToolDenial: true, strictFileScope: true,
    areaReadDecision: claudeAreaReadDecision, editDecision: claudeEditDecision
  });
  const result = await client.run({ cwd: area, prompt: JSON.stringify(steps), timeoutMs: 10_000, onPermission: () => "once",
    ...request, onUpdate: (update) => { updates.push(update); request.onUpdate?.(update); } });
  return { result, updates, decisions: updates.filter((item) => item.kind === "permission_auto_decision").map((item) => item.payload) };
}
const inArea = (steps: object[]) => run(steps, { editPolicy: "scope", assertAreaScope() {} });

describe("elegibilidade por papel", () => {
  const roles: IsolationRole[] = ["group", "coordinator", "reviewer", "area"];

  it("separa a garantia do provedor do sandbox do sistema e só aceita o Claude", () => {
    for (const role of roles) {
      expect(assessIsolation(descriptorOf("claude"), role)).toMatchObject({ role, eligible: true, guarantee: "cooperative", osSandbox: false,
        reason: expect.stringContaining("Não é um sandbox do sistema operacional") });
      for (const id of ["codex", "antigravity", "quarto"]) {
        expect(assessIsolation(descriptorOf(id), role)).toMatchObject({ eligible: false, guarantee: "none", osSandbox: false, reason: expect.stringMatching(/\S/) });
      }
      expect(assessIsolation(undefined, role).eligible).toBe(false);
      expect(assessIsolation(descriptorOf("claude", { transport: "legacy" }), role).eligible).toBe(false);
    }
    // A declared capability does not lift a reviewed block.
    expect(assessIsolation(descriptorOf("codex", { supportsToolDenial: true }), "group").eligible).toBe(false);
  });

  it("bloqueia no transporte de texto um provedor que o próprio transporte anuncia", async () => {
    const respond = vi.fn<GroupAcp["respond"]>(async ({ onText }) => onText("ok"));
    const models = [{ id: "m", name: "M" }];
    const group = isolatedGroup({ respond, options: async () => [{ id: "claude", label: "Claude", available: true, models },
      { id: "codex", label: "Codex", available: true, models }, { id: "antigravity", label: "Antigravity", available: false, reason: "Motivo do transporte" }] },
    isolationReader(acpRegistry()));
    const [claude, codex, antigravity] = await group.options();
    expect(claude).toMatchObject({ available: true, models });
    expect(codex).toEqual({ id: "codex", label: "Codex", available: false, reason: "O modo de leitura do Codex ACP ainda permite ferramentas." });
    expect(antigravity).toMatchObject({ available: false, reason: "Motivo do transporte" });
    const input = { model: "m", text: "t", task: "t", signal: new AbortController().signal, onText: vi.fn() };
    await expect(group.respond({ ...input, provider: "codex" })).rejects.toThrow("Codex ACP");
    expect(respond).not.toHaveBeenCalled();
    await group.respond({ ...input, provider: "claude" });
    expect(input.onText).toHaveBeenCalledWith("ok");
  });
});

describe("turno sem ferramentas", () => {
  const started = { update: { sessionUpdate: "tool_call", toolCallId: "t", title: "Ler", name: "Read", kind: "read", status: "pending" } };
  it.each([
    ["no início da ferramenta, com o agente parado", started, { hang: true }],
    ["no início da ferramenta, com o fim do turno no mesmo envio", started, text("")],
    ["em uma atualização parcial sem início", report("t", "in_progress"), { hang: true }]
  ])("interrompe %s", async (_case, event, last) => {
    const { result, updates } = await run([text("antes"), event, text("depois"), last], { tools: "deny" });
    expect(result).toMatchObject({ status: "error", response: "antes", error: expect.stringContaining("turno sem ferramentas") });
    expect(updates.map((item) => item.kind)).toEqual(["session_ready", "agent_message_chunk", expect.stringMatching(/^tool_call/)]);
    expect(agentProcesses.size).toBe(0);
  });

  it("mantém o motivo quando quem chamou também aborta no mesmo evento", async () => {
    const stop = new AbortController();
    const { result } = await run([started, { hang: true }], { tools: "deny", signal: stop.signal,
      onUpdate: ({ kind }) => { if (kind === "tool_call") stop.abort(); } });
    expect(result.error).toContain("turno sem ferramentas");
  });

  it("recusa a permissão sem consultar o operador e conclui a resposta em texto", async () => {
    const onPermission = vi.fn(() => "once");
    const { result } = await run([{ ask: tool("t", inside) }, { outcomes: true }], { tools: "deny", onPermission });
    expect(result).toMatchObject({ status: "success", response: '["cancelled"]' });
    expect(onPermission).not.toHaveBeenCalled();
  });

  it("continua cancelável e encerra o agente que ignora o cancelamento", async () => {
    const stop = new AbortController();
    const { result } = await run([text("parcial"), { hang: true }], { tools: "deny", signal: stop.signal,
      onUpdate: ({ kind }) => { if (kind === "agent_message_chunk") stop.abort(); } });
    expect(result).toMatchObject({ status: "error", response: "parcial", error: expect.stringContaining("cancelada") });
    expect(agentProcesses.size).toBe(0);
  });
});

describe("atividade em Área", () => {
  it("aceita o fluxo autorizado, inclusive com o fim repetido, e a ferramenta recusada que termina em falha", async () => {
    const { result, decisions } = await inArea([announce("a", inside), { ask: tool("a", inside) }, report("a", "completed"), report("a", "completed"),
      announce("b", outside), { ask: tool("b", outside) }, report("b", "failed"), { outcomes: true }]);
    expect(result).toMatchObject({ status: "success", response: '["selected","cancelled"]' });
    expect(decisions.map((item) => item.decision)).toEqual(["approved", "denied"]);
  });

  it.each<[string, (inner: string, outer: string) => object[]]>([
    ["nunca pedida", (_inner, outer) => [announce("a", outer), report("a", "completed")]],
    ["recusada pelo host", (_inner, outer) => [{ ask: tool("a", outer) }, report("a", "completed")]],
    ["autorizada com outro nome", (inner) => [{ ask: tool("a", inner) }, report("a", "completed", "Bash")]]
  ])("trata como violação uma ferramenta concluída e %s", async (_case, steps) => {
    const { result, decisions } = await inArea([...steps(inside, outside), text("depois"), { hang: true }]);
    expect(result).toMatchObject({ status: "error", response: "", error: expect.stringContaining("sem autorização do Eleazar") });
    expect(decisions.at(-1)).toMatchObject({ toolCallId: "a", mode: "scope", decision: "denied", optionId: null, reason: expect.stringContaining("sem autorização") });
    expect(agentProcesses.size).toBe(0);
  });

  it("não aplica a regra de Área a uma tarefa comum", async () => {
    expect((await run([announce("a", outside), report("a", "completed"), text("ok")], {})).result).toMatchObject({ status: "success", response: "ok" });
  });
});

it("avisa quem chamou quando o encerramento do agente não é confirmado", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  cleanup.failure = "O processo não encerrou.";
  const onProcessUnended = vi.fn<(ended: Promise<void>) => void>();
  try {
    expect((await run([text("ok")], { tools: "deny", onProcessUnended })).result).toMatchObject({ status: "success", warnings: [expect.any(String)] });
    expect(onProcessUnended).toHaveBeenCalledOnce();
    await onProcessUnended.mock.calls[0]![0];
  } finally { warn.mockRestore(); }
});
