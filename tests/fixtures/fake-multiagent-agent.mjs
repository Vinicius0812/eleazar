import { writeFileSync } from "node:fs";
import { join } from "node:path";

// Simulated Claude ACP agent for whole group and coordination runs. No model, no network. It answers by role, from the
// prompts the host really builds, and repeats what it received so a test can follow the text between participants.
// Words in the task change what it does: ESPERAR never ends, FERRAMENTA starts a tool, GRAVAR <file> writes in an Area,
// TROCAR reports the end of that write under another tool, COMPACTAR compacts the context before writing.
// Tool updates have the shape of the real bridge: the end of a tool carries its name only in `_meta`.
const models = { id: "model", name: "Model", category: "model", type: "select", currentValue: "sonnet",
  options: ["sonnet", "opus", "haiku"].map((value) => ({ value, name: value })) };
const pending = new Map();
let nextId = 100;
let buffer = "";
let compacts = false;
let sessionTools;

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
const previousOf = (text) => parse(/Respostas das dependências[^\n]*\n(\[.*\])/.exec(text)?.[1] ?? "[]") ?? [];
const lineOf = (text) => parse(text.split("\n").find((line) => line.startsWith('{"titulo"')) ?? "");

function textAnswer({ contexto, atribuicao }) {
  if (atribuicao.includes("Decomponha")) {
    const participant = { provider: "claude", model: models.currentValue };
    const step = (id, objective, dependsOn) => ({ id, title: `Etapa ${id}`, objective, scope: "Texto", criteria: ["Pronto"], dependsOn, participant });
    return JSON.stringify({ subtasks: [step("s1", "Analisar", []), step("s2", "Resumir", ["s1"])] });
  }
  if (atribuicao.includes("revisor de código")) {
    const material = parse(contexto.slice(contexto.indexOf("\n") + 1));
    return JSON.stringify({ verdict: "approved", summary: `revisor=${models.currentValue}; diff=${material.diff}`, findings: [], divergences: [],
      tests: { status: "unverified", note: "Sem testes" } });
  }
  if (atribuicao.includes("Consolide")) {
    const answers = parse(contexto.slice(contexto.lastIndexOf("\n") + 1));
    return JSON.stringify({ divergences: [], memories: [],
      summary: answers.map(({ subtaskId, estado, resposta, parecer }) => `${subtaskId}:${estado}:${resposta}${parecer ? `:${parecer.verdict ?? parecer.estado}` : ""}`).join(" | "),
      criteria: answers.map(({ subtaskId }) => ({ subtaskId, index: 0, status: "met", note: "" })) });
  }
  const received = [...previousOf(contexto).map((item) => item.resposta), ...(contexto.match(/"text":"resposta-[a-z]+/g) ?? []).map((item) => item.slice(8))];
  return `resposta-${models.currentValue}${received.length ? ` após (${received.join(", ")})` : ""}`;
}

async function write(sessionId, update, task, name, content) {
  const path = join(process.cwd(), name);
  const tool = { toolCallId: "write-1", title: "Write", name: "Write", kind: "edit", rawInput: { file_path: path, content }, locations: [{ path }] };
  update({ sessionUpdate: "tool_call", status: "pending", ...tool, _meta: { claudeCode: { toolName: "Write" } } });
  const id = nextId++;
  send({ id, method: "session/request_permission", params: { sessionId, toolCall: { ...tool, status: "pending" },
    options: [{ optionId: "once", name: "Allow", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] } });
  const outcome = await new Promise((resolve) => { pending.set(id, resolve); });
  const granted = outcome?.outcome === "selected" && outcome.optionId === "once";
  if (granted) writeFileSync(path, content);
  update({ sessionUpdate: "tool_call_update", toolCallId: "write-1", status: granted ? "completed" : "failed",
    _meta: { claudeCode: { toolName: task.includes("TROCAR") ? "Bash" : "Write" } } });
  return granted ? "gravado" : "recusado";
}

async function prompt({ id, params: { sessionId, prompt: [{ text }] } }) {
  const update = (value) => send({ method: "session/update", params: { sessionId, update: value } });
  const say = (value) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } });
  const turn = parse(text);
  const role = turn ? /Decomponha|revisor de código|Consolide/.test(turn.atribuicao) : false;
  // Coordinator and reviewer read the tasks of others: their words are data there.
  const task = role ? "" : turn ? lineOf(turn.atribuicao)?.objetivo ?? turn.atribuicao : lineOf(text)?.objetivo ?? "";
  if (turn && sessionTools?.length !== 0) return send({ id, error: { code: -32602, message: "Text session with tools" } });
  if (task.includes("ESPERAR")) return say(`parcial-${models.currentValue}`);
  if (task.includes("FERRAMENTA")) {
    say("antes");
    return update({ sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Read", name: "Read", kind: "read", status: "pending" });
  }
  if (turn) say(textAnswer(turn));
  else {
    if (task.includes("COMPACTAR")) {
      if (compacts) for (const status of ["in_progress", "completed"]) update({ sessionUpdate: "compaction_update", compactionId: "compact-1", status });
      else update({ sessionUpdate: "tool_call", toolCallId: "compact-1", title: "Compact", status: "completed", _meta: { claudeCode: { toolName: "compact" } } });
    }
    const name = /GRAVAR (\S+)/.exec(task)?.[1];
    const content = `autor ${models.currentValue}\n${previousOf(text).map((item) => `${item.resposta}\n`).join("")}`;
    say(name ? `${await write(sessionId, update, task, name, content)} por ${models.currentValue}` : "nada a gravar");
  }
  send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } } });
}

function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    compacts = Boolean(params.clientCapabilities?.session?.compaction);
    send({ id, result: { protocolVersion: params.protocolVersion, agentInfo: { name: "fake-multiagent", version: "1" },
      agentCapabilities: { sessionCapabilities: { close: {}, systemPrompt: { mode: { override: {} } } } } } });
  } else if (method === "session/new") {
    sessionTools = params._meta?.claudeCode?.options?.tools;
    send({ id, result: { sessionId: `session-${process.pid}`, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] }, configOptions: [models] } });
  } else if (method === "session/set_config_option") {
    models.currentValue = params.value;
    send({ id, result: { configOptions: [models] } });
  } else if (method === "session/close") send({ id, result: {} });
  else if (method === "session/prompt") void prompt(message);
  // session/cancel is ignored on purpose: only ending the process stops this agent.
  else if (!method && pending.has(id)) { pending.get(id)(message.result?.outcome); pending.delete(id); }
}

setInterval(() => {}, 1_000);
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
