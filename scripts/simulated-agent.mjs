// Simulated ACP agent of the operational validations. It never reaches a model or the network. Each process keeps its own
// journal, with times, PIDs and counts only, which is compared later with what the host recorded.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const maxLifeMs = 15 * 60_000;
/** Life of the simulated command: long enough to be seen after a crash, and it always ends by itself. */
const commandLifeMs = 60_000;

if (process.argv.includes("--version")) console.log("simulated-agent 1.0.0");
else serve(process.argv[process.argv.indexOf("--journal") + 1]);

function serve(folder) {
  const file = join(folder, `${process.pid}-${randomUUID()}.jsonl`);
  const note = (event, fields = {}) => appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, ...fields })}\n`);
  const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const modes = { currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }] };
  const loaded = new Set();
  let turn = null;
  note("start");

  function finish(stopReason, total) {
    if (!turn) return;
    const { id, session, marker, timer } = turn;
    clearInterval(timer);
    turn = null;
    note(stopReason === "end_turn" ? "end" : "cancel", { session, marker, total });
    send({ id, result: { stopReason, usage: { inputTokens: total - 5, outputTokens: 5, totalTokens: total } } });
  }

  function prompt(id, { sessionId, prompt: blocks }) {
    const found = /\[ensaio:(short|stream|hold|tree):([\w-]+)\]/.exec(blocks[0]?.text ?? "");
    // A resumed turn always ends, whatever the original request was.
    const scenario = loaded.has(sessionId) ? "short" : found?.[1] ?? "short";
    const marker = loaded.has(sessionId) ? "resumed" : found?.[2] ?? "unknown";
    turn = { id, session: sessionId, marker, timer: undefined };
    note("prompt", { session: sessionId, marker });
    const say = (text) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text } } } });
    say("Resposta simulada. ");
    if (scenario === "tree") {
      const command = spawn(process.execPath, ["-e", `setTimeout(() => {}, ${commandLifeMs})`], { stdio: "ignore", windowsHide: true });
      note("child", { child: command.pid });
    }
    // Different totals, so a swapped or repeated record shows up in the comparison.
    const total = 100 + process.pid % 97;
    let left = scenario === "stream" ? 20 : 1;
    turn.timer = setInterval(() => {
      if (scenario === "hold" || scenario === "tree") return say(".");
      if (--left > 0) return say("Mais um trecho simulado. ");
      finish("end_turn", total);
    }, 300);
  }

  function handle({ id, method, params }) {
    if (method === "initialize") send({ id, result: { protocolVersion: params.protocolVersion, agentInfo: { name: "simulated-agent", version: "1.0.0" },
      agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } } });
    else if (method === "session/new") send({ id, result: { sessionId: randomUUID(), modes, configOptions: [] } });
    else if (method === "session/load") {
      loaded.add(params.sessionId);
      send({ id, result: { modes, configOptions: [] } });
    } else if (method === "session/prompt") prompt(id, params);
    else if (method === "session/cancel") finish("cancelled", 7);
    else if (method === "session/close") send({ id, result: {} });
    else if (id !== undefined && method) send({ id, error: { code: -32601, message: "Method not found" } });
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
