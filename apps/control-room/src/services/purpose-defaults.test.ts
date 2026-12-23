import { expect, it } from "vitest";
import type { ProviderStatus } from "./contracts.js";
import { effectiveLabel, operationChoice, supportsPurpose, taskDefaultLabel } from "./purpose-defaults.js";

const provider = {
  provider: "claude", label: "Claude", preferences: { enabled: true, defaultModel: "base" },
  roles: { implementer: true }, supportedTasks: ["planning", "review"], supportsToolDenial: true,
} as ProviderStatus;

it("resolves the provider and model together and preserves explicit automatic choices", () => {
  const global = { review: { provider: "claude", model: "opus" } };
  expect(effectiveLabel({ global, project: {} }, "review", [provider])).toBe("Global · Claude · opus");
  expect(effectiveLabel({ global, project: { review: { provider: "claude", model: null } } }, "review", [provider])).toBe("Projeto · Claude · base");
  expect(effectiveLabel({ global, project: { review: { provider: "auto", model: null } } }, "review", [provider])).toBe("Projeto · Automático");
  expect(operationChoice("", "opus")).toEqual({});
  expect(operationChoice("auto", "opus")).toEqual({ provider: "auto" });
  expect(operationChoice("claude", "  opus  ")).toEqual({ provider: "claude", model: "opus" });
});

it("checks advertised task kinds and tool restrictions", () => {
  expect(supportsPurpose(provider, "implementation")).toBe(false);
  expect(supportsPurpose(provider, "review")).toBe(true);
  expect(supportsPurpose(provider, "editor")).toBe(true);
  expect(supportsPurpose({ ...provider, supportsToolDenial: false }, "commit")).toBe(false);
  expect(supportsPurpose({ ...provider, provider: "other" }, "conversation")).toBe(false);
  expect(supportsPurpose({ ...provider, supportedTasks: ["implementation"] }, "editor")).toBe(false);
});

it("separates unclassified tasks and agent profile preferences from implementation", () => {
  const defaults = { key: "p", data: { global: { implementation: { provider: "claude", model: "opus" } }, project: {} } };
  expect(taskDefaultLabel("unknown", [provider], undefined, defaults)).toBe("Roteamento automático");
  expect(taskDefaultLabel(undefined, [provider], undefined, defaults)).toContain("classificar");
  const profile = { provider: "claude", name: "A", model: "sonnet", id: "a", role: "", instructions: "", skillIds: [], createdAt: "", updatedAt: "" };
  expect(taskDefaultLabel("implementation", [provider], profile, defaults)).toBe("Agente A · Claude · sonnet");
});
