// Simulated Claude bridge and CLI for the goals of the operational validations. It never reaches a model, an account or the
// network. The host talks to it through its real Claude adapter, so the policy, the approvals and the audit are the real ones.
import { randomUUID } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const maxLifeMs = 15 * 60_000;
const option = (name) => { const at = process.argv.indexOf(name); return at < 0 ? null : process.argv[at + 1]; };

if (process.argv.includes("--cli")) {
  if (process.argv.includes("--version")) console.log("2.1.358 (Claude Code)");
  else if (process.argv.includes("auth")) console.log(JSON.stringify({ loggedIn: true }));
  else process.exitCode = 1;
} else serve(option("--journal"));

function serve(folder) {
  const file = folder && join(folder, `${process.pid}-${randomUUID()}.jsonl`);
  const note = (event, fields = {}) => {
    if (file) appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, ...fields })}\n`);
  };
  const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Manual" }] };
  const configOptions = [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "haiku", options: [{ value: "haiku", name: "Haiku" }] }];
  let cwd = process.cwd();
  let turn = null;
  note("start");

  const update = (value) => send({ method: "session/update", params: { sessionId: turn.session, update: value } });
  const say = (text) => update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text } });

  function finish(stopReason, total) {
    if (!turn) return;
    const { id, session, marker, timer } = turn;
    clearInterval(timer);
    turn = null;
    note(stopReason === "end_turn" ? "goal_end" : "goal_cancel", { session, marker, total });
    send({ id, result: { stopReason, usage: { inputTokens: total - 5, outputTokens: 5, totalTokens: total } } });
  }

  const hold = () => { turn.timer = setInterval(() => say("."), 300); };

  function prompt(id, { sessionId, prompt: blocks }) {
    const [, scenario = "read", marker = "unknown", name = "sem-nome.md"] = /\[meta:(read|heavy|hold|write|write-hold):([\w-]+):([\w.-]+)\]/.exec(blocks[0]?.text ?? "") ?? [];
    turn = { id, session: sessionId, marker, scenario, timer: undefined };
    note("goal_prompt", { session: sessionId, marker });
    say("Resposta simulada da etapa.");
    if (scenario === "hold") return hold();
    if (scenario === "read" || scenario === "heavy") return void setTimeout(() => finish("end_turn", scenario === "heavy" ? 900 : 120), 200);
    const path = join(cwd, name);
    turn.path = path;
    turn.content = `Conteúdo sintético de ${marker}.\n`;
    const tool = { toolCallId: "escrita-1", title: "Write", name: "Write", kind: "edit", rawInput: { file_path: path, content: turn.content }, locations: [{ path }] };
    update({ sessionUpdate: "tool_call", status: "pending", ...tool });
    send({ id: 1_000, method: "session/request_permission", params: { sessionId, toolCall: tool,
      options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] } });
  }

  /** Writes only what the host granted. */
  function answered(outcome) {
    if (!turn?.path) return;
    const allowed = outcome?.outcome === "selected" && outcome.optionId === "once";
    if (allowed) {
      writeFileSync(turn.path, turn.content);
      note("goal_write", { session: turn.session, marker: turn.marker });
    }
    update({ sessionUpdate: "tool_call_update", toolCallId: "escrita-1", status: allowed ? "completed" : "failed", _meta: { claudeCode: { toolName: "Write" } } });
    if (allowed && turn.scenario === "write-hold") return hold();
    setTimeout(() => finish("end_turn", 150), 200);
  }

  function handle({ id, method, params, result }) {
    if (method === "initialize") send({ id, result: { protocolVersion: params.protocolVersion, agentInfo: { name: "simulated-claude", version: "1.0.0" },
      agentCapabilities: { sessionCapabilities: { close: {} } } } });
    else if (method === "session/new") {
      cwd = params.cwd;
      send({ id, result: { sessionId: randomUUID(), modes, configOptions } });
    } else if (method === "session/set_config_option") send({ id, result: { configOptions } });
    else if (method === "session/prompt") prompt(id, params);
    else if (method === "session/cancel") finish("cancelled", 7);
    else if (method === "session/close") send({ id, result: {} });
    else if (method && id !== undefined) send({ id, error: { code: -32601, message: "Method not found" } });
    else if (!method && id === 1_000) answered(result?.outcome);
  }

  let buffer = "";
  process.stdin.setEncoding("utf8").on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (line) handle(JSON.parse(line));
    }
  });
  // The host is gone: a crash closes this pipe.
  process.stdin.once("close", () => process.exit(0));
  process.stdout.on("error", () => process.exit(0));
  setTimeout(() => process.exit(0), maxLifeMs).unref();
}
