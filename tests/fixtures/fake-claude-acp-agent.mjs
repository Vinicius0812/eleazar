import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Positive proof for tests: the fixture records, in its own cwd (a temp dir owned by the test), the outcome
// the client really sent for a permission request. Written atomically so a poller never reads half a file.
function writeReport(name, outcome) {
  const target = join(process.cwd(), name);
  writeFileSync(`${target}.tmp`, JSON.stringify({ outcome }));
  renameSync(`${target}.tmp`, target);
}
let ignoreCancel = false; // prompt "SLOW": keep running when the client cancels, so a late choice can still be observed
let buffer = "";
let permissionId = 100;
let pending;
let policyTurn;
let generalSystemPrompt;
let autonomyReady;
const models = { id: "model", name: "Model", category: "model", type: "select", currentValue: "sonnet",
  options: [{ value: "sonnet", name: "Sonnet" }, { value: "opus", name: "Opus" }, { value: "haiku", name: "Haiku" }] };
const modes = { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }, { id: "default", name: "Manual" }] };
function modeOption() { return { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: modes.currentModeId,
  options: [{ value: "auto", name: "Auto" }, { value: "default", name: "Manual" }] }; }
function send(message) { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); }
function nextPolicyRequest() {
  const entry = policyTurn.requests.shift();
  if (!entry) {
    send({ method: "session/update", params: { sessionId: policyTurn.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(policyTurn.outcomes) } } } });
    send({ id: policyTurn.id, result: { stopReason: "end_turn" } });
    if (policyTurn.late) lateTraffic(policyTurn.sessionId);
    policyTurn = null;
    return;
  }
  const tool = { toolCallId: `policy-${policyTurn.outcomes.length}`, title: "Edit sample", ...entry.tool };
  send({ method: "session/update", params: { sessionId: policyTurn.sessionId, update: { sessionUpdate: "tool_call", status: "pending", ...tool } } });
  send({ id: permissionId++, method: "session/request_permission", params: { sessionId: policyTurn.sessionId, toolCall: tool,
    options: entry.options ?? [{ optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "always", name: "Always allow", kind: "allow_always" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] } });
}
// session/load of "replay-session" re-emits the stored conversation (history, a tool, usage and even a
// permission request) before answering, as the protocol allows. The client must not treat it as the new turn.
let prePermission;
function replayHistory(sessionId) {
  const update = (value) => send({ method: "session/update", params: { sessionId, update: value } });
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD_HISTORY " } });
  update({ sessionUpdate: "tool_call", toolCallId: "old-tool", title: "OLD_TOOL", status: "completed" });
  update({ sessionUpdate: "usage_update", used: 999, size: 1000 });
  send({ id: 900, method: "session/request_permission", params: { sessionId,
    toolCall: { toolCallId: "old-edit", title: "OLD_PERMISSION", kind: "edit", locations: [{ path: process.cwd() + "/sample.txt" }] },
    options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
}
// Prompt "LATE": traffic sent right AFTER the terminal prompt response, while the client is tearing down.
function lateTraffic(sessionId) {
  const update = (value) => send({ method: "session/update", params: { sessionId, update: value } });
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "LATE_TEXT" } });
  update({ sessionUpdate: "tool_call", toolCallId: "late-tool", title: "LATE_TOOL", status: "pending" });
  send({ id: 901, method: "session/request_permission", params: { sessionId,
    toolCall: { toolCallId: "late-edit", title: "LATE_PERMISSION", kind: "edit", locations: [{ path: process.cwd() + "/sample.txt" }] },
    options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }] } });
}
function handle(message) {
  const { method, id, params } = message;
  if (id === 900 && !method) { prePermission = message.result?.outcome?.outcome; return; }
  if (id === 901 && !method) { writeReport("late-report.json", message.result?.outcome?.outcome); return; }
  if (method === "initialize") return send({ id, result: { protocolVersion: params.protocolVersion, agentInfo: { name: "fake-claude" },
    agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, additionalDirectories: {}, systemPrompt: { mode: { override: {} } } }, ...(process.env.FAKE_CLAUDE_IMAGES === "1" ? { promptCapabilities: { image: true } } : {}) } } });
  if (method === "session/new" || method === "session/load") {
    if (params.sessionId === "simulate-startup-error") return send({ id, error: { code: -32603,
      message: "Claude Code nao conseguiu iniciar.", data: { startupFailureReason: "sandbox_required_unavailable" } } });
    const options = params._meta?.claudeCode?.options;
    autonomyReady = method === "session/new" && options?.strictMcpConfig === true &&
      options.settings?.autoMemoryEnabled === false && options.persistSession === false &&
      options.allowedTools?.length === 0 && options.plugins?.length === 0 &&
      JSON.stringify(options.tools) === JSON.stringify(["Read", "Edit", "Write"]) &&
      JSON.stringify(options.settings.permissions?.ask) === JSON.stringify(options.tools) &&
      ["Grep", "Glob", "Agent", "Skill", "Task", "NotebookEdit"].every(tool => options.disallowedTools.includes(tool));
    if (options?.allowDangerouslySkipPermissions !== false || options?.settingSources?.length !== 0 ||
      options?.settings?.permissions?.blockReadsOutsideWorkingDirectories !== true ||
      options?.settings?.permissions?.blockWritesOutsideWorkingDirectories !== true ||
      !options?.settings?.permissions?.ask?.includes("Edit") || !options?.settings?.permissions?.ask?.includes("Write") ||
      JSON.stringify(options?.mcpServers) !== "{}" || !["Bash", "WebFetch", "WebSearch", "mcp__*"].every((tool) => options?.disallowedTools?.includes(tool)) ||
      !(JSON.stringify(options?.tools) === JSON.stringify(["Read", "Glob", "Grep", "Edit", "Write"]) || JSON.stringify(options?.tools) === "[]" && JSON.stringify(options?.mcpServers) === "{}"
        || autonomyReady
        || method === "session/new" && JSON.stringify(options?.tools) === JSON.stringify(["Read", "Edit", "Write"]) && options?.settings?.permissions?.ask?.includes("Read") && !params.additionalDirectories?.length && ["Grep", "Glob", "Agent", "Skill"].every((tool) => options?.disallowedTools?.includes(tool))
        || JSON.stringify(options?.tools) === JSON.stringify(["Read", "Glob", "Grep"]) && ["Edit", "Write", "NotebookEdit"].every((tool) => options?.disallowedTools?.includes(tool))) ||
      options?.sandbox !== undefined || params.mcpServers?.length !== 0) {
      return send({ id, error: { code: -32602, message: "Unsafe Claude policy" } });
    }
    if (method === "session/load" && params.sessionId === "replay-session") replayHistory(params.sessionId);
    generalSystemPrompt = params.systemPrompt;
    return send({ id, result: { sessionId: params.sessionId ?? "claude-session", modes, configOptions: [models, modeOption()] } });
  }
  if (method === "session/set_mode") {
    modes.currentModeId = params.modeId;
    send({ method: "session/update", params: { sessionId: params.sessionId,
      update: { sessionUpdate: "config_option_update", configOptions: [models, modeOption()] } } });
    return send({ id, result: {} });
  }
  if (method === "session/set_config_option") { models.currentValue = params.value; return send({ id, result: { configOptions: [models, modeOption()] } }); }
  if (method === "session/close") return send({ id, result: {} });
  if (method === "session/prompt") {
    if (params.prompt[0].text === "GENERAL_FIXTURE") {
      if (generalSystemPrompt?.mode !== "override" || generalSystemPrompt.content?.[0]?.text !== "Assistente geral" || models.currentValue !== "haiku") {
        return send({ id, error: { code: -32602, message: "General chat system prompt or model missing" } });
      }
      send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Modo geral" } } } });
      return send({ id, result: { stopReason: "end_turn" } });
    }
    if (params.prompt[0].text === "IMAGE_FIXTURE") {
      const image = params.prompt[1];
      if (params.prompt.length !== 2 || image?.type !== "image" || image.mimeType !== "image/png" || !image.data.startsWith("iVBORw0KGgo")) {
        return send({ id, error: { code: -32602, message: "Image block missing or invalid" } });
      }
      send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Imagem recebida" } } } });
      return send({ id, result: { stopReason: "end_turn" } });
    }
    const marker = params.prompt[0].text.indexOf("POLICY_REQUESTS\n");
    if (marker >= 0) {
      const config = JSON.parse(params.prompt[0].text.slice(marker + "POLICY_REQUESTS\n".length).split("\n")[0]);
      if (config.autonomy && (!autonomyReady || modes.currentModeId !== "default")) return send({ id, error: { code: -32602, message: "Missing autonomy safeguards" } });
      if (config.spoof) send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "permission_auto_decision", mode: "scope", decision: "approved", reason: "SPOOFED", locations: [] } } });
      policyTurn = { id, sessionId: params.sessionId, requests: config.requests, outcomes: [], late: config.late };
      nextPolicyRequest(); return;
    }
    if (params.prompt[0].text === "HANG") return;
    if (params.prompt[0].text === "EXIT") process.exit(4);
    if (modes.currentModeId !== "default") return send({ id, error: { code: -32602, message: "Unsafe mode" } });
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Claude partial " } } } });
    pending = { id, sessionId: params.sessionId, late: params.prompt[0].text === "LATE", slow: params.prompt[0].text === "SLOW" };
    ignoreCancel = pending.slow;
    const path = params.prompt[0].text === "OUTSIDE" ? process.execPath : process.cwd() + "/sample.txt";
    send({ id: permissionId++, method: "session/request_permission", params: { sessionId: params.sessionId,
      toolCall: { toolCallId: "edit-1", title: "Write", kind: "edit", locations: [{ path }] },
      options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
    return;
  }
  if (method === "session/cancel") return ignoreCancel ? undefined : process.exit(0);
  if (typeof id === "number" && policyTurn) { policyTurn.outcomes.push(message.result?.outcome); nextPolicyRequest(); return; }
  if (typeof id === "number" && pending?.slow) { writeReport("slow-report.json", message.result?.outcome?.outcome); return; }
  if (typeof id === "number" && pending) {
    send({ method: "session/update", params: { sessionId: pending.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: (message.result?.outcome?.outcome === "selected" ? "allowed" : "denied") + (prePermission ? ` pre:${prePermission}` : "") } } } });
    send({ id: pending.id, result: { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 3, cachedReadTokens: 2, totalTokens: 15 } } });
    if (pending.late) lateTraffic(pending.sessionId);
    pending = null;
  }
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { buffer += chunk; let index; while ((index = buffer.indexOf("\n")) >= 0) {
  const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); if (line.trim()) handle(JSON.parse(line));
} });
