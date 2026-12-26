// Checks of the packaged app, run only with --eleazar-smoke, in a hidden window over temporary data.
// Links are recorded instead of opened and copying is replaced in the page: nothing here reaches the network,
// the system browser or the real clipboard.
const assert = require("node:assert/strict");
const { BrowserWindow } = require("electron");

const pullRequest = "https://github.com/exemplo/projeto/pull/1";
const documentation = "https://docs.github.com/pt/pull-requests";
const blocked = ["http://example.com/", "ms-settings:privacy", "data:text/html,teste", "javascript:void 0", "file:///C:/Windows/win.ini"];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/** `record` is filled by the handlers of main.cjs: links opened or refused, and permission requests refused. */
async function runSmokeChecks(window, ui, record) {
  // Only functions and constants of this file are executed; the user gesture is the one a click would carry.
  // Some page errors (DOMException) lose their message on the way here, so the check that failed is always named.
  const run = (action, value) => window.webContents.executeJavaScript("(" + action.toString() + ")(" + (JSON.stringify(value) ?? "") + ")", true)
    .catch(error => { throw Error("Verificação " + (action.name || "navegação") + ": " + (error?.message || "erro da página sem descrição.")); });

  assert.deepEqual(await run(inspectPermissions), { notifications: "granted", copy: "granted", readClipboard: "denied", geolocation: "denied", position: "denied" },
    "Permissões diferentes do esperado.");

  for (const url of [...blocked, pullRequest, documentation]) await run(clickLink, url);
  for (let i = 0; i < 30 && record.opened.length < 2; i++) await wait(100);
  await wait(300); // a link that should not have opened would show up here
  assert.deepEqual(record.opened, [pullRequest, documentation], "Só os links HTTPS deveriam sair do aplicativo.");
  for (const url of blocked.slice(0, 2)) assert.ok(record.refused.includes(url), "O bloqueio não foi exercitado: " + url);
  await run(url => { location.assign(url); }, documentation);
  await wait(300);
  assert.ok(window.webContents.getURL().startsWith(ui + "/"), "A janela saiu da interface local.");
  assert.equal(record.opened.length, 2, "Uma navegação na própria janela abriu o navegador.");

  const notice = await run(showNotice);
  assert.ok(!record.deniedPermissions.includes("notifications"), "O aplicativo recusou a própria notificação.");

  await run(inspectEditor);
  await run(inspectImage);
  assert.equal(BrowserWindow.getAllWindows().length, 1, "Uma janela extra foi criada.");
  // Whether Windows shows it depends on the machine (focus assist, policies), so it is reported, not required.
  console.log("Desktop OK: permissões, links externos, bloqueio de esquemas, cópia simulada e imagem. Notificação: " + notice + ".");
}

// The functions below run in the isolated test renderer. No user code is interpolated.
async function inspectPermissions() {
  const state = async name => (await navigator.permissions.query({ name })).state;
  return {
    notifications: await Notification.requestPermission(),
    copy: await state("clipboard-write"),
    readClipboard: await state("clipboard-read"),
    geolocation: await state("geolocation"),
    position: await new Promise(resolve => navigator.geolocation.getCurrentPosition(() => resolve("granted"),
      error => resolve(error.code === 1 ? "denied" : "error " + error.code), { timeout: 3000 }))
  };
}

// Same markup as the pull request and documentation links of the interface.
function clickLink(url) {
  const link = document.createElement("a");
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  document.body.append(link);
  link.click();
  link.remove();
}

function showNotice() {
  return new Promise(resolve => {
    const notice = new Notification("Eleazar", { body: "Teste automático do aplicativo.", tag: "eleazar-smoke", silent: true });
    const finish = result => { clearTimeout(timer); notice.close(); resolve(result); };
    const timer = setTimeout(() => finish("aceita, sem confirmação de exibição do Windows"), 5000);
    notice.onshow = () => finish("exibida pelo Windows");
    notice.onerror = () => finish("aceita pelo aplicativo, não exibida pelo Windows");
  });
}

async function inspectEditor() {
  if (typeof window.require !== "undefined") throw Error("Renderer sem isolamento.");
  const button = label => [...document.querySelectorAll("button")].find(item => item.textContent === label);
  const until = async (check, message) => {
    for (let i = 0; i < 150; i++) {
      if (check()) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error(message);
  };
  await until(() => button("Editar arquivo")?.disabled === false, "O arquivo de teste não abriu.");
  button("Editar arquivo").click();
  await until(() => document.querySelector(".monaco-editor .view-lines")?.textContent.includes("example"), "Monaco não renderizou o arquivo.");

  // The system clipboard belongs to whoever is using this computer: the button is real, the final write is not.
  let copied;
  Object.defineProperty(navigator.clipboard, "writeText", { configurable: true, value: async text => { copied = text; } });
  if (!Object.hasOwn(navigator.clipboard, "writeText")) throw Error("A cópia não pôde ser simulada.");
  button("Copiar rascunho").click();
  await until(() => document.querySelector(".explorer-edit-status")?.textContent === "Rascunho copiado.", "A cópia do rascunho não foi confirmada.");
  if (copied !== "const example = 42;\n") throw Error("O texto copiado difere do rascunho.");
}

// Pastes a generated image into the chat with a synthetic event. Nothing is sent.
async function inspectImage() {
  const until = async (find, message) => {
    for (let i = 0; i < 100; i++) {
      const found = find();
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error(message);
  };
  location.hash = "#/chat?space=chat";
  const message = await until(() => document.querySelector('textarea[aria-label="Mensagem"]'), "O chat não abriu.");
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 8;
  canvas.getContext("2d").fillRect(0, 0, 8, 8);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([blob], "teste.png", { type: "image/png" }));
  message.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await until(() => document.querySelector(".chat-image-open img")?.naturalWidth === 8, "A prévia da imagem não carregou.");
  document.querySelector(".chat-image-open").click();
  await until(() => document.querySelector(".chat-image-dialog")?.open, "A imagem não foi ampliada dentro do aplicativo.");
}

module.exports = { runSmokeChecks };
