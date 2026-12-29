import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as realFs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Tray, window, consent and start with Windows are simulated: nothing here reaches Electron or the system.
type Choices = { closeToTray: boolean; startHidden: boolean; notifications: boolean };
interface Preferences { get(): Choices; problem(): string; save(patch: Partial<Choices>): void }
interface Settings extends Choices { trayWorking: boolean; loginAvailable: boolean; openAtLogin: boolean; loginBlocked: boolean; problem: string; error?: string }
interface Shell {
  change(key: unknown, value: unknown): Promise<Settings>;
  settings(): Settings;
  hideToTray(): boolean;
  show(): void;
  start(argv: string[]): Promise<boolean>;
  stop(): void;
  watchTray(): void;
}
type Handler = (event: unknown, ...values: unknown[]) => unknown;
type MenuItem = { label?: string; enabled?: boolean; click?: () => void };

const require = createRequire(import.meta.url);
const { openPreferences } = require("../apps/desktop/preferences.cjs") as { openPreferences(path: string, fs?: unknown): Preferences };
const { createShell, loginArg, registerSettings, stateLabel } = require("../apps/desktop/shell.cjs") as {
  createShell(options: Record<string, unknown>): Shell;
  loginArg: string;
  registerSettings(ipc: { handle(channel: string, handler: Handler): void }, shell: unknown, trusted: (event: unknown) => boolean): void;
  stateLabel(status: unknown, automations?: unknown): string;
};
const { trustedSender } = require("../apps/desktop/security.cjs") as { trustedSender(event: unknown, contents: unknown, ui: string): boolean };

let folder: string, path: string;
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), "eleazar-shell-")); path = join(folder, "desktop-preferences.json"); });
afterEach(() => { vi.useRealTimers(); rmSync(folder, { recursive: true, force: true }); });
const store = (choices: Partial<Choices>) => writeFileSync(path, JSON.stringify({ version: 1, ...choices }));

function setup(over: Record<string, unknown> = {}) {
  const facts = { consent: true, trayVisible: true, openAtLogin: false, blocked: false, hasWindow: true };
  const listeners = new Map<string, () => void>();
  const tray = { on: (name: string, listener: () => void) => listeners.set(name, listener), setToolTip: vi.fn(), popUpContextMenu: vi.fn(), destroy: vi.fn(),
    isDestroyed: () => false, getBounds: () => facts.trayVisible ? { width: 16, height: 16 } : { width: 0, height: 0 } };
  const window = { hide: vi.fn(), show: vi.fn(), focus: vi.fn(), restore: vi.fn(), isMinimized: () => true };
  const login = { read: () => ({ openAtLogin: facts.openAtLogin, blocked: facts.blocked }), write: vi.fn((value: boolean) => { facts.openAtLogin = value; }) };
  const ask = vi.fn(async () => facts.consent);
  const createTray = vi.fn(() => tray);
  const exit = vi.fn();
  const emit = vi.fn();
  const shell = createShell({ preferences: openPreferences(path), createTray, buildMenu: (items: MenuItem[]) => items, login, ask, getWindow: () => facts.hasWindow ? window : undefined,
    readState: async () => "Sem trabalho em andamento", exit, emit, wait: async () => undefined, watchMs: 1_000, ...over });
  return { shell, facts, listeners, tray, window, login, ask, createTray, exit, emit };
}

it("keeps everything off without a choice, and with a broken or unknown file", async () => {
  for (const content of [null, "{", "null", JSON.stringify({ version: 2, closeToTray: true }), JSON.stringify({ version: 1, closeToTray: "sim", startHidden: true })]) {
    if (content !== null) writeFileSync(path, content);
    const { shell, createTray, window, login, ask } = setup();
    expect(await shell.start([loginArg])).toBe(false);
    expect(shell.hideToTray()).toBe(false);
    expect(shell.settings()).toMatchObject({ closeToTray: false, startHidden: false, openAtLogin: false });
    for (const untouched of [createTray, window.hide, login.write, ask]) expect(untouched).not.toHaveBeenCalled();
    if (content !== null) expect(readFileSync(path, "utf8")).toBe(content);
  }
});

it("hides to the tray only after consent, and remembers the choice", async () => {
  const { shell, facts, window, tray } = setup();
  facts.consent = false;
  expect(await shell.change("closeToTray", true)).toMatchObject({ closeToTray: false });
  expect(existsSync(path)).toBe(false);
  expect(shell.hideToTray()).toBe(false);

  facts.consent = true;
  expect(await shell.change("closeToTray", true)).toMatchObject({ closeToTray: true, trayWorking: true });
  expect(openPreferences(path).get()).toEqual({ closeToTray: true, startHidden: false, notifications: false });
  expect(shell.hideToTray()).toBe(true);
  expect(window.hide).toHaveBeenCalledOnce();

  expect(await shell.change("closeToTray", false)).toMatchObject({ closeToTray: false });
  expect(tray.destroy).toHaveBeenCalled();
  expect(shell.hideToTray()).toBe(false);
});

it("never turns on or hides without a confirmed icon", async () => {
  const invisible = setup();
  invisible.facts.trayVisible = false;
  expect((await invisible.shell.change("closeToTray", true)).error).toMatch(/não confirmou o ícone/);
  const broken = setup({ createTray: () => { throw new Error("sem ícone"); } });
  expect((await broken.shell.change("closeToTray", true)).error).toMatch(/não confirmou o ícone/);
  expect(existsSync(path)).toBe(false);

  store({ closeToTray: true, startHidden: true });
  const lost = setup();
  await lost.shell.start([]);
  lost.facts.trayVisible = false;
  expect(lost.shell.hideToTray()).toBe(false);
  expect(lost.window.hide).not.toHaveBeenCalled();
  expect(await lost.shell.start([loginArg])).toBe(false);
});

it("brings the window back when the icon disappears while hidden", async () => {
  store({ closeToTray: true });
  const { shell, facts, window, emit } = setup();
  await shell.start([]);
  vi.useFakeTimers();
  shell.hideToTray();
  facts.trayVisible = false;
  vi.advanceTimersByTime(1_000);
  expect(window.show).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1_000);
  expect(window.show).toHaveBeenCalledOnce();
  expect(emit).toHaveBeenCalledWith("tray-lost");
  vi.advanceTimersByTime(5_000);
  expect(window.show).toHaveBeenCalledOnce();
  shell.stop();
});

it("starts hidden only when Windows opened it, and not if the operator asked for the window meanwhile", async () => {
  store({ closeToTray: true, startHidden: true });
  expect(await setup().shell.start(["Eleazar.exe"])).toBe(false);
  expect(await setup().shell.start(["Eleazar.exe", loginArg])).toBe(true);
  const asked = setup();
  asked.facts.hasWindow = false;
  const starting = asked.shell.start([loginArg]);
  asked.shell.show();
  expect(await starting).toBe(false);
});

it("opens, tells the state and really exits from the tray", async () => {
  store({ closeToTray: true });
  const { shell, listeners, tray, window, exit } = setup();
  await shell.start([]);
  listeners.get("click")!();
  expect(window.restore).toHaveBeenCalled();
  expect(window.focus).toHaveBeenCalled();
  listeners.get("right-click")!();
  await vi.waitFor(() => expect(tray.popUpContextMenu).toHaveBeenCalled());
  const items = tray.popUpContextMenu.mock.calls[0]![0] as MenuItem[];
  expect(items.map(({ label }) => label)).toEqual(["Abrir o Eleazar", "Sem trabalho em andamento", undefined, "Sair do Eleazar"]);
  expect(items[1]!.enabled).toBe(false);
  expect(exit).not.toHaveBeenCalled();
  items[3]!.click!();
  expect(exit).toHaveBeenCalledOnce();
});

it("shows the counts, and offers a new attempt only when there is one", async () => {
  store({ closeToTray: true });
  const again = vi.fn();
  const { shell, listeners, tray } = setup({ readState: async () => ["Servidor local indisponível", ""], retry: () => again });
  await shell.start([]);
  listeners.get("right-click")!();
  await vi.waitFor(() => expect(tray.popUpContextMenu).toHaveBeenCalled());
  const items = tray.popUpContextMenu.mock.calls[0]![0] as MenuItem[];
  expect(items.map(({ label }) => label)).toEqual(["Abrir o Eleazar", "Servidor local indisponível", "Tentar iniciar o servidor local", undefined, "Sair do Eleazar"]);
  items[2]!.click!();
  expect(again).toHaveBeenCalledOnce();
});

it("turns notices on only after consent, and keeps the other choices", async () => {
  store({ closeToTray: true });
  const notices = { supported: vi.fn(() => true), sync: vi.fn() };
  const { shell, facts, ask } = setup({ notices });
  facts.consent = false;
  expect(await shell.change("notifications", true)).toMatchObject({ notifications: false });
  expect(notices.sync).not.toHaveBeenCalled();
  facts.consent = true;
  expect(await shell.change("notifications", true)).toMatchObject({ notifications: true, closeToTray: true });
  expect(openPreferences(path).get()).toEqual({ closeToTray: true, startHidden: false, notifications: true });
  expect(await shell.change("notifications", false)).toMatchObject({ notifications: false });
  expect(notices.sync).toHaveBeenCalledTimes(2);
  expect(ask).toHaveBeenCalledTimes(2);
  notices.supported.mockReturnValue(false);
  expect((await shell.change("notifications", true)).error).toMatch(/não estão disponíveis/);
});

it("describes the state without taking an unknown one for idle", () => {
  expect(stateLabel(null)).toBe("Servidor local indisponível");
  expect(stateLabel({ busy: [] }, null)).toBe("Sem trabalho em andamento");
  expect(stateLabel({ busy: ["terminais abertos"] }, [{ status: "active" }, { status: "paused" }])).toBe("Em andamento: terminais abertos · 1 automação ativa");
  expect(stateLabel({})).toMatch(/não foi possível confirmar/);
});

it("changes the start with Windows only after consent, and reports what Windows did not accept", async () => {
  const { shell, facts, login } = setup();
  facts.consent = false;
  expect(await shell.change("openAtLogin", true)).toMatchObject({ openAtLogin: false });
  expect(login.write).not.toHaveBeenCalled();
  expect((await shell.change("startHidden", true)).error).toMatch(/ligue antes/);

  facts.consent = true;
  await shell.change("closeToTray", true);
  expect(await shell.change("openAtLogin", true)).toMatchObject({ openAtLogin: true });
  expect(await shell.change("startHidden", true)).toMatchObject({ startHidden: true });
  expect(await shell.change("openAtLogin", false)).toMatchObject({ openAtLogin: false, startHidden: false, closeToTray: true });

  login.write.mockImplementation(() => { throw new Error("política"); });
  expect(await shell.change("openAtLogin", true)).toMatchObject({ openAtLogin: false, error: expect.stringMatching(/não confirmou/) });
  expect((await setup({ login: null }).shell.change("openAtLogin", true)).error).toMatch(/não está disponível/);
});

it("keeps the previous choice when it cannot be written", async () => {
  const full = { ...realFs, writeFileSync: () => { throw Object.assign(new Error("cheio"), { code: "ENOSPC" }); } };
  const { shell, tray } = setup({ preferences: openPreferences(path, full) });
  const result = await shell.change("closeToTray", true);
  expect(result).toMatchObject({ closeToTray: false, trayWorking: false });
  expect(result.error).toMatch(/ENOSPC/);
  expect(tray.destroy).toHaveBeenCalled();
});

it("refuses unknown settings, and a second change while the first waits for consent", async () => {
  const { shell, facts } = setup();
  for (const [key, value] of [["constructor", true], ["path", true], [null, true], ["closeToTray", "true"], ["closeToTray", undefined]]) {
    await expect(shell.change(key, value)).rejects.toThrow("Preferência inválida.");
  }
  facts.consent = false;
  const first = shell.change("closeToTray", true);
  expect((await shell.change("openAtLogin", true)).error).toMatch(/mudança anterior/);
  expect((await first).error).toBeUndefined();
});

it("answers only the top frame of the app's own window on the local interface", async () => {
  const ui = "http://127.0.0.1:4173";
  const contents = {};
  const sender = (url: string, over: object = {}) => ({ sender: contents, senderFrame: { url, parent: null }, ...over });
  const good = sender(`${ui}/#/settings/app`);
  const bad = [sender("https://example.com/"), sender("http://127.0.0.1:4173.example.com/"), sender("about:blank"), sender(`${ui}/`, { sender: {} }),
    sender(`${ui}/`, { senderFrame: null }), sender(`${ui}/`, { senderFrame: { url: `${ui}/`, parent: {} } })];
  expect(trustedSender(good, undefined, ui)).toBe(false);

  const handlers = new Map<string, Handler>();
  const shell = { settings: vi.fn(() => "estado"), change: vi.fn() };
  registerSettings({ handle: (channel, handler) => { handlers.set(channel, handler); } }, shell, (event) => trustedSender(event, contents, ui));
  expect([...handlers.keys()]).toEqual(["eleazar:settings:read", "eleazar:settings:change"]);
  for (const event of bad) for (const handler of handlers.values()) expect(() => handler(event, "closeToTray", true)).toThrow("Origem não autorizada.");
  expect(shell.settings).not.toHaveBeenCalled();
  expect(shell.change).not.toHaveBeenCalled();
  expect(handlers.get("eleazar:settings:read")!(good)).toBe("estado");
  handlers.get("eleazar:settings:change")!(good, "closeToTray", true);
  expect(shell.change).toHaveBeenCalledWith("closeToTray", true);
});
