import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import type { GoalApprovalView } from "../../../../src/core/goal-approval-types.js";
import type { GoalPlanRecord, GoalPlanView, GoalStep } from "../../../../src/core/goal-plan-types.js";
import type { GoalRunView, GoalStepAttempt } from "../../../../src/core/goal-run-types.js";
import type { Goal, GoalStatus } from "../../../../src/core/goal-types.js";
import type { ControlRoomClient, Project, ProviderStatus } from "../services/contracts.js";
import type { GoalClient, GoalStreamOptions } from "../services/goal-client.js";
import { GoalsPage, goalRoute } from "./GoalsPage.js";

const at = "2026-12-31T12:00:00.000Z";
const uuid = /^[0-9a-f-]{36}$/;
const project: Project = { id: "p1", name: "Eleazar", path: "C:/dev/eleazar", isolation: "worktree", createdAt: at, directories: [{ id: "d1", name: "raiz", path: "C:/dev/eleazar", createdAt: at, isGitRepository: true }] };
const claude = { provider: "claude", label: "Claude Code" } as unknown as ProviderStatus;

const goalOf = (status: GoalStatus, extra: Partial<Goal> = {}): Goal => ({
  schemaVersion: 1, id: "g1", revision: 7, definitionVersion: 2, status, statusReason: null, statusChangedAt: at, approval: null,
  definition: { title: "Guia de instalação", objective: "Escrever o guia.", criteria: [{ id: "criterio-1", description: "Guia conferido", kind: "operator_review" }], projectId: "p1", areaIds: [], priority: "normal",
    limits: { deadline: "2099-01-10T12:00:00.000Z", maxTokens: 200_000, maxAttempts: 10, maxStepsWithoutProgress: 3 }, allowedProviders: ["claude"], routingStrategy: "balanced", autonomyProfile: "supervised",
    permissions: { preset: "supervised" }, outbound: { commit: "external_approval", push: "external_approval", pull_request: "external_approval" } },
  usage: { tokens: 9_293, tokensComplete: true, attempts: 1, stepsWithoutProgress: 0 }, completion: null, createdAt: at, updatedAt: at, ...extra
});
const step: GoalStep = { id: "etapa-1", title: "Escrever guia", description: "Escrever guia", instructions: "Crie docs/guia.md", projectId: "p1", areaIds: [], dependsOn: [], goalCriterionIds: ["criterio-1"], criteria: [],
  suggested: null, estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: 50_000, maxDurationMinutes: 15, maxAttempts: 2 },
  permissions: { create: true, edit: false, targets: [{ areaId: null, directoryId: null, path: "docs" }] }, priority: "normal", status: "pending" };
const analysis = { issues: [], order: ["etapa-1"], parallelGroups: [["etapa-1"]], longestPathMinutes: 15, serialMinutes: 15 };
const record: GoalPlanRecord = { goalRevision: 7, reason: null,
  plan: { schemaVersion: 1, goalId: "g1", goalDefinitionVersion: 2, version: 3, origin: "operator", summary: "Uma etapa.", steps: [step], createdAt: at },
  review: { analysis, directoryIds: ["d1"], schedule: { safeParallelGroups: [["etapa-1"]], readWriteRisks: [], safeMinutes: 15 },
    balance: { available: { tokens: 1, attempts: 1, minutes: 1 }, unallocatedTokens: 0, unallocatedAttempts: 0 }, recommendations: [], warnings: [], requestId: null, planner: null } };
const attempt: GoalStepAttempt = { id: "t1", runId: "r1", goalId: "g1", planVersion: 3, definitionVersion: 2, stepId: "etapa-1", attempt: 1, state: "failed", provider: "claude", model: "haiku",
  estimatedTokens: 50_000, tokens: 9_293, durationMs: 5_000, executionId: null, failure: "O agente parou.", checks: null, startedAt: at, answeredAt: at, finishedAt: at };
const run = { id: "r1", goalId: "g1", planVersion: 3, definitionVersion: 2, status: "paused" as const, reason: null, startedAt: at, endedAt: at };

interface Facts { goal: Goal; plan?: Partial<GoalPlanView>; run?: Partial<GoalRunView>; approvals?: GoalApprovalView[] }
function setup(facts: Facts, extra: Partial<GoalClient> = {}, goalId: string | null = "g1", host: Partial<ControlRoomClient> = {}) {
  const state = { ...facts };
  let stream: GoalStreamOptions | undefined;
  const approved = ["ready", "running", "paused", "blocked"].includes(facts.goal.status);
  const plan = (): GoalPlanView => ({ goal: state.goal, record, obsolete: false, analysis, permissions: null, planning: false,
    approval: approved ? { goalId: "g1", planVersion: 3, definitionVersion: 2, goalRevision: 7, decision: "approved", reason: null, at } : null, ...state.plan });
  const view = (): GoalRunView => ({ goal: state.goal, run: null, active: false, next: null, attempts: [], decisions: [], reviews: [], worktrees: [], checkpoint: null, changes: [], approvals: [], night: null, ...state.run });
  const api = {
    list: vi.fn(async () => [state.goal]),
    get: vi.fn(async () => ({ goal: state.goal, archived: false, limitReached: null, referenceIssue: null, autonomy: null, permissions: null })),
    plan: vi.fn(async () => plan()), run: vi.fn(async () => view()), approvals: vi.fn(async () => state.approvals ?? []),
    quotaResume: vi.fn(async () => ({ goalId: "g1", state: "none", provider: null, expiresAt: null, nextCheckAt: null, reason: null, runId: null })),
    compatibility: vi.fn(async () => []),
    create: vi.fn(async () => state.goal), savePlan: vi.fn(async () => plan()), generatePlan: vi.fn(async () => plan()), decidePlan: vi.fn(async () => plan()),
    start: vi.fn(async () => run), resume: vi.fn(async () => run), retry: vi.fn(async () => run), pause: vi.fn(async () => view()), cancelRun: vi.fn(async () => view()),
    replan: vi.fn(async () => state.goal), review: vi.fn(async () => view()), decideApproval: vi.fn(async () => state.approvals![0]!),
    streamEvents: vi.fn((_id: string, options: GoalStreamOptions) => {
      stream = options;
      return new Promise<void>((_resolve, reject) => { options.signal.addEventListener("abort", () => reject(new Error("aborted"))); });
    }),
    ...extra
  };
  const view$ = render(<GoalsPage client={{ ...host, goals: api } as unknown as ControlRoomClient} goalId={goalId} projects={[project]} providers={[claude]} revision={0} />);
  return { api, state, user: userEvent.setup(), stream: () => stream!, unmount: view$.unmount };
}
afterEach(() => { window.location.hash = ""; });

it("reads the goal of the address", () => {
  expect(goalRoute("#/goals/a%2Fb")).toBe("a/b");
  expect(goalRoute("#/goals")).toBeNull();
  expect(goalRoute("#/goals/%E0%A4%A")).toBeNull();
});

it("lists the goals and shows that a running one waits for an approval", async () => {
  const { api } = setup({ goal: goalOf("running"), run: { approvals: [{} as GoalRunView["approvals"][number]] } }, {}, null);
  const card = within(await screen.findByRole("article", { name: "Meta: Guia de instalação" }));
  expect(card.getByText("Em execução")).toBeInTheDocument();
  expect(card.getByText(/1 ação\(ões\) aguardando/)).toBeInTheDocument();
  expect(card.getByRole("link", { name: "Guia de instalação" })).toHaveAttribute("href", "#/goals/g1");
  expect(api.list).toHaveBeenCalledWith(expect.objectContaining({ statuses: expect.not.arrayContaining(["completed"]) }));
});

it("creates a draft that only reads, with every limit", async () => {
  const { api, user } = setup({ goal: goalOf("draft") }, {}, null);
  await user.click(screen.getByRole("button", { name: "Nova meta" }));
  const form = within(screen.getByRole("form", { name: "Nova meta" }));
  await user.type(form.getByLabelText("Título"), "Riscos");
  await user.type(form.getByLabelText("Objetivo"), "Listar os riscos");
  await user.type(form.getByLabelText("Critério 1: o que precisa ser verdade"), "Lista conferida");
  await user.click(form.getByRole("button", { name: "Criar rascunho" }));
  expect(await form.findByRole("alert")).toHaveTextContent("Escolha ao menos um provedor");
  expect(api.create).not.toHaveBeenCalled();
  await user.click(form.getByRole("checkbox", { name: "Claude Code" }));
  await user.click(form.getByRole("button", { name: "Criar rascunho" }));
  await waitFor(() => expect(api.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    title: "Riscos", objective: "Listar os riscos", projectId: "p1", areaIds: [], allowedProviders: ["claude"], permissions: { preset: "reading" }, autonomyProfile: "supervised",
    criteria: [{ id: "criterio-1", description: "Lista conferida", kind: "operator_review" }], limits: expect.objectContaining({ maxTokens: 200_000, maxAttempts: 10, maxStepsWithoutProgress: 3 })
  })));
  await waitFor(() => expect(window.location.hash).toBe("#/goals/g1"));
});

it("writes a manual plan over the revision that was open", async () => {
  const { api, user } = setup({ goal: goalOf("planning"), plan: { record: null, analysis: null } });
  await user.click(await screen.findByRole("button", { name: "Escrever plano" }));
  const form = within(screen.getByRole("form", { name: "Editar plano" }));
  await user.type(form.getByLabelText("Resumo do plano"), "Ler e listar");
  await user.type(form.getByLabelText("Etapa 1: título"), "Ler");
  await user.type(form.getByLabelText("Etapa 1: instruções"), "Leia o projeto");
  await user.click(form.getByRole("button", { name: "Salvar versão" }));
  await waitFor(() => expect(api.savePlan).toHaveBeenCalledExactlyOnceWith("g1", { expectedRevision: 7, previousVersion: null, plan: { summary: "Ler e listar", steps: [expect.objectContaining({
    id: "etapa-1", title: "Ler", description: "Ler", goalCriterionIds: ["criterio-1"], permissions: { create: false, edit: false, targets: [] } })] } }));
  expect(await screen.findByText(/Versão salva/)).toBeInTheDocument();
  expect(api.generatePlan).not.toHaveBeenCalled();
});

it("only asks for an automatic plan after the cost and the replacement are confirmed", async () => {
  const { api, user } = setup({ goal: goalOf("planning") });
  await user.click(await screen.findByRole("button", { name: "Gerar com IA" }));
  const dialog = within(screen.getByRole("dialog", { name: "Gerar plano com IA" }));
  const send = dialog.getByRole("button", { name: "Enviar pedido" });
  expect(send).toBeDisabled();
  await user.click(dialog.getByRole("checkbox", { name: /consome a minha cota/ }));
  expect(send).toBeDisabled();
  await user.click(dialog.getByRole("checkbox", { name: /sobre o plano que escrevi/ }));
  await user.click(send);
  await waitFor(() => expect(api.generatePlan).toHaveBeenCalledExactlyOnceWith("g1", { requestId: expect.stringMatching(uuid), expectedRevision: 7, confirmExternal: true,
    ceiling: { maxTokens: 30_000, maxDurationMinutes: 5 }, replaceManualPlan: true }));
});

it("approves the exact version on screen without starting it", async () => {
  const { api, user } = setup({ goal: goalOf("waiting_approval") });
  await user.click(await screen.findByRole("button", { name: "Aprovar versão 3" }));
  const dialog = within(screen.getByRole("dialog", { name: "Aprovar a versão 3" }));
  expect(dialog.getByText(/Aprovar não inicia nada/)).toBeInTheDocument();
  await user.click(dialog.getByRole("button", { name: "Aprovar plano" }));
  await waitFor(() => expect(api.decidePlan).toHaveBeenCalledExactlyOnceWith("g1", { expectedRevision: 7, planVersion: 3, definitionVersion: 2, decision: "approved" }));
  expect(api.start).not.toHaveBeenCalled();
});

it("starts only with the cost confirmed and repeats the same request when the answer was lost", async () => {
  const start = vi.fn<GoalClient["start"]>().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue(run);
  const { user } = setup({ goal: goalOf("ready"), run: { next: { action: "send", stepId: "etapa-1" } } }, { start });
  await user.click(await screen.findByRole("button", { name: "Iniciar" }));
  const dialog = within(screen.getByRole("dialog", { name: "Iniciar execução" }));
  const confirm = dialog.getByRole("button", { name: "Iniciar execução" });
  expect(confirm).toBeDisabled();
  await user.click(dialog.getByRole("checkbox", { name: /podem consumir a minha cota/ }));
  await user.click(confirm);
  expect(await dialog.findByRole("alert")).toHaveTextContent("Failed to fetch");
  await user.click(confirm);
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  const [first, second] = start.mock.calls.map(([, input]) => input);
  expect(first).toEqual({ requestId: expect.stringMatching(uuid), expectedRevision: 7, planVersion: 3, definitionVersion: 2, confirmExternal: true });
  expect(second).toEqual(first);
});

const memoryOf = (id: string, areaId: string | null) => ({ id, projectId: "p1", areaId, kind: "decision" as const, text: `Texto ${id}`, status: "approved" as const, version: 2, sources: [], createdAt: at, updatedAt: at });
const planOf = (...steps: GoalStep[]): Partial<GoalPlanView> => ({ record: { ...record, plan: { ...record.plan, steps } } });

it("sends only the memories chosen for each step, in its own scope, after confirming that exact choice", async () => {
  const listUsableMemories = vi.fn(async (_project: string, areaId: string | null) => [memoryOf(areaId ? "m-area" : "m-projeto", areaId)]);
  const { api, user } = setup({ goal: goalOf("ready"), run: { next: { action: "send", stepId: "etapa-1" } }, plan: planOf(step, { ...step, id: "etapa-2", title: "Revisar guia", areaIds: ["a1"] }) }, {}, "g1", { listUsableMemories });
  await user.click(await screen.findByRole("button", { name: "Iniciar" }));
  const dialog = within(screen.getByRole("dialog", { name: "Iniciar execução" }));
  expect(listUsableMemories).not.toHaveBeenCalled();
  await user.click(dialog.getByRole("button", { name: "Memórias para Escrever guia (0)" }));
  const own = await dialog.findByRole("checkbox", { name: /Texto m-projeto/ });
  await user.click(dialog.getByRole("button", { name: "Memórias para Revisar guia (0)" }));
  const area = await dialog.findByRole("checkbox", { name: /Texto m-area/ });
  expect(listUsableMemories.mock.calls).toEqual([["p1", null], ["p1", "a1"]]);
  for (const box of dialog.getAllByRole("checkbox")) expect(box).not.toBeChecked();

  await user.click(area);
  await user.click(dialog.getByRole("checkbox", { name: /consumir a minha cota/ }));
  const confirm = dialog.getByRole("button", { name: "Iniciar execução" });
  expect(confirm).toBeDisabled();
  await user.click(dialog.getByRole("checkbox", { name: /envio de 1 memória/ }));
  expect(confirm).toBeEnabled();
  // Another choice drops the confirmation of the previous one.
  await user.click(own);
  expect(dialog.getByRole("checkbox", { name: /envio de 2 memória/ })).not.toBeChecked();
  expect(confirm).toBeDisabled();
  await user.click(own);
  await user.click(confirm);
  await waitFor(() => expect(api.start).toHaveBeenCalledExactlyOnceWith("g1", { requestId: expect.stringMatching(uuid), expectedRevision: 7, planVersion: 3, definitionVersion: 2, confirmExternal: true,
    memories: [{ stepId: "etapa-2", id: "m-area", version: 2 }] }));
});

it("resumes without memories unless they are chosen again, and only offers them to steps still to be sent", async () => {
  const listUsableMemories = vi.fn(async () => [memoryOf("m1", null)]);
  const { api, user } = setup({ goal: goalOf("paused"), run: { run, next: { action: "verify", stepId: "etapa-2", attemptId: "t1" } },
    plan: planOf({ ...step, status: "completed" }, { ...step, id: "etapa-2", title: "Revisar guia" }, { ...step, id: "etapa-3", title: "Publicar guia" }) }, {}, "g1", { listUsableMemories });
  await user.click(await screen.findByRole("button", { name: "Retomar" }));
  const dialog = within(screen.getByRole("dialog", { name: "Retomar execução" }));
  expect(dialog.getAllByRole("button", { name: /^Memórias para/ }).map(({ textContent }) => textContent)).toEqual(["Memórias para Publicar guia (0)"]);
  await user.click(dialog.getByRole("checkbox", { name: /consumir a minha cota/ }));
  await user.click(dialog.getByRole("button", { name: "Retomar execução" }));
  await waitFor(() => expect(api.resume).toHaveBeenCalledExactlyOnceWith("g1", expect.not.objectContaining({ memories: expect.anything() })));
  expect(listUsableMemories).not.toHaveBeenCalled();
});

it("says which step has no criterion instead of sending the plan", async () => {
  const { api, user } = setup({ goal: goalOf("planning"), plan: { record: null, analysis: null } });
  await user.click(await screen.findByRole("button", { name: "Escrever plano" }));
  const form = within(screen.getByRole("form", { name: "Editar plano" }));
  await user.type(form.getByLabelText("Resumo do plano"), "Ler");
  await user.type(form.getByLabelText("Etapa 1: título"), "Ler");
  await user.type(form.getByLabelText("Etapa 1: instruções"), "Leia");
  await user.click(form.getByRole("checkbox", { name: "Guia conferido" }));
  await user.click(form.getByRole("button", { name: "Salvar versão" }));
  expect(await form.findByRole("alert")).toHaveTextContent("Etapa 1: marque um critério");
  expect(api.savePlan).not.toHaveBeenCalled();
  await user.click(form.getByRole("button", { name: "Descartar edição" }));
  expect(screen.getByRole("heading", { name: "Guia de instalação" })).toHaveFocus();
});

it("keeps the focus when the last page of the records arrives", async () => {
  const item = (sequence: number) => ({ sequence, at, moment: "step_sending", phase: "after", stepId: null, send: null, reason: null, progress: { completed: 0, total: 1 }, usage: { tokens: 0 } });
  const checkpoints = vi.fn(async (_id: string, { after = 0 }: { after?: number } = {}) => after ? { items: [item(2)], next: null } : { items: [item(1)], next: 1 });
  const { user } = setup({ goal: goalOf("paused"), run: { run } }, { checkpoints } as unknown as Partial<GoalClient>);
  const details = (await screen.findByText("Checkpoints")).closest("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
  await user.click(await within(details).findByRole("button", { name: "Carregar mais" }));
  expect(await within(details).findByText("Fim dos registros: 2 carregados.")).toHaveFocus();
  expect(within(details).queryByRole("button", { name: "Carregar mais" })).not.toBeInTheDocument();
});

it("asks for someone to follow a night goal", async () => {
  const goal = goalOf("ready");
  goal.definition.permissions = { preset: "night" };
  const { api, user } = setup({ goal, run: { next: { action: "send", stepId: "etapa-1" } } });
  expect(await screen.findByText(/execução desacompanhada continua desligada/)).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Iniciar" }));
  const dialog = within(screen.getByRole("dialog"));
  await user.click(dialog.getByRole("checkbox", { name: /consumir a minha cota/ }));
  expect(dialog.getByRole("button", { name: "Iniciar execução" })).toBeDisabled();
  await user.click(dialog.getByRole("checkbox", { name: /Vou acompanhar/ }));
  await user.click(dialog.getByRole("button", { name: "Iniciar execução" }));
  await waitFor(() => expect(api.start).toHaveBeenCalledWith("g1", expect.objectContaining({ confirmAttended: true })));
});

it("repeats a step only with its attempt and the outside change confirmed", async () => {
  const digest = "a".repeat(64);
  const { api, user } = setup({ goal: goalOf("paused", { statusReason: "A etapa falhou." }), run: { run, attempts: [attempt], next: { action: "retry", stepId: "etapa-1", attemptId: "t1" },
    worktrees: [{ directoryId: "d1", path: "C:/dados/goal-worktrees/g1", branch: "eleazar/meta-guia", baseCommit: "b".repeat(40), sourceDirty: true, createdAt: at, issue: null }],
    changes: [{ directoryId: "d1", digest, foundAt: at }] } });
  const worktrees = within(await screen.findByRole("region", { name: "Worktrees" }));
  expect(worktrees.getByText("eleazar/meta-guia")).toBeInTheDocument();
  expect(worktrees.getByText(/mudanças sem commit/)).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Repetir etapa" }));
  const dialog = within(screen.getByRole("dialog"));
  const confirm = dialog.getByRole("button", { name: "Repetir etapa" });
  for (const box of dialog.getAllByRole("checkbox")) {
    expect(confirm).toBeDisabled();
    await user.click(box);
  }
  await user.click(confirm);
  await waitFor(() => expect(api.retry).toHaveBeenCalledWith("g1", expect.objectContaining({ retryAttemptId: "t1", acceptChanges: [digest], confirmResume: true })));
  expect(api.resume).not.toHaveBeenCalled();
});

it("decides one action with the fingerprint of the content on screen", async () => {
  const approval: GoalApprovalView = { id: "a1", goalId: "g1", runId: "r1", attemptId: "t1", stepId: "etapa-1", toolCallId: "c1", action: "create", path: "docs/guia.md", planVersion: 3, definitionVersion: 2, goalRevision: 7,
    contentDigest: "c", fingerprint: "f1", requestedAt: at, expiresAt: at, outcome: null, decisionRequestId: null, reason: null, decidedAt: null,
    change: { state: "available", before: null, after: "<b>Olá</b>", replaceAll: false, truncated: false } };
  const { api, user } = setup({ goal: goalOf("running"), run: { run: { ...run, status: "running" }, active: true, approvals: [approval] }, approvals: [approval] });
  const card = within(await screen.findByRole("article", { name: "Aprovação: criar docs/guia.md" }));
  expect(card.getByText("<b>Olá</b>")).toBeInTheDocument();
  await user.click(card.getByRole("button", { name: "Permitir uma vez: criar docs/guia.md" }));
  await waitFor(() => expect(api.decideApproval).toHaveBeenCalledExactlyOnceWith("g1", "a1", { requestId: expect.stringMatching(uuid), fingerprint: "f1", decision: "allow_once" }));
});

it("needs a reason to answer for the host and does not offer to resume before it", async () => {
  const { api, user } = setup({ goal: goalOf("paused"), run: { run, next: { action: "verify", stepId: "etapa-1", attemptId: "t1" },
    decisions: [{ attemptId: "t1", stepId: "etapa-1", source: "goal", criterionId: "criterio-1", description: "Testes passam", kind: "command", hostIssue: "Comandos não rodam." }] } });
  const card = within(await screen.findByRole("group", { name: "Critério: Testes passam" }));
  expect(screen.queryByRole("button", { name: "Retomar" })).not.toBeInTheDocument();
  expect(card.getByRole("button", { name: /Aceitar/ })).toBeDisabled();
  await user.type(card.getByLabelText("O que você conferiu"), "Rodei aqui");
  await user.click(card.getByRole("button", { name: /Aceitar/ }));
  await waitFor(() => expect(api.review).toHaveBeenCalledExactlyOnceWith("g1", { requestId: expect.stringMatching(uuid), expectedRevision: 7, attemptId: "t1", source: "goal", criterionId: "criterio-1", accepted: true, reason: "Rodei aqui" }));
});

it("offers only another plan when the send is uncertain", async () => {
  const { api, user } = setup({ goal: goalOf("paused"), run: { run, attempts: [attempt], next: { action: "replan", stepId: "etapa-1", attemptId: "t1", reason: "O envio é incerto." } } });
  await user.click(await screen.findByRole("button", { name: "Replanejar" }));
  expect(screen.queryByRole("button", { name: "Retomar" })).not.toBeInTheDocument();
  const dialog = within(screen.getByRole("dialog", { name: "Replanejar" }));
  expect(dialog.getByRole("button", { name: "Voltar ao planejamento" })).toBeDisabled();
  await user.type(dialog.getByLabelText("Motivo"), "Envio incerto");
  await user.click(dialog.getByRole("button", { name: "Voltar ao planejamento" }));
  await waitFor(() => expect(api.replan).toHaveBeenCalledExactlyOnceWith("g1", 7, "Envio incerto"));
});

it("reads the state again after an event, pauses, and closes the stream on leaving", async () => {
  const { api, state, user, stream, unmount } = setup({ goal: goalOf("running"), run: { run: { ...run, status: "running" }, active: true } });
  await user.click(await screen.findByRole("button", { name: "Pausar" }));
  expect(api.pause).toHaveBeenCalledExactlyOnceWith("g1");
  state.goal = goalOf("completed");
  state.run = { run: { ...run, status: "completed" } };
  act(() => stream().onEvent({ id: "g1:4", sequence: 4, runId: "r1", attemptId: null, stepId: null, kind: "run_ended", reason: null, at }));
  expect(await screen.findByText("Concluída")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Pausar" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Arquivar" })).toBeInTheDocument();
  const { signal } = stream();
  unmount();
  expect(signal.aborted).toBe(true);
});

it("reconnects from the last event and says that the connection dropped", async () => {
  let calls = 0;
  const streamEvents = vi.fn<GoalClient["streamEvents"]>((_id, options) => {
    calls += 1;
    if (calls > 1) return new Promise(() => undefined);
    options.onEvent({ id: "g1:9", sequence: 9, runId: "r1", attemptId: null, stepId: null, kind: "run_started", reason: null, at });
    return Promise.reject(new TypeError("Failed to fetch"));
  });
  setup({ goal: goalOf("running"), run: { run: { ...run, status: "running" }, active: true } }, { streamEvents });
  expect(await screen.findByText(/conexão com os eventos caiu/)).toBeInTheDocument();
  await waitFor(() => expect(streamEvents).toHaveBeenCalledTimes(2), { timeout: 3_000 });
  expect(streamEvents.mock.calls[1]![1].afterId).toBe("g1:9");
});
