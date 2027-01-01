// Native notices and tray counts, from facts of the local API. Electron is injected, so everything can be simulated.
// No text of the operator or of an agent enters a notice: Windows keeps them in its own history.

const copy = {
  completed: ["Tarefa concluída", "Pronta para revisar no Eleazar.", "tarefas concluídas", "#/tasks"],
  failed: ["Uma tarefa parou com erro", "Abra o Eleazar para ver o motivo.", "tarefas pararam com erro", "#/inbox"],
  decision: ["Uma decisão aguarda você", "Abra o Eleazar para revisar e decidir.", "decisões aguardam você", "#/inbox"],
  pullRequest: ["Um pull request precisa de você", "Abra o Eleazar para ver o que falta.", "pull requests precisam de você", "#/inbox"],
  goal: ["Uma meta precisa de você", "Abra o Eleazar para conferir e decidir.", "metas precisam de você", "#/inbox"],
  automationStarted: ["Uma automação começou", "A análise agendada está em andamento.", "automações começaram", "#/automations"],
  automationCompleted: ["Uma automação terminou", "O resultado está no histórico.", "automações terminaram", "#/automations"],
  automationStopped: ["Uma automação não foi concluída", "O motivo está no histórico.", "automações não foram concluídas", "#/automations"],
  automationPaused: ["Uma automação foi pausada", "Ela só volta a rodar quando for ativada.", "automações foram pausadas", "#/automations"],
  quotaLow: ["Consumo perto do limite", "Um provedor está perto do limite de uso.", "provedores perto do limite de uso", "#/providers"],
  quotaExhausted: ["Limite de uso atingido", "Um provedor atingiu o limite de uso.", "provedores atingiram o limite de uso", "#/providers"],
  providerDown: ["Um provedor ficou indisponível", "Confira a instalação e o login.", "provedores ficaram indisponíveis", "#/providers"],
  serverRecovered: ["O servidor local foi reiniciado", "Tarefas que estavam em andamento foram interrompidas e podem ser retomadas.", "", "#/settings/diagnostics"],
  serverDown: ["O servidor local não está respondendo", "O Eleazar continua verificando. Nada foi encerrado.", "", "#/settings/diagnostics"]
};

/** One notice for each kind, whatever the number of events: an agitated minute does not become a pile of notices. */
function group(events) {
  const kinds = new Map();
  for (const event of events) kinds.set(event.kind, [...(kinds.get(event.kind) ?? []), event]);
  return [...kinds].map(([kind, items]) => {
    const [title, body, many, list] = copy[kind];
    return items.length === 1 ? { tag: kind + ":" + items[0].id, title, body, hash: items[0].hash ?? list }
      : { tag: kind, title: items.length + " " + many, body: "Abra o Eleazar para ver os detalhes.", hash: list };
  });
}

/** Mirrors, without the texts, what the interface calls "Precisa de você" (services/inbox.ts and board.ts). */
function attention(task, { executions = [], actions = [], pullRequests = [] }) {
  if (task.status === "cancelled") return null;
  const own = actions.filter(item => item.taskId === task.id); // newest first, as the API answers
  const pending = own.find(item => item.status === "pending");
  if (pending) return { kind: "decision", key: "action:" + pending.id, publish: true };
  if (task.status === "waiting_approval") return { kind: "decision", key: "waiting" };
  if (task.status === "failed") return { kind: "failed", key: "failed:" + (executions.find(item => item.taskId === task.id)?.id ?? "") };
  if (task.status !== "completed") return null;
  if (own[0]?.status === "failed") return { kind: "failed", key: "action:" + own[0].id, publish: true };
  const problems = pullRequests.filter(item => item.taskId === task.id && item.state === "open").map(item =>
    item.checks?.failed > 0 ? "ci" : item.mergeable === "conflicting" ? "conflict" : item.reviewDecision === "changes_requested" ? "changes" : "").filter(Boolean);
  return problems.length ? { kind: "pullRequest", key: "pr:" + problems.sort().join(), publish: true } : null;
}

const validSnapshot = value => Array.isArray(value?.tasks);

/** Second line of the tray menu; empty when the server did not answer. */
function countsLabel(snapshot) {
  if (!validSnapshot(snapshot)) return "";
  const reasons = snapshot.tasks.map(task => attention(task, snapshot)?.kind);
  const count = kind => reasons.filter(item => item === kind).length;
  const parts = [
    [snapshot.tasks.filter(task => ["planning", "running"].includes(task.status) && !task.waitingForSlot).length, "em andamento"],
    [snapshot.tasks.filter(task => task.waitingForSlot).length, "na fila"],
    [count("decision") + count("pullRequest"), "aguardando você"],
    [count("failed"), "com erro"]
  ].filter(([total]) => total).map(([total, label]) => total + " " + label);
  return "Tarefas: " + (parts.join(" · ") || "nenhuma em andamento ou pendente");
}

const openRun = run => run?.status === "dispatching" || run?.status === "running";

/**
 * What changed between two readings. The first one is only the starting point, and an answer that failed keeps the
 * previous one, so nothing is announced twice after a failure, a restart of the server or a suspension.
 */
function createObserver() {
  let tasks, automations, providers, goalKeys;
  const automated = new Set(); // tasks created by automations: their end is announced once, as an automation
  const pending = new Map(); // runs seen in progress: a newer one may take their place as the last run

  function work(snapshot, list) {
    if (!validSnapshot(snapshot) || !Array.isArray(list)) return [];
    const events = [];
    const add = (kind, id, hash) => events.push({ kind, id, hash });
    for (const { lastRun } of list) if (lastRun?.taskId) automated.add(lastRun.taskId);

    const nextTasks = new Map(snapshot.tasks.map(task => [task.id, { status: task.status, attention: attention(task, snapshot) }]));
    for (const id of automated) if (!nextTasks.has(id) && !list.some(({ lastRun }) => lastRun?.taskId === id)) automated.delete(id);
    if (tasks) for (const [id, task] of nextTasks) {
      const before = tasks.get(id);
      const reason = task.attention;
      const hash = "#/tasks/" + encodeURIComponent(id) + (reason?.publish ? "/publish" : "");
      if (reason) {
        if (reason.key !== before?.attention?.key && !(task.status === "failed" && automated.has(id))) add(reason.kind, id, hash);
      } else if (task.status === "completed" && before?.status !== "completed" && !automated.has(id)) add("completed", id, hash);
    }

    const nextAutomations = new Map(list.map(({ id, status, lastRun }) => [id, { status, run: lastRun }]));
    for (const [id, { status, run }] of nextAutomations) {
      const before = automations?.get(id);
      const same = before?.run?.id === run?.id;
      const paused = before?.status === "active" && status === "paused";
      if (automations && paused) add("automationPaused", id);
      if (!run) continue;
      if (automations && run.trigger === "schedule" && run.status === "running" && !(same && before.run.status === "running")) add("automationStarted", run.id);
      if (openRun(run)) { pending.set(run.id, { automationId: id, taskId: run.taskId }); continue; }
      pending.delete(run.id);
      if (!automations || (same && !openRun(before.run))) continue;
      if (run.status === "completed") add("automationCompleted", run.id);
      // The pause after repeated failures already tells the failure, and the same refusal at every time is told once.
      else if (run.status !== "cancelled" && !paused &&
        !(run.status === "skipped" && before?.run?.status === "skipped" && before.run.reasonCode === run.reasonCode)) add("automationStopped", run.id);
    }
    for (const [runId, { automationId, taskId }] of pending) {
      if (nextAutomations.get(automationId)?.run?.id === runId) continue;
      const status = nextTasks.get(taskId)?.status;
      if (status === "completed") add("automationCompleted", runId);
      else if (status === "failed") add("automationStopped", runId);
      else if (status && status !== "cancelled") continue;
      pending.delete(runId);
    }
    tasks = nextTasks;
    automations = nextAutomations;
    return events;
  }

  function usage(list) {
    if (!Array.isArray(list)) return [];
    const levels = { low: 1, exhausted: 2 };
    const next = new Map(list.filter(item => item?.preferences?.enabled).map(item => [item.provider,
      { down: !item.available || item.authenticated === false, level: levels[item.usage?.quota?.state] ?? 0 }]));
    const events = [];
    for (const [id, { down, level }] of next) {
      const before = providers?.get(id);
      if (!before) continue;
      if (down && !before.down) events.push({ kind: "providerDown", id });
      if (level > before.level) events.push({ kind: level === 2 ? "quotaExhausted" : "quotaLow", id });
    }
    providers = next;
    return events;
  }

  /** The host already decides which goals wait and gives each reason a key. */
  function goals(list) {
    if (!Array.isArray(list)) return [];
    const before = goalKeys;
    goalKeys = new Set(list.map(({ key }) => key));
    return before ? list.filter(({ key }) => !before.has(key)).map(({ goalId }) => ({ kind: "goal", id: goalId, hash: "#/goals/" + encodeURIComponent(goalId) })) : [];
  }

  return { work, usage, goals };
}

/**
 * Reads the local API only while the operator keeps notices on. `create` makes a native notice, `focused` tells
 * whether the window is in use (the page itself already shows the change) and `open` brings a screen forward.
 */
function createNotices({ enabled, supported, read, create, focused, open, log = () => undefined,
  everyMs = 15000, providersMs = 600000, maxShown = 20, now = Date.now }) {
  let observer, timer, suspended = false, generation = 0, providersAt = -Infinity;
  const shown = new Map(); // a notice without a reference loses its click; the oldest ones are let go

  function show({ tag, title, body, hash }, always = false) {
    if (!enabled() || (!always && focused())) return;
    try {
      shown.get(tag)?.close();
      shown.delete(tag);
      const notice = create({ title, body });
      const forget = () => { if (shown.get(tag) === notice) shown.delete(tag); };
      shown.set(tag, notice);
      notice.on("click", () => { forget(); open(hash); });
      notice.on("failed", () => { forget(); log("O Windows recusou uma notificação."); });
      notice.show();
      for (const [oldest, item] of shown) {
        if (shown.size <= maxShown) break;
        shown.delete(oldest);
        item.close();
      }
    } catch { log("Uma notificação não pôde ser criada."); }
  }

  const announce = events => { for (const notice of group(events)) show(notice); };

  async function check(mine) {
    const [snapshot, automations, goals] = await Promise.all([read("snapshot", 10000), read("automations", 10000), read("goals/delivery/attention", 10000)]);
    if (mine !== generation) return;
    announce([...observer.work(snapshot, automations), ...observer.goals(goals)]);
    // This one runs the installed CLIs to read their state (never a model), so it is much rarer.
    if (now() - providersAt < providersMs) return;
    providersAt = now();
    const providers = await read("providers/status", 30000);
    if (mine === generation) announce(observer.usage(providers));
  }

  /** The next reading is only scheduled after the current one ends, so they never pile up. */
  function schedule(ms) {
    const mine = ++generation;
    const again = delay => {
      timer = setTimeout(() => {
        check(mine).catch(() => log("A leitura para notificações falhou.")).then(() => { if (mine === generation) again(everyMs); });
      }, delay);
      timer.unref?.();
    };
    clearTimeout(timer);
    again(ms);
  }

  function stop() {
    generation++;
    clearTimeout(timer);
    observer = undefined;
    providersAt = -Infinity;
    for (const notice of shown.values()) try { notice.close(); } catch { /* already gone */ }
    shown.clear();
  }

  return {
    supported, stop,
    /** Follows the choice of the operator. Turning on starts from the current state, without announcing the past. */
    sync() {
      if (!enabled()) return stop();
      if (observer) return;
      observer = createObserver();
      if (!suspended) schedule(0);
    },
    server(kind) { for (const notice of group([{ kind, id: "local" }])) show(notice, true); },
    suspend() { suspended = true; generation++; clearTimeout(timer); },
    resume() {
      if (!suspended) return;
      suspended = false;
      if (observer) schedule(everyMs);
    }
  };
}

module.exports = { countsLabel, createNotices, createObserver, group };
