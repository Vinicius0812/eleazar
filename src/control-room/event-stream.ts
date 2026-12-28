import type { IncomingMessage, ServerResponse } from "node:http";

export interface StreamedEvent { id: string; sequence: number; kind: string }

/** A numbered list of events that can be read again from any point and announces the new ones. */
export interface EventSource<T extends StreamedEvent> {
  /** Prefix of the event ids; `Last-Event-ID` must be `<id>:<sequence>`. */
  id: string;
  invalidCursor: string;
  /** Events after the sequence, oldest first, at most `limit`. */
  read(afterSequence: number, limit: number): readonly T[];
  subscribe(listener: (event: T) => void): () => void;
  /** The stream ends right after this event. */
  isLast(event: T): boolean;
  /** Asked once everything on record was delivered: true when nothing else will come. */
  ended(): boolean;
}

/** Small enough to keep one page per slow client in memory. */
const pageSize = 200;
const heartbeatMs = 15_000;

/**
 * Server-sent events for every stream of the local API. A slow client never loses its connection
 * nor makes the host queue events: when the socket is full the stream stops writing, and on `drain`
 * it goes on reading from the last event it sent. Nothing is skipped or repeated.
 */
export function streamEvents<T extends StreamedEvent>(request: IncomingMessage, response: ServerResponse, source: EventSource<T>): void {
  let cursor = lastSequence(request, source);
  let page: readonly T[] = [];
  let next = 0;
  let blocked = false;
  let closed = false;
  let unsubscribe = () => {};
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    page = [];
    clearInterval(heartbeat);
    unsubscribe();
  };
  const send = (event: T) => {
    cursor = event.sequence;
    blocked = !response.write(`id: ${event.id}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`);
    if (source.isLast(event)) { cleanup(); response.end(); }
  };
  const pump = () => {
    while (!closed && !blocked) {
      const event = page[next];
      if (event) { next += 1; send(event); continue; }
      page = source.read(cursor, pageSize);
      next = 0;
      if (page.length) continue;
      if (source.ended()) { cleanup(); response.end(); }
      return;
    }
  };
  /** Outside the request there is no handler left to report to, so a failure ends this response here. */
  const guarded = (work: () => void) => {
    try { work(); }
    catch (error) {
      console.error("Resposta interrompida:", error instanceof Error ? error.message : error);
      cleanup();
      response.destroy();
    }
  };

  response.on("close", cleanup);
  response.on("drain", () => {
    if (!blocked) return;
    blocked = false;
    guarded(pump);
  });
  response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
  response.write(": connected\n\n");
  unsubscribe = source.subscribe((event) => {
    // While blocked the event stays on record; `drain` reads it in its turn.
    if (closed || blocked) return;
    guarded(() => { if (event.sequence === cursor + 1) send(event); else pump(); });
  });
  pump();
  if (closed) return;
  heartbeat = setInterval(() => { if (!closed && !blocked) blocked = !response.write(": heartbeat\n\n"); }, heartbeatMs);
  heartbeat.unref();
}

function lastSequence(request: IncomingMessage, source: Pick<EventSource<StreamedEvent>, "id" | "invalidCursor">): number {
  const header = request.headers["last-event-id"];
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return 0;
  const sequence = value.startsWith(`${source.id}:`) ? value.slice(source.id.length + 1) : "";
  if (!/^\d+$/.test(sequence) || !Number.isSafeInteger(Number(sequence))) throw new Error(source.invalidCursor);
  return Number(sequence);
}
