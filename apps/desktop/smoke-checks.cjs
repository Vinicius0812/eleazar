// Checks of the packaged app, run only with --eleazar-smoke, in a hidden window over temporary data.
// Links are recorded instead of opened and copying is replaced in the page: nothing here reaches the network,
// the system browser or the real clipboard.
const assert = require("node:assert/strict");
const { BrowserWindow } = require("electron");

const pullRequest = "https://github.com/exemplo/projeto/pull/1";
const documentation = "https://docs.github.com/pt/pull-requests";
const blocked = ["http://example.com/", "ms-settings:privacy", "data:text/html,teste", "javascript:void 0", "file:///C:/Windows/win.ini"];
const draft = "Rascunho do teste, nunca enviado.";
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

  // Tray and start with Windows are simulated by main.cjs, and the preferences are in the temporary folder.
  const off = { closeToTray: false, openAtLogin: false, startHidden: false, notifications: false };
  assert.deepEqual(await run(openAppSettings), off, "As opções do aplicativo deveriam começar desligadas.");
  assert.deepEqual(await run(toggleSetting, "closeToTray"), off, "Sem consentimento, a bandeja não deveria ligar.");
  record.consent = true;
  assert.deepEqual(await run(toggleSetting, "closeToTray"), { ...off, closeToTray: true }, "A bandeja não ligou após o consentimento.");
  const tray = record.tray;
  assert.ok(tray && !tray.isDestroyed(), "O ícone da bandeja não foi criado.");
  if (record.realTray) await checkRealTray(window, record);
  await run(toggleSetting, "openAtLogin");
  assert.deepEqual(await run(toggleSetting, "startHidden"), { closeToTray: true, openAtLogin: true, startHidden: true, notifications: false }, "O início na bandeja não ligou.");
  await run(toggleSetting, "openAtLogin");
  assert.deepEqual(await run(toggleSetting, "closeToTray"), off, "As opções do aplicativo não desligaram.");
  assert.ok(tray.isDestroyed(), "O ícone da bandeja continuou depois de desligar a opção.");
  assert.deepEqual(await run(toggleSetting, "notifications"), { ...off, notifications: true }, "As notificações não ligaram após o consentimento.");
  assert.equal(record.asked.length, 4, "Cada ativação deveria pedir consentimento uma vez.");
  assert.deepEqual(record.login, [true, false], "A inicialização simulada não recebeu as duas mudanças.");

  // Only the server started by this test is ended. The page must survive it, and the (simulated) notice must lead to its screen.
  const before = await record.readStatus();
  assert.ok(before?.instanceId, "O servidor local não informou a instância.");
  await run(() => { window.eleazarSmokeMark = true; });
  await run(writeDraft, draft);
  await run(inspectImage); // the settings screen discarded the first one
  const seen = record.requests.length;
  record.endServer();
  const recovered = () => record.notices.find(item => item.title === "O servidor local foi reiniciado");
  for (let i = 0; i < 300 && !recovered(); i++) await wait(100);
  assert.ok(recovered(), "O servidor local não foi recuperado.");
  assert.equal(record.restarts(), 1, "A recuperação deveria iniciar um único servidor.");
  const after = await record.readStatus();
  assert.ok(after?.instanceId && after.instanceId !== before.instanceId, "O servidor recuperado não é uma instância nova.");
  assert.deepEqual(await run(readDraft), { text: draft, image: true }, "O rascunho do chat não sobreviveu à recuperação.");
  // The page itself has to reach the new server, and not only the main process.
  const reconnected = () => record.requests.slice(seen).includes("GET /api/control-room/host/status");
  for (let i = 0; i < 100 && !reconnected(); i++) await wait(100);
  assert.ok(reconnected(), "A página não consultou o servidor recuperado.");
  assert.equal(await run(readInstance), after.instanceId, "A página não alcança a API do servidor recuperado.");
  // Leaving the chat first: with a draft on the screen, the click of a notice asks before leaving it.
  await run(openAppSettings);
  recovered().click();
  await wait(500);
  assert.deepEqual(await run(() => [window.eleazarSmokeMark, location.hash]), [true, "#/settings/diagnostics"], "A página foi recarregada ou o aviso não abriu a tela certa.");
  assert.equal(BrowserWindow.getAllWindows().length, 1, "Uma janela extra foi criada.");

  // Work in progress and the answers are simulated; the question, the refusal and the exit follow the code of the app.
  const questions = () => record.asked.filter(message => message.startsWith("Fechar o Eleazar e interromper")).length;
  record.status = { busy: ["execução simulada"] };
  record.answer = 0;
  window.hide();
  await record.requestExit();
  await wait(300);
  assert.equal(window.isVisible(), record.realTray, "A pergunta de saída não trouxe a janela, ou o teste comum a mostrou.");
  assert.equal(questions(), 1, "A saída com trabalho em andamento não pediu confirmação.");
  assert.ok(!window.isDestroyed(), "O aplicativo saiu sem confirmação.");
  assert.equal((await record.readStatus())?.instanceId, after.instanceId, "Recusar a saída não deveria encerrar o servidor.");

  // Whether Windows shows it depends on the machine (focus assist, policies), so it is reported, not required.
  console.log("Desktop OK: permissões, links externos, bloqueio de esquemas, cópia simulada, imagem, preferências com bandeja " +
    (record.realTray ? "real" : "simulada") + ", recuperação do servidor com rascunho, saída com trabalho simulado e aviso simulado. Notificação da página: " + notice + ".");
  record.answer = 1;
  await record.requestExit();
  for (let i = 0; i < 50 && !window.isDestroyed(); i++) await wait(100);
  assert.ok(window.isDestroyed(), "A saída confirmada não fechou a janela.");
}

/** Hides by closing the window and returns by the icon. The click is sent to the handler: the mouse is never moved. */
async function checkRealTray(window, record) {
  const until = async (visible, message) => {
    for (let i = 0; i < 50 && window.isVisible() !== visible; i++) await wait(100);
    assert.equal(window.isVisible(), visible, message);
  };
  const { width, height } = record.tray.getBounds();
  assert.ok(width > 0 && height > 0, "O Windows não informou a posição do ícone.");
  record.show();
  await until(true, "A janela não apareceu.");
  window.close();
  await until(false, "Fechar a janela não a escondeu na bandeja.");
  assert.ok(!window.isDestroyed() && !record.tray.isDestroyed(), "A janela ou o ícone foi encerrado ao esconder.");
  record.tray.emit("click");
  await until(true, "O ícone não trouxe a janela de volta.");
  window.hide(); // the other checks go on without occupying the screen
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

async function writeDraft(text) {
  location.hash = "#/chat?space=chat";
  const field = () => document.querySelector('textarea[aria-label="Mensagem"]');
  for (let i = 0; i < 100 && !field(); i++) await new Promise(resolve => setTimeout(resolve, 100));
  if (!field()) throw Error("O chat não abriu para o rascunho.");
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field(), text);
  field().dispatchEvent(new Event("input", { bubbles: true }));
  await new Promise(resolve => setTimeout(resolve, 300));
  if (field()?.value !== text) throw Error("O rascunho não foi aceito.");
}

// The pasted image is kept only in the memory of the page, so it also shows that nothing was reloaded.
function readDraft() {
  return { text: document.querySelector('textarea[aria-label="Mensagem"]')?.value, image: Boolean(document.querySelector(".chat-image-open img")) };
}

async function readInstance() {
  const response = await fetch("http://127.0.0.1:4317/api/control-room/host/status");
  return (await response.json()).instanceId;
}

async function openAppSettings() {
  location.hash = "#/settings/app";
  for (let i = 0; i < 100; i++) {
    const inputs = [...document.querySelectorAll(".desktop-settings input[name]")];
    if (inputs.length === 4) return Object.fromEntries(inputs.map(input => [input.name, input.checked]));
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw Error("Configurações → Aplicativo não abriu.");
}

async function toggleSetting(name) {
  const section = document.querySelector(".desktop-settings");
  section.querySelector('input[name="' + name + '"]').click();
  for (let i = 0; i < 100; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    if (section.getAttribute("aria-busy") === "false") {
      return Object.fromEntries([...section.querySelectorAll("input[name]")].map(input => [input.name, input.checked]));
    }
  }
  throw Error("A mudança de " + name + " não terminou.");
}

module.exports = { runSmokeChecks };
