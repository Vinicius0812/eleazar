// Health and limited recovery of the local server of this app. It has no way to end a process: it only asks for a new
// server after its own one has ended, so it can neither stop someone else's service nor leave two servers running.

/**
 * `start` resolves when a new server is ready and rejects only after a failed one is gone. `probe` answers whether the
 * server responds. States: `ok`, `slow` (alive, not answering), `recovering` and `down` (gave up, waits for the operator).
 */
function createSupervisor({ start, probe, onState = () => undefined, delays = [1000, 5000, 15000], windowMs = 600000,
  everyMs = 15000, maxMisses = 4, now = Date.now }) {
  let state = "ok", timer, failures = [], misses = 0, restarts = 0, epoch = 0;
  let launching = false, stopped = false, suspended = false;

  function change(next, restarted = false) {
    if (state === next && !restarted) return;
    state = next;
    onState(next, { restarted });
  }

  function later(action, ms) {
    clearTimeout(timer);
    timer = setTimeout(action, ms);
    timer.unref?.();
  }

  function monitor() {
    if (stopped || suspended || state === "recovering" || state === "down") return;
    const mine = ++epoch;
    later(async () => {
      const healthy = await Promise.resolve().then(probe).catch(() => false);
      if (mine !== epoch) return; // it ended, was suspended or was stopped meanwhile
      misses = healthy ? 0 : misses + 1;
      if (healthy) change("ok");
      // Work may still be in progress behind a slow answer, so the server is reported and never ended for it.
      else if (misses >= maxMisses) change("slow");
      monitor();
    }, everyMs);
  }

  function plan() {
    failures = failures.filter(at => now() - at < windowMs);
    if (failures.length >= delays.length) return change("down");
    const delay = delays[failures.length];
    failures.push(now());
    change("recovering");
    if (!stopped) later(() => { launch(true); }, delay);
  }

  async function launch(restarted) {
    if (stopped || launching) return;
    launching = true;
    clearTimeout(timer);
    change("recovering");
    try { await start(); }
    catch {
      launching = false;
      if (!stopped) plan();
      return;
    }
    launching = false;
    if (stopped) return;
    if (restarted) restarts++;
    change("ok", restarted);
    monitor();
  }

  return {
    state: () => state,
    restarts: () => restarts,
    watch: monitor,
    /** The server that was ready has ended. `requested`: the restart asked for in the interface, which is not a failure. */
    exited(requested = false) {
      if (stopped) return;
      epoch++;
      misses = 0;
      clearTimeout(timer);
      if (requested) launch(false);
      else plan();
    },
    /** Explicit new attempt of the operator, after giving up. */
    retry() {
      if (state !== "down") return;
      failures = [];
      launch(true);
    },
    suspend() {
      suspended = true;
      epoch++;
      clearTimeout(timer);
    },
    /** Answers missed around a suspension count for nothing, and a recovery that was waiting goes on. */
    resume() {
      if (!suspended || stopped) return;
      suspended = false;
      misses = 0;
      if (state === "recovering") { if (!launching) later(() => { launch(true); }, delays[0]); }
      else monitor();
    },
    stop() {
      stopped = true;
      epoch++;
      clearTimeout(timer);
    }
  };
}

const stateText = { ok: "respondendo", slow: "sem resposta", recovering: "reiniciando", down: "parado" };

/** Only counts and sizes: no path, name or content. `serverBytes` is null until the server reports it. */
function describeResources({ state, restarts, processes, appBytes, serverBytes }) {
  const size = bytes => Math.round(bytes / 1048576) + " MB";
  return "Servidor local " + stateText[state] + " · reinícios automáticos: " + restarts + " · memória aproximada: aplicativo " +
    size(appBytes) + " em " + processes + " processos, servidor " + (serverBytes ? size(serverBytes) : "não informada");
}

module.exports = { createSupervisor, describeResources, stateText };
