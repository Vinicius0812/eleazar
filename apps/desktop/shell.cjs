// Tray, background and start with Windows. Electron is injected, so every failure can be simulated in tests.
const { activeWork } = require("./security.cjs");

/** Passed by Windows at login, never by the shortcut: it tells an automatic start from the operator opening the app. */
const loginArg = "--eleazar-login";

const consents = {
  closeToTray: {
    message: "Manter o Eleazar em segundo plano ao fechar a janela?",
    detail: "Fechar a janela deixará de encerrar o aplicativo. O servidor local, as tarefas em andamento e as automações ativas continuarão funcionando e podem consumir a cota dos provedores.\n\nPara encerrar de verdade, use Sair do Eleazar no ícone da bandeja, perto do relógio.",
    accept: "Continuar em segundo plano"
  },
  openAtLogin: {
    message: "Abrir o Eleazar quando você entrar no Windows?",
    detail: "O aplicativo será incluído na inicialização do seu usuário. As automações ativas voltarão a rodar assim que ele abrir e podem consumir a cota dos provedores.\n\nVocê pode desfazer isso aqui ou no Gerenciador de Tarefas do Windows.",
    accept: "Abrir com o Windows"
  },
  notifications: {
    message: "Receber notificações do Eleazar no Windows?",
    detail: "Elas avisam sobre tarefas, decisões pendentes, automações, limites de uso e indisponibilidade, quando a janela não estiver em uso. Não mostram títulos, pedidos, respostas nem nomes de projetos.\n\nPara isso, o aplicativo consulta o servidor local e, a cada 10 minutos, o estado dos CLIs instalados. Nenhum pedido é enviado a um modelo.",
    accept: "Ativar notificações"
  }
};

/** First line of the tray menu. `automations` is the list of the local API; only the active ones are counted. */
function stateLabel(status, automations) {
  if (!status) return "Servidor local indisponível";
  const work = activeWork(status);
  const active = Array.isArray(automations) ? automations.filter(item => item?.status === "active").length : 0;
  return (work.length ? "Em andamento: " + work.join(", ") : "Sem trabalho em andamento") +
    (active ? " · " + active + (active === 1 ? " automação ativa" : " automações ativas") : "");
}

/**
 * `login` is null where starting with Windows is not offered. `emit(kind, detail)` reports `hidden`, `shown`,
 * `tray-failed` and `tray-lost`. `readState` answers one line of the menu or a list of them, and `retry` the action
 * that starts the local server again, or null while there is nothing to retry.
 */
function createShell({ preferences, createTray, buildMenu, login, ask, getWindow, readState, exit, emit = () => undefined,
  notices = { supported: () => false, sync() {} }, retry = () => null, diagnostics = () => "",
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)), watchMs = 30000 }) {
  let tray, watch, requested = false, changing = false;

  /** Windows does not report a refused icon, but it only gives a position to an icon that exists. */
  function trayWorks() {
    try {
      if (!tray || tray.isDestroyed()) return false;
      const { width, height } = tray.getBounds();
      return width > 0 && height > 0;
    } catch { return false; }
  }

  function stopTray() {
    clearInterval(watch);
    try { tray?.destroy(); } catch { /* already gone */ }
    tray = undefined;
  }

  async function openMenu() {
    const state = await Promise.resolve().then(readState).catch(() => stateLabel(null));
    if (!tray || tray.isDestroyed()) return;
    const again = retry();
    tray.popUpContextMenu(buildMenu([
      { label: "Abrir o Eleazar", click: show },
      ...[state].flat().filter(Boolean).map(label => ({ label, enabled: false })),
      ...(again ? [{ label: "Tentar iniciar o servidor local", click: again }] : []),
      { type: "separator" },
      { label: "Sair do Eleazar", click: exit }
    ]));
  }

  /** At login the taskbar may take a moment, so the icon gets about 5 s to be confirmed. */
  async function startTray() {
    try {
      if (!tray) {
        tray = createTray();
        tray.setToolTip("Eleazar");
        tray.on("click", show);
        tray.on("right-click", () => { openMenu().catch(() => undefined); });
      }
    } catch (error) {
      stopTray();
      emit("tray-failed", error?.message);
      return false;
    }
    for (let attempt = 0; attempt < 20 && tray; attempt++) {
      if (trayWorks()) return true;
      await wait(250);
    }
    emit("tray-failed", "O Windows não confirmou o ícone.");
    return false;
  }

  function show() {
    clearInterval(watch);
    const window = getWindow();
    if (!window) { requested = true; return; }
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    emit("shown");
  }

  /** While hidden, the icon is the way back: if it is gone in two checks in a row, the window returns. */
  function watchTray() {
    clearInterval(watch);
    let misses = 0;
    watch = setInterval(() => {
      misses = trayWorks() ? 0 : misses + 1;
      if (misses < 2) return;
      emit("tray-lost");
      show();
    }, watchMs);
    watch.unref?.();
    emit("hidden");
  }

  /** False when the window must not disappear: without the choice of the operator or without a working icon. */
  function hideToTray() {
    const window = getWindow();
    if (!window || !preferences.get().closeToTray || !trayWorks()) return false;
    window.hide();
    watchTray();
    return true;
  }

  /** Prepares the tray and answers whether the window may start hidden. */
  async function start(argv) {
    const { closeToTray, startHidden } = preferences.get();
    if (!closeToTray) return false;
    const working = startTray();
    if (!startHidden || !argv.includes(loginArg)) return false;
    return await working && !requested;
  }

  function readLogin() {
    if (!login) return { available: false, openAtLogin: false, blocked: false };
    try { return { available: true, ...login.read() }; }
    catch { return { available: false, openAtLogin: false, blocked: false }; }
  }

  function settings() {
    const { available, openAtLogin, blocked } = readLogin();
    return { ...preferences.get(), trayWorking: trayWorks(), loginAvailable: available, openAtLogin, loginBlocked: blocked,
      notificationsAvailable: notices.supported(), diagnostics: diagnostics(), problem: preferences.problem() };
  }

  const changes = {
    async closeToTray(value) {
      if (!value) {
        preferences.save({ closeToTray: false, startHidden: false });
        stopTray();
        return;
      }
      if (!await ask(consents.closeToTray)) return;
      if (!await startTray()) {
        stopTray();
        throw Error("O Windows não confirmou o ícone na bandeja. A opção continua desligada.");
      }
      try { preferences.save({ closeToTray: true }); } catch (error) { stopTray(); throw error; }
    },
    async openAtLogin(value) {
      if (!readLogin().available) throw Error("A inicialização com o Windows não está disponível nesta cópia do aplicativo.");
      if (value && !await ask(consents.openAtLogin)) return;
      if (!value) preferences.save({ startHidden: false });
      try { login.write(value); } catch { /* the reading below tells what is in effect */ }
      if (readLogin().openAtLogin !== value) throw Error("O Windows não confirmou a mudança na inicialização.");
    },
    async startHidden(value) {
      if (value && (!preferences.get().closeToTray || !readLogin().openAtLogin)) {
        throw Error("Para iniciar na bandeja, ligue antes a bandeja e a abertura com o Windows.");
      }
      preferences.save({ startHidden: value });
    },
    async notifications(value) {
      if (value && !notices.supported()) throw Error("As notificações do Windows não estão disponíveis agora.");
      if (value && !await ask(consents.notifications)) return;
      preferences.save({ notifications: value });
      notices.sync();
    }
  };

  /** Always answers with the state in effect; `error` explains why it may not be the one asked for. */
  async function change(key, value) {
    if (typeof key !== "string" || !Object.hasOwn(changes, key) || typeof value !== "boolean") throw Error("Preferência inválida.");
    if (changing) return { ...settings(), error: "Conclua a mudança anterior antes de fazer outra." };
    changing = true;
    let error;
    try { if (settings()[key] !== value) await changes[key](value); }
    catch (reason) { error = reason.message; }
    finally { changing = false; }
    return { ...settings(), ...(error ? { error } : {}) };
  }

  return { change, hideToTray, settings, show, start, stop: stopTray, watchTray };
}

/** The only two messages the interface can send. `trusted` decides by the sender, before anything is read. */
function registerSettings(ipc, shell, trusted) {
  const guard = action => (event, ...values) => {
    if (!trusted(event)) throw Error("Origem não autorizada.");
    return action(...values);
  };
  ipc.handle("eleazar:settings:read", guard(() => shell.settings()));
  ipc.handle("eleazar:settings:change", guard((key, value) => shell.change(key, value)));
}

module.exports = { createShell, loginArg, registerSettings, stateLabel };
