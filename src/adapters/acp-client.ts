import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import * as acp from "@agentclientprotocol/sdk";

import { agentSlots } from "../core/agent-slots.js";
import { gitEnvironment } from "../core/git-environment.js";
import { recordedAutonomy, type EffectiveAutonomy } from "../core/autonomy.js";
import { agentProcesses, terminateProcessTree } from "./process-tree.js";
import type { AgentPermissionRequest, AgentProposedChange, AgentRunRequest, AgentRunResult, EditPolicy, ProviderName, ScopedEditDecision, TokenUsage } from "../core/contracts.js";

export interface AcpRuntime { path: string; version: string; source: string; }
/** Executable and fixed arguments of the ACP server. Never built from user input. */
export interface AcpLaunch { command: string; args: readonly string[]; }
export interface AcpSessionInfo {
  runtime: AcpRuntime;
  protocolVersion: number;
  agentName: string | null;
  capabilities: acp.AgentCapabilities;
  sessionId: string;
  modes: acp.SessionModeState | null;
  configOptions: acp.SessionConfigOption[];
  /** Extension data of the session answer; its content is provider specific. */
  meta?: Record<string, unknown> | null;
}

/** Turn limits. Large repositories can keep an agent busy well past a few minutes, so the default is
 * generous and a stalled agent is caught by inactivity instead. Both can be set by the host's environment. */
export const defaultTurnTimeoutMs = 60 * 60_000;
export const defaultIdleTimeoutMs = 10 * 60_000;
/** An inspection opens a session and sends no prompt, so it always ends within this cap. Turns never use it. */
const defaultConnectionTimeoutMs = 5 * 60_000;
/** Longest delay a Node timer accepts; anything above it would fire at once. */
const maxTimerMs = 2_147_483_647;
/** An agent that stopped reading its input must not hold the teardown that ends its process. */
const cancelNoticeMs = 500;

/** `null` means "no limit", which is different from a limit nobody informed. */
interface ConnectionLimits { totalMs: number | null; idleMs: number | null }

/** Minutes from `ELEAZAR_AGENT_TURN_TIMEOUT_MINUTES` / `ELEAZAR_AGENT_IDLE_TIMEOUT_MINUTES`; `0` turns the limit off. */
export function turnLimits(env: NodeJS.ProcessEnv = process.env): { totalMs: number | null; idleMs: number | null } {
  return {
    totalMs: minutesFrom(env.ELEAZAR_AGENT_TURN_TIMEOUT_MINUTES, defaultTurnTimeoutMs),
    idleMs: minutesFrom(env.ELEAZAR_AGENT_IDLE_TIMEOUT_MINUTES, defaultIdleTimeoutMs)
  };
}
function minutesFrom(value: string | undefined, fallback: number): number | null {
  if (value === undefined || value.trim() === "") return fallback;
  const minutes = Number(value.replace(",", "."));
  if (!Number.isFinite(minutes) || minutes < 0) return fallback;
  return minutes === 0 ? null : Math.round(minutes * 60_000);
}
export function describeDuration(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} s`;
  const minutes = Math.round(ms / 60_000);
  return `${minutes} min`;
}

/** How long to wait for the agent to confirm a mode, model or level that its answer did not confirm yet. */
const confirmationMs = 2_000;

/** Launch of a JavaScript ACP bridge with the current Node executable. */
export function nodeAcpLaunch(entryPath: string | (() => string)): AcpLaunch {
  return { command: process.execPath, args: [typeof entryPath === "string" ? entryPath : entryPath()] };
}

/** One process per turn. Policy and runtime selection remain provider-owned. */
export class AcpClient {
  constructor(private readonly provider: ProviderName, private readonly deps: {
    launch: (runtime: AcpRuntime) => AcpLaunch;
    resolveRuntime: () => Promise<AcpRuntime>;
    environment: (runtime: AcpRuntime) => NodeJS.ProcessEnv;
    /** Replaces `environment` in `lean` turns. Absent: those turns are refused. */
    leanEnvironment?: (runtime: AcpRuntime) => NodeJS.ProcessEnv;
    requiredMode: string;
    /** Tighter mode for `restricted` turns, for agents without a tool-free session. It must be announced and confirmed. */
    restrictedMode?: string;
    sessionMeta?: (request: AgentRunRequest) => Record<string, unknown>;
    strictFileScope?: boolean;
    supportsToolDenial?: boolean;
    /** Tool name of an update that leaves `name` out, for agents that send it only as extension data. */
    reportedToolName?: (tool: acp.ToolCallUpdate) => string | undefined;
    autonomyDecision?: (tool: acp.ToolCallUpdate, roots: readonly string[], policy: EditPolicy, autonomy: EffectiveAutonomy,
      managedRoots?: readonly string[], area?: boolean) => ScopedEditDecision & { identity?: string };
    /** Content of a write that `autonomyDecision` left for the operator. Only used for a turn with `onWriteReview`. */
    proposedChange?: (tool: acp.ToolCallUpdate, identity: string) => AgentProposedChange | null;
    areaReadDecision?: (tool: acp.ToolCallUpdate, root: string) => ScopedEditDecision;
    editDecision?: (tool: acp.ToolCallUpdate, roots: readonly string[], policy: EditPolicy, managedRoots?: readonly string[], area?: boolean) => ScopedEditDecision;
  }) {}

  async inspect(cwd: string, sessionId?: string, timeoutMs?: number, tools?: "deny"): Promise<AcpSessionInfo> {
    if (tools === "deny" && !this.deps.supportsToolDenial) throw new Error("Este provedor não oferece sessão sem ferramentas.");
    const request = { cwd, prompt: "", ...(tools ? { tools } : {}), ...(sessionId ? { sessionId } : {}), ...(timeoutMs ? { timeoutMs } : {}) };
    const observed = new ObservedSettings();
    let inspecting: string | undefined;
    return this.withConnection(request, { totalMs: timeoutMs || defaultConnectionTimeoutMs, idleMs: null }, async (agent, state, setActiveSession) => {
      const session = await openSession(agent, state.capabilities, cwd, sessionId, [], this.deps.sessionMeta?.(request));
      setActiveSession(session.sessionId);
      inspecting = session.sessionId;
      try {
        const ready = await ensureRequiredMode(agent, session, this.provider, this.deps.requiredMode, observed);
        return { ...state, sessionId: ready.sessionId, modes: ready.modes ?? null, configOptions: ready.configOptions ?? [], meta: session._meta ?? null };
      } finally {
        if (!sessionId && state.capabilities.sessionCapabilities?.close) {
          await agent.request(acp.methods.agent.session.close, { sessionId: session.sessionId }).catch(() => {});
        }
      }
    }, (notification) => { if (notification.sessionId === inspecting) observed.accept(notification); });
  }

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    if (request.lean && (!this.deps.leanEnvironment || !request.restricted || request.sessionId !== undefined)) {
      return { provider: this.provider, status: "error", response: "", durationMs: 0, error: "O contexto reduzido exige um provedor compatível, o modo restrito e uma sessão nova." };
    }
    if (request.restricted && !request.tools) {
      if (this.deps.supportsToolDenial) request = { ...request, tools: "read" };
      else if (!this.deps.restrictedMode) {
        return { provider: this.provider, status: "error", response: "", durationMs: 0, error: "Este provedor não oferece um modo restrito." };
      }
    }
    const requiredMode = (request.restricted && !request.tools ? this.deps.restrictedMode : undefined) ?? this.deps.requiredMode;
    if (request.autonomy !== undefined) {
      const autonomy = recordedAutonomy(request.autonomy);
      if (!autonomy || !this.deps.autonomyDecision || !this.deps.editDecision || request.tools ||
        request.sessionId !== undefined || (request.editPolicy !== "scope" && request.editPolicy !== "review")) {
        return { provider: this.provider, status: "error", response: "", durationMs: 0, error: "Sessão incompatível com a política de autonomia." };
      }
      request = { ...request, autonomy, ...(request.additionalDirectories ? { additionalDirectories: [...request.additionalDirectories] } : {}),
        ...(request.managedWorktreeRoots ? { managedWorktreeRoots: [...request.managedWorktreeRoots] } : {}) };
    }
    if (request.assertAreaScope && (!this.deps.areaReadDecision || !this.deps.editDecision || !request.editPolicy ||
      request.tools || request.images?.length || request.additionalDirectories?.length || request.sessionId)) {
      return { provider: this.provider, status: "error", response: "", durationMs: 0, error: "Sessão incompatível com o escopo de Área." };
    }
    if ((request.guardWrite || request.guardRead) && !request.assertAreaScope) {
      return { provider: this.provider, status: "error", response: "", durationMs: 0, error: "A verificação de leitura ou escrita exige um escopo de Área." };
    }
    if (request.tools === "deny" && !this.deps.supportsToolDenial) {
      return { provider: this.provider, status: "error", response: "", durationMs: 0, error: "Este provedor não oferece sessão sem ferramentas. Continue manualmente." };
    }
    if (request.tools === "read" && !this.deps.supportsToolDenial) {
      return { provider: this.provider, status: "error", response: "", durationMs: 0, error: "Este provedor não oferece sessão somente leitura." };
    }
    if (request.acceptModel && !request.model) {
      return { provider: this.provider, status: "error", response: "", durationMs: 0, error: "A política exige um modelo ACP explícito." };
    }
    let startedAt = Date.now();
    let release: (() => void) | undefined;
    /** Settles when a process that resisted finally ends. Until then the turn keeps its slot. */
    let unended = null as Promise<void> | null;
    const { onProcessUnended } = request;
    request = { ...request, onProcessUnended: (ended) => { unended = ended; onProcessUnended?.(ended); } };
    let sessionId: string | undefined;
    const response = new ResponseText();
    const observed = new ObservedSettings();
    const turn = newTurn();
    const warnings: string[] = [];
    const configured = turnLimits();
    const limits: ConnectionLimits = { totalMs: request.timeoutMs ?? configured.totalMs, idleMs: request.idleTimeoutMs ?? configured.idleMs };
    try {
      // Every turn of every agent passes here, so this is where the limits of the host apply to all of them. Inspections
      // send no prompt and take no slot.
      let waited = false;
      release = await agentSlots.acquire(this.provider, { signal: request.signal, onWait: (waiting) => { waited = true; request.onSlotWait?.(waiting); },
        ...(request.timeoutIncludesWait && limits.totalMs !== null ? { timeoutMs: limits.totalMs } : {}) });
      if (waited) {
        if (request.timeoutIncludesWait && limits.totalMs !== null) limits.totalMs = Math.max(1, limits.totalMs - (Date.now() - startedAt));
        startedAt = Date.now();
        request.assertCurrentPolicy?.();
      }
      const result = await this.withConnection(request, limits, async (agent, state, setActiveSession) => {
        if (request.images?.length && state.capabilities.promptCapabilities?.image !== true) {
          throw new Error("O provedor selecionado não recebe imagens. Escolha um provedor compatível ou envie somente texto.");
        }
        request.assertAreaScope?.();
        const session = await openSession(agent, state.capabilities, request.cwd, request.sessionId, request.additionalDirectories, this.deps.sessionMeta?.(request), request.systemPrompt);
        sessionId = session.sessionId;
        setActiveSession(sessionId);
        const ready = await ensureRequiredMode(agent, session, this.provider, requiredMode, observed);
        let options = ready.configOptions ?? [];
        // Every setting changed after the mode must keep it: no choice may loosen the policy of the turn.
        const select = async (option: SelectOption, value: string, what: string) => {
          const confirmed = await setOption(agent, ready.sessionId, option.id, value, observed);
          if (!confirmed) throw new Error(`Agente ACP nao confirmou ${what} solicitado: ${value}`);
          const before = modeSetting(ready.configOptions, requiredMode);
          const after = modeSetting(confirmed, requiredMode);
          if ((before && after?.id !== before.id) || (after && after.currentValue !== requiredMode) ||
            (observed.modeId !== undefined && observed.modeId !== requiredMode)) {
            throw new Error(`${this.provider} ACP nao confirmou modo ${requiredMode} após a escolha do ${what.replace(/^o /, "")}.`);
          }
          options = confirmed;
        };
        if (request.model) {
          const model = modelOption(options);
          const choice = model ? flattenOptions(model.options).find((item) => item.value === request.model) : undefined;
          if (!model || !choice) {
            throw new Error(`Modelo nao anunciado pela sessao ACP: ${request.model}`);
          }
          if (request.acceptModel && !request.acceptModel({ id: choice.value, name: choice.name })) {
            throw new Error(`Modelo fora da política desta sessão ACP: ${request.model}`);
          }
          await select(model, request.model, "o modelo");
        }
        // After the model, because each model announces its own levels.
        if (request.thoughtLevel) {
          const { thoughtLevel } = request;
          const level = thoughtLevelOption(options);
          const announced = level ? flattenOptions(level.options).map((item) => item.value) : [];
          if (level && announced.includes(thoughtLevel)) {
            if (level.currentValue !== thoughtLevel) await select(level, thoughtLevel, "o nível de raciocínio");
          } else if (!request.thoughtLevelOptional) {
            throw new Error(`Nível de raciocínio não anunciado pela sessão ACP: ${thoughtLevel}. Disponíveis: ${announced.join(", ") || "nenhum"}.`);
          }
        }
        request.onUpdate?.({ sessionId, kind: "session_ready", payload: {
          protocolVersion: state.protocolVersion, agentName: state.agentName,
          capabilities: state.capabilities, configOptions: options,
          runtimePath: state.runtime.path, runtimeVersion: state.runtime.version
        } });
        // The turn window is exactly the prompt request: traffic before it (session/load replay, mode/model
        // setup) and after it (late events while the process is being torn down) is not this turn.
        // Text received before a failure stays in `response` as partial output.
        request.assertAreaScope?.();
        turn.active = true;
        try {
          const blocks: acp.ContentBlock[] = [{ type: "text", text: request.prompt }];
          for (const item of request.images ?? []) blocks.push({ type: "image", mimeType: item.mimeType, data: item.data });
          // Before the call: from here on the agent may have the prompt, even if sending it fails.
          turn.prompted = true;
          const sent = agent.request(acp.methods.agent.session.prompt, {
            sessionId, prompt: blocks
          });
          // Kept in the turn, so an interruption that comes first can still report what the agent answers to the cancel.
          turn.answered = sent.then((answer) => { turn.usage = parseUsage((answer as acp.PromptResponse & { usage?: unknown }).usage); }, () => undefined);
          const prompt = await sent;
          await turn.answered;
          return { stopReason: prompt.stopReason };
        } finally {
          turn.active = false;
        }
      }, (notification) => {
        const incomingKind: string = notification.update.sessionUpdate;
        if (incomingKind === "edit_policy" || incomingKind === "permission_auto_decision" || incomingKind === "area_scope" || incomingKind === "autonomy_policy" || incomingKind === "execution_settings") return;
        // Configuration updates always feed the mode confirmation; nothing else counts outside the turn.
        if (notification.sessionId === sessionId) observed.accept(notification);
        if (!turn.active) return;
        const undue = undueToolActivity(request, notification.update, turn.approved, this.deps.reportedToolName);
        if (undue) {
          // The window closes first: nothing the agent sends from here on is part of the turn, not even its end.
          turn.active = false;
          const tool = notification.update as acp.ToolCallUpdate;
          const { toolCallId, kind, status, locations } = tool;
          const name = tool.name ?? this.deps.reportedToolName?.(tool);
          turn.violation = new Error(undue);
          try {
            if (request.assertAreaScope) request.onUpdate?.({ sessionId: notification.sessionId, kind: "permission_auto_decision", payload: {
              toolCallId, toolName: name === "Read" || name === "Edit" || name === "Write" ? name : "Ferramenta não elegível",
              locations: (locations ?? []).slice(0, 20).flatMap((item) => typeof item?.path === "string" ? [localPath(item.path).slice(0, 500)] : []),
              mode: request.editPolicy, decision: "denied", optionId: null, reason: undue } });
            request.onUpdate?.({ sessionId: notification.sessionId, kind: incomingKind, payload: { toolCallId, title: "Ferramenta não autorizada", kind, status } });
          } finally { turn.stop?.(turn.violation); }
          return;
        }
        if (notification.update.sessionUpdate === "tool_call") response.toolCall();
        if (request.autonomy && (notification.update.sessionUpdate === "tool_call" || notification.update.sessionUpdate === "tool_call_update")) {
          const { toolCallId, name, kind, status } = notification.update;
          const title = name === "Read" || name === "Write" || name === "Edit" ? name : "Ferramenta";
          request.onUpdate?.({ sessionId: notification.sessionId, kind: incomingKind, payload: { toolCallId, title, name: title, kind, status } });
          return;
        }
        if (notification.update.sessionUpdate === "agent_message_chunk" && notification.update.content.type === "text") {
          response.append(notification.update.content.text, notification.update.messageId ?? null);
        }
        request.onUpdate?.({ sessionId: notification.sessionId, kind: notification.update.sessionUpdate,
          payload: notification.update as unknown as Record<string, unknown> });
      }, turn, warnings);
      return { provider: this.provider, status: result.stopReason === "end_turn" ? "success" : "error", response: response.text,
        durationMs: Date.now() - startedAt, ...(sessionId ? { sessionId } : {}),
        ...(turn.usage ? { usage: turn.usage } : {}),
        ...(warnings.length ? { warnings } : {}),
        ...(result.stopReason === "end_turn" ? {} : { error: `Turno ACP encerrado: ${result.stopReason}` }) };
    } catch (error) {
      return { provider: this.provider, status: "error", response: response.text, durationMs: Date.now() - startedAt,
        // A warning here means that the process may still be alive.
        ...(turn.prompted || warnings.length ? {} : request.signal?.aborted ? { unprompted: true as const } : { notStarted: true as const }),
        ...(sessionId ? { sessionId } : {}), ...(turn.usage ? { usage: turn.usage } : {}), ...(warnings.length ? { warnings } : {}), error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (release) {
        if (unended) void unended.then(release, release);
        else release();
      }
    }
  }

  private async withConnection<T>(
    request: AgentRunRequest,
    { totalMs, idleMs }: ConnectionLimits,
    operation: (agent: acp.ClientContext, state: Omit<AcpSessionInfo, "sessionId" | "configOptions" | "modes" | "meta">, setActiveSession: (id: string) => void) => Promise<T>,
    onUpdate?: (notification: acp.SessionNotification) => void,
    turn: TurnState = newTurn(),
    warnings: string[] = []
  ): Promise<T> {
    // Activity watchdog: any message from the agent counts. A permission waiting for the operator, or a tool
    // call still running (a long build or test command reports nothing until it ends), pauses it.
    const activity = { last: Date.now(), waitingOperator: 0, runningTools: new Set<string>() };
    const touch = () => { activity.last = Date.now(); };
    const trackTools = (notification: acp.SessionNotification) => {
      const update = notification.update as { sessionUpdate: string; toolCallId?: string; status?: string | null };
      if ((update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") || !update.toolCallId) return;
      if (update.status === "completed" || update.status === "failed") activity.runningTools.delete(update.toolCallId);
      else if (update.sessionUpdate === "tool_call" || update.status === "in_progress" || update.status === "pending") activity.runningTools.add(update.toolCallId);
    };
    const runtime = await this.deps.resolveRuntime();
    const { command, args } = this.deps.launch(runtime);
    // What a previous host left running is ended before any new agent.
    if (agentProcesses.ready) await agentProcesses.ready;
    request.assertAreaScope?.();
    agentProcesses.assertOpen();
    const environment = (request.lean && this.deps.leanEnvironment) || this.deps.environment;
    const child = spawn(command, args, {
      cwd: request.cwd, stdio: "pipe", shell: false, windowsHide: true,
      detached: process.platform !== "win32", env: gitEnvironment(environment(runtime))
    });
    agentProcesses.track(child, process.platform !== "win32");
    child.stderr.on("data", touch);
    child.stderr.resume();
    const stream = acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
    const app = acp.client({ name: "eleazar" })
      .onNotification(acp.methods.client.session.update, ({ params }) => { touch(); trackTools(params); onUpdate?.(params); })
      .onRequest(acp.methods.client.session.requestPermission, async ({ params }) => {
        touch();
        activity.waitingOperator += 1;
        try {
          const answer = await answerPermission(params);
          const { outcome } = answer;
          // What the agent later reports as done is compared with what the host really granted.
          if (outcome.outcome === "selected" && params.options.some((item) => item.optionId === outcome.optionId && item.kind.startsWith("allow"))) {
            turn.approved.set(params.toolCall.toolCallId, params.toolCall.name ?? null);
          }
          return answer;
        } finally { activity.waitingOperator -= 1; touch(); }
      });
    const answerPermission = async (params: acp.RequestPermissionRequest) => {
        // A permission asked outside the turn (replayed history, or late during teardown) is not an
        // active tool call: cancel it safely without involving the executor.
        // The turn can end (or the run be aborted) while we await file checks or the operator's choice,
        // so the window is re-validated after every await, and a late decision is never forwarded.
        const cancelled = { outcome: { outcome: "cancelled" as const } };
        // Text-only and read-only sessions never grant anything: a permission request means "do more".
        if (request.restricted || request.tools === "deny" || request.tools === "read") {
          if (request.restricted && turn.active) {
            request.onUpdate?.({ sessionId: params.sessionId, kind: "permission_denied", payload: { toolCallId: params.toolCall.toolCallId } });
          }
          return cancelled;
        }
        const live = () => turn.active && !request.signal?.aborted;
        const stillScoped = () => {
          try { request.assertAreaScope?.(); return true; } catch { return false; }
        };
        if (!live() || !stillScoped()) return cancelled;
        // The scope was granted to this session only.
        if (request.assertAreaScope && params.sessionId !== activeSession) return cancelled;
        const options = params.options.map((item) => ({ id: item.optionId, name: item.name, kind: item.kind }));
        const rawLocations = (params.toolCall.locations ?? []).map((item) => ({ path: typeof item?.path === "string" ? localPath(item.path) : "" }));
        const locations = rawLocations.slice(0, 20).map((item) => item.path.slice(0, 500));
        const roots = [request.cwd, ...(request.additionalDirectories ?? [])];
        // Reads never reach the host's write guard. An unknown location is refused, not ignored.
        const guard = (path: string | undefined, stage: "check" | "approve") => {
          if (params.toolCall.name === "Read") return !request.guardRead ? null : path ? request.guardRead(path) : "Leitura sem arquivo verificável.";
          return !request.guardWrite ? null : path ? request.guardWrite({ toolCallId: params.toolCall.toolCallId, path }, stage) : "Escrita sem arquivo verificável.";
        };
        if (request.autonomy && request.editPolicy && this.deps.autonomyDecision) {
          if (params.sessionId !== activeSession) return cancelled;
          const { toolCall, sessionId } = params;
          const { editPolicy, autonomy, managedWorktreeRoots } = request;
          const check = () => this.deps.autonomyDecision!(toolCall, roots, editPolicy, autonomy, managedWorktreeRoots, Boolean(request.assertAreaScope));
          const verified = check();
          const once = options.filter(option => option.kind === "allow_once");
          const safe = once.length === 1 && new Set(options.map(option => option.id)).size === options.length &&
            options.every(option => option.id.length > 0 && option.id.length <= 200) &&
            !permissionRequiresElevation(toolCall, locations, roots);
          const name = ["Read", "Edit", "Write"].find(value => value === toolCall.name) ?? "Ferramenta não elegível";
          const action = verified.identity?.split(":", 1)[0];
          const title = action === "read" ? "Ler arquivo" : action === "create" ? "Criar arquivo" : "Alterar arquivo";
          const audit = (approved: boolean, reason: string) => request.onUpdate?.({ sessionId, kind: "permission_auto_decision",
            // The audit of a goal, the only one with a guard of reads, also classifies a path that was refused without being verified.
            payload: { toolCallId: toolCall.toolCallId, toolName: name, locations: verified.locations.length || !request.guardRead ? [...verified.locations] : locations.slice(0, 1), mode: editPolicy,
              decision: approved ? "approved" : "denied", optionId: approved ? once[0]!.id : null, reason } });
          if (!safe || verified.decision === "deny" || !verified.identity) {
            audit(false, safe ? verified.reason : "Solicitação sem opção temporária segura ou fora do escopo.");
            return cancelled;
          }
          const refused = guard(verified.locations[0], "check");
          if (refused) { audit(false, refused); return cancelled; }
          if (verified.decision === "manual") {
            const reject = options.find(item => item.kind === "reject_once");
            let rejectIndex = 0;
            while (options.some(item => item.id === `eleazar:reject_once:${rejectIndex}`)) rejectIndex += 1;
            const localRejectId = `eleazar:reject_once:${rejectIndex}`;
            const fallbackReject = reject ? [] : [{ id: localRejectId, kind: "reject_once" as const, name: "Recusar" }];
            const asked: AgentPermissionRequest = { sessionId, toolCallId: toolCall.toolCallId, title,
              toolName: title, toolKind: name === "Read" ? "read" : "edit", locations: [...verified.locations], requiresElevation: false,
              options: [...options.filter(item => item.kind === "allow_once" || item.kind === "reject_once")
                .map(({ id, kind }) => ({ id, kind, name: kind === "allow_once" ? "Permitir uma vez" : "Recusar" })), ...fallbackReject] };
            // The general callback may record what it receives, so the content only goes to the channel made for it.
            const change = request.onWriteReview && name !== "Read" ? this.deps.proposedChange?.(toolCall, verified.identity) : null;
            const choice = await (change && request.onWriteReview ? request.onWriteReview({ ...asked, change }) : request.onPermission?.(asked));
            if (!live()) return cancelled;
            if (choice !== once[0]!.id) {
              return choice && reject?.id === choice
                ? { outcome: { outcome: "selected" as const, optionId: choice } } : cancelled;
            }
            const current = check();
            if (!stillScoped() || current.decision !== "manual" || current.identity !== verified.identity || current.locations[0] !== verified.locations[0]) {
              audit(false, "O arquivo ou a operação mudou durante a revisão.");
              return cancelled;
            }
          }
          const changed = guard(verified.locations[0], "approve");
          if (changed) { audit(false, changed); return cancelled; }
          if (verified.decision === "approve") audit(true, verified.reason);
          return live() && stillScoped() ? { outcome: { outcome: "selected" as const, optionId: once[0]!.id } } : cancelled;
        }
        let guardedPath: string | undefined;
        if (this.deps.editDecision && request.editPolicy) {
          const elevated = permissionRequiresElevation(params.toolCall, locations, roots);
          const verdict = elevated ? { decision: "deny" as const, reason: "Elevação ou rede não permitida neste fluxo.", locations: [] }
            : request.assertAreaScope && params.toolCall.name === "Read"
              ? this.deps.areaReadDecision!(params.toolCall, request.cwd)
              : this.deps.editDecision(params.toolCall, roots, request.editPolicy, request.managedWorktreeRoots, Boolean(request.assertAreaScope));
          if (!live()) return cancelled;
          guardedPath = verdict.locations[0];
          const refused = verdict.decision === "deny" ? null : guard(guardedPath, "check");
          if (verdict.decision !== "manual" || refused) {
            const once = options.filter((option) => option.kind === "allow_once" && option.id.length <= 200);
            const unique = new Set(options.map((option) => option.id)).size === options.length;
            const eligible = verdict.decision === "approve" && once.length === 1 && unique;
            const blocked = refused ?? (eligible ? guard(guardedPath, "approve") : null);
            const approved = eligible && !blocked;
            request.onUpdate?.({ sessionId: params.sessionId, kind: "permission_auto_decision", payload: {
              toolCallId: params.toolCall.toolCallId, toolName: params.toolCall.name === "Edit" || params.toolCall.name === "Write" || params.toolCall.name === "Read" ? params.toolCall.name : "Ferramenta não elegível",
              locations: verdict.locations.length ? verdict.locations : locations, mode: request.editPolicy,
              decision: approved ? "approved" : "denied", optionId: approved ? once[0]!.id : null,
              reason: blocked ?? (verdict.decision === "approve" && !approved ? "Nenhuma opção allow_once única e segura." : verdict.reason)
            } });
            return live() && stillScoped() && approved ? { outcome: { outcome: "selected" as const, optionId: once[0]!.id } } : cancelled;
          }
        }
        if (this.deps.strictFileScope &&
          (rawLocations.length > 20 || rawLocations.some((item) => item.path.length > 500) ||
           (params.toolCall.kind === "edit" && locations.length === 0) ||
           (await Promise.all(locations.map((path) => realPathWithinRoots(path, roots)))).some((inside) => !inside))) {
          return cancelled;
        }
        if (!live()) return cancelled; // ended while checking paths: do not involve the executor
        const requiresElevation = permissionRequiresElevation(params.toolCall, locations,
          roots);
        const choice = await request.onPermission?.({ sessionId: params.sessionId,
          toolCallId: params.toolCall.toolCallId, title: (params.toolCall.title ?? "Ferramenta").slice(0, 300),
          ...(params.toolCall.kind ? { toolKind: params.toolCall.kind } : {}),
          ...(params.toolCall.name ? { toolName: params.toolCall.name } : {}), locations, requiresElevation,
          options: this.deps.editDecision ? options.filter((item) => ["allow_once", "allow_always", "reject_once", "reject_always"].includes(item.kind)) : options });
        if (live() && stillScoped() && options.some((item) => item.id === choice && item.kind === "allow_once") && guard(guardedPath, "approve")) return cancelled;
        return live() && stillScoped() && choice && options.some((item) => item.id === choice && (!this.deps.editDecision || ["allow_once", "reject_once", "reject_always"].includes(item.kind)))
          ? { outcome: { outcome: "selected" as const, optionId: choice } }
          : cancelled;
    };
    const connection = app.connect(stream);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watchdog: ReturnType<typeof setInterval> | undefined;
    let abortListener: (() => void) | undefined;
    let activeSession: string | undefined;
    const interruption = new Promise<never>((_, reject) => {
      turn.stop = reject;
      if (totalMs !== null) {
        timer = setTimeout(() => reject(new Error(`Tempo ACP esgotado apos ${describeDuration(totalMs)}: limite total do turno (ELEAZAR_AGENT_TURN_TIMEOUT_MINUTES).`)), Math.min(totalMs, maxTimerMs));
      }
      if (idleMs) {
        watchdog = setInterval(() => {
          if (activity.waitingOperator > 0 || activity.runningTools.size > 0 || Date.now() - activity.last < idleMs) return;
          reject(new Error(`Tempo ACP esgotado: o agente ficou ${describeDuration(idleMs)} sem enviar atividade (ELEAZAR_AGENT_IDLE_TIMEOUT_MINUTES).`));
        }, Math.max(20, Math.min(5_000, Math.floor(idleMs / 4))));
        watchdog.unref?.();
      }
      abortListener = () => reject(new Error("Execucao ACP cancelada."));
      request.signal?.addEventListener("abort", abortListener, { once: true });
      if (request.signal?.aborted) abortListener();
      child.once("error", (error) => reject(new Error(`Falha ao iniciar ${this.provider} ACP: ${error.message}`)));
      child.once("exit", (code) => reject(new Error(`${this.provider} ACP encerrou antes do resultado (codigo ${code ?? "desconhecido"}).`)));
    });
    try {
      const settled = await Promise.race([interruption, (async () => {
        // Without this capability the Claude bridge reports an automatic context compaction as a finished tool call,
        // which a turn that watches tool activity would take for a tool nobody granted.
        const watchesTools = request.tools === "deny" || request.assertAreaScope !== undefined;
        const init = await connection.agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: { configOptions: { boolean: {} }, ...(watchesTools ? { session: { compaction: {} } } : {}) },
          clientInfo: { name: "eleazar", version: "0.1.0" }
        }) as acp.InitializeResponse;
        if (init.protocolVersion !== acp.PROTOCOL_VERSION) throw new Error(`Versao ACP incompativel: ${init.protocolVersion}`);
        return operation(connection.agent, { runtime, protocolVersion: init.protocolVersion,
          agentName: init.agentInfo?.name ?? null, capabilities: init.agentCapabilities ?? {} }, (id) => { activeSession = id; });
      })()]);
      if (turn.violation) throw turn.violation; // the agent ended its answer together with the undue activity
      return settled;
    } catch (caught) {
      // A caller may also abort on the same event; the violation is still what ended the turn.
      const error: unknown = turn.violation ?? caught;
      turn.active = false; // interruption: close the window before cancelling and tearing down
      if (activeSession) {
        let limit: ReturnType<typeof setTimeout> | undefined;
        // A cancelled turn may still answer with its usage, within the same limit. After undue activity nothing is waited for.
        await Promise.race([connection.agent.notify(acp.methods.agent.session.cancel, { sessionId: activeSession }).catch(() => {})
          .then(() => turn.violation ? undefined : turn.answered),
          new Promise<void>((resolve) => { limit = setTimeout(resolve, cancelNoticeMs); })]);
        clearTimeout(limit);
      }
      if (error instanceof Error && /connection closed/i.test(error.message)) {
        throw new Error(`${this.provider} ACP encerrou antes do resultado (codigo ${child.exitCode ?? "desconhecido"}).`);
      }
      const reason = error instanceof Error && "data" in error && error.data && typeof error.data === "object" &&
        "startupFailureReason" in error.data && typeof error.data.startupFailureReason === "string"
        ? error.data.startupFailureReason : null;
      if (reason) throw new Error(`${error instanceof Error ? error.message : String(error)} [startupFailureReason=${reason}]`, { cause: error });
      throw error;
    } finally {
      turn.active = false;
      if (timer) clearTimeout(timer);
      if (watchdog) clearInterval(watchdog);
      if (abortListener) request.signal?.removeEventListener("abort", abortListener);
      // The ACP bridge may spawn a native CLI; it was spawned detached (POSIX), so its group is ours.
      // The turn is already decided here, so a process that resists is reported and never replaces its result. It
      // stays in `agentProcesses` until it exits, and the host tries again to end it on shutdown.
      try {
        await terminateProcessTree(child, { groupIsolated: process.platform !== "win32", ...agentProcesses.guarded(child) });
        await agentProcesses.confirmEnd(child);
      } catch (error) {
        const warning = `O processo do agente ${this.provider} pode continuar aberto: ${error instanceof Error ? error.message : String(error)}`;
        warnings.push(warning);
        console.warn(warning);
        request.onProcessUnended?.(agentProcesses.whenEnded(child));
      }
      // Each channel closes even if another one fails.
      for (const close of [() => connection.close(), () => child.stdin.end(), () => child.stdout.destroy(), () => child.stderr.destroy()]) {
        try { close(); } catch { /* already closed */ }
      }
    }
  }
}

/** True only for the protocol's own "Authentication required" answer; any other failure says nothing about the login. */
export function isAuthenticationRequired(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ("code" in error && error.code === -32000 && /\bauth/i.test(error.message)) return true;
  return error.cause !== undefined && isAuthenticationRequired(error.cause);
}

/**
 * Text of a turn. A turn may hold several messages, streamed without any separator between them; they are
 * kept apart by a blank line. A message ends when its id changes or, for agents that send no id, at a tool call.
 */
export class ResponseText {
  text = "";
  #messageId: string | null = null;
  #afterTool = false;
  toolCall(): void { this.#afterTool = true; }
  append(chunk: string, messageId: string | null): void {
    if (chunk.trim()) {
      const boundary = messageId !== this.#messageId || (messageId === null && this.#afterTool);
      if (boundary && this.text.trim()) {
        const breaks = /\n*$/.exec(this.text)![0].length + /^\n*/.exec(chunk)![0].length;
        this.text += "\n".repeat(Math.max(0, 2 - breaks));
      }
      this.#messageId = messageId;
      this.#afterTool = false;
    }
    this.text += chunk;
  }
}

/**
 * Explicit window of the new turn: opened right before `session/prompt` is sent and closed when it
 * settles, or earlier when the connection is interrupted (timeout, abort, exit) or cleaned up.
 */
interface TurnState {
  active: boolean;
  /** The prompt was handed to the connection. It never goes back. */
  prompted?: true;
  /** Tool of each call the host granted, by call id. */
  approved: Map<string, string | null>;
  /** Settles, without failing, when the agent answers the prompt or can no longer do it. Absent before the prompt. */
  answered?: Promise<void>;
  /** What the agent reported for this turn, whatever its outcome. */
  usage?: TokenUsage | undefined;
  /** Undue tool activity that ended the turn. */
  violation?: Error;
  /** Interrupts the connection of this turn. */
  stop?: (error: Error) => void;
}
const newTurn = (): TurnState => ({ active: false, approved: new Map() });

/**
 * Why a reported tool ends the turn. A turn without tools accepts none, not even a loose update of one. In an Area only a
 * finished tool counts, since a call is announced before its permission and a refused one ends as failed. It only sees
 * what the agent reports: one that acts in silence is not detected here.
 */
function undueToolActivity(request: AgentRunRequest, update: acp.SessionNotification["update"], approved: ReadonlyMap<string, string | null>,
  reportedToolName?: (tool: acp.ToolCallUpdate) => string | undefined): string | null {
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return null;
  if (request.tools === "deny") return "O agente iniciou uma ferramenta em um turno sem ferramentas. O turno foi interrompido.";
  if (!request.assertAreaScope || update.status !== "completed") return null;
  const granted = approved.get(update.toolCallId);
  const name = update.name ?? reportedToolName?.(update);
  if (granted !== undefined && (!name || name === granted)) return null;
  return "O agente concluiu uma ferramenta sem autorização do Eleazar. O turno foi interrompido; confira os arquivos.";
}

function permissionRequiresElevation(tool: acp.ToolCallUpdate, locations: string[], roots: string[]): boolean {
  if (tool.kind === "fetch") return true;
  if (locations.some((path) => !pathWithinRoots(path, roots))) return true;
  for (const value of [tool.rawInput, tool._meta]) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const fields = value as Record<string, unknown>;
    if (fields.sandbox_permissions === "require_escalated" || fields.sandboxPermissions === "require_escalated" ||
      fields.sandboxMode === "danger-full-access" || fields.sandbox_mode === "danger-full-access" ||
      fields.networkAccess === true || fields.network_access === true || fields.requiresElevation === true) return true;
    const policy = fields.sandboxPolicy;
    if (policy && typeof policy === "object" && !Array.isArray(policy) &&
      "type" in policy && (policy.type === "dangerFullAccess" || policy.type === "danger-full-access")) return true;
  }
  return false;
}

type SelectOption = Extract<acp.SessionConfigOption, { type: "select" }>;

/** Latest settings the agent announced since the last request that changes them. */
class ObservedSettings {
  options: acp.SessionConfigOption[] | undefined;
  modeId: string | undefined;
  reset(): void { this.options = undefined; this.modeId = undefined; }
  accept({ update }: acp.SessionNotification): void {
    if (update.sessionUpdate === "config_option_update") this.options = update.configOptions;
    else if (update.sessionUpdate === "current_mode_update") this.modeId = update.currentModeId;
  }
}

/** The model selector of a session: the standard id wins over other selectors that share its category. */
export function modelOption(options: readonly acp.SessionConfigOption[]): SelectOption | undefined {
  const selects = options.filter((item): item is SelectOption => item.type === "select");
  return selects.find((item) => item.id === "model") ?? selects.find((item) => item.category === "model");
}

/** The reasoning selector of a session. The catalog and the runs must agree on it. */
export function thoughtLevelOption(options: readonly acp.SessionConfigOption[]): SelectOption | undefined {
  return options.find((item): item is SelectOption => item.type === "select" &&
    (item.category === "thought_level" || item.id === "thought_level" || item.id === "reasoning_effort"));
}

/** Changes one setting. Some agents answer with the previous value and confirm in a later update; null means never confirmed. */
async function setOption(agent: acp.ClientContext, sessionId: string, configId: string, value: string,
  observed: ObservedSettings): Promise<acp.SessionConfigOption[] | null> {
  observed.reset();
  let options: acp.SessionConfigOption[] | undefined =
    (await agent.request(acp.methods.agent.session.setConfigOption, { sessionId, configId, value })).configOptions;
  const deadline = Date.now() + confirmationMs;
  for (;;) {
    const selected = options?.filter((item) => item.id === configId) ?? [];
    if (options && selected.length === 1 && selected[0]!.type === "select" && selected[0]!.currentValue === value) return options;
    if (Date.now() >= deadline) return null;
    await delay(20);
    options = observed.options;
  }
}

/** Config-only agents may use a provider-specific id for the mode selector. */
function modeSetting(options: acp.SessionConfigOption[] | null | undefined, requiredMode: string) {
  const modes = options?.filter(item => item.category === "mode" || item.id === "mode") ?? [];
  const mode = modes[0];
  if (!mode) return undefined;
  if (modes.length !== 1 || mode.type !== "select" || options?.filter(item => item.id === mode.id).length !== 1 ||
      flattenOptions(mode.options).filter(item => item.value === requiredMode).length !== 1) {
    throw new Error(`ACP nao anuncia modo ${requiredMode} de forma inequívoca.`);
  }
  return mode;
}

async function ensureRequiredMode(
  agent: acp.ClientContext, session: acp.NewSessionResponse, provider: ProviderName,
  requiredMode: string, observed: ObservedSettings
): Promise<acp.NewSessionResponse> {
  const setting = modeSetting(session.configOptions, requiredMode);
  // Agents moving to config options may leave out the older mode list, or send it empty.
  if (!session.modes?.availableModes.length && setting) {
    if (setting.currentValue === requiredMode) return session;
    const configOptions = await setOption(agent, session.sessionId, setting.id, requiredMode, observed);
    if (!configOptions || modeSetting(configOptions, requiredMode)?.id !== setting.id) {
      throw new Error(`${provider} ACP nao confirmou modo ${requiredMode}.`);
    }
    return { ...session, configOptions };
  }
  if (!session.modes?.availableModes.some((mode) => mode.id === requiredMode)) {
    throw new Error(`${provider} ACP nao anuncia modo ${requiredMode}.`);
  }
  if (session.modes.currentModeId === requiredMode && (!setting || setting.currentValue === requiredMode)) return session;
  observed.reset();
  await agent.request(acp.methods.agent.session.setMode, { sessionId: session.sessionId, modeId: requiredMode });
  // Some agents (agy) answer session/set_mode before emitting the config update that confirms it.
  const deadline = Date.now() + confirmationMs;
  for (;;) {
    const { options } = observed;
    const mode = modeSetting(options, requiredMode);
    // An agent without a mode selector can only confirm with the mode notification of the protocol.
    if ((options && mode?.currentValue === requiredMode) || (!setting && !mode && observed.modeId === requiredMode)) {
      return { ...session, modes: { ...session.modes, currentModeId: requiredMode }, configOptions: options ?? session.configOptions ?? [] };
    }
    if (Date.now() >= deadline) throw new Error(`${provider} ACP nao confirmou modo ${requiredMode}.`);
    await delay(20);
  }
}

/**
 * agy reports Windows paths in URI form ("/C:/dir/file"), which Node would not match against the roots. Only a full
 * `file://` address is decoded: without the scheme, "%20" may be part of the real name, and the scope check refuses it.
 */
export function localPath(path: string, platform: NodeJS.Platform = process.platform): string {
  if (/^file:\/\//i.test(path)) {
    try { return fileURLToPath(path, { windows: platform === "win32" }); } catch { return path; }
  }
  return platform === "win32" && /^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path;
}

function pathWithinRoots(path: string, roots: string[]): boolean {
  if (!isAbsolute(path)) return false;
  return roots.some((root) => {
    const offset = relative(resolve(root), resolve(path));
    return offset === "" || (offset !== ".." && !offset.startsWith(`..\\`) && !offset.startsWith("../") && !isAbsolute(offset));
  });
}

async function realPathWithinRoots(path: string, roots: string[]): Promise<boolean> {
  if (!pathWithinRoots(path, roots)) return false;
  try {
    const target = await realpath(path).catch(() => realpath(dirname(path)));
    const realRoots = await Promise.all(roots.map((root) => realpath(root)));
    return pathWithinRoots(target, realRoots);
  } catch { return false; }
}

function flattenOptions(options: acp.SessionConfigSelectOptions): acp.SessionConfigSelectOption[] {
  return options.flatMap((item) => "value" in item ? [item] : item.options);
}

function parseUsage(value: unknown): TokenUsage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const count = (name: string) => typeof raw[name] === "number" && Number.isSafeInteger(raw[name]) && (raw[name] as number) >= 0 ? raw[name] as number : undefined;
  const input = count("inputTokens"), output = count("outputTokens"), thinking = count("thoughtTokens"), cacheRead = count("cachedReadTokens"), cacheWrite = count("cachedWriteTokens"), total = count("totalTokens");
  if ([input, output, thinking, cacheRead, cacheWrite, total].every((item) => item === undefined)) return undefined;
  return { ...(input === undefined ? {} : { input }), ...(output === undefined ? {} : { output }),
    ...(thinking === undefined ? {} : { thinking }), ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }), ...(total === undefined ? {} : { total }) };
}

async function openSession(agent: acp.ClientContext, capabilities: acp.AgentCapabilities, cwd: string, sessionId?: string, additionalDirectories: string[] = [], sessionMeta?: Record<string, unknown>, instructions?: string): Promise<acp.NewSessionResponse> {
  if (additionalDirectories.length && !capabilities.sessionCapabilities?.additionalDirectories) {
    throw new Error("Agente ACP nao suporta escopo com diretorios adicionais.");
  }
  const roots = additionalDirectories.length ? { additionalDirectories } : {};
  const meta = sessionMeta ? { _meta: sessionMeta } : {};
  if (instructions && !capabilities.sessionCapabilities?.systemPrompt?.mode?.override) {
    throw new Error("Agente ACP não oferece substituição do prompt de sistema.");
  }
  const system = instructions ? { systemPrompt: { mode: "override" as const, content: [{ type: "text" as const, text: instructions }] } } : {};
  if (!sessionId) return agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [], ...roots, ...meta, ...system });
  if (instructions) throw new Error("O prompt de sistema personalizado exige uma nova sessão ACP.");
  if (!capabilities.loadSession) throw new Error("Agente ACP nao suporta session/load.");
  const loaded = await agent.request(acp.methods.agent.session.load, { cwd, sessionId, mcpServers: [], ...roots, ...meta });
  return { ...loaded, sessionId };
}
