// Runs the real apps/desktop/main.cjs in the local Electron for `npm run validate:endurance`, over disposable data. It is
// not the installed app. The parent commands it through IPC; only the server started by this same process can be ended.
const childProcess = require("node:child_process");
const { app, dialog } = require("electron");
const { join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");

const [userData, resources] = process.argv.slice(2);
if (!process.send || !userData || !resources) {
  console.error("Use npm run validate:endurance.");
  process.exit(1);
}
const post = message => { if (process.connected) process.send(message, () => undefined); };
app.setPath("userData", userData);
Object.defineProperty(process, "resourcesPath", { value: resources, configurable: true, enumerable: true, writable: true });

let backend, window, serverBytes = null;
const seen = { loads: 0, rendererGone: 0, unresponsive: 0, serverExits: 0, dialogs: 0 };

// main.cjs takes `spawn` from this module when it is loaded, below.
const { spawn } = childProcess;
childProcess.spawn = (command, ...rest) => {
  const server = command === join(resources, "runtime", "node.exe");
  // With --goals, only this server gets the simulated Claude. The app itself has no such option.
  if (server && process.env.ELEAZAR_LAB_JOURNAL) rest[0] = ["--import", pathToFileURL(join(__dirname, "goal-lab-preload.mjs")).href, ...rest[0]];
  const child = spawn(command, ...rest);
  if (!server) return child;
  backend = child;
  serverBytes = null;
  child.on("message", message => { if (Number.isFinite(message?.rss)) serverBytes = message.rss; });
  child.once("exit", () => { seen.serverExits++; if (backend === child) backend = undefined; });
  return child;
};

// Nobody is there to answer. Only the exit with work in progress is confirmed; the rest gets its safe answer.
dialog.showMessageBox = async (...args) => {
  const options = args.at(-1);
  seen.dialogs++;
  const leave = (options.buttons ?? []).indexOf("Interromper e fechar");
  return { response: leave >= 0 ? leave : options.cancelId ?? 0, checkboxChecked: false };
};
dialog.showMessageBoxSync = () => { seen.dialogs++; return 1; };
dialog.showErrorBox = () => post({ event: "fatal" });

app.on("browser-window-created", (_event, created) => {
  window = created;
  created.webContents.on("did-finish-load", () => { seen.loads++; });
  created.webContents.on("render-process-gone", () => { seen.rendererGone++; });
  created.on("unresponsive", () => { seen.unresponsive++; });
});

// Constant scripts: nothing from the parent is ever interpolated.
const routes = ["#/", "#/automations", "#/settings/diagnostics"];
let route = 0;
const commands = {
  mark: () => window.webContents.executeJavaScript("window.eleazarEnsaio = true"),
  page: () => window.webContents.executeJavaScript(`(async () => ({ kept: window.eleazarEnsaio === true,
    instance: (await (await fetch("http://127.0.0.1:4317/api/control-room/host/status")).json()).instanceId }))()`),
  async sample() {
    serverBytes = null;
    if (backend?.connected) backend.send("eleazar:resources", () => undefined);
    for (let i = 0; i < 40 && serverBytes === null; i++) await new Promise(done => setTimeout(done, 50));
    route = (route + 1) % routes.length;
    await window.webContents.executeJavaScript(`location.hash = ${JSON.stringify(routes[route])}`);
    const metrics = app.getAppMetrics();
    return { ...seen, serverBytes, processes: metrics.length, appBytes: metrics.reduce((sum, { memory }) => sum + memory.workingSetSize * 1024, 0) };
  },
  crash: () => backend?.kill() === true,
  quit: () => { setImmediate(() => app.quit()); return true; }
};
process.on("message", ({ id, command }) => {
  Promise.resolve().then(() => commands[command]()).then(value => post({ id, value }), () => post({ id, failed: true }));
});
// Without the parent the app closes by its own ordinary path.
process.once("disconnect", () => app.quit());

require(resolve(__dirname, "../apps/desktop/main.cjs"));
