const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, Notification, powerMonitor, session, shell: system, Tray } = require("electron");
const { spawn } = require("node:child_process");
const { createServer } = require("node:http");
const { readFileSync, readdirSync, mkdtempSync, writeFileSync } = require("node:fs");
const { join, extname } = require("node:path");
const { homedir } = require("node:os");
const { createInterface } = require("node:readline");
const { pathToFileURL } = require("node:url");
const { activeWork, externalUrl, permissionAllowed, safeOutput, trustedSender } = require("./security.cjs");
const { openPreferences } = require("./preferences.cjs");
const { createShell, loginArg, registerSettings, stateLabel } = require("./shell.cjs");
const { createLog, failureMessage, wholeLines } = require("./desktop-log.cjs");
const { countsLabel, createNotices } = require("./notices.cjs");
const { createSupervisor, describeResources, stateText } = require("./supervisor.cjs");
const { createConditions } = require("./conditions.cjs");

const runtime = join(process.resourcesPath, "runtime");
const ui = "http://127.0.0.1:4173";
const api = "http://127.0.0.1:4317";
const smoke = process.argv.includes("--eleazar-smoke");
// Explicit choice of whoever runs the smoke: a real, temporary tray icon and a window that appears for a moment.
const realTray = smoke && process.argv.includes("--eleazar-smoke-tray");
if (smoke) app.setPath("userData", mkdtempSync(join(process.env.ELEAZAR_SMOKE_ROOT || app.getPath("temp"), "eleazar-test-")));
const data = app.getPath("userData");
let child, window, server, stopping = false, ready = false, closeAllowed = false, asking = false;
// For the report of a failure: what was being done, how the server ended and the end of its error output.
let step = "início", failed = false, backendExit = "", backendErrors = "", serverBytes = null, resourceLog;
// The user's folder in every form it takes in an error: plain, inside JSON, with slashes and as an address.
const homes = [homedir(), homedir().replaceAll("\\", "\\\\"), homedir().replaceAll("\\", "/"), pathToFileURL(homedir()).href];
const safe = text => safeOutput(text, process.env, homes);
const log = createLog({ path: join(data, "logs", "desktop.log"), clean: safe });
// What the handlers decided, for the smoke checks. In the smoke, links are only recorded, never opened.
// `status` replaces what the server says is in progress, and `answer` is the button chosen in the questions of the exit.
const record = { opened: [], refused: [], deniedPermissions: [], asked: [], consent: false, login: [], notices: [], requests: [],
  realTray, tray: null, status: null, answer: 0, show: () => shell.show(), requestExit: () => requestExit(),
  endServer: () => child?.kill(), restarts: () => supervisor.restarts(), readStatus: () => readApi("host/status", 1500) };
const openExternal = smoke ? async url => { record.opened.push(url); } : url => system.openExternal(url);
// Windows only shows notices of an app it can identify; this is the installer's appId.
// It also names the entry of the app in the start with Windows.
app.setAppUserModelId("dev.eleazar.desktop");

const preferences = openPreferences(join(data, "desktop-preferences.json"));
const supervisor = createSupervisor({ start: startBackend, onState: serverChanged, probe: async () => {
  if (child?.connected) child.send("eleazar:resources", () => undefined); // the answer is kept for the diagnostics
  return Boolean(await readApi("host/status", 5000));
} });
const conditions = createConditions({ online: () => net.isOnline(),
  send: message => { if (child?.connected) child.send(message, () => undefined); } });
const notices = createNotices({
  enabled: () => !stopping && preferences.get().notifications,
  supported: () => smoke || Notification.isSupported(),
  // The state of the providers runs the installed CLIs, which the smoke must never touch.
  read: (path, timeout) => smoke && path.startsWith("providers/") ? null : readApi(path, timeout),
  create: createNotice,
  focused: () => Boolean(window?.isVisible() && window.isFocused()),
  open: hash => { showWindow(); sendToPage("eleazar:open", hash); },
  log: text => log.write("app", text)
});
const shell = createShell({ preferences, createTray, buildMenu: items => Menu.buildFromTemplate(items), login: loginItem(), ask,
  notices, diagnostics: resources, retry: () => supervisor.state() === "down" ? supervisor.retry : null,
  getWindow: () => window, readState, exit: () => { requestExit().catch(() => undefined); },
  emit: (kind, detail) => log.write("app", "Bandeja: " + kind + (detail ? ". " + detail : "")) });
registerSettings(ipcMain, shell, event => !stopping && trustedSender(event, window?.webContents, ui));

/** In the smoke the icon file is read, but nothing is added to the real taskbar unless the real tray was asked for. */
function createTray() {
  const icon = nativeImage.createFromPath(join(runtime, "icon.png"));
  if (icon.isEmpty()) throw Error("O ícone da bandeja não pôde ser carregado.");
  if (!smoke || realTray) return record.tray = new Tray(icon.resize({ width: 32, height: 32 }));
  let destroyed = false;
  return record.tray = { on() {}, setToolTip() {}, popUpContextMenu() {}, destroy() { destroyed = true; }, isDestroyed: () => destroyed,
    getBounds: () => ({ width: 16, height: 16 }) };
}

/** The window of the ordinary smoke stays hidden, so it never takes the focus of whoever is using the computer. */
function showWindow() {
  if (!smoke || realTray) shell.show();
}

/** Question of the exit. The smoke records it and gives the answer it was told to. */
async function choose(options) {
  if (smoke) { record.asked.push(options.message); return record.answer; }
  return (await dialog.showMessageBox(window, options)).response;
}

/** In the smoke the notice is only recorded, with a way to simulate the click. */
function createNotice(options) {
  if (!smoke) return new Notification(options);
  const listeners = {};
  return { on: (name, listener) => { listeners[name] = listener; }, close() {}, show() { record.notices.push({ ...options, click: () => listeners.click() }); } };
}

/** The page is told, never reloaded: what the operator is writing stays where it is. */
function sendToPage(channel, value) {
  if (!stopping && window && !window.webContents.isDestroyed()) window.webContents.send(channel, value);
}

function resources() {
  const metrics = app.getAppMetrics();
  return describeResources({ state: supervisor.state(), restarts: supervisor.restarts(), processes: metrics.length, serverBytes,
    appBytes: metrics.reduce((total, { memory }) => total + memory.workingSetSize * 1024, 0) });
}

function serverChanged(state, { restarted }) {
  log.write("app", "Servidor local " + stateText[state] + (restarted ? " após reinício automático." : "."));
  if (restarted) {
    sendToPage("eleazar:recovered");
    notices.server("serverRecovered");
  } else if (state === "slow") notices.server("serverDown");
  else if (state === "down") offerRetry().catch(() => undefined);
}

/** The window stays open whatever the answer, so a draft can still be copied. */
async function offerRetry() {
  if (smoke) return fail(Error("O servidor local não voltou após as tentativas de recuperação."));
  if (stopping || !window) return;
  shell.show();
  const { response } = await dialog.showMessageBox(window, {
    type: "error", message: "O servidor local parou e não voltou após algumas tentativas.",
    detail: "Os textos abertos na janela continuam nela, mas nada pode ser salvo ou executado até o servidor voltar.\n\nRegistro completo: " + log.path,
    buttons: ["Manter a janela aberta", "Tentar de novo", "Sair do Eleazar"], defaultId: 1, cancelId: 0, noLink: true
  });
  if (response === 1) supervisor.retry();
  if (response === 2) await requestExit();
}

/** Start with Windows, for the current user only. The smoke keeps it in memory and never reaches the system. */
function loginItem() {
  if (smoke) return { read: () => ({ openAtLogin: record.login.at(-1) === true, blocked: false }), write: value => { record.login.push(value); } };
  if (process.platform !== "win32" || !app.isPackaged) return null;
  const args = [loginArg];
  return {
    read() {
      const { openAtLogin, executableWillLaunchAtLogin } = app.getLoginItemSettings({ args });
      return { openAtLogin, blocked: openAtLogin && !executableWillLaunchAtLogin };
    },
    write: openAtLogin => app.setLoginItemSettings({ openAtLogin, args })
  };
}

async function ask({ message, detail, accept }) {
  if (smoke) { record.asked.push(message); return record.consent; }
  if (!window) return false;
  const { response } = await dialog.showMessageBox(window, { type: "question", message, detail, buttons: ["Cancelar", accept], defaultId: 0, cancelId: 0, noLink: true });
  return response === 1;
}

/** Null without an answer of our own server: while it is not ready, whoever holds the port is not asked anything. */
async function readApi(path, timeout) {
  if (!ready) return null;
  return fetch(api + "/api/control-room/" + path, { signal: AbortSignal.timeout(timeout) })
    .then(response => response.ok ? response.json() : null).catch(() => null);
}

async function readState() {
  const [status, automations, snapshot] = await Promise.all([readApi("host/status", 1500), readApi("automations", 1500), readApi("snapshot", 1500)]);
  return [stateLabel(status, automations), countsLabel(snapshot)];
}

function serveUi() {
  const files = new Map();
  const dir = join(runtime, "ui");
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
    ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf" };
  for (const file of readdirSync(dir, { recursive: true })) {
    const type = types[extname(file)];
    if (type) files.set("/" + file.replaceAll("\\", "/"), { type, body: readFileSync(join(dir, file)) });
  }
  server = createServer((req, res) => {
    const file = files.get(req.url === "/" ? "/index.html" : req.url.split("?")[0]);
    // An open window keeps its files while the server recovers: the editor, for one, is loaded on demand.
    if (!(ready || window) || req.headers.host !== "127.0.0.1:4173" || req.method !== "GET" || !file) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": file.type, "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'self'; connect-src " + api +
      "; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: " + api +
      "; worker-src 'self' blob:; font-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
    res.end(file.body);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(4173, "127.0.0.1", resolve);
  });
}

function shutdown(code = 0, destroyWindow = true) {
  if (stopping) return;
  if (failed) code = 1; // a failure already seen is never reported as success
  stopping = true;
  ready = false;
  clearInterval(resourceLog);
  supervisor.stop();
  conditions.stop();
  notices.stop();
  shell.stop();
  server?.close();
  server?.closeAllConnections();
  if (destroyWindow) window?.destroy();
  if (!child || child.exitCode !== null) return app.exit(code);
  child.once("exit", () => app.exit(code));
  endServer(child);
}

/** Asks our own server for an orderly end, and only insists after 10 s. */
function endServer(own) {
  const timer = setTimeout(() => own.kill(), 10000);
  own.once("exit", () => clearTimeout(timer));
  if (own.connected) own.disconnect();
}

// The real exit ends the local server and its agents, so work in progress needs an explicit choice.
// `trayMissing`: the operator expected the app to stay in the tray, but the icon is not there.
async function requestExit(trayMissing = false) {
  if (stopping) return;
  if (!window) return shutdown();
  if (asking) return showWindow();
  asking = true;
  try {
    const status = record.status ?? await readApi("host/status", 3000); // only the smoke sets it
    if (stopping || !window) return;
    const work = ready ? activeWork(status) : [];
    if (work.length || trayMissing) showWindow(); // a question over a hidden window would not be seen
    if (trayMissing && !work.length) {
      const response = await choose({
        type: "warning", message: "O ícone da bandeja não está disponível. Sair do Eleazar?",
        detail: "Sem o ícone, a janela não pode ser escondida. Ao sair, as automações ativas param até o Eleazar ser aberto de novo.",
        buttons: ["Manter a janela aberta", "Sair do Eleazar"], defaultId: 0, cancelId: 0
      });
      if (response !== 1 || stopping || !window) return;
    }
    if (work.length) {
      const response = await choose({
        type: "warning", message: "Fechar o Eleazar e interromper o trabalho em andamento?",
        detail: "Em andamento: " + work.join(", ") + ".\n\nOs agentes serão encerrados. As alterações já gravadas ficam nas pastas, e as tarefas interrompidas podem ser retomadas depois.",
        buttons: ["Continuar trabalhando", "Interromper e fechar"], defaultId: 0, cancelId: 0
      });
      if (response !== 1 || stopping || !window) return;
    }
    closeAllowed = true;
    window.close();
  } finally { asking = false; }
}

function fail(error) {
  if (stopping || failed) return;
  failed = true;
  ready = false;
  const failedStep = step; // the smoke checks may go on until the report
  // The exit of the server may arrive before the end of its output, or right after the error it caused.
  setTimeout(() => {
    const busyPort = error?.code === "EADDRINUSE" ? "a porta 4173 já está em uso por outro programa. " : "";
    const cause = busyPort + safe(error?.message || error?.name);
    log.write("app", "Falha. Etapa: " + failedStep + ". " + (error?.stack || cause));
    const text = failureMessage({ step: failedStep, cause, exit: backendExit, output: safe(backendErrors), logPath: log.path });
    if (smoke) console.error("Falha no teste do Eleazar. " + safe(text));
    else dialog.showErrorBox("Eleazar", text);
    shutdown(1);
  }, 500);
}

/** Rejects only when the failed server is already gone, so a new attempt never runs beside it. */
function startBackend() {
  if (child) return Promise.reject(Error("O servidor local anterior ainda não encerrou."));
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ELEAZAR_CONTROL_ROOM_PORT: "4317", ELEAZAR_MANAGED_CONTROL_ROOM: "1",
      ELEAZAR_CONTROL_ROOM_DATA_DIR: join(data, ".eleazar") };
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    const own = child = spawn(join(runtime, "node.exe"), [join(runtime, "backend.mjs")], {
      cwd: data, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"]
    });
    serverBytes = null;
    own.on("message", message => { if (Number.isFinite(message?.rss)) serverBytes = message.rss; });
    backendExit = backendErrors = ""; // a restarted server does not answer for the previous one
    const lines = wholeLines(line => {
      backendErrors = (backendErrors + line + "\n").slice(-20000);
      log.write("servidor", line);
    });
    child.stderr.setEncoding("utf8").on("data", lines.push).on("end", lines.end);
    let started = false, late = false; // `ready` is also cleared by a failure elsewhere
    const timer = setTimeout(() => { late = true; endServer(own); }, 30000);
    child.on("error", error => {
      if (own.pid !== undefined) return log.write("app", "Servidor local: " + error.message); // it is running; its exit tells the rest
      clearTimeout(timer);
      child = undefined;
      reject(error);
    });
    child.once("exit", (code, signal) => {
      backendExit = "O servidor local encerrou com " + (signal ? "o sinal " + signal : "o código " + code) + (started ? ", depois de ficar pronto." : ", antes de ficar pronto.");
      log.write("app", backendExit);
      clearTimeout(timer);
      child = undefined;
      ready = false;
      if (stopping) return;
      if (started && window) return supervisor.exited(code === 75);
      const error = Error(late ? "O servidor local não ficou pronto em 30 s." : "O servidor local encerrou sem ser solicitado.");
      if (started) fail(error);
      else reject(error);
    });
    // A successful bind by our child is essential. A responding port alone
    // could belong to a different Eleazar instance or an unrelated process.
    createInterface({ input: child.stdout }).on("line", line => {
      if (line !== "Eleazar Control Room API: " + api || stopping || late || child !== own) return;
      clearTimeout(timer);
      started = true;
      ready = true;
      conditions.serverReady();
      resolve();
    });
  });
}

async function openPanel() {
  log.write("app", "Eleazar " + app.getVersion() + " iniciado.");
  step = "abrir a interface local";
  await serveUi();
  step = "iniciar o servidor local";
  await startBackend();
  step = "preparar a bandeja";
  const hidden = await shell.start(process.argv);
  if (stopping || failed) return;
  step = "criar a janela";
  const browser = session.defaultSession;
  browser.setPermissionRequestHandler((_contents, permission, answer, details) => {
    const allowed = permissionAllowed(permission, details.requestingUrl, ui);
    if (smoke && !allowed) record.deniedPermissions.push(permission);
    answer(allowed);
  });
  browser.setPermissionCheckHandler((_contents, permission, origin) => permissionAllowed(permission, origin, ui));
  browser.webRequest.onBeforeRequest((details, answer) => {
    const url = new URL(details.url);
    const localApi = ready && url.origin === api && url.pathname.startsWith("/api/control-room/");
    const allowed = url.origin === ui || (localApi && (!smoke ||
      (["GET", "OPTIONS"].includes(details.method) && /^\/api\/control-room\/(host\/status|snapshot|projects\/)/.test(url.pathname)))) ||
      ["blob:", "data:"].includes(url.protocol);
    if (smoke && allowed && localApi) record.requests.push(details.method + " " + url.pathname);
    answer({ cancel: !allowed });
  });
  window = new BrowserWindow({ width: 1440, height: 920, show: !smoke && !hidden, autoHideMenuBar: true,
    icon: join(runtime, "icon.png"),
    webPreferences: { preload: join(__dirname, "preload.cjs"), nodeIntegration: false, contextIsolation: true, sandbox: true } });
  window.webContents.on("will-navigate", event => event.preventDefault());
  window.webContents.on("will-redirect", event => event.preventDefault());
  // No window is ever created here: a verified HTTPS link goes to the system browser, the rest is ignored.
  window.webContents.setWindowOpenHandler(({ url }) => {
    const target = externalUrl(url);
    if (target) openExternal(target).catch(() => undefined);
    else if (smoke) record.refused.push(url);
    return { action: "deny" };
  });
  window.on("close", event => {
    if (closeAllowed || stopping) return;
    event.preventDefault();
    if (shell.hideToTray()) return;
    requestExit(preferences.get().closeToTray).catch(() => undefined);
  });
  if (hidden) shell.watchTray();
  // Windows is signing out or shutting down and does not wait for questions: only the orderly end of the server is asked for.
  window.on("session-end", () => shutdown(0, false));
  window.webContents.on("will-prevent-unload", event => {
    if (smoke) return event.preventDefault(); // a real question would wait for an answer until the time limit
    shell.show();
    const discard = dialog.showMessageBoxSync(window, {
      type: "warning", message: "Descartar alterações não salvas e sair do Eleazar?",
      buttons: ["Continuar editando", "Descartar e sair"], defaultId: 0, cancelId: 0
    });
    if (discard === 1) event.preventDefault();
    else closeAllowed = false; // still open: new work may start before the next attempt
  });
  window.on("closed", () => { window = undefined; shutdown(); });
  step = "cadastrar o projeto de teste";
  const route = smoke ? await createSmokeProject() : "";
  step = "carregar a interface";
  await window.loadURL(ui + "/" + route);
  if (stopping || failed) return;
  supervisor.watch();
  notices.sync();
  // The computer is never kept awake. Unlocking also counts as a return, in case Windows does not report one.
  // Hibernating is reported as a suspension. The server is told first: Windows gives only a moment.
  powerMonitor.on("suspend", () => { conditions.suspend(); log.write("app", "O computador foi suspenso."); supervisor.suspend(); notices.suspend(); });
  for (const event of ["resume", "unlock-screen"]) powerMonitor.on(event, () => { conditions.resume(); supervisor.resume(); notices.resume(); });
  conditions.watch();
  resourceLog = setInterval(() => log.write("app", resources()), 3600000);
  if (smoke) {
    step = "verificar o aplicativo";
    await require("./smoke-checks.cjs").runSmokeChecks(window, ui, record);
    if (!failed) shutdown(); // otherwise fail() is about to report and end it
  } else step = "manter o painel aberto";
}

async function createSmokeProject() {
  const path = mkdtempSync(join(data, "project-"));
  writeFileSync(join(path, "example.ts"), "const example = 42;\n");
  const response = await fetch(api + "/api/control-room/projects", {
    method: "POST", headers: { "Content-Type": "application/json", Origin: ui },
    body: JSON.stringify({ name: "Exemplo", path })
  });
  if (!response.ok) throw Error("Cadastro de teste falhou: " + response.status);
  const project = await response.json();
  return "#/projects/" + project.id + "/files?directory=" + project.directories[0].id + "&path=example.ts";
}

if (!app.requestSingleInstanceLock()) app.exit(smoke ? 1 : 0);
else {
  // Only the operator brings the window forward: a second start made by Windows at login changes nothing.
  app.on("second-instance", (_event, argv) => { if (!argv.includes(loginArg)) shell.show(); });
  app.on("before-quit", event => {
    event.preventDefault();
    if (smoke) shutdown();
    else requestExit().catch(() => undefined);
  });
  app.whenReady().then(openPanel).catch(fail);
}
