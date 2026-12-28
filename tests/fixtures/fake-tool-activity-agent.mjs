// Simulated ACP agent that only reports activity: it never touches files, a model or the network. The prompt is a JSON list
// of steps: { update } sends one session update, { ask } requests a permission and waits, { outcomes } sends the answers
// received so far as text, and { hang } never ends the turn. Everything between two waits leaves in a single write.
const pending = new Map();
let nextId = 100;
let input = "";
let output = "";

const queue = (message) => { output += `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`; };
const flush = () => { process.stdout.write(output); output = ""; };
const options = [{ optionId: "once", name: "Permitir uma vez", kind: "allow_once" }, { optionId: "reject", name: "Recusar", kind: "reject_once" }];

async function prompt({ id, params: { sessionId, prompt: [{ text }] } }) {
  const outcomes = [];
  const update = (value) => queue({ method: "session/update", params: { sessionId, update: value } });
  for (const step of JSON.parse(text)) {
    if (step.update) update(step.update);
    else if (step.outcomes) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(outcomes) } });
    else if (step.ask) {
      const requestId = nextId++;
      queue({ id: requestId, method: "session/request_permission", params: { sessionId, toolCall: step.ask, options } });
      flush();
      outcomes.push((await new Promise((resolve) => { pending.set(requestId, resolve); }))?.outcome);
    } else if (step.hang) {
      flush();
      return;
    }
  }
  queue({ id, result: { stopReason: "end_turn" } });
  flush();
}

function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") queue({ id, result: { protocolVersion: params.protocolVersion, agentInfo: { name: "fake-tool-activity", version: "1" }, agentCapabilities: {} } });
  else if (method === "session/new") queue({ id, result: { sessionId: "activity-session", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
  else if (method === "session/prompt") return void prompt(message);
  // session/cancel is ignored on purpose: only ending the process stops this agent.
  else if (!method && pending.has(id)) { pending.get(id)(message.result?.outcome); pending.delete(id); return; }
  flush();
}

setInterval(() => {}, 1_000);
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  let index;
  while ((index = input.indexOf("\n")) >= 0) {
    const line = input.slice(0, index);
    input = input.slice(index + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
