// Mirrors what agy 1.5.9 was observed to do over ACP: mode ids, the thought_level option, and
// session/set_mode answering BEFORE the config_option_update that confirms the mode.
let buffer = "";
let pending;
let currentMode = "default";
let model = "gemini-4-neon";
let level = "high";
const modeIds = ["default", "accept-edits", "auto", "plan"];
const choices = (values) => values.map((value) => ({ value, name: value }));
const configOptions = () => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: choices(["gemini-4-neon", "gemini-4-carbon"]) },
  { id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: level, options: choices(["low", "high"]) },
  { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: currentMode, options: choices(modeIds) }
];
function send(message) { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); }
function update(sessionId, value) { send({ method: "session/update", params: { sessionId, update: value } }); }

function handle(message) {
  const { method, id, params } = message;
  if (method === "initialize") return send({ id, result: { protocolVersion: params.protocolVersion,
    agentInfo: { name: "Antigravity ACP Server", version: "1.5.9" },
    agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, additionalDirectories: {} } } } });
  if (method === "session/new" || method === "session/load") {
    if (params.sessionId === "no-login") return send({ id, error: { code: -32000, message: "Authentication required" } });
    if (params.mcpServers?.length !== 0) return send({ id, error: { code: -32602, message: "Unexpected MCP servers" } });
    // Sessions named "plan-*" were left in another mode, so the client must switch them back.
    currentMode = params.sessionId?.startsWith("plan-") ? "plan" : "default";
    if (params.sessionId?.startsWith("plan-config")) {
      return send({ id, result: { sessionId: params.sessionId, configOptions: configOptions().map(item =>
        item.id === "mode" ? { ...item, id: "permission-policy" } : item) } });
    }
    // "plan-modes-only" has no mode selector; "plan-empty-modes" sends the selector and an empty legacy list.
    if (params.sessionId === "plan-empty-modes") {
      return send({ id, result: { configOptions: configOptions(), modes: { currentModeId: "", availableModes: [] } } });
    }
    return send({ id, result: { sessionId: params.sessionId ?? "agy-session",
      configOptions: configOptions().filter((item) => params.sessionId !== "plan-modes-only" || item.id !== "mode"),
      modes: { currentModeId: currentMode, availableModes: modeIds.map((mode) => ({ id: mode, name: mode })) } } });
  }
  if (method === "session/set_mode") {
    send({ id, result: {} });
    if (params.sessionId === "plan-unconfirmed") return;
    currentMode = params.modeId;
    setTimeout(() => {
      update(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: currentMode });
      if (params.sessionId === "plan-modes-only") return;
      update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions() });
    }, 50);
    return;
  }
  if (method === "session/set_config_option") {
    if (params.sessionId === "late-model") { // answers with the old value and confirms afterwards
      send({ id, result: { configOptions: configOptions() } });
      model = params.value;
      setTimeout(() => update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions() }), 50);
      return;
    }
    if (params.configId === "thought_level") {
      level = params.value;
    } else if (params.configId === "mode") {
      currentMode = params.value;
    } else if (params.configId === "permission-policy") {
      if (params.sessionId !== "plan-config-unconfirmed") currentMode = params.value;
    } else {
      model = params.value;
      if (params.sessionId === "plan-config-drift") currentMode = "auto";
    }
    return send({ id, result: { configOptions: configOptions().map(item =>
      item.id === "mode" && params.sessionId?.startsWith("plan-config") ? { ...item, id: "permission-policy" } : item) } });
  }
  if (method === "session/close") return send({ id, result: {} });
  if (method === "session/prompt") {
    if (params.prompt[0].text === "SETTINGS") {
      update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${currentMode} ${model} ${level}` } });
      return send({ id, result: { stopReason: "end_turn" } });
    }
    if (currentMode !== "default" && params.prompt[0].text !== "RESTRICTED_EDIT") return send({ id, error: { code: -32602, message: "Unsafe mode" } });
    const text = params.prompt[0].text;
    if (text === "HANG") return;
    if (text === "EXIT") process.exit(4);
    if (text === "TWO_MESSAGES") {
      const say = (value) => update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } });
      say("Vou "); say("ler.");
      update(params.sessionId, { sessionUpdate: "tool_call", toolCallId: "read-1", title: "File notas.txt", status: "in_progress" });
      update(params.sessionId, { sessionUpdate: "tool_call_update", toolCallId: "read-1", status: "completed" });
      say("São "); say("3.");
      return send({ id, result: { stopReason: "end_turn" } });
    }
    pending = { id, sessionId: params.sessionId };
    const uriPath = `${/^[A-Za-z]:/.test(process.cwd()) ? "/" : ""}${process.cwd().replaceAll("\\", "/")}/sample.txt`;
    const locations = text === "URI_PATH" ? [{ path: uriPath }] : text === "NO_LOCATION" ? [] : [{ path: text === "OUTSIDE" ? process.execPath : `${process.cwd()}/sample.txt` }];
    return send({ id: 100, method: "session/request_permission", params: { sessionId: params.sessionId,
      toolCall: { toolCallId: "edit-1", title: "Write", kind: "edit", locations },
      options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
  }
  if (method === "session/cancel") return process.exit(0);
  if (id === 100 && pending) {
    const allowed = message.result?.outcome?.outcome === "selected" && message.result.outcome.optionId === "allow";
    update(pending.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: allowed ? "allowed" : "denied" } });
    send({ id: pending.id, result: { stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 4, cachedReadTokens: 3, cachedWriteTokens: 0, thoughtTokens: 2, totalTokens: 17 } } });
    pending = undefined;
  }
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
