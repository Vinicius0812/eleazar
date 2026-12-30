// Window of the local Electron for `npm run validate:consumption-ui`. It is not the packaged app: it only opens the
// synthetic page of the validation, with the same isolation of the real window, and obeys the parent through IPC.
const { app, BrowserWindow, session } = require("electron");

const [userData, origin] = process.argv.slice(2);
if (!process.send || !userData || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin ?? "")) {
  console.error("Use npm run validate:consumption-ui.");
  process.exit(1);
}
app.setPath("userData", userData);
app.commandLine.appendSwitch("host-resolver-rules", "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1");
app.commandLine.appendSwitch("disable-background-networking");
// A window behind others would stop painting, and the capture would never end.
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
process.once("disconnect", () => app.exit(0));

function allowed(address) {
  const url = new URL(address);
  return url.origin === origin || ["about:", "blob:", "data:", "devtools:"].includes(url.protocol);
}

app.whenReady().then(async () => {
  const browser = session.defaultSession;
  browser.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  browser.setPermissionCheckHandler(() => false);
  browser.webRequest.onBeforeRequest(({ url }, answer) => answer({ cancel: !allowed(url) }));
  browser.on("will-download", event => event.preventDefault());
  const window = new BrowserWindow({ width: 1440, height: 920, show: false, autoHideMenuBar: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  // Visible, but without taking the focus: a hidden window does not paint.
  window.showInactive();
  await window.loadURL("about:blank");
  const { debugger: tools } = window.webContents;
  tools.attach("1.3");
  tools.on("message", (_event, method, params) => process.send({ method, params }));
  process.on("message", ({ id, method, params }) => {
    tools.sendCommand(method, params).then(result => process.send({ id, result }), error => process.send({ id, error: { message: String(error?.message ?? error) } }));
  });
  process.send({ method: "ready", params: { version: `Electron ${process.versions.electron}` } });
}).catch(error => { console.error(error); app.exit(1); });
