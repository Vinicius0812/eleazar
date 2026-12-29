import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { followDesktop, type DesktopBridge, type DesktopSettingsState } from "./desktop.js";
import { announce } from "./notifications.js";

let open: (hash: string) => void;
let recover: () => void;
let stop: () => void;
const stopped = vi.fn();
const onRecovered = vi.fn();

beforeEach(() => {
  window.location.hash = "#/chat";
  const bridge: DesktopBridge = { getSettings: vi.fn(), setSetting: vi.fn(),
    onOpen: (listener) => { open = listener; return stopped; }, onRecovered: (listener) => { recover = listener; return stopped; } };
  stop = followDesktop(bridge, onRecovered);
});
afterEach(() => { stop(); document.body.replaceChildren(); vi.unstubAllGlobals(); vi.restoreAllMocks(); stopped.mockClear(); onRecovered.mockClear(); });

it("opens only known screens, and reports a recovery without leaving the page", () => {
  for (const hash of ["https://example.com/", "#/tasks/../x", "#/skills", "javascript:void 0"]) open(hash);
  expect(window.location.hash).toBe("#/chat");
  recover();
  expect(onRecovered).toHaveBeenCalledOnce();
  expect(window.location.hash).toBe("#/chat");
  open("#/tasks/abc-1/publish");
  expect(window.location.hash).toBe("#/tasks/abc-1/publish");
  stop();
  expect(stopped).toHaveBeenCalledTimes(2);
});

it("asks before leaving a screen with something typed", () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const field = document.createElement("textarea");
  document.body.append(field);
  field.value = "rascunho";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  open("#/inbox");
  expect(confirm).toHaveBeenCalledOnce();
  expect(window.location.hash).toBe("#/chat");
  field.value = "";
  open("#/inbox");
  expect(confirm).toHaveBeenCalledOnce();
  expect(window.location.hash).toBe("#/inbox");
});

it("leaves the notices to the desktop app when its own are on", async () => {
  const shown = vi.fn();
  class FakeNotification { static permission = "granted"; onclick = null; constructor(title: string) { shown(title); } close() {} }
  vi.stubGlobal("Notification", FakeNotification);
  const item = { tag: "t", title: "Pronta para revisar", body: "", href: "#/tasks/a" };
  const settings = (notifications: boolean) => ({ getSettings: async () => ({ notifications }) as DesktopSettingsState });
  await announce([item], settings(true));
  expect(shown).not.toHaveBeenCalled();
  await announce([item], settings(false));
  await announce([item]);
  expect(shown).toHaveBeenCalledTimes(2);
});
