import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import type { GoalAttention, GoalDeliveryPreview, GoalDeliveryReport } from "../../../../src/core/goal-delivery-types.js";
import type { GoalClient } from "../services/goal-client.js";
import { goalNotificationsBetween } from "../services/notifications.js";
import { GoalDeliveryPanel } from "./GoalDeliveryPanel.js";
import { NeedsYouInbox } from "./NeedsYouInbox.js";

const at = "2026-12-31T12:00:00.000Z";
const head = "a".repeat(40);
const tree = "b".repeat(40);
const file = { kind: "added" as const, additions: null, deletions: null, blocked: null };
const report: GoalDeliveryReport = {
  goalId: "g1", title: "Guia", status: "completed", revision: 9, generatedAt: at, ready: true, blockers: [], progress: { completed: 1, total: 1 },
  criteria: [{ criterionId: "c", description: "Guia existe", kind: "file", state: "met", current: { kind: "file", exists: true, criterionId: "c", definitionVersion: 1, checkedAt: at }, recorded: null, hostIssue: null }],
  pending: [], evidence: [], duration: { agentMs: 5_000, runsMs: 9_000, complete: true }, usage: { tokens: 100, tokensComplete: true, attempts: 1, stepsWithoutProgress: 0 },
  worktrees: [{ directoryId: "d1", name: "raiz", path: "C:/wt", branch: "eleazar/guia", baseCommit: head, head, remote: null, pending: [{ ...file, path: "guia.md" }, { ...file, path: ".env", blocked: "Caminho reservado" }],
    committed: [], commits: [], changedSinceGoal: false, message: { title: "docs: Guia", body: "Detalhe" }, pullRequest: { title: "Guia", body: "Texto", url: null }, issue: null }]
};
const preview: GoalDeliveryPreview = { id: "p1", kind: "commit", goalId: "g1", goalRevision: 9, directoryId: "d1", branch: "eleazar/guia", head, tree, remote: null, newBranch: false,
  files: ["guia.md"], title: "docs: Guia", body: "Detalhe", commits: [], leftOut: 1, fingerprint: "f".repeat(64), expiresAt: at };

function setup(changes: Partial<GoalDeliveryReport> = {}) {
  const api = {
    delivery: vi.fn(async () => ({ ...report, ...changes })), previewDelivery: vi.fn(async () => preview),
    confirmDelivery: vi.fn(async () => ({ kind: "commit" as const, commit: head, branch: "eleazar/guia", message: "Commit criado." }))
  };
  render(<GoalDeliveryPanel api={api as unknown as GoalClient} goalId="g1" projectId="p" />);
  return { api, user: userEvent.setup() };
}

it("reads only when asked and commits only after a specific approval", async () => {
  const { api, user } = setup();
  expect(api.delivery).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Abrir relatório" }));
  const commit = await screen.findByRole("button", { name: /Revisar commit/ });
  expect(commit).toBeDisabled();
  expect(screen.getByRole("checkbox", { name: "Incluir .env" })).toBeDisabled();
  await user.click(screen.getByRole("checkbox", { name: "Incluir guia.md" }));
  await user.click(commit);
  expect(api.previewDelivery).toHaveBeenCalledExactlyOnceWith("g1", { directoryId: "d1", expectedRevision: 9, kind: "commit", files: ["guia.md"], title: "docs: Guia", body: "Detalhe" });
  const dialog = within(await screen.findByRole("dialog", { name: "Aprovar commit" }));
  expect(dialog.getByText(tree)).toBeInTheDocument();
  expect(dialog.getByRole("button", { name: "Criar commit" })).toBeDisabled();
  expect(api.confirmDelivery).not.toHaveBeenCalled();
  await user.click(dialog.getByRole("checkbox"));
  await user.click(dialog.getByRole("button", { name: "Criar commit" }));
  await waitFor(() => expect(api.confirmDelivery).toHaveBeenCalledExactlyOnceWith("g1", { previewId: "p1", kind: "commit", fingerprint: "f".repeat(64), confirm: true }));
  expect(await screen.findByText("Commit criado.")).toBeInTheDocument();
});

it("does not reuse an approval after a refusal", async () => {
  const { api, user } = setup();
  api.confirmDelivery.mockRejectedValueOnce(new Error("O conteúdo mudou."));
  await user.click(screen.getByRole("button", { name: "Abrir relatório" }));
  await user.click(await screen.findByRole("checkbox", { name: "Incluir guia.md" }));
  await user.click(screen.getByRole("button", { name: /Revisar commit/ }));
  const dialog = within(await screen.findByRole("dialog", { name: "Aprovar commit" }));
  await user.click(dialog.getByRole("checkbox"));
  await user.click(dialog.getByRole("button", { name: "Criar commit" }));
  expect(await dialog.findByRole("alert")).toBeInTheDocument();
  expect(dialog.getByRole("button", { name: "Criar commit" })).toBeDisabled();
});

it("gives the focus back to the button that opened the approval", async () => {
  const { api, user } = setup();
  await user.click(screen.getByRole("button", { name: "Abrir relatório" }));
  await user.click(await screen.findByRole("checkbox", { name: "Incluir guia.md" }));
  await user.click(screen.getByRole("button", { name: /Revisar commit/ }));
  const dialog = within(await screen.findByRole("dialog", { name: "Aprovar commit" }));
  await user.click(dialog.getByRole("button", { name: "Voltar" }));
  await waitFor(() => expect(screen.getByRole("button", { name: /Revisar commit/ })).toHaveFocus());
  expect(api.confirmDelivery).not.toHaveBeenCalled();
});

it("shows why the delivery is blocked", async () => {
  const { user } = setup({ ready: false, blockers: ["A conferência final não confirmou todos os critérios."] });
  await user.click(screen.getByRole("button", { name: "Abrir relatório" }));
  await user.click(await screen.findByRole("checkbox", { name: "Incluir guia.md" }));
  expect(screen.getByText(/conferência final não confirmou/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /Revisar commit/ })).toBeDisabled();
});

it("puts the goals in the general inbox and announces only what is new", () => {
  const waiting: GoalAttention = { goalId: "g/1", projectId: "p", title: "Guia", reason: "delivery", fact: "Confira a entrega", at, key: "g/1:delivery:1" };
  render(<NeedsYouInbox items={[]} goals={[waiting]} projectName={() => "Eleazar"} />);
  expect(screen.getByRole("link", { name: "Abrir meta: Guia" })).toHaveAttribute("href", "#/goals/g%2F1");
  expect(goalNotificationsBetween(null, [waiting])).toEqual([]);
  expect(goalNotificationsBetween([waiting], [waiting])).toEqual([]);
  expect(goalNotificationsBetween([], [waiting])).toMatchObject([{ href: "#/goals/g%2F1", body: "Guia · Confira a entrega" }]);
});
