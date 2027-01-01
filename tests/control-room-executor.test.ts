import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentRunRequest, ProviderName, RouteDecision } from "../src/core/contracts.js";
import type { AgentImage } from "../src/core/conversation-attachments.js";
import type { OrchestratorRun } from "../src/core/orchestrator.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { ProviderStatusService } from "../src/control-room/provider-status.js";
import { GitChangeCollector, GitChangeSnapshot } from "../src/control-room/git-change-collector.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { ControlRoomTaskExecutor, type ControlRoomTaskRunner } from "../src/control-room/task-executor.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { acpRegistry } from "./helpers.js";

const temporaryDirectories: string[] = [];
afterEach(async () => { await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

describe("Control Room task executor", () => {
  const screenshot: AgentImage = {
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=="
  };

  it("forwards explicitly chosen images only to the approved ACP provider, including a new session", async () => {
    const { service, store, directory } = await fixture();
    try {
      const project = service.registerProject({ name: "Interface", path: directory });
      const runner = fakeRunner({ provider: "claude", status: "success", response: "OK", durationMs: 1 });
      const baseRun = runner.run;
      const run = vi.spyOn(runner, "run").mockImplementationOnce((request, provider) => {
        request.onUpdate?.({ kind: "session_ready", sessionId: "image-session", payload: {} });
        return baseRun(request, provider);
      });
      const executor = new ControlRoomTaskExecutor(service, runner, acpRegistry({ claude: { inspect: async () => ({
        runtime: { path: "claude", version: "fake", source: "test" }, protocolVersion: 1, agentName: "fake",
        capabilities: { promptCapabilities: { image: true } }, sessionId: "catalog", modes: null, configOptions: [], meta: null
      }) } }));
      const input = { projectId: project.id, title: "Ajustar interface", prompt: "Use a imagem para entender a interface." };
      await expect(executor.createAndStart(input, { images: [screenshot] })).rejects.toThrow("escolha explicitamente");
      expect(store.listTasks()).toEqual([]);
      const { task, executionError } = await executor.createAndStart(input, { provider: "claude", images: [screenshot] });
      expect(executionError).toBeUndefined();
      await settle(store, task.id);
      expect(run).toHaveBeenCalledWith(expect.objectContaining({ images: [screenshot] }), "claude");
      expect(store.getTaskImageInput(task.id)).toEqual({ provider: "claude", images: [screenshot] });
      const imageDirectory = join(directory, ".eleazar", "control-room.sqlite.task-images");
      const [file] = await readdir(imageDirectory);
      expect(file).toMatch(/^[a-f0-9-]{36}$/);
      expect(await readFile(join(imageDirectory, file!))).toEqual(Buffer.from(screenshot.data, "base64"));
      expect(task).not.toHaveProperty("images");
      await expect(executor.continueTask(task.id, "Ajuste a margem", "codex")).rejects.toThrow("provedor original");
      const unrelated = service.createTask({ ...input, title: "Tarefa sem imagens" });
      await expect(executor.start(unrelated.id, "claude", undefined, "image-session")).rejects.toThrow("nao pertence");
      expect(run).toHaveBeenCalledTimes(1);
      await executor.continueTask(task.id, "Ajuste a margem");
      await settle(store, task.id);
      expect(run).toHaveBeenCalledTimes(2);
      expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ images: [screenshot] }), "claude");
      const tampered = Buffer.from(screenshot.data, "base64");
      tampered[tampered.length - 1] = tampered.at(-1)! ^ 1;
      await writeFile(join(imageDirectory, file!), tampered);
      await expect(executor.continueTask(task.id, "Não envie o arquivo modificado")).rejects.toThrow("foi alterada");
      expect(run).toHaveBeenCalledTimes(2);
      expect(store.deleteTask(task.id)).toBe(true);
      expect(store.getTaskImageInput(task.id)).toBeNull();
      expect(await readdir(imageDirectory)).toEqual([]);
    } finally { store.close(); }
  });

  it("leaves the proposal unstarted and never dispatches a text-only run for an unsupported provider", async () => {
    const { service, store, directory } = await fixture();
    try {
      const project = service.registerProject({ name: "Interface", path: directory });
      const runner = fakeRunner({ provider: "claude", status: "success", response: "OK", durationMs: 1 });
      const run = vi.spyOn(runner, "run");
      const executor = new ControlRoomTaskExecutor(service, runner, acpRegistry({ claude: { inspect: async () => ({
        runtime: { path: "claude", version: "fake", source: "test" }, protocolVersion: 1, agentName: "fake",
        capabilities: {}, sessionId: "catalog", modes: null, configOptions: [], meta: null
      }) } }));
      await expect(executor.createAndStart({
        projectId: project.id, title: "Ajustar interface", prompt: "Use a imagem para entender a interface."
      }, { provider: "claude", images: [screenshot] })).rejects.toThrow("não anunciou suporte");
      expect(store.listTasks()).toEqual([]);
      expect(run).not.toHaveBeenCalled();
    } finally { store.close(); }
  });
  it("aplica os tetos global e por provedor, deixa avançar outro provedor e remove da fila ao cancelar", async () => {
    const { service, store, directory } = await fixture();
    try {
      const registry = acpRegistry();
      const { router } = new Orchestrator(registry);
      const completions: Array<() => void> = [];
      const started: ProviderName[] = [];
      const runner: ControlRoomTaskRunner = { router, run: async (_request, provider = "codex") => {
        started.push(provider);
        await new Promise<void>((resolve) => completions.push(resolve));
        return { route: { taskKind: "planning", selected: provider, candidates: [] },
          result: { provider, status: "success", response: "ok", durationMs: 1 } };
      } };
      const changes = new GitChangeCollector();
      vi.spyOn(changes, "capture").mockResolvedValue(new GitChangeSnapshot([]));
      const executor = new ControlRoomTaskExecutor(service, runner, registry, changes);
      expect(executor.executionLimits()).toEqual({ global: 3, providers: {} });
      expect(() => executor.setExecutionLimits(0, {})).toThrow("limites inteiros");
      executor.setExecutionLimits(2, { codex: 1 });
      const reopened = new SqliteControlRoomStore(join(directory, ".eleazar", "control-room.sqlite"));
      try { expect(reopened.getExecutionLimits()).toEqual({ global: 2, providers: { codex: 1 } }); }
      finally { reopened.close(); }
      const tasks = await Promise.all(Array.from({ length: 5 }, async (_, index) => {
        const folder = join(directory, String(index));
        await mkdir(folder);
        const project = service.registerProject({ name: "Projeto " + index, path: folder });
        return service.createTask({ projectId: project.id, title: "Rodada " + index, prompt: "Planeje a etapa" });
      }));
      const [first, second, third, cancelled, last] = [tasks[0]!, tasks[1]!, tasks[2]!, tasks[3]!, tasks[4]!];
      await executor.start(first.id, "codex");
      expect(await executor.start(second.id, "codex")).toMatchObject({ status: "planning", waitingForSlot: true });
      // The second Codex task waits for its provider only; Claude has a free slot and does not wait behind it.
      expect(await executor.start(third.id, "claude")).toMatchObject({ status: "running" });
      const cancelledRun = await executor.start(cancelled.id, "claude");
      const executionId = store.listExecutions(cancelledRun.id)[0]!.id;
      expect(store.listLogs(executionId)).toMatchObject([{ message: expect.stringContaining("Aguardando vaga") }]);
      executor.cancel(executionId);
      expect(store.getExecution(executionId)?.status).toBe("cancelled");
      expect(await executor.start(last.id, "antigravity")).toMatchObject({ waitingForSlot: true });
      await vi.waitFor(() => expect(started).toEqual(["codex", "claude"]));

      completions.shift()!();
      await vi.waitFor(() => expect(started).toEqual(["codex", "claude", "codex"]));
      expect(store.getTask(last.id)).toMatchObject({ waitingForSlot: true });
      completions.shift()!();
      await vi.waitFor(() => expect(started).toEqual(["codex", "claude", "codex", "antigravity"]));
      completions.splice(0).forEach((finish) => finish());
      await Promise.all([first, second, third, last].map((task) => settle(store, task.id)));
      expect(store.getTask(cancelled.id)?.status).toBe("cancelled");
    } finally { store.close(); }
  });

  /** Direct folders, one controllable run per task (by title) and no Git reading. */
  async function queueFixture() {
    const context = await fixture();
    const registry = acpRegistry();
    const started: string[] = [];
    const finish = new Map<string, () => void>();
    const runner: ControlRoomTaskRunner = { router: new Orchestrator(registry).router, run: async (request, provider = "codex") => {
      const title = /Tarefa Eleazar: (.+)/.exec(request.prompt)![1]!;
      started.push(title);
      await new Promise<void>((resolve) => finish.set(title, resolve));
      return { route: { taskKind: "planning", selected: provider, candidates: [] },
        result: { provider, status: "success", response: `resposta de ${title}`, durationMs: 1, usage: { total: 7 } } };
    } };
    const changes = new GitChangeCollector();
    vi.spyOn(changes, "capture").mockResolvedValue(new GitChangeSnapshot([]));
    const executor = new ControlRoomTaskExecutor(context.service, runner, registry, changes);
    const project = async (name: string) => {
      const folder = join(context.directory, name);
      await mkdir(folder);
      return context.service.registerProject({ name, path: folder });
    };
    const task = (projectId: string, title: string, priority: "low" | "critical" = "low") =>
      context.service.createTask({ projectId, title, prompt: "Planeje a etapa", priority });
    return { ...context, executor, started, finish, project, task };
  }

  it("uma pasta ocupada não segura a fila, e ninguém ultrapassa quem espera por ela", async () => {
    const { store, executor, started, finish, project, task } = await queueFixture();
    try {
      executor.setExecutionLimits(1, {});
      const [busy, shared, free] = [await project("ocupada"), await project("disputada"), await project("livre")];
      const first = task(busy.id, "primeira");
      const blocked = task(shared.id, "bloqueada");
      const independent = task(free.id, "independente");
      const newer = task(shared.id, "mais nova", "critical");
      let release!: () => void;
      await executor.start(first.id, "codex");
      await vi.waitFor(() => expect(started).toEqual(["primeira"]));
      for (const item of [blocked, independent, newer]) expect(await executor.start(item.id, "codex")).toMatchObject({ waitingForSlot: true });

      // A publication outside the executor takes the folder of the oldest waiting task.
      const publishing = store.withProjectPublication(shared.directories[0]!.id, () => new Promise<void>((resolve) => { release = resolve; }));
      finish.get("primeira")!();
      await vi.waitFor(() => expect(started).toEqual(["primeira", "independente"]));
      release();
      await publishing;
      finish.get("independente")!();
      await vi.waitFor(() => expect(started).toEqual(["primeira", "independente", "bloqueada"]), { timeout: 5_000 });
      expect(store.getTask(newer.id)).toMatchObject({ waitingForSlot: true });
      finish.get("bloqueada")!();
      await vi.waitFor(() => expect(started.at(-1)).toBe("mais nova"), { timeout: 5_000 });
      finish.get("mais nova")!();
      await settle(store, newer.id);
      await vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false));
    } finally { store.close(); }
  }, 20_000);

  it("depois de uma queda, só o que não foi enviado volta para a fila, e nada recomeça sozinho", async () => {
    const { directory, service, store, executor, started, finish, project, task } = await queueFixture();
    try {
      const sent = task((await project("enviada")).id, "enviada");
      const waiting = task((await project("esperando")).id, "esperando");
      const request = { selectedProvider: "codex", reason: "teste", candidates: [], requestedActions: [] };
      await service.dispatch(sent.id, request);
      // Never gets a slot, as in a host that ended while it waited.
      void service.dispatch(waiting.id, request, () => new Promise(() => undefined));
      await vi.waitFor(() => expect(store.getTask(waiting.id)).toMatchObject({ status: "planning", waitingForSlot: true }));

      const next = new SqliteControlRoomStore(join(directory, ".eleazar", "control-room.sqlite"));
      try { expect([next.recoverInterruptedExecutions("Host reiniciado"), next.recoverInterruptedExecutions("Host reiniciado")]).toEqual([2, 0]); }
      finally { next.close(); }
      expect(store.getTask(sent.id)).toMatchObject({ status: "failed", dispatchLease: null });
      expect(store.listExecutions(sent.id)).toMatchObject([{ status: "failed", summary: "Host reiniciado" }]);
      expect(store.getTask(waiting.id)).toMatchObject({ status: "queued", dispatchLease: null });
      expect(store.getTask(waiting.id)?.waitingForSlot).toBeFalsy();
      const [unsent] = store.listExecutions(waiting.id);
      expect(unsent).toMatchObject({ status: "cancelled", startedAt: null, summary: expect.stringContaining("Não enviada") });
      expect(store.listExecutionEvents(unsent!.id).at(-1)).toMatchObject({ kind: "cancelled", payload: { notSent: true } });
      expect(store.listTransitions(waiting.id).at(-1)).toMatchObject({ fromStatus: "planning", toStatus: "queued", actor: "startup" });
      expect(started).toEqual([]);

      await executor.start(waiting.id, "codex");
      await vi.waitFor(() => expect(started).toEqual(["esperando"]));
      await expect(executor.start(waiting.id, "codex")).rejects.toThrow();
      finish.get("esperando")!();
      await settle(store, waiting.id);
      await vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false));
      expect(started).toEqual(["esperando"]);
      expect(store.listExecutions(waiting.id).map(({ status }) => status)).toEqual(["completed", "cancelled"]);
    } finally { store.close(); }
  }, 20_000);

  it("uma tarefa nova espera atrás da mais antiga na mesma pasta, mesmo com outro provedor livre", async () => {
    const { store, executor, started, finish, project, task } = await queueFixture();
    try {
      executor.setExecutionLimits(3, { codex: 1 });
      const [one, two] = [await project("um"), await project("dois")];
      await executor.start(task(one.id, "a").id, "codex");
      expect(await executor.start(task(two.id, "b").id, "codex")).toMatchObject({ waitingForSlot: true });
      const last = task(two.id, "c", "critical");
      expect(await executor.start(last.id, "claude")).toMatchObject({ waitingForSlot: true });
      await vi.waitFor(() => expect(started).toEqual(["a"]));
      finish.get("a")!();
      await vi.waitFor(() => expect(started).toEqual(["a", "b"]));
      expect(store.getTask(last.id)).toMatchObject({ waitingForSlot: true });
      finish.get("b")!();
      await vi.waitFor(() => expect(started).toEqual(["a", "b", "c"]), { timeout: 5_000 });
      finish.get("c")!();
      await settle(store, last.id);
      await vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false));
    } finally { store.close(); }
  }, 20_000);

  it("uma falha passageira ao gravar preserva o resultado e libera a vaga", async () => {
    const { store, executor, started, finish, project, task } = await queueFixture();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      executor.setExecutionLimits(1, {});
      const [one, two] = [task((await project("um")).id, "a"), task((await project("dois")).id, "b")];
      await executor.start(one.id, "codex");
      await executor.start(two.id, "codex");
      await vi.waitFor(() => expect(started).toEqual(["a"]));
      vi.spyOn(store, "finishExecution").mockImplementationOnce(() => { throw new Error("disco cheio"); });
      finish.get("a")!();
      await vi.waitFor(() => expect(started).toEqual(["a", "b"]));
      expect(store.listExecutions(one.id)).toMatchObject([{ status: "completed", output: "resposta de a", usage: { total: 7 } }]);
      finish.get("b")!();
      await settle(store, two.id);
      await vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false));
    } finally { errors.mockRestore(); store.close(); }
  });

  it("quando só o registro mínimo é aceito, a tarefa mostra a falha de gravação", async () => {
    const { store, executor, started, finish, project, task } = await queueFixture();
    try {
      const one = task((await project("um")).id, "a");
      await executor.start(one.id, "codex");
      await vi.waitFor(() => expect(started).toEqual(["a"]));
      const original = store.finishExecution.bind(store);
      vi.spyOn(store, "finishExecution").mockImplementation((...args) => {
        if (args[3] === "completed") throw new Error("disco cheio");
        return original(...args);
      });
      finish.get("a")!();
      await settle(store, one.id);
      expect(store.getTask(one.id)).toMatchObject({ status: "failed", dispatchLease: null });
      expect(store.listExecutions(one.id)[0]?.summary).toContain("disco cheio");
      await vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false));
    } finally { store.close(); }
  });

  it("com o banco indisponível, libera a vaga, avisa no log e grava o resultado quando ele volta", async () => {
    const { store, executor, started, finish, project, task } = await queueFixture();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      executor.setExecutionLimits(1, {});
      const [one, two] = [task((await project("um")).id, "a"), task((await project("dois")).id, "b")];
      await executor.start(one.id, "codex");
      await executor.start(two.id, "codex");
      await vi.waitFor(() => expect(started).toEqual(["a"]));
      const failing = vi.spyOn(store, "finishExecution").mockImplementation(() => { throw new Error("banco bloqueado"); });
      finish.get("a")!();
      await vi.waitFor(() => expect(started).toEqual(["a", "b"]));
      expect(errors.mock.calls.flat().join("\n")).toContain("banco bloqueado");
      expect(store.getTask(one.id)?.status).toBe("running");
      failing.mockRestore();
      await vi.waitFor(() => expect(store.listExecutions(one.id)).toMatchObject([{ status: "completed", output: "resposta de a" }]), { timeout: 8_000 });
      finish.get("b")!();
      await settle(store, two.id);
      await vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false));
    } finally { errors.mockRestore(); store.close(); }
  }, 15_000);

  it("uma falha ao ler o banco no fim do turno não derruba o host nem trava a fila", async () => {
    const { store, executor, started, finish, project, task } = await queueFixture();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      executor.setExecutionLimits(1, {});
      const [one, two] = [task((await project("um")).id, "a"), task((await project("dois")).id, "b")];
      await executor.start(one.id, "codex");
      await executor.start(two.id, "codex");
      await vi.waitFor(() => expect(started).toEqual(["a"]));
      vi.spyOn(store, "getExecutionLimits").mockImplementationOnce(() => { throw new Error("leitura falhou"); });
      finish.get("a")!();
      await vi.waitFor(() => expect(started).toEqual(["a", "b"]), { timeout: 5_000 });
      finish.get("b")!();
      await settle(store, two.id);
      await vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false));
    } finally { errors.mockRestore(); store.close(); }
  });

  it("um erro depois de iniciar o SSE encerra só aquela resposta", async () => {
    const { service, store, executor, started, finish, project, task } = await queueFixture();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const server = createControlRoomServer(service, executor);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Endereço local indisponível");
      const base = `http://127.0.0.1:${address.port}/api/control-room`;
      const one = task((await project("um")).id, "a");
      await executor.start(one.id, "codex");
      await vi.waitFor(() => expect(started).toEqual(["a"]));
      const events = `${base}/executions/${store.listExecutions(one.id)[0]!.id}/events`;
      vi.spyOn(service, "listExecutionEvents").mockImplementationOnce(() => { throw new Error("replay falhou"); });
      await expect(fetch(events).then((response) => response.text())).rejects.toThrow();
      expect(errors.mock.calls.flat().join("\n")).toContain("replay falhou");

      expect((await fetch(`${base}/snapshot`)).status).toBe(200);
      finish.get("a")!();
      await settle(store, one.id);
      expect(await (await fetch(events)).text()).toContain("event: completed");
      await vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false));
    } finally {
      errors.mockRestore();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });

  it("contabiliza o consumo reportado e bloqueia a fila e pedidos explicitos ao esgotar a cota", async () => {
    const { service, store, directory } = await fixture();
    try {
      const registry = acpRegistry({}, (id) => store.getProviderPreferences(id));
      store.saveProviderPreferences("codex", { ...registry.preferences("codex"), dailyTokenBudget: 100 }, new Date().toISOString());
      const orchestrator = new Orchestrator(registry);
      const providers = new ProviderStatusService(orchestrator, service, { read: async () => null });
      orchestrator.router.useQuota((id) => providers.quotaSignal(id));
      let finish!: () => void;
      const done = new Promise<void>((resolve) => { finish = resolve; });
      const run = vi.fn(async () => {
        await done;
        return { route: { taskKind: "planning" as const, selected: "codex", candidates: [] },
          result: { provider: "codex", status: "success" as const, response: "ok", durationMs: 1, usage: { total: 100 } } };
      });
      const changes = new GitChangeCollector();
      vi.spyOn(changes, "capture").mockResolvedValue(new GitChangeSnapshot([]));
      const executor = new ControlRoomTaskExecutor(service, { router: orchestrator.router, run }, registry, changes);
      executor.setExecutionLimits(1, {});
      const project = service.registerProject({ name: "Core", path: directory });
      const makeTask = () => service.createTask({ projectId: project.id, title: "Rodada", prompt: "Planeje a etapa" });
      const first = makeTask(), waiting = makeTask(), next = makeTask();
      await executor.start(first.id, "codex");
      expect(await executor.start(waiting.id, "codex")).toMatchObject({ waitingForSlot: true });
      finish();
      await settle(store, waiting.id);
      expect(store.listExecutions(waiting.id)[0]).toMatchObject({ status: "failed", summary: expect.stringContaining("cota esgotada") });
      expect(providers.quotaSignal("codex")).toMatchObject({ usedPercent: 100, source: "budget" });
      await expect(executor.start(next.id, "codex")).rejects.toThrow("cota esgotada");
      expect(store.listExecutions(next.id)).toEqual([]);
      expect(run).toHaveBeenCalledTimes(1);
    } finally { store.close(); }
  });

  it("inicia somente uma tarefa na fila e persiste o resultado do provedor", async () => {
    const { service, store } = await fixture();
    const project = service.registerProject({ name: "Core", path: process.cwd() });
    const task = service.createTask({ projectId: project.id, title: "Analisar", prompt: "Planeje a proxima etapa" });
    const runner = fakeRunner({ provider: "codex", status: "success", response: "Plano concluido.", durationMs: 125 });
    const executor = new ControlRoomTaskExecutor(service, runner, acpRegistry());

    const started = await executor.start(task.id, "codex");
    expect(started).toMatchObject({ status: "running", dispatchLease: expect.any(String) });
    await settle(store, task.id);

    expect(store.getTask(task.id)).toMatchObject({ status: "completed", dispatchLease: null });
    expect(store.listExecutions(task.id)).toMatchObject([{ provider: "codex", status: "completed", summary: "Plano concluido." }]);
    expect(store.listLogs(store.listExecutions(task.id)[0]!.id)).toMatchObject([{ level: "info", message: expect.stringContaining("125 ms") }]);
    store.close();
  });

  it("registra uma falha do provedor e libera o bloqueio persistido", async () => {
    const { service, store } = await fixture();
    const project = service.registerProject({ name: "Core", path: process.cwd() });
    const task = service.createTask({ projectId: project.id, title: "Analisar", prompt: "Planeje a proxima etapa" });
    const executor = new ControlRoomTaskExecutor(service, fakeRunner({ provider: "codex", status: "error", response: "", error: "CLI indisponivel", durationMs: 42 }), acpRegistry());

    await executor.start(task.id);
    await settle(store, task.id);

    expect(store.getTask(task.id)).toMatchObject({ status: "failed", dispatchLease: null });
    expect(store.listExecutions(task.id)).toMatchObject([{ status: "failed", summary: "CLI indisponivel" }]);
    expect(store.listLogs(store.listExecutions(task.id)[0]!.id)).toMatchObject([{ level: "error", message: expect.stringContaining("falhou") }]);
    store.close();
  });

  it("nao inicia uma tarefa que ainda aguarda aprovacao", async () => {
    const { service, store } = await fixture();
    const extra = await mkdtemp(join(tmpdir(), "eleazar-control-room-scope-")); temporaryDirectories.push(extra);
    const project = service.registerProject({ name: "Core", directories: [{ path: process.cwd() }, { path: extra }] });
    const task = service.createTask({ projectId: project.id, targetDirectoryId: project.directories[0]!.id, directoryIds: project.directories.map((directory) => directory.id), title: "Analisar", prompt: "Planeje a proxima etapa" });

    const executor = new ControlRoomTaskExecutor(service, fakeRunner({ provider: "codex", status: "success", response: "ok", durationMs: 1 }), acpRegistry());
    await expect(executor.start(task.id)).rejects.toThrow("precisa ser aprovada");
    await expect(executor.start(task.id, "claude")).rejects.toThrow("precisa ser aprovada");
    expect(store.getTask(task.id)?.status).toBe("waiting_approval");
    store.close();
  });

  it("aceita Claude ACP em execute e coleta arquivos do checkout", async () => {
    const { service, store } = await fixture();
    const project = service.registerProject({ name: "Core", path: process.cwd() });
    const task = service.createTask({ projectId: project.id, kind: "planning", title: "Comunicação", prompt: "Responda OK" });
    const runner = fakeRunner({ provider: "claude", status: "success", response: "OK", durationMs: 1 });
    const run = vi.spyOn(runner, "run");
    const changes = new GitChangeCollector();
    const capture = vi.spyOn(changes, "capture");
    const executor = new ControlRoomTaskExecutor(service, runner, acpRegistry(), changes);
    const server = createControlRoomServer(service, executor);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Endereço local indisponível");
      const endpoint = `http://127.0.0.1:${address.port}/api/control-room/tasks/${task.id}`;
      const post = (action: string, body: object) => fetch(`${endpoint}/${action}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
      });
      expect((await post("dispatch", { selectedProvider: "claude", reason: "teste", requestedActions: ["read_project"] })).status).toBe(400);
      const response = await post("execute", { provider: "claude" });
      expect(response.status).toBe(202);
      await response.json();
      await settle(store, task.id);
      expect(run).toHaveBeenCalledWith(expect.objectContaining({ taskKind: "planning", prompt: expect.stringContaining("Responda OK"), additionalDirectories: [] }), "claude");
      expect(capture).toHaveBeenCalled();
      expect(store.listExecutions(task.id)).toMatchObject([{ provider: "claude", transport: "acp", status: "completed", summary: "OK" }]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try { await vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false), { timeout: 5_000 }); }
      finally { store.close(); }
    }
  });

  it("retoma uma execucao interrompida com o mesmo provedor e o contexto registrado do turno perdido", async () => {
    const { service, store } = await fixture();
    try {
      const project = service.registerProject({ name: "Core", path: process.cwd() });
      const task = service.createTask({ projectId: project.id, title: "Migrar", prompt: "Migre o banco para a versao 2" });
      const lost = await service.dispatch(task.id, { selectedProvider: "claude", reason: "teste", candidates: [], requestedActions: ["read_project"] });
      const execution = store.listExecutions(task.id)[0]!;
      service.recordAgentUpdate(execution.id, lost.dispatchLease!, { sessionId: "s", kind: "tool_call", payload: { toolCallId: "t1", title: "Editar schema.sql", status: "completed" } });
      service.recordAgentUpdate(execution.id, lost.dispatchLease!, { sessionId: "s", kind: "agent_message_chunk", payload: { content: { type: "text", text: "Ja alterei o schema; falta o script de dados." } } });
      expect(store.recoverInterruptedExecutions("Host local reiniciado")).toBe(1);
      expect(store.getTask(task.id)?.status).toBe("failed");

      const runner = fakeRunner({ provider: "claude", status: "success", response: "Concluido.", durationMs: 1 });
      const run = vi.spyOn(runner, "run");
      const executor = new ControlRoomTaskExecutor(service, runner, acpRegistry());
      await executor.resume(task.id);
      await settle(store, task.id);
      const prompt = run.mock.calls[0]![0].prompt;
      expect(run.mock.calls[0]![1]).toBe("claude");
      expect(prompt).toContain("Migre o banco para a versao 2");
      expect(prompt).toContain("interrompida (Host local reiniciado)");
      expect(prompt).toContain("- Editar schema.sql (completed)");
      expect(prompt).toContain("Ja alterei o schema; falta o script de dados.");
      expect(store.getTask(task.id)?.status).toBe("completed");
      await expect(executor.resume(task.id)).rejects.toThrow("So e possivel retomar");
    } finally {
      store.close();
    }
  });

  it("cria e executa em um passo pela API, e devolve o motivo quando a execucao nao comeca", async () => {
    const { service, store } = await fixture();
    const project = service.registerProject({ name: "Core", path: process.cwd() });
    const runner = fakeRunner({ provider: "claude", status: "success", response: "Feito.", durationMs: 1 });
    const run = vi.spyOn(runner, "run");
    const executor = new ControlRoomTaskExecutor(service, runner, acpRegistry());
    const server = createControlRoomServer(service, executor);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Endereço local indisponível");
      const create = (body: object) => fetch(`http://127.0.0.1:${address.port}/api/control-room/tasks`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
      });
      const response = await create({ projectId: project.id, title: "Planejar", prompt: "Planeje a etapa", kind: "planning", execute: { provider: "claude", editPolicy: "review" } });
      expect(response.status).toBe(201);
      const task = await response.json() as { id: string; status: string; executionError?: string };
      expect(task.executionError).toBeUndefined();
      expect(task.status).not.toBe("queued");
      await settle(store, task.id);
      expect(run).toHaveBeenCalledWith(expect.objectContaining({ editPolicy: "review" }), "claude");
      expect(store.listExecutions(task.id)).toMatchObject([{ provider: "claude", status: "completed" }]);

      // Only saved: the old behaviour, without `execute`.
      const saved = await (await create({ projectId: project.id, title: "Depois", prompt: "Faça depois" })).json() as { id: string; status: string };
      expect(saved.status).toBe("queued");
      expect(store.listExecutions(saved.id)).toHaveLength(0);
      expect((await create({ projectId: project.id, title: "X", prompt: "Y", execute: "sim" })).status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });

  it("cria a tarefa mesmo quando nenhum agente pode executa-la e explica o motivo", async () => {
    const { service, store } = await fixture();
    try {
      const project = service.registerProject({ name: "Core", path: process.cwd() });
      const route = vi.fn<ControlRoomTaskRunner["router"]["route"]>().mockResolvedValue({ selected: null, taskKind: "review", candidates: [] });
      const executor = new ControlRoomTaskExecutor(service, { router: { route }, run: vi.fn<ControlRoomTaskRunner["run"]>() }, acpRegistry());
      const result = await executor.createAndStart({ projectId: project.id, title: "Revisar", prompt: "Revise o texto." });
      expect(result.executionError).toContain("Nenhum provedor ativo");
      expect(store.getTask(result.task.id)).toMatchObject({ status: "queued", dispatchLease: null });
    } finally {
      store.close();
    }
  });

  it("mantém a tarefa na fila quando a autenticação impede escolher Claude", async () => {
    const { service, store } = await fixture();
    try {
      const project = service.registerProject({ name: "Core", path: process.cwd() });
      const incompatible = service.createTask({ projectId: project.id, kind: "implementation", title: "Implementação", prompt: "Implemente a mudança." });
      const compatible = service.createTask({ projectId: project.id, kind: "review", title: "Revisão", prompt: "Revise o texto." });
      const route = vi.fn<ControlRoomTaskRunner["router"]["route"]>().mockResolvedValue({ selected: null, taskKind: "review", candidates: [
        { provider: "claude", score: -900, reasons: [], health: { provider: "claude", available: true, authenticated: false, detail: "Faca login." } }] });
      const runner = { router: { route }, run: vi.fn<ControlRoomTaskRunner["run"]>() };
      const executor = new ControlRoomTaskExecutor(service, runner, acpRegistry());

      await expect(executor.start(incompatible.id, "claude")).rejects.toThrow("Claude Code nao pode executar esta tarefa: sem autenticacao. Faca login.");
      await expect(executor.start(compatible.id)).rejects.toThrow("Nenhum provedor ativo no modo Automatico");
      expect(runner.run).not.toHaveBeenCalled();
      for (const task of [incompatible, compatible]) {
        expect(store.getTask(task.id)).toMatchObject({ status: "queued", dispatchLease: null });
        expect(store.listExecutions(task.id)).toHaveLength(0);
      }
    } finally {
      store.close();
    }
  });
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "eleazar-control-room-executor-"));
  temporaryDirectories.push(directory);
  const store = new SqliteControlRoomStore(join(directory, ".eleazar", "control-room.sqlite"));
  return { directory, store, service: createLocalControlRoomService(store) };
}

function fakeRunner(result: OrchestratorRun["result"]): ControlRoomTaskRunner {
  const route: RouteDecision = {
    taskKind: "planning",
    selected: result.provider,
    candidates: [{ provider: result.provider, score: 100, reasons: ["teste"], health: { provider: result.provider, available: true, authenticated: true, detail: "teste" } }]
  };
  return {
    router: { route: async () => route },
    run: async (_request: AgentRunRequest, _preferredProvider?: ProviderName) => ({ route, result })
  };
}

/** The run reads the Git state of this repository, which takes longer when the whole suite runs in parallel. */
async function settle(store: SqliteControlRoomStore, taskId: string): Promise<void> {
  await vi.waitFor(() => expect(["completed", "failed"]).toContain(store.getTask(taskId)?.status), { timeout: 10_000 });
}
