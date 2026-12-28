import { mkdtemp, rm } from "node:fs/promises";
import { createServer, get, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { streamEvents, type EventSource } from "../src/control-room/event-stream.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { bufferedEvents, type TerminalEvent } from "../src/control-room/project-terminal.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

interface Sample { id: string; sequence: number; kind: string; text: string }
const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); }
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Endereço local indisponível");
  return `http://127.0.0.1:${address.port}`;
}
/** Opens the stream and leaves it unread: the client only receives when the test resumes it. */
const connect = (url: string, headers: Record<string, string> = {}) =>
  new Promise<IncomingMessage>((done, reject) => { get(url, { headers }, done).once("error", reject); });
async function readAll(message: IncomingMessage): Promise<string> {
  let text = "";
  message.setEncoding("utf8");
  for await (const chunk of message) text += chunk;
  return text;
}
const sequences = (text: string) => [...text.matchAll(/^id: \S+:(\d+)$/gm)].map((match) => Number(match[1]));

/** A list kept in memory that behaves like the recorded events of an execution. */
class SampleSource implements EventSource<Sample> {
  readonly id = "amostra";
  readonly invalidCursor = "cursor inválido";
  readonly events: Sample[] = [];
  readonly listeners = new Set<(event: Sample) => void>();
  lastRead = 0;
  add(kind = "chunk", size = 1_000): void {
    const sequence = this.events.length + 1;
    const event = { id: `amostra:${sequence}`, sequence, kind, text: "x".repeat(size) };
    this.events.push(event);
    for (const listener of [...this.listeners]) listener(event);
  }
  read(after: number, limit: number): Sample[] { this.lastRead = after; return this.events.slice(after, after + limit); }
  subscribe(listener: (event: Sample) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  isLast(event: Sample): boolean { return event.kind === "completed"; }
  ended(): boolean { return this.events.at(-1)?.kind === "completed"; }
}

describe("emissor SSE", () => {
  it("entrega 10 mil eventos a um cliente lento, em uma conexão, sem perder, repetir nem acumular na memória", async () => {
    const source = new SampleSource();
    let connections = 0;
    let response: ServerResponse | undefined;
    const url = await listen(createServer((request, current) => { connections += 1; response = current; streamEvents(request, current, source); }));
    for (let index = 0; index < 5_000; index += 1) source.add();
    const client = await connect(url);
    // Half was on record and half happens while the client does not read a byte.
    for (let index = 0; index < 4_999; index += 1) source.add();
    source.add("completed");
    await new Promise((done) => setTimeout(done, 100));
    expect(source.lastRead).toBeLessThan(9_999);
    expect(response!.writableEnded).toBe(false);
    expect(response!.writableLength).toBeLessThan(1_000_000);

    const received = sequences(await readAll(client));
    expect(received).toHaveLength(10_000);
    expect(received.every((sequence, index) => sequence === index + 1)).toBe(true);
    expect(connections).toBe(1);
    expect(source.listeners.size).toBe(0);
  }, 30_000);

  it("retoma do Last-Event-ID, segue ao vivo e termina no evento final", async () => {
    const source = new SampleSource();
    for (let index = 0; index < 3; index += 1) source.add("chunk", 1);
    const url = await listen(createServer((request, response) => streamEvents(request, response, source)));
    const client = await connect(url, { "last-event-id": "amostra:2" });
    source.add("chunk", 1);
    source.add("completed", 1);
    const text = await readAll(client);
    expect(text).toMatch(/^: connected\n\n/);
    expect(sequences(text)).toEqual([3, 4, 5]);
    // Everything was already delivered: the stream ends instead of waiting for an event that will not come.
    expect(sequences(await readAll(await connect(url, { "last-event-id": "amostra:5" })))).toEqual([]);
  });

  it("recusa um cursor de outra lista antes de abrir o fluxo", async () => {
    const source = new SampleSource();
    const url = await listen(createServer((request, response) => {
      try { streamEvents(request, response, source); } catch (error) { response.writeHead(400).end((error as Error).message); }
    }));
    for (const cursor of ["outra:1", "amostra:", "amostra:1x", "amostra:99999999999999999999"]) {
      const client = await connect(url, { "last-event-id": cursor });
      expect(client.statusCode, cursor).toBe(400);
      expect(await readAll(client)).toBe("cursor inválido");
    }
    expect(source.listeners.size).toBe(0);
  });

  it("uma falha de leitura no meio encerra só esta resposta e solta o ouvinte", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const source = new SampleSource();
    source.add("chunk", 1);
    const url = await listen(createServer((request, response) => streamEvents(request, response, source)));
    const client = await connect(url);
    vi.spyOn(source, "read").mockImplementation(() => { throw new Error("banco indisponível"); });
    const reading = readAll(client);
    source.events.push({ id: "amostra:2", sequence: 2, kind: "chunk", text: "sem aviso" });
    expect(() => source.add("chunk", 1)).not.toThrow();
    await expect(reading).rejects.toThrow();
    expect(errors.mock.calls.flat().join("\n")).toContain("banco indisponível");
    expect(source.listeners.size).toBe(0);
  });
});

describe("fluxos da API local", () => {
  it("uma execução com mais dados do que o cliente lê chega inteira", async () => {
    const directory = await mkdtemp(join(tmpdir(), "eleazar-fluxo-"));
    const store = new SqliteControlRoomStore(join(directory, "control-room.sqlite"));
    try {
      const service = new ControlRoomService(store, undefined, { useWorktrees: false });
      const project = service.registerProject({ name: "P", path: directory });
      const task = service.createTask({ projectId: project.id, title: "T", prompt: "P" });
      const { dispatchLease } = await service.dispatch(task.id, { selectedProvider: "codex", reason: "teste", candidates: [], requestedActions: [] });
      const execution = store.listExecutions(task.id)[0]!.id;
      for (let index = 0; index < 300; index += 1) store.appendExecutionEvent(execution, dispatchLease!, "agent_message_chunk", { text: "y".repeat(30_000) });
      const base = await listen(createControlRoomServer(service));
      const client = await connect(`${base}/api/control-room/executions/${execution}/events`);
      service.finishProviderRun(task.id, dispatchLease!, { provider: "codex", status: "success", response: "ok", durationMs: 1 });
      const text = await readAll(client);
      expect(sequences(text)).toEqual(store.listExecutionEvents(execution).map((event) => event.sequence));
      expect(text).toContain("event: completed");
      expect((await fetch(`${base}/api/control-room/executions/ausente/events`)).status).toBe(404);
    } finally {
      for (const server of servers) server.closeAllConnections();
      store.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);

  it("o terminal avisa uma vez quando parte da saída já saiu do buffer e segue do que restou", () => {
    const event = (sequence: number): TerminalEvent => ({ sessionId: "s", sequence, id: `s:${sequence}`, kind: "stdout", text: "z", createdAt: "" });
    const kept = [11, 12, 13].map(event);
    const read = (after: number, limit = 10) => bufferedEvents("s", kept, 13, after, limit);
    expect(read(4)).toMatchObject([{ sequence: 10, id: "s:10", kind: "stderr", text: expect.stringContaining("6 trechos foram descartados") }, ...kept]);
    expect(read(4, 2).map((item) => item.sequence)).toEqual([10, 11]);
    expect(read(10)).toEqual(kept);
    expect(read(12)).toEqual([kept[2]]);
    expect(read(13)).toEqual([]);
    // Opening the page again starts from what is kept, as before.
    expect(read(0)).toEqual(kept);
    expect(bufferedEvents("s", [], 5, 3, 10)).toMatchObject([{ sequence: 5, kind: "stderr" }]);
  });
});
