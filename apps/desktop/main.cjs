const { app, BrowserWindow, dialog, session, shell } = require("electron");
const { spawn } = require("node:child_process");
const { createServer } = require("node:http");
const { readFileSync, readdirSync, mkdtempSync, writeFileSync } = require("node:fs");
const { join, extname } = require("node:path");
const { homedir } = require("node:os");
const { createInterface } = require("node:readline");
const { pathToFileURL } = require("node:url");
const { activeWork, externalUrl, permissionAllowed, safeOutput } = require("./security.cjs");
const { createLog, failureMessage, wholeLines } = require("./desktop-log.cjs");

const runtime = join(process.resourcesPath, "runtime");
const ui = "http://127.0.0.1:4173";
const api = "http://127.0.0.1:4317";
const smoke = process.argv.includes("--eleazar-smoke");
if (smoke) app.setPath("userData", mkdtempSync(join(process.env.ELEAZAR_SMOKE_ROOT || app.getPath("temp"), "eleazar-test-")));
const data = app.getPath("userData");
let child, window, server, stopping = false, ready = false, closeAllowed = false, asking = false;
// For the report of a failure: what was being done, how the server ended and the end of its error output.
let step = "início", failed = false, backendExit = "", backendErrors = "";
// The user's folder in every form it takes in an error: plain, inside JSON, with slashes and as an address.
const homes = [homedir(), homedir().replaceAll("\\", "\\\\"), homedir().replaceAll("\\", "/"), pathToFileURL(homedir()).href];
const safe = text => safeOutput(text, process.env, homes);
const log = createLog({ path: join(data, "logs", "desktop.log"), clean: safe });
// What the handlers decided, for the smoke checks. In the smoke, links are only recorded, never opened.
const record = { opened: [], refused: [], deniedPermissions: [] };
const openExternal = smoke ? async url => { record.opened.push(url); } : url => shell.openExternal(url);
// Windows only shows notices of an app it can identify; this is the installer's appId.
app.setAppUserModelId("dev.eleazar.desktop");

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
    if (!ready || req.headers.host !== "127.0.0.1:4173" || req.method !== "GET" || !file) {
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

function shutdown(code = 0) {
  if (stopping) return;
  if (failed) code = 1; // a failure already seen is never reported as success
  stopping = true;
  ready = false;
  server?.close();
  server?.closeAllConnections();
  window?.destroy();
  if (!child || child.exitCode !== null) return app.exit(code);
  const timer = setTimeout(() => child?.kill(), 10000);
  child.once("exit", () => { clearTimeout(timer); app.exit(code); });
  if (child.connected) child.disconnect();
}

// Closing the window ends the local server and its agents, so work in progress needs an explicit choice.
async function confirmClose() {
  if (asking) return;
  asking = true;
  try {
    const status = await fetch(api + "/api/control-room/host/status", { signal: AbortSignal.timeout(3000) })
      .then(response => response.ok ? response.json() : null).catch(() => null);
    if (stopping || !window) return;
    const work = ready ? activeWork(status) : [];
    if (work.length) {
      const { response } = await dialog.showMessageBox(window, {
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

function startBackend() {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ELEAZAR_CONTROL_ROOM_PORT: "4317", ELEAZAR_MANAGED_CONTROL_ROOM: "1",
      ELEAZAR_CONTROL_ROOM_DATA_DIR: join(data, ".eleazar") };
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    child = spawn(join(runtime, "node.exe"), [join(runtime, "backend.mjs")], {
      cwd: data, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"]
    });
    backendExit = backendErrors = ""; // a restarted server does not answer for the previous one
    const lines = wholeLines(line => {
      backendErrors = (backendErrors + line + "\n").slice(-20000);
      log.write("servidor", line);
    });
    child.stderr.setEncoding("utf8").on("data", lines.push).on("end", lines.end);
    let started = false; // `ready` is also cleared by a failure elsewhere
    const timer = setTimeout(() => reject(Error("O servidor local não ficou pronto em 30 s.")), 30000);
    child.once("error", error => { clearTimeout(timer); child = undefined; reject(error); });
    child.once("exit", (code, signal) => {
      backendExit = "O servidor local encerrou com " + (signal ? "o sinal " + signal : "o código " + code) + (started ? ", depois de ficar pronto." : ", antes de ficar pronto.");
      log.write("app", backendExit);
      clearTimeout(timer);
      child = undefined;
      ready = false;
      if (stopping) return;
      if (code === 75 && window) startBackend().catch(fail);
      else fail(Error("O servidor local encerrou sem ser solicitado."));
    });
    // A successful bind by our child is essential. A responding port alone
    // could belong to a different Eleazar instance or an unrelated process.
    createInterface({ input: child.stdout }).on("line", line => {
      if (line !== "Eleazar Control Room API: " + api || stopping) return;
      clearTimeout(timer);
      started = true;
      ready = true;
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
    answer({ cancel: !allowed });
  });
  window = new BrowserWindow({ width: 1440, height: 920, show: !smoke, autoHideMenuBar: true,
    icon: join(runtime, "icon.png"),
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } });
  window.webContents.on("will-navigate", event => event.preventDefault());
  window.webContents.on("will-redirect", event => event.preventDefault());
  // No window is ever created here: a verified HTTPS link goes to the system browser, the rest is ignored.
  window.webContents.setWindowOpenHandler(({ url }) => {
    const target = externalUrl(url);
    if (target) openExternal(target).catch(() => undefined);
    else if (smoke) record.refused.push(url);
    return { action: "deny" };
  });
  if (!smoke) window.on("close", event => {
    if (closeAllowed || stopping) return;
    event.preventDefault();
    confirmClose().catch(() => undefined);
  });
  window.webContents.on("will-prevent-unload", event => {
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
  app.on("second-instance", () => { window?.restore(); window?.focus(); });
  app.on("before-quit", event => {
    event.preventDefault();
    if (window) window.close();
    else shutdown();
  });
  app.whenReady().then(openPanel).catch(fail);
}
