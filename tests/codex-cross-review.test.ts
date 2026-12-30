import { beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  constructor: vi.fn(),
  startThread: vi.fn(),
  resumeThread: vi.fn(),
  run: vi.fn()
}));
const acp = vi.hoisted(() => ({ run: vi.fn() }));

vi.mock("../src/adapters/codex-acp.js", () => ({ CodexAcpClient: class { run = acp.run; } }));

vi.mock("@openai/codex-sdk", () => ({
  Codex: class {
    startThread = sdk.startThread;
    resumeThread = sdk.resumeThread;

    constructor(options: unknown) {
      sdk.constructor(options);
    }
  }
}));

import { CodexAdapter } from "../src/adapters/codex.js";

beforeEach(() => {
  vi.resetAllMocks();
  sdk.startThread.mockReturnValue({ run: sdk.run });
  sdk.run.mockResolvedValue({ finalResponse: "ok" });
  acp.run.mockResolvedValue({ provider: "codex", status: "success", response: "acp", durationMs: 1 });
});

describe("Codex SDK restrictions for cross-review", () => {
  it("starts one restricted turn with an abort signal and no session resume", async () => {
    const request = { cwd: process.cwd(), prompt: "Escopo permitido.", taskKind: "implementation" as const };
    const adapter = new CodexAdapter("cross-review");
    expect((await adapter.run(request)).status).toBe("success");
    expect(sdk.constructor).toHaveBeenCalledWith({ configOverrides: expect.arrayContaining([
      "mcp_servers={}", "features.hooks=false", "features.plugins=false",
      'shell_environment_policy.inherit="none"', "sandbox_workspace_write.writable_roots=[]"
    ]) });
    expect(sdk.startThread).toHaveBeenCalledWith({
      workingDirectory: request.cwd, skipGitRepoCheck: false, sandboxMode: "workspace-write",
      approvalPolicy: "never", networkAccessEnabled: false, webSearchMode: "disabled"
    });
    expect(sdk.run).toHaveBeenCalledWith(request.prompt, { signal: expect.any(AbortSignal) });
    expect(sdk.resumeThread).not.toHaveBeenCalled();
    await expect(adapter.run({ ...request, sessionId: "anterior" })).resolves.toMatchObject({ status: "error" });
    expect(sdk.constructor).toHaveBeenCalledTimes(1);
  });

  it("reports what the SDK measured, with the cache outside the input and no invented total", async () => {
    const run = () => new CodexAdapter("cross-review").run({ cwd: process.cwd(), prompt: "Escopo permitido.", taskKind: "implementation" });
    sdk.run.mockResolvedValueOnce({ finalResponse: "ok", usage: { input_tokens: 100, cached_input_tokens: 60, cache_write_input_tokens: 10, output_tokens: 7, reasoning_output_tokens: 0 } });
    expect((await run()).usage).toEqual({ input: 30, cacheRead: 60, cacheWrite: 10, output: 7, thinking: 0 });
    sdk.run.mockResolvedValueOnce({ finalResponse: "ok", usage: { input_tokens: 100, output_tokens: 7 } });
    expect((await run()).usage).toEqual({ output: 7 });
    // Contradictory or invalid cache counts leave the input unknown, never zero.
    sdk.run.mockResolvedValueOnce({ finalResponse: "ok", usage: { input_tokens: 100, cached_input_tokens: 95, cache_write_input_tokens: 10, output_tokens: 7 } });
    expect((await run()).usage).toEqual({ cacheRead: 95, cacheWrite: 10, output: 7 });
    sdk.run.mockResolvedValueOnce({ finalResponse: "ok", usage: { input_tokens: 100, cached_input_tokens: 60, cache_write_input_tokens: -1, output_tokens: 7 } });
    expect((await run()).usage).toEqual({ cacheRead: 60, output: 7 });
    sdk.run.mockResolvedValueOnce({ finalResponse: "ok", usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 7 } });
    expect((await run()).usage).toEqual({ input: 40, cacheRead: 60, output: 7 });
    sdk.run.mockResolvedValueOnce({ finalResponse: "ok", usage: null });
    expect(await run()).not.toHaveProperty("usage");
  });

  it("uses ACP for ordinary runs and keeps the restricted SDK isolated", async () => {
    const request = { cwd: process.cwd(), prompt: "Pedido comum." };
    expect(await new CodexAdapter().run(request)).toMatchObject({ response: "acp" });
    expect(acp.run).toHaveBeenCalledWith(request);
    expect(sdk.constructor).not.toHaveBeenCalled();
  });
});
