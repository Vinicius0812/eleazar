import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CodexAcpClient } from "../src/adapters/codex-acp.js";
import { configureGroupApis } from "../src/adapters/group-chat-http.js";
import { AgentSlots, agentSlots } from "../src/core/agent-slots.js";

afterEach(() => { agentSlots.configure(null); vi.useRealTimers(); });

const slotsWith = (global: number, providers: Record<string, number> = {}) => {
  const slots = new AgentSlots();
  slots.configure(() => ({ global, providers }));
  return slots;
};
const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });

describe("agent slots", () => {
  it("limits nothing until the host configures it", async () => {
    const slots = new AgentSlots();
    await Promise.all(Array.from({ length: 20 }, () => slots.acquire("codex")));
    expect(slots.usage().total).toBe(0);
  });

  it("respects both limits and passes over only whoever has its provider full", async () => {
    const slots = slotsWith(2, { claude: 1 });
    const order: string[] = [];
    const first = await slots.acquire("claude");
    const second = slots.acquire("claude").then((release) => { order.push("claude"); return release; });
    const third = await slots.acquire("codex");
    const fourth = slots.acquire("codex").then((release) => { order.push("codex"); return release; });
    expect(slots.usage()).toEqual({ total: 2, waiting: 2, providers: { claude: 1, codex: 1 } });

    third();
    const release = await fourth;
    expect(order).toEqual(["codex"]);
    first();
    first(); // repeated: it must not give back a slot of someone else
    (await second)();
    release();
    expect(slots.usage()).toEqual({ total: 0, waiting: 0, providers: {} });
  });

  it("leaves the queue on cancellation and on timeout, and never above the limit under load", async () => {
    const slots = slotsWith(1);
    const held = await slots.acquire("codex");
    const controller = new AbortController();
    const waits: boolean[] = [];
    const cancelled = slots.acquire("codex", { signal: controller.signal, onWait: (waiting) => { waits.push(waiting); } });
    const expired = slots.acquire("codex", { timeoutMs: 10 });
    controller.abort();
    await expect(cancelled).rejects.toThrow("cancelada");
    await expect(expired).rejects.toThrow("aguardava uma vaga");
    expect(waits).toEqual([true, false]);
    expect(slots.usage()).toMatchObject({ total: 1, waiting: 0 });
    held();

    const busy = slotsWith(3, { claude: 2, codex: 2 });
    let running = 0;
    let peak = 0;
    await Promise.all(Array.from({ length: 40 }, async (_, index) => {
      const release = await busy.acquire(index % 2 ? "claude" : "codex");
      peak = Math.max(peak, running += 1);
      await settle();
      running -= 1;
      release();
    }));
    expect(peak).toBe(3);
    expect(busy.usage()).toEqual({ total: 0, waiting: 0, providers: {} });
  });

  it("admits whoever waits when the operator raises the limit, and survives unreadable limits", async () => {
    vi.useFakeTimers();
    let global = 1;
    let broken = false;
    const slots = new AgentSlots();
    slots.configure(() => { if (broken) throw new Error("banco fechado"); return { global, providers: { codex: 9 } }; });
    await slots.acquire("codex");
    const granted = vi.fn();
    void slots.acquire("codex").then(granted);
    broken = true;
    await vi.advanceTimersByTimeAsync(1_100);
    expect(granted).not.toHaveBeenCalled();
    broken = false;
    global = 2;
    await vi.advanceTimersByTimeAsync(1_100);
    expect(granted).toHaveBeenCalledOnce();
  });
});

describe("slots of the host in the real transports", () => {
  it("keeps every ACP turn under the same limit, and frees the slot on failure and cancellation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "eleazar-slots-"));
    const client = () => new CodexAcpClient({ entryPath: fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url)),
      resolveRuntime: async () => ({ path: process.execPath, version: "codex-cli 0.167.0", source: "override" }) });
    try {
      agentSlots.configure(() => ({ global: 1, providers: {} }));
      const controller = new AbortController();
      const long = client().run({ cwd: directory, prompt: "TREE", signal: controller.signal });
      await vi.waitFor(() => { readFileSync(join(directory, "tree-report.json")); }, { timeout: 10_000, interval: 50 });

      // Another caller, as a chat would be: it waits, and giving up proves that nothing was sent.
      const waits: boolean[] = [];
      const refused = await client().run({ cwd: directory, prompt: "EXIT", timeoutMs: 50, timeoutIncludesWait: true, onSlotWait: (waiting) => { waits.push(waiting); } });
      expect(refused).toMatchObject({ status: "error", notStarted: true, error: expect.stringContaining("vaga") });
      expect(waits).toEqual([true, false]);

      const next = client().run({ cwd: directory, prompt: "EXIT" });
      await settle();
      expect(agentSlots.usage()).toMatchObject({ total: 1, waiting: 1 });
      controller.abort();
      expect(await long).toMatchObject({ status: "error" });
      expect(await next).toMatchObject({ status: "error" });
      expect(agentSlots.usage()).toMatchObject({ total: 0, waiting: 0 });
    } finally { await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  }, 30_000);

  it("also counts the group API, and frees the slot when the request fails", async () => {
    agentSlots.configure(() => ({ global: 1, providers: {} }));
    const fetcher = vi.fn(async () => { throw new Error("rede"); });
    const responders = configureGroupApis({ ELEAZAR_GROUP_CHAT_LIVE: "1", ELEAZAR_GROUP_CHAT_OPENAI_API_KEY: "synthetic-openai", ELEAZAR_GROUP_CHAT_ANTHROPIC_API_KEY: "synthetic-anthropic",
      ELEAZAR_GROUP_CHAT_OPENAI_MODEL: "modelo-a", ELEAZAR_GROUP_CHAT_ANTHROPIC_MODEL: "modelo-b" }, fetcher)!;
    const held = await agentSlots.acquire("codex");
    const answer = responders.claude({ text: "", task: "Oi", signal: new AbortController().signal, onText: () => {} });
    const failed = expect(answer).rejects.toThrow("não retornou");
    await settle();
    expect(fetcher).not.toHaveBeenCalled();
    held();
    await failed;
    expect(fetcher).toHaveBeenCalledOnce();
    expect(agentSlots.usage().total).toBe(0);
  });
});
