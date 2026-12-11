import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createControlRoomServer } from "../src/control-room/local-api.js";
import { ProviderLogin } from "../src/control-room/provider-login.js";
import { ProviderStatusService } from "../src/control-room/provider-status.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { registryOf } from "./helpers.js";

describe("Antigravity login", () => {
  it.each([[true, "confirmed"], [false, "unconfirmed"]] as const)("checks the CLI after it exits (%s)", async (health, expected) => {
    const login = new ProviderLogin(async () => "exited");
    const verify = vi.fn(async () => health);
    login.start("mock", verify);
    expect(login.state).toBe("waiting");
    await vi.waitFor(() => expect(login.state).toBe(expected));
    expect(verify).toHaveBeenCalledOnce();
  });

  it.each(["expired", "failed"] as const)("does not verify after %s and allows retry", async (outcome) => {
    const login = new ProviderLogin(async () => outcome);
    const verify = vi.fn(async () => true);
    login.start("mock", verify);
    await vi.waitFor(() => expect(login.state).toBe(outcome));
    expect(login.active).toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(() => login.start("mock", verify)).not.toThrow();
  });

  it("cancels only the current attempt and does not verify", async () => {
    const login = new ProviderLogin((_path, signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve("cancelled"), { once: true });
    }));
    const verify = vi.fn(async () => true);
    login.start("mock", verify);
    expect(() => login.start("another", verify)).toThrow();
    login.cancel();
    expect(login.state).toBe("cancelling");
    await vi.waitFor(() => expect(login.state).toBe("cancelled"));
    expect(verify).not.toHaveBeenCalled();
    expect(login.active).toBe(false);
  });

  it.skipIf(process.platform !== "win32")("allows only explicit local actions and reports confirmation through the API", async () => {
    const store = new SqliteControlRoomStore(":memory:");
    const service = new ControlRoomService(store);
    let open!: () => void;
    const launch = vi.fn(async () => {
      await new Promise<void>((resolve) => { open = resolve; });
      return "exited" as const;
    });
    const path = join(homedir(), "AppData", "Local", "agy", "bin", "agy.exe");
    const verify = vi.fn(async () => ({ provider: "antigravity", connected: true, authenticated: true, checkedAt: new Date().toISOString(), models: [], defaultModel: null, detail: "" }));
    const registry = registryOf([{
      provider: "antigravity", supportedTasks: new Set(["unknown"]),
      health: async () => ({ provider: "antigravity", available: true, authenticated: null, executablePath: path, executableSource: "user", version: "1.5.9", detail: "" }),
      run: async () => { throw new Error("must not send a prompt"); }, verify
    }]);
    const status = new ProviderStatusService(new Orchestrator(registry), service, { read: async () => null }, undefined, new ProviderLogin(launch));
    const server = createControlRoomServer(service, undefined, status);
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("API offline");
      const origin = `http://127.0.0.1:${address.port}`;
      const route = `${origin}/api/control-room/providers/antigravity/login`;
      const post = (from?: string, payload: object = { action: "start" }) => fetch(route, {
        method: "POST", headers: { "Content-Type": "application/json", ...(from ? { Origin: from } : {}) }, body: JSON.stringify(payload)
      });
      expect(await (await fetch(route)).json()).toEqual({ state: "idle" });
      expect((await post()).status).toBe(403);
      expect((await post("https://example.com")).status).toBe(403);
      expect((await post(origin, { action: "start", executable: "ignored" })).status).toBe(400);
      expect(launch).not.toHaveBeenCalled();
      expect(await (await post(origin)).json()).toEqual({ state: "waiting" });
      expect(launch).toHaveBeenCalledWith(path, expect.any(AbortSignal));
      expect((await post(origin)).ok).toBe(false);
      open();
      await vi.waitFor(async () => expect(await (await fetch(route)).json()).toEqual({ state: "confirmed" }));
      expect(verify).toHaveBeenCalledWith(true);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      store.close();
    }
  });
});
