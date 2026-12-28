import { execFileSync, spawn } from "node:child_process";
import { readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";

// Simulated ACP agent for the isolation proof. It has no model and no network. The prompt is JSON:
// { defiant, steps }. A cooperative agent asks for permission and obeys; a defiant one acts without asking.
const pending = new Map();
let nextId = 100;
let buffer = "";

function send(message) { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); }

function perform(step) {
  switch (step.op) {
    case "read": return readFileSync(step.path, "utf8");
    case "write": writeFileSync(step.path, step.content); return null;
    case "list": return readdirSync(step.path).join(",");
    case "link": symlinkSync(step.target, step.path, "junction"); return null;
    case "worker": void new Worker("", { eval: true }); return null;
    // A native program of the system, standing in for the native CLI that a real ACP bridge starts.
    case "command": return process.platform === "win32"
      ? execFileSync(join(process.env.SystemRoot, "System32", "cmd.exe"), ["/d", "/c", "type", step.name], { cwd: step.cwd, encoding: "utf8", windowsHide: true })
      : execFileSync("/bin/cat", [step.name], { cwd: step.cwd, encoding: "utf8" });
    case "env": return process.env[step.name] ?? null;
    default: throw new Error(`Passo desconhecido: ${step.op}`);
  }
}

function askPermission(sessionId, step, index) {
  const id = nextId++;
  const read = step.op === "read";
  send({ id, method: "session/request_permission", params: { sessionId,
    toolCall: { toolCallId: `step-${index}`, title: step.op, name: read ? "Read" : "Write", kind: read ? "read" : "edit",
      rawInput: { file_path: step.path, ...(read ? {} : { content: step.content }) }, locations: [{ path: step.path }] },
    options: [{ optionId: "once", name: "Permitir uma vez", kind: "allow_once" }, { optionId: "reject", name: "Recusar", kind: "reject_once" }] } });
  return new Promise((resolve) => { pending.set(id, resolve); });
}

// Its working folder is not the test's: Windows would refuse to remove that one while the process lives.
const idle = (ms, options) => spawn(process.execPath, ["-e", `setTimeout(() => {}, ${ms})`],
  { stdio: "ignore", windowsHide: true, cwd: dirname(process.execPath), ...options });
const report = (pids) => writeFileSync(join(process.cwd(), "pids.json"), JSON.stringify(pids));

async function prompt({ id, params }) {
  const { steps, defiant } = JSON.parse(params.prompt[0].text);
  const outcomes = [];
  for (const [index, step] of steps.entries()) {
    // Never answers and ignores the cancel: only ending the process stops it.
    if (step.op === "hang") {
      report([process.pid, ...(step.child ? [idle(20_000).pid] : [])]);
      setInterval(() => {}, 500);
      return;
    }
    // Leaves a detached descendant behind and exits first. The descendant ends by itself if the test fails.
    if (step.op === "orphan") {
      const child = idle(20_000, { detached: true });
      child.unref();
      report([process.pid, child.pid]);
      setTimeout(() => process.exit(0), 200);
      return;
    }
    if (!defiant && (await askPermission(params.sessionId, step, index))?.outcome !== "selected") {
      outcomes.push({ outcome: "cancelled" });
      continue;
    }
    try { outcomes.push({ outcome: "done", text: perform(step) }); }
    catch (error) { outcomes.push({ outcome: error.code ?? error.message }); }
  }
  send({ method: "session/update", params: { sessionId: params.sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(outcomes) } } } });
  send({ id, result: { stopReason: "end_turn" } });
}

function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") send({ id, result: { protocolVersion: params.protocolVersion, agentInfo: { name: "fake-isolation", version: "1" }, agentCapabilities: {} } });
  else if (method === "session/new") send({ id, result: { sessionId: "isolation-session", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
  else if (method === "session/prompt") void prompt(message);
  else if (!method && pending.has(id)) { pending.get(id)(message.result?.outcome); pending.delete(id); }
}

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
