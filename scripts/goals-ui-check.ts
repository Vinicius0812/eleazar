import { randomUUID } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { builtInProviders } from "../src/adapters/built-in-providers.js";
import { runGit } from "../src/adapters/git-runner.js";
import { createGoalExecution } from "../src/control-room/goal-execution.js";
import { LocalGoalPlanService } from "../src/control-room/goal-plans.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import { HostMaintenance } from "../src/control-room/host-maintenance.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import type { ProviderStatusService } from "../src/control-room/provider-status.js";
import { taskKinds, type AgentAdapter } from "../src/core/contracts.js";
import { GitWorktreeProvisioner } from "../src/core/git-worktree-provisioner.js";
import type { GoalCriterion } from "../src/core/goal-types.js";
import { ProviderRegistry } from "../src/core/provider-registry.js";
import type { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const area = "docs";
const model = "sintetico";
const proposal = "# Pedido\n\nTexto sintético que espera a sua decisão.\n";
const answerText = "Conferi a base sintética em base.md.";
const delivered = { "guia.md": "# Guia\n\nTexto sintético da entrega.\n", "notas.md": "Notas sintéticas.\n" };
const deliveredFile = `${area}/guia.md`;

const areaName = "Documentação";
const reviewText = "A resposta descreve a base.";
const memoryTexts = { usable: "Escreva os guias em português.", otherScope: "Memória sintética do projeto inteiro.", pending: "Memória sintética ainda sem revisão." };
/** One decision for each variant of each engine: four and two. */
const decisionCount = 8;
const archiveCount = 120;
const historySteps = 20;
/** Limits of the interface: goals in a list, and records in a page. */
const [listLimit, pageSize] = [100, 50];

/** What the panel may write here: registration, manual plans, decisions and the preview of a delivery. Nothing that starts, resumes, plans with a model or answers an agent. */
export const goalPanelPosts = /^\/api\/control-room\/goals(?:\/[^/]+(?:\/(?:cancel|planning|plans|plans\/decision|execution\/review|delivery\/preview))?)?$/;

interface Sample { title: string; criterion: GoalCriterion; files: Record<string, string>; /** The write waits for the operator. */ asks: boolean; steps?: number }
export interface GoalsView {
  name: "lista" | "aprovacao" | "decisao" | "entrega" | "historico" | "registros" | "painel" | "criterio"; hash: string; ready: string;
  /** Goals waiting for one decision. Each check takes its own. */
  decisions?: Array<{ hash: string; title: string }>;
}

/** Goals made by the real engine over a disposable repository and an agent that is only a function. */
export async function prepareGoals(store: SqliteControlRoomStore, root: string) {
  const [repository, hooks] = [join(root, "repositorio"), join(root, "sem-hooks")];
  for (const folder of [join(repository, area), hooks]) await mkdir(folder, { recursive: true });
  await writeFile(join(repository, area, "base.md"), "Base sintética.\n");
  await runGit(repository, ["init", "--quiet", `--template=${hooks}`]);
  // Before anything is added: Git must be answering about the repository created above, and not about one around it.
  if (await realpath((await runGit(repository, ["rev-parse", "--show-toplevel"])).trim()) !== await realpath(repository)) throw new Error("O Git respondeu por outro repositório.");
  for (const [name, value] of [["user.name", "Validação"], ["user.email", "validacao@example.invalid"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"], ["core.hooksPath", hooks]] as const) {
    await runGit(repository, ["config", name, value]);
  }
  await runGit(repository, ["add", "."]);
  await runGit(repository, ["commit", "--quiet", "-m", "base"]);

  const service = createLocalControlRoomService(store);
  const project = service.registerProject({ name: "Projeto sintético", path: repository });
  const areaId = new ProjectAreas(service).create(project.id, project.directories[0]!.id, area, areaName).id;
  store.saveAutonomy(project.id, { profile: "automatic", rules: {}, paths: [] });
  const at = new Date().toISOString();
  const memory = (text: string, scope: string | null, status: "approved" | "pending") => ({ id: randomUUID(), projectId: project.id, areaId: scope, kind: "convention" as const, text, status, version: 1, createdAt: at, updatedAt: at,
    sources: [{ conversationId: "sintetica", coordinationId: "sintetica", runId: "sintetica", revision: 1, subtaskId: "sintetica", title: "Origem sintética", files: [] }] });
  store.createProjectMemories([memory(memoryTexts.usable, areaId, "approved"), memory(memoryTexts.otherScope, null, "approved"), memory(memoryTexts.pending, areaId, "pending")]);

  const descriptor = builtInProviders().find((item) => item.descriptor.id === "claude")!.descriptor;
  const provider = descriptor.id;
  let current: Sample | null = null;
  let runs = 0;
  const adapter: AgentAdapter = {
    provider, supportedTasks: new Set(taskKinds),
    health: async () => ({ provider, available: true, authenticated: true, version: "0", detail: "sintético" }),
    verify: async () => ({ provider, connected: true, authenticated: true, detail: "sintético", models: [{ id: model, name: "Sintético" }], defaultModel: model, checkedAt: new Date().toISOString() }),
    run: async (request) => {
      runs += 1;
      for (const [name, content] of Object.entries(current!.files)) {
        const target = join(request.cwd, name);
        const toolCallId = randomUUID();
        if (current!.asks) {
          await request.onWriteReview!({ sessionId: "sintetica", toolCallId, title: "Criar arquivo", toolKind: "edit", locations: [target],
            change: { digest: "d".repeat(64), before: null, after: content, replaceAll: false }, options: [{ id: "once", name: "Permitir", kind: "allow_once" }] });
          // Nobody approves during the validation: it only ends when the validation does.
          return { provider, status: "error", response: "", durationMs: 1 };
        }
        const refused = request.guardWrite!({ toolCallId, path: target }, "check") ?? request.guardWrite!({ toolCallId, path: target }, "approve");
        if (refused) throw new Error(refused);
        await writeFile(target, content);
      }
      return { provider, status: "success", response: answerText, durationMs: 4_200, usage: { total: 1_250 } };
    }
  };
  const registry = new ProviderRegistry([{ descriptor, adapter }]);
  const providers = () => [provider];
  // A fixed answer: the real service would look for the CLIs, the accounts and the releases.
  const statuses = async () => [{ provider, label: descriptor.label, available: true, authenticated: true, version: "0", detail: "sintético", executable: null, installations: [], supportedTasks: [...taskKinds],
    transport: descriptor.transport, roles: descriptor.roles, login: { command: "", hint: "" }, preferences: { enabled: true, automatic: true, executablePath: null, defaultModel: null }, verification: null, fetchedAt: at,
    usage: { source: "eleazar_executions", usedPercent: null, resetAt: null, windowDurationMins: null, totalTokens: 0, lifetimeTokens: null, todayTokens: null } }];
  const providerStatus = { list: statuses, listForSetup: statuses } as unknown as ProviderStatusService;
  const goals = new LocalGoalService({ store: store.goals, service, providers });
  const plans = new LocalGoalPlanService({ goals, store: store.goals, service, providers });
  const execution = createGoalExecution({ goals, plans, store: store.goals, runs: store.goalRuns, service, registry, consumption: store.consumption, quota: () => null,
    routing: { previewRouting: async () => { throw new Error("A validação não usa o Automático."); } }, approvals: "operator", audit: store.goalActions,
    // Longer than any validation, so the request stays on screen.
    approvalTimeoutMs: 6 * 3_600_000, isolation: { store: store.goalWorktrees, git: runGit, provisioner: new GitWorktreeProvisioner(join(root, "goal-worktrees"), runGit) } });

  const present = ({ title, criterion, files, asks, steps = 1 }: Sample): string => {
    const writes = Object.keys(files).length > 0;
    const single = steps === 1;
    const draft = goals.create({ title, objective: "Objetivo sintético para conferir o painel.", projectId: project.id, areaIds: [areaId], priority: "normal", criteria: [criterion],
      limits: { deadline: new Date(Date.now() + 2 * 86_400_000).toISOString(), maxTokens: 40_000 + steps * 10_000, maxAttempts: 3 + steps * 2, maxStepsWithoutProgress: 3 },
      allowedProviders: [provider], routingStrategy: "balanced", autonomyProfile: asks ? "supervised" : "automatic", permissions: { preset: asks ? "supervised" : "development" } });
    const { revision } = plans.move(draft.id, "planning", { expectedRevision: draft.revision });
    plans.save(draft.id, { expectedRevision: revision, previousVersion: null, plan: { summary: "Plano sintético", steps: Array.from({ length: steps }, (_item, index) => ({
      id: single ? "etapa" : `etapa-${index + 1}`, title: single ? `Etapa de ${title.toLowerCase()}` : `Leitura ${index + 1}`, description: "Descrição sintética.",
      instructions: single ? "Instruções sintéticas." : `Instruções sintéticas ${index + 1}.`, projectId: project.id, areaIds: [areaId], dependsOn: index ? [`etapa-${index}`] : [], goalCriterionIds: [criterion.id], criteria: [],
      suggested: { provider, model }, estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: 10_000, maxDurationMinutes: single ? 720 : 10, maxAttempts: 2 },
      permissions: { create: writes, edit: false, targets: Object.keys(files).map((path) => ({ areaId, directoryId: null, path })) }, priority: "normal" })) } });
    return draft.id;
  };
  const start = (id: string, sample: Sample) => {
    plans.decide(id, { expectedRevision: goals.get(id).revision, planVersion: 1, definitionVersion: 1, decision: "approved" });
    current = sample;
    execution.controls.start(id, { requestId: randomUUID(), expectedRevision: goals.get(id).revision, planVersion: 1, definitionVersion: 1, confirmExternal: true });
  };
  const file = (id: string, path: string): GoalCriterion => ({ id, description: "O arquivo foi criado.", kind: "file", directoryId: null, path: `${area}/${path}`, expectation: "exists" });
  const samples = {
    history: { title: "Ler em muitas etapas", criterion: file("historico", "base.md"), files: {}, asks: false, steps: historySteps },
    delivery: { title: "Escrever o guia", criterion: file("guia", "guia.md"), files: delivered, asks: false },
    decision: { title: "Conferir a base", criterion: { id: "base", description: reviewText, kind: "operator_review" }, files: {}, asks: false },
    plan: { title: "Revisar o plano", criterion: { id: "revisao", description: "O plano foi revisado.", kind: "operator_review" }, files: {}, asks: false },
    approval: { title: "Criar o pedido", criterion: file("pedido", "pedido.md"), files: { "pedido.md": proposal }, asks: true }
  } satisfies Record<string, Sample>;

  const close = () => execution.executor.closeAll();
  try {
    // First, so that they are the oldest ones and the list has to leave some out.
    for (let index = 1; index <= archiveCount; index += 1) {
      const { id, revision } = goals.create({ title: `Meta antiga ${index}`, objective: "Histórico sintético.", projectId: project.id, areaIds: [areaId], priority: "low", criteria: [{ id: "antigo", description: "Conferido.", kind: "operator_review" }],
        limits: { deadline: new Date(Date.now() + 86_400_000).toISOString(), maxTokens: 1_000, maxAttempts: 1, maxStepsWithoutProgress: 1 }, allowedProviders: [provider], routingStrategy: "balanced", autonomyProfile: "supervised",
        permissions: { preset: "reading" } });
      goals.cancel(id, revision, "Encerrada no histórico sintético.");
    }
    const ids = { history: present(samples.history), delivery: present(samples.delivery), decision: present(samples.decision), plan: present(samples.plan), approval: present(samples.approval) };
    const waiting = Array.from({ length: decisionCount }, (_item, index): Sample => ({ ...samples.decision, title: `Decidir no painel ${index + 1}` })).map((sample) => ({ sample, id: present(sample) }));
    for (const { id, sample } of [...(["history", "delivery", "decision"] as const).map((name) => ({ id: ids[name], sample: samples[name] as Sample })), ...waiting]) {
      start(id, sample);
      await execution.executor.settled(id);
    }
    // Last: only one goal runs at a time, and this one keeps waiting.
    start(ids.approval, samples.approval);
    const pending = () => execution.approvals!.list(ids.approval).some(({ outcome, change }) => outcome === null && change.state === "available");
    for (const limit = Date.now() + 30_000; !pending() && execution.executor.hasActive() && Date.now() < limit;) await delay(50);
    const status = (name: keyof typeof ids) => goals.get(ids[name]).status;
    if (status("history") !== "completed" || waiting.some(({ id }) => goals.get(id).status !== "paused") || status("delivery") !== "completed" || status("decision") !== "paused" || status("plan") !== "waiting_approval" || status("approval") !== "running" || !pending()) {
      throw new Error(`As metas sintéticas não chegaram ao estado esperado: ${Object.values(ids).map((id) => `${goals.get(id).status} (${goals.get(id).statusReason ?? "sem motivo"})`).join(", ")}.`);
    }
    const worktree = store.goalWorktrees.listGoalWorktrees(ids.delivery)[0]!;
    // Counts every run, also of the goals that the panel creates later: none of them may start.
    const started = () => store.goals.listGoals({ limit: 500 }).reduce((sum, { id }) => sum + store.goalRuns.listGoalRuns(id).length, 0);
    const state = async () => JSON.stringify([Object.values(ids).map((id) => [goals.get(id).revision, goals.get(id).status]), pending(), runs, started(),
      await runGit(worktree.path, ["rev-parse", "HEAD"]), await runGit(worktree.path, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all"])]);
    const before = await state();
    const detail = (name: GoalsView["name"], id: string, title: string): GoalsView => ({ name, hash: `#/goals/${encodeURIComponent(id)}`,
      ready: `document.querySelector(".goals-page h2")?.textContent === ${JSON.stringify(title)} && Boolean(document.querySelector("#goal-progress"))` });
    // At least: a check that stopped halfway may have left its own goal open.
    const list = (name: GoalsView["name"]): GoalsView => ({ name, hash: "#/goals", ready: `document.querySelectorAll('.goals-page article[aria-label^="Meta: "]').length >= ${3 + decisionCount}` });
    const decisions = waiting.map(({ id, sample }) => ({ hash: `#/goals/${encodeURIComponent(id)}`, title: sample.title }));
    const views: GoalsView[] = [
      list("lista"), detail("aprovacao", ids.approval, samples.approval.title), detail("decisao", ids.decision, samples.decision.title), detail("entrega", ids.delivery, samples.delivery.title),
      list("historico"), detail("registros", ids.history, samples.history.title), list("painel"), { ...list("criterio"), decisions }
    ];
    return { services: { service, providers: providerStatus, host: new HostMaintenance({ goals: true }), goals, goalPlans: plans, goalExecution: execution }, ids, decisions, views, close,
      /** Checked after every page: the goals of reference stay as they were, and no run or prompt appears anywhere. */
      traces: async () => await state() === before ? "" : "as metas de referência, a worktree ou a branch mudaram, ou houve uma execução" };
  } catch (error) { await close(); throw error; }
}

/** What the validation offers to the checks of one page. */
export interface PageDriver {
  evaluate<T>(expression: string): Promise<T>;
  send<T>(method: string, params?: object): Promise<T>;
  waitFor(expression: string, what: string): Promise<void>;
  capture(name: string): Promise<string>;
}
export interface PageCheck { name: string; problems: string[] }

const keys = { Tab: [9, ""], Enter: [13, "\r"], Space: [32, " "], Escape: [27, ""], ArrowDown: [40, ""] } as const;
async function press(page: PageDriver, name: keyof typeof keys): Promise<void> {
  const [windowsVirtualKeyCode, text] = keys[name];
  const event = { key: name === "Space" ? " " : name, code: name, windowsVirtualKeyCode };
  await page.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...event, ...(text ? { text, unmodifiedText: text } : {}) });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
}
const fromTop = `(() => { const page = document.querySelector(".goals-page"); page.tabIndex = -1; page.focus({ preventScroll: true }); })()`;
/** The name of a control, close to the accessible one: its label, without what is typed or chosen inside it, or its text. */
const nameOf = `((item) => (item.getAttribute("aria-label") || (item.labels && item.labels.length ? [...item.labels[0].childNodes].filter((node) => !(node.nodeType === 1 && node.matches("textarea, select, .select"))).map((node) => node.textContent).join("") : "")
  || item.textContent || item.tagName).trim())`;
/** From the top of the page, or of the open dialog, only with Tab, until the control that has this name. `group`: the name of the group around it. */
async function reach(page: PageDriver, name: string, { prefix = false, group }: { prefix?: boolean; group?: string } = {}): Promise<void> {
  await page.evaluate(fromTop);
  const found = `(() => { const item = document.activeElement; const name = ${nameOf}(item);
    return ${prefix ? `name.startsWith(${JSON.stringify(name)})` : `name === ${JSON.stringify(name)}`}${group ? ` && item.closest('[role="group"]')?.getAttribute("aria-label") === ${JSON.stringify(group)}` : ""}; })()`;
  for (let turn = 0; turn < 150; turn += 1) {
    await press(page, "Tab");
    if (await page.evaluate<boolean>(found)) return;
  }
  throw new Error(`O teclado não alcançou "${name}".`);
}
async function activate(page: PageDriver, name: string): Promise<void> { await reach(page, name); await press(page, "Enter"); }
async function mark(page: PageDriver, name: string, group?: string): Promise<void> { await reach(page, name, { prefix: true, ...(group ? { group } : {}) }); await press(page, "Space"); }
/** Replaces what the field has, as someone who selects everything and types. */
async function fill(page: PageDriver, name: string, text: string): Promise<void> {
  await reach(page, name, { prefix: true });
  await page.evaluate(`document.activeElement.select()`);
  await page.send("Input.insertText", { text });
  if (await page.evaluate<string>(`document.activeElement.value`) !== text) throw new Error(`O campo "${name}" não recebeu o texto.`);
}

// Plain text, because functions compiled by tsx carry helpers that do not exist in the page.
const focusable = `[...document.querySelectorAll(".goals-page :is(a[href], button, input, select, textarea, summary, [tabindex])")]
  .filter((item) => item.tabIndex >= 0 && !item.matches(":disabled") && item.checkVisibility({ visibilityProperty: true }))`;
interface Stop { index: number; inside: boolean; visible: boolean; name: string }
const readFocus = `(() => {
  const item = document.activeElement;
  const { outlineStyle, outlineWidth, boxShadow } = getComputedStyle(item);
  const { top, bottom } = item.getBoundingClientRect();
  return { index: window.__validacao.indexOf(item), inside: Boolean(item.closest(".goals-page")), name: ${nameOf}(item).slice(0, 40),
    visible: (outlineStyle !== "none" && parseFloat(outlineWidth) >= 1 || boxShadow !== "none") && bottom > 0 && top < innerHeight };
})()`;
async function traverse(page: PageDriver): Promise<PageCheck[]> {
  const names = await page.evaluate<string[]>(`(() => { window.__validacao = ${focusable}; return window.__validacao.map((item) => ${nameOf}(item).slice(0, 40)); })()`);
  await page.evaluate(fromTop);
  const stops: Stop[] = [];
  for (let turn = 0; turn < names.length + 20; turn += 1) {
    await press(page, "Tab");
    const stop = await page.evaluate<Stop>(readFocus);
    if (!stop.inside) break;
    stops.push(stop);
  }
  return focusProblems(names, stops);
}

export function focusProblems(names: readonly string[], turns: readonly Stop[]): PageCheck[] {
  // A date field has one stop for each part, and the page only knows about the whole field.
  const stops = turns.reduce<Stop[]>((list, stop) => {
    const last = list.at(-1);
    if (!last || stop.index < 0 || last.index !== stop.index) return [...list, stop];
    return [...list.slice(0, -1), { ...last, visible: last.visible || stop.visible }];
  }, []);
  const reached = new Set(stops.map(({ index }) => index));
  const known = stops.filter(({ index }) => index >= 0);
  return [
    { name: "teclado alcança os controles", problems: names.length ? names.filter((_, index) => !reached.has(index)) : ["nenhum controle na página"] },
    { name: "ordem do foco", problems: known.filter(({ index }, position) => position > 0 && index <= known[position - 1]!.index).map(({ name }) => name) },
    { name: "foco visível", problems: stops.filter(({ visible }) => !visible).map(({ name }) => name) }
  ];
}

interface AxNode { ignored?: boolean; role?: { value?: unknown }; name?: { value?: unknown } }
const namedRoles = new Set(["button", "link", "textbox", "searchbox", "checkbox", "combobox", "spinbutton", "progressbar", "radio", "switch", "listbox", "dialog", "tab"]);
/** What a screen reader would announce without a name. */
export function unnamed(nodes: readonly AxNode[]): string[] {
  return nodes.filter(({ ignored, role, name }) => !ignored && namedRoles.has(String(role?.value)) && !String(name?.value ?? "").trim()).map(({ role }) => `${String(role?.value)} sem nome`);
}

const readStructure = String.raw`(() => {
  const shown = (item) => item.checkVisibility({ visibilityProperty: true });
  const ids = [...document.querySelectorAll("[id]")].map((item) => item.id);
  const headings = [...document.querySelectorAll(".goals-page :is(h1, h2, h3, h4, h5, h6)")].filter(shown);
  const count = (selector) => [...document.querySelectorAll(selector)].filter(shown).length;
  return [
    ...(document.documentElement.lang ? [] : ["página sem idioma"]),
    ...(count("main") === 1 ? [] : [count("main") + " regiões principais"]), ...(count("h1") === 1 ? [] : [count("h1") + " títulos h1"]),
    ...new Set(ids.filter((id, index) => ids.indexOf(id) !== index)).values().map((id) => "id repetido: " + id),
    ...[...document.querySelectorAll("[aria-labelledby], [aria-describedby]")].flatMap((item) => ((item.getAttribute("aria-labelledby") || "") + " " + (item.getAttribute("aria-describedby") || "")).trim().split(/\s+/))
      .filter((id) => !document.getElementById(id)).map((id) => "referência sem alvo: " + id),
    ...headings.filter((item, index) => index > 0 && Number(item.tagName[1]) > Number(headings[index - 1].tagName[1]) + 1).map((item) => "nível de título pulado: " + item.textContent.trim().slice(0, 40))
  ];
})()`;

/** Every visible text of the page, over the colors behind it. Disabled controls are left out, as in WCAG 1.4.3. */
const readContrast = String.raw`(() => {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const rgba = (color) => { context.clearRect(0, 0, 1, 1); context.fillStyle = color; context.fillRect(0, 0, 1, 1); const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data; return [r, g, b, a / 255]; };
  const over = (top, bottom) => [0, 1, 2].map((index) => top[index] * top[3] + bottom[index] * (1 - top[3])).concat(1);
  const luminance = (color) => { const [r, g, b] = color.slice(0, 3).map((value) => value / 255).map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const behind = (element) => {
    const layers = [];
    for (let item = element; item; item = item.parentElement) { const color = rgba(getComputedStyle(item).backgroundColor); if (color[3] > 0) layers.push(color); if (color[3] === 1) break; }
    return layers.reverse().reduce((bottom, top) => over(top, bottom), [255, 255, 255, 1]);
  };
  const scope = document.querySelector("dialog[open]") || document.querySelector(".goals-page");
  const found = new Set();
  for (const element of scope.querySelectorAll("*")) {
    const own = element.matches("input, textarea") ? element.type !== "checkbox" && element.value : [...element.childNodes].filter((node) => node.nodeType === 3).map((node) => node.data).join("");
    const { width, height } = element.getBoundingClientRect();
    if (!own || !own.trim() || width <= 1 || height <= 1 || element.closest(":disabled, [aria-disabled=true], [aria-hidden=true], .sr-only") || !element.checkVisibility({ visibilityProperty: true })) continue;
    const { color, fontSize, fontWeight } = getComputedStyle(element);
    const back = behind(element);
    const [a, b] = [luminance(over(rgba(color), back)), luminance(back)];
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const size = parseFloat(fontSize);
    if (ratio < (size >= 24 || size >= 18.66 && Number(fontWeight) >= 700 ? 3 : 4.5)) found.add(own.trim().slice(0, 40) + " " + ratio.toFixed(2));
  }
  return [...found];
})()`;

async function audit(page: PageDriver, where: string): Promise<PageCheck[]> {
  const { nodes } = await page.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree");
  return [{ name: `nomes acessíveis${where}`, problems: nodes.length ? unnamed(nodes) : ["árvore de acessibilidade vazia"] },
    { name: `estrutura${where}`, problems: await page.evaluate<string[]>(readStructure) }, { name: `contraste do texto${where}`, problems: await page.evaluate<string[]>(readContrast) }];
}

const has = (selector: string, text: string) => `[...document.querySelectorAll(${JSON.stringify(selector)})].some((item) => item.textContent.includes(${JSON.stringify(text)}))`;

/** Opens the report, a diff and the approval of a commit only with the keyboard, and leaves without approving. */
async function reviewDelivery(page: PageDriver): Promise<PageCheck[]> {
  await reach(page, "Abrir relatório");
  await press(page, "Enter");
  await page.waitFor(`Boolean(document.querySelector('.goals-page article[aria-label^="Entrega: "]'))`, "relatório da entrega");
  await reach(page, `Diff de ${deliveredFile}`);
  await press(page, "Enter");
  await page.waitFor(has(".goals-page .orchestration-steps", "Texto sintético da entrega."), "diff do arquivo");
  await reach(page, `Incluir ${deliveredFile}`);
  await press(page, "Space");
  await reach(page, "Revisar commit (1)");
  await press(page, "Enter");
  await page.waitFor(`Boolean(document.querySelector("dialog[open]"))`, "aprovação do commit");
  const dialog = await page.evaluate<string[]>(`(() => {
    const dialog = document.querySelector("dialog[open]");
    const confirm = [...dialog.querySelectorAll("button")].find((item) => item.textContent === "Criar commit");
    return [...(dialog.contains(document.activeElement) ? [] : ["o foco não entrou no diálogo"]), ...(confirm && confirm.disabled ? [] : ["o commit não exige a confirmação"]),
      ...(dialog.textContent.includes(${JSON.stringify(deliveredFile)}) ? [] : ["o arquivo escolhido não aparece"]), ...(dialog.scrollWidth <= dialog.clientWidth + 1 ? [] : ["o diálogo transborda"])];
  })()`);
  const inside = await audit(page, " no diálogo");
  const image = await page.capture("dialogo");
  for (let turn = 0; turn < 10; turn += 1) {
    await press(page, "Tab");
    // Between the last and the first control the browser itself may have the focus.
    if (!await page.evaluate<boolean>(`document.activeElement === document.body || document.querySelector("dialog[open]").contains(document.activeElement)`)) { dialog.push("o foco saiu do diálogo"); break; }
  }
  await press(page, "Escape");
  await page.waitFor(`!document.querySelector("dialog")`, "fechamento do diálogo com Esc");
  await delay(100);
  if (!await page.evaluate<boolean>(`document.activeElement.textContent.trim() === "Revisar commit (1)"`)) dialog.push("o foco não voltou ao botão");
  return [{ name: "diálogo de aprovação", problems: dialog }, ...inside, { name: "captura do diálogo", problems: image ? [image] : [] }];
}

const goalTitle = (title: string) => `document.querySelector(".goals-page h2")?.textContent === ${JSON.stringify(title)} && Boolean(document.querySelector("#goal-progress"))`;
const dialogTitle = (title: string) => `document.querySelector("dialog[open] h2")?.textContent === ${JSON.stringify(title)}`;
const enabled = (name: string) => `[...document.querySelectorAll(".goals-page button")].some((item) => item.textContent.trim() === ${JSON.stringify(name)} && !item.disabled)`;
const focused = (name: string) => `${nameOf}(document.activeElement) === ${JSON.stringify(name)}`;
const noDialog = `!document.querySelector("dialog")`;
const failed = async (page: PageDriver, expression: string, problem: string) => await page.evaluate<boolean>(expression) ? [] : [problem];
/** The focus moves right after the page is drawn. */
async function focusOn(page: PageDriver, name: string, problem: string): Promise<string[]> { await delay(300); return failed(page, focused(name), problem); }
const readDialog = `(() => { const dialog = document.querySelector("dialog[open]");
  return [...(dialog.contains(document.activeElement) ? [] : ["o foco não entrou no diálogo"]), ...(dialog.scrollWidth <= dialog.clientWidth + 1 ? [] : ["o diálogo transborda"])]; })()`;

let created = 0;
/** Registers, edits, plans by hand and approves a goal with the keyboard, reviews how it would start and leaves without starting it. */
async function operatePanel(page: PageDriver): Promise<PageCheck[]> {
  const checks: PageCheck[] = [];
  const add = (name: string, problems: string[]) => { checks.push({ name, problems }); };
  const picture = async (name: string) => { const problem = await page.capture(name); add(`captura: ${name}`, problem ? [problem] : []); };
  const [title, edited] = [`Meta do painel ${created += 1}`, `Meta do painel ${created}, revisada`];
  const [first, second] = ["Ler a base", "Resumir a leitura"];
  const criterion = "A base foi conferida";

  await activate(page, "Nova meta");
  await page.waitFor(`["Claude Code", ${JSON.stringify(areaName)}].every((name) => [...document.querySelectorAll('form[aria-label="Nova meta"] label')].some((item) => item.textContent.trim().startsWith(name)))`, "formulário da meta");
  add("foco no cadastro", await failed(page, focused("Título"), "o foco não foi ao título"));
  await fill(page, "Título", title);
  await fill(page, "Objetivo", "Conferir o painel sem executar nada.");
  await fill(page, "Critério 1: o que precisa ser verdade", criterion);
  await mark(page, areaName);
  await mark(page, "Claude Code");
  checks.push(...await audit(page, " no cadastro"), ...(await traverse(page)).map(({ name, problems }) => ({ name: `${name} no cadastro`, problems })));
  await picture("cadastro");
  await activate(page, "Conferir sem salvar");
  await page.waitFor(has('.goals-page form [role="status"]', "A definição é válida"), "conferência da definição");
  await page.waitFor(enabled("Criar rascunho"), "formulário liberado");
  await activate(page, "Criar rascunho");
  await page.waitFor(goalTitle(title), "rascunho criado");
  add("criação pelo painel", await focusOn(page, title, "o foco não foi ao título da meta"));

  await activate(page, "Editar definição");
  await page.waitFor(`Boolean(document.querySelector('form[aria-label="Editar meta"]'))`, "edição da meta");
  await fill(page, "Título", edited);
  await activate(page, "Salvar meta");
  await page.waitFor(goalTitle(edited), "meta editada");
  add("edição pelo painel", await focusOn(page, edited, "o foco se perdeu ao salvar"));

  await activate(page, "Ir para o planejamento");
  await page.waitFor(enabled("Escrever plano"), "planejamento");
  await activate(page, "Escrever plano");
  await page.waitFor(`Boolean(document.querySelector('form[aria-label="Editar plano"]'))`, "editor do plano");
  await fill(page, "Resumo do plano", "Duas leituras, uma depois da outra.");
  await fill(page, "Etapa 1: título", first);
  await fill(page, "Etapa 1: instruções", "Leia base.md.");
  await activate(page, "Adicionar etapa");
  await page.waitFor(`Boolean(document.querySelector('[aria-label="Etapa 2: título"]'))`, "segunda etapa");
  await fill(page, "Etapa 2: título", second);
  await fill(page, "Etapa 2: instruções", "Resuma o que foi lido.");
  await mark(page, first, "Etapa 2: depende de");
  await activate(page, "Salvar versão");
  await page.waitFor(has('.goals-page form [role="alert"]', "Etapa 2: marque um critério"), "recusa da etapa sem critério");
  await mark(page, criterion, "Etapa 2: critérios da meta");
  checks.push(...await audit(page, " no plano"), ...(await traverse(page)).map(({ name, problems }) => ({ name: `${name} no plano`, problems })));
  await picture("plano");
  await activate(page, "Salvar versão");
  await page.waitFor(enabled("Aprovar versão 1"), "plano salvo");
  add("plano manual pelo painel", await failed(page, `[${JSON.stringify(first)}, ${JSON.stringify(second)}].every((name) => document.querySelector('[aria-label="Etapas da versão 1"]').textContent.includes(name))`, "as etapas não apareceram"));

  await activate(page, "Aprovar versão 1");
  await page.waitFor(dialogTitle("Aprovar a versão 1"), "aprovação do plano");
  add("diálogo do plano", await page.evaluate<string[]>(readDialog));
  await activate(page, "Aprovar plano");
  await page.waitFor(`${noDialog} && ${enabled("Iniciar")}`, "plano aprovado");
  add("decisão do plano pelo painel", await failed(page, has(".orchestration-feedback", "Nada foi iniciado"), "faltou dizer que nada foi iniciado"));

  await activate(page, "Iniciar");
  await page.waitFor(dialogTitle("Iniciar execução"), "confirmação do início");
  const start = await page.evaluate<string[]>(readDialog);
  const blocked = (problem: string) => failed(page, `[...document.querySelectorAll("dialog[open] button")].find((item) => item.textContent === "Iniciar execução").disabled`, problem);
  await activate(page, `Memórias para ${first} (0)`);
  await page.waitFor(has("dialog[open] label", memoryTexts.usable), "memórias da Área");
  start.push(...await failed(page, `!document.querySelector("dialog[open] input:checked")`, "algo já veio marcado"),
    ...await failed(page, `![${JSON.stringify(memoryTexts.otherScope)}, ${JSON.stringify(memoryTexts.pending)}].some((text) => document.querySelector("dialog[open]").textContent.includes(text))`, "apareceu memória de outro escopo ou sem aprovação"));
  await mark(page, `Convenção: ${memoryTexts.usable}`);
  start.push(...await failed(page, has("dialog[open] button", `Memórias para ${first} (1)`), "a escolha não foi contada"), ...await failed(page, has("dialog[open] button", `Memórias para ${second} (0)`), "a escolha passou para outra etapa"));
  await mark(page, "Entendo que as etapas");
  start.push(...await blocked("o envio da memória não exige confirmação"));
  await mark(page, "Confirmo o envio de 1 memória");
  start.push(...await failed(page, enabled("Iniciar execução"), "as confirmações não liberam o início"));
  checks.push(...await audit(page, " ao iniciar"));
  start.push(...await failed(page, `(() => { const dialog = document.querySelector("dialog[open]"); return dialog.scrollWidth <= dialog.clientWidth + 1; })()`, "o diálogo transborda com as memórias"));
  await picture("iniciar");
  await press(page, "Escape");
  await page.waitFor(noDialog, "saída sem iniciar");
  start.push(...await focusOn(page, "Iniciar", "o foco não voltou ao botão"));
  add("início e memórias, sem executar", start);

  // Leaves the list as it was for the next checks.
  await activate(page, "Cancelar meta");
  await page.waitFor(dialogTitle("Cancelar meta"), "confirmação do cancelamento");
  await activate(page, "Cancelar meta");
  await page.waitFor(`${noDialog} && ${has(".goal-status-cancelled", "Cancelada")}`, "meta cancelada");
  return checks;
}

/** Accepts the criterion of one goal. It only records the decision: going on would be another request. */
async function decideCriterion(page: PageDriver, decisions: NonNullable<GoalsView["decisions"]>): Promise<PageCheck[]> {
  const goal = decisions.shift();
  if (!goal) throw new Error("Não sobrou meta sintética para decidir.");
  await page.evaluate(`void (location.hash = ${JSON.stringify(goal.hash)})`);
  await page.waitFor(`${goalTitle(goal.title)} && ${enabled("Aceitar")}`, "critério a decidir");
  await activate(page, `Aceitar: ${reviewText}`);
  await page.waitFor(`${has(".orchestration-feedback", "Decisão registrada")} && ${enabled("Retomar")}`, "decisão registrada");
  const problems = await focusOn(page, goal.title, "o foco se perdeu depois da decisão");
  await activate(page, "Retomar");
  await page.waitFor(dialogTitle("Retomar execução"), "confirmação da retomada");
  problems.push(...await page.evaluate<string[]>(readDialog), ...await failed(page, `!document.querySelector('dialog[open] [aria-label="Memórias por etapa"]')`, "ofereceu memórias para uma etapa que não será enviada"));
  await press(page, "Escape");
  await page.waitFor(noDialog, "saída sem retomar");
  return [{ name: "decisão de critério, sem retomar", problems }];
}

/** The filter and the limit of the list, with more goals than it shows. */
async function readArchive(page: PageDriver): Promise<PageCheck[]> {
  await reach(page, "Filtrar por situação");
  await press(page, "Enter");
  for (let turn = 0; turn < 3; turn += 1) await press(page, "ArrowDown");
  await press(page, "Enter");
  await page.waitFor(has(".goals-page h2", `Encerradas (${listLimit})`), "histórico de metas");
  return [{ name: "limite do histórico", problems: [
    ...await failed(page, `document.querySelectorAll('.goals-page article[aria-label^="Meta: "]').length === ${listLimit}`, "quantidade diferente do limite"),
    ...await failed(page, has(".goals-page .orchestration-meta", `Só as ${listLimit} alteradas`), "faltou avisar que há outras")] }];
}

/** Every page of the checkpoints of a long goal. */
async function readRecords(page: PageDriver): Promise<PageCheck[]> {
  const count = `document.querySelectorAll('section[aria-labelledby="goal-records"] details[open] li').length`;
  await activate(page, "Checkpoints");
  await page.waitFor(`${count} === ${pageSize}`, "primeira página dos checkpoints");
  let shown = pageSize;
  for (let turn = 0; turn < 20 && await page.evaluate<boolean>(enabled("Carregar mais")); turn += 1) {
    await activate(page, "Carregar mais");
    await page.waitFor(`${count} > ${shown}`, "próxima página dos checkpoints");
    shown = await page.evaluate<number>(count);
  }
  await delay(300);
  return [{ name: "páginas dos registros", problems: [...(shown > pageSize ? [] : ["só uma página"]), ...await failed(page, `document.activeElement.textContent.startsWith("Fim dos registros: ${shown} ")`, "o foco se perdeu no fim dos registros")] }];
}

export async function inspectGoals(page: PageDriver, view: GoalsView): Promise<PageCheck[]> {
  // The window of the validation never has the focus of the system.
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const checks: PageCheck[] = [];
  const expect = async (name: string, expression: string) => { checks.push({ name, problems: await page.evaluate<boolean>(expression) ? [] : ["não apareceu"] }); };
  if (view.name === "lista") await expect("aprovação pendente na lista", has(".goals-page article", "aguardando a sua aprovação"));
  if (view.name === "aprovacao") {
    await expect("conteúdo proposto", has(".goals-page pre", "Texto sintético que espera a sua decisão."));
    await expect("decisões da ação", `["Permitir uma vez: criar pedido.md", "Negar: criar pedido.md"].every((name) => document.querySelector('.goals-page button[aria-label="' + name + '"]'))`);
  }
  if (view.name === "decisao") {
    await reach(page, "Ver resposta do agente");
    await press(page, "Enter");
    await page.waitFor(has('.goals-page pre[aria-label="Resposta do agente"]', answerText), "resposta do agente");
    await expect("critério a decidir", has('.goals-page [role="group"]', "A resposta descreve a base."));
  }
  if (view.name === "entrega") checks.push(...await reviewDelivery(page));
  if (view.name === "historico") checks.push(...await readArchive(page));
  if (view.name === "registros") checks.push(...await readRecords(page));
  if (view.name === "painel") checks.push(...await operatePanel(page));
  if (view.name === "criterio") checks.push(...await decideCriterion(page, view.decisions ?? []));
  checks.push(...await audit(page, ""), ...await traverse(page));
  await page.evaluate(`(() => { document.activeElement.blur(); scrollTo(0, 0); })()`);
  return checks;
}
