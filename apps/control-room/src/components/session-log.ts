import { terminalEventKinds, type ExecutionEvent } from "../services/contracts.js";

export interface ToolActivity { toolCallId: string; title: string; status: string | null; locations: string[]; toolKind?: string | null; }
export interface PlanEntry { content: string; status: string; }
/** One step of the conversation, in the order the agent produced it. Consecutive tool calls share a step. */
export type ConversationItem =
  | { kind: "message"; id: string; messageId: string | null; text: string }
  | { kind: "tools"; id: string; tools: ToolActivity[] };

/** What the screens show of a session. Parts that did not change keep their identity between two views. */
export interface SessionView {
  items: ConversationItem[];
  plan: PlanEntry[];
  /** Automatic edit decisions, in order. */
  autoDecisions: ExecutionEvent[];
  /** Automatic changes of provider before the prompt, in order. */
  fallbacks: ExecutionEvent[];
  editPolicy: ExecutionEvent | null;
  /** Restricted mode and reasoning level requested for the run; null when both were at the default. */
  executionSettings: ExecutionEvent | null;
  /** Newest event that ended the run without success. */
  failure: ExecutionEvent | null;
  started: boolean;
  /** Something besides the start was reported. */
  active: boolean;
  settled: boolean;
}

const emptyView = (): SessionView => ({ items: [], plan: [], autoDecisions: [], fallbacks: [], editPolicy: null, executionSettings: null, failure: null, started: false, active: false, settled: false });

/**
 * Accumulates the events of one execution. Each event is applied once, at a cost that does not
 * depend on how many came before, so a long session costs the same per event from start to end. Only `payload.text`
 * is ever shown as agent output. A tool update changes its call where it first appeared, and the
 * latest plan replaces the previous one.
 */
export class SessionLog {
  #events: ExecutionEvent[] = [];
  readonly #known = new Set<string>();
  #state = emptyView();
  /** Where each tool call is: position of its step and position inside the step. */
  #tools = new Map<string, { item: number; tool: number }>();
  #view: SessionView | null = null;

  /** Id to resume the stream from. */
  get lastId(): string | undefined { return this.#events.at(-1)?.id; }
  get settled(): boolean { return this.#state.settled; }

  /** Repeated ids are ignored, so a replay never duplicates text. Returns false when nothing was new. */
  absorb(incoming: readonly ExecutionEvent[]): boolean {
    let last = this.#events.at(-1)?.sequence ?? 0;
    let ordered = true;
    const fresh: ExecutionEvent[] = [];
    for (const event of incoming) {
      if (this.#known.has(event.id)) continue;
      this.#known.add(event.id);
      fresh.push(event);
      if (event.sequence < last) ordered = false;
      last = event.sequence;
    }
    if (!fresh.length) return false;
    this.#view = null;
    for (const event of fresh) this.#events.push(event);
    if (ordered) { for (const event of fresh) this.#apply(event); return true; }
    // Rare: an older event arrived late, for example from a detail read during the stream.
    this.#events.sort((a, b) => a.sequence - b.sequence);
    this.#state = emptyView();
    this.#tools = new Map();
    for (const event of this.#events) this.#apply(event);
    return true;
  }

  /** The same object until something new is absorbed. */
  view(): SessionView {
    this.#view ??= { ...this.#state, items: [...this.#state.items], autoDecisions: [...this.#state.autoDecisions], fallbacks: [...this.#state.fallbacks] };
    return this.#view;
  }

  #apply(event: ExecutionEvent): void {
    const state = this.#state;
    if (event.kind === "started") state.started = true;
    // It can happen in the queue, and says nothing about an agent at work.
    else if (event.kind === "provider_fallback") state.fallbacks.push(event);
    else state.active = true;
    if (terminalEventKinds.includes(event.kind)) {
      state.settled = true;
      if (event.kind !== "completed") state.failure = event;
    }
    if (event.kind === "edit_policy") state.editPolicy = event;
    if (event.kind === "execution_settings") state.executionSettings = event;
    if (event.kind === "permission_auto_decision") state.autoDecisions.push(event);
    if (event.kind === "agent_message_chunk") this.#message(event);
    if (event.kind === "tool_call" || event.kind === "tool_call_update") this.#tool(event);
    if (event.kind === "plan" && Array.isArray(event.payload.entries)) {
      state.plan = event.payload.entries.flatMap((item) => {
        const entry = item as { content?: unknown; status?: unknown } | null;
        return entry && typeof entry.content === "string" ? [{ content: entry.content, status: typeof entry.status === "string" ? entry.status : "pending" }] : [];
      });
    }
  }

  #message({ id, payload }: ExecutionEvent): void {
    if (typeof payload.text !== "string") return;
    const { items } = this.#state;
    const messageId = typeof payload.messageId === "string" ? payload.messageId : null;
    const last = items.at(-1);
    if (last?.kind === "message" && last.messageId === messageId) items[items.length - 1] = { ...last, text: last.text + payload.text };
    // Blank chunks between tool calls are separators, not messages.
    else if (payload.text.trim()) items.push({ kind: "message", id, messageId, text: payload.text });
  }

  #tool({ id: eventId, payload }: ExecutionEvent): void {
    const { items } = this.#state;
    const id = typeof payload.toolCallId === "string" && payload.toolCallId ? payload.toolCallId : eventId;
    const place = this.#tools.get(id);
    const step = place && items[place.item];
    const previous = place && step?.kind === "tools" ? step.tools[place.tool] : undefined;
    const title = typeof payload.title === "string" && payload.title ? payload.title : typeof payload.name === "string" && payload.name ? payload.name : previous?.title ?? "Ferramenta";
    const locations = Array.isArray(payload.locations) ? payload.locations.filter((item): item is string => typeof item === "string") : [];
    const status = typeof payload.status === "string" ? payload.status : previous?.status ?? null;
    const toolKind = typeof payload.toolKind === "string" ? payload.toolKind : previous?.toolKind ?? null;
    // An update that carries no locations keeps the ones already known.
    const tool: ToolActivity = { toolCallId: id, title, status, toolKind, locations: locations.length ? locations : previous?.locations ?? [] };
    if (place && step?.kind === "tools") {
      const tools = [...step.tools];
      tools[place.tool] = tool;
      items[place.item] = { ...step, tools };
      return;
    }
    const last = items.at(-1);
    if (last?.kind === "tools") {
      this.#tools.set(id, { item: items.length - 1, tool: last.tools.length });
      items[items.length - 1] = { ...last, tools: [...last.tools, tool] };
    } else {
      this.#tools.set(id, { item: items.length, tool: 0 });
      items.push({ kind: "tools", id: eventId, tools: [tool] });
    }
  }
}

/** The conversation of a finished list of events. */
export function deriveSession(events: readonly ExecutionEvent[]): Pick<SessionView, "items" | "plan"> {
  const log = new SessionLog();
  log.absorb(events);
  const { items, plan } = log.view();
  return { items, plan };
}
