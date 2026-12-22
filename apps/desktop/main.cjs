const { app, BrowserWindow, dialog, session } = require("electron");
const { spawn } = require("node:child_process");
const { createServer } = require("node:http");
const { readFileSync, readdirSync, mkdtempSync, writeFileSync } = require("node:fs");
const { join, extname } = require("node:path");
const { createInterface } = require("node:readline");

const runtime = join(process.resourcesPath, "runtime");
const ui = "http://127.0.0.1:4173";
const api = "http://127.0.0.1:4317";
const smoke = process.argv.includes("--eleazar-smoke");
if (smoke) app.setPath("userData", mkdtempSync(join(process.env.ELEAZAR_SMOKE_ROOT || app.getPath("temp"), "eleazar-test-")));
const data = app.getPath("userData");
let child, window, server, stopping = false, ready = false;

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

function fail(error) {
  if (stopping) return;
  ready = false;
  if (smoke) console.error("Falha no teste do Eleazar.", error?.message || "");
  else dialog.showErrorBox("Eleazar", "Não foi possível manter o painel local aberto. Verifique se as portas 4173 e 4317 estão livres e se há permissão para gravar em " + data);
  shutdown(1);
}

function startBackend() {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ELEAZAR_CONTROL_ROOM_PORT: "4317", ELEAZAR_MANAGED_CONTROL_ROOM: "1",
      ELEAZAR_CONTROL_ROOM_DATA_DIR: join(data, ".eleazar") };
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    child = spawn(join(runtime, "node.exe"), [join(runtime, "backend.mjs")], {
      cwd: data, env, windowsHide: true, stdio: ["ignore", "pipe", "ignore", "ipc"]
    });
    const timer = setTimeout(reject, 30000);
    child.once("error", error => { clearTimeout(timer); child = undefined; reject(error); });
    child.once("exit", code => {
      clearTimeout(timer);
      child = undefined;
      ready = false;
      if (stopping) return;
      if (code === 75 && window) startBackend().catch(fail);
      else fail();
    });
    // A successful bind by our child is essential. A responding port alone
    // could belong to a different Eleazar instance or an unrelated process.
    createInterface({ input: child.stdout }).on("line", line => {
      if (line !== "Eleazar Control Room API: " + api || stopping) return;
      clearTimeout(timer);
      ready = true;
      resolve();
    });
  });
}

async function openPanel() {
  await serveUi();
  await startBackend();
  const browser = session.defaultSession;
  browser.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  browser.setPermissionCheckHandler(() => false);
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
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-prevent-unload", event => {
    const discard = dialog.showMessageBoxSync(window, {
      type: "warning", message: "Descartar alterações não salvas e sair do Eleazar?",
      buttons: ["Continuar editando", "Descartar e sair"], defaultId: 0, cancelId: 0
    });
    if (discard === 1) event.preventDefault();
  });
  window.on("closed", () => { window = undefined; shutdown(); });
  const route = smoke ? await createSmokeProject() : "";
  await window.loadURL(ui + "/" + route);
  if (smoke) {
    const healthy = await window.webContents.executeJavaScript("(" + inspectEditor.toString() + ")()");
    shutdown(healthy ? 0 : 1);
  }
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

// Executed exclusively in the isolated test renderer. No user code is interpolated.
async function inspectEditor() {
  if (typeof window.require !== "undefined") throw Error("Renderer sem isolamento.");
  let opened = false;
  for (let i = 0; i < 150; i++) {
    const edit = [...document.querySelectorAll("button")].find(button => button.textContent === "Editar arquivo");
    if (edit && !edit.disabled && !opened) { edit.click(); opened = true; }
    if (document.querySelector(".monaco-editor .view-lines")?.textContent.includes("example")) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw Error(opened ? "Monaco não renderizou o arquivo." : "O arquivo de teste não abriu.");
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
