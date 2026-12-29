import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { DesktopSettings } from "./DesktopSettings.js";
import { SettingsNavigation, settingsSection } from "./SettingsPage.js";
import type { DesktopBridge, DesktopSettingsState } from "../services/desktop.js";

const off: DesktopSettingsState = { closeToTray: false, openAtLogin: false, startHidden: false, trayWorking: false, loginAvailable: true, loginBlocked: false,
  notifications: false, notificationsAvailable: true, diagnostics: "", problem: "" };
const bridge = (state: Partial<DesktopSettingsState> = {}, setSetting: DesktopBridge["setSetting"] = vi.fn(async () => off)): DesktopBridge =>
  ({ getSettings: async () => ({ ...off, ...state }), setSetting, onOpen: () => () => undefined, onRecovered: () => () => undefined });

afterEach(() => { cleanup(); Reflect.deleteProperty(window, "eleazarDesktop"); });

it("offers the section only inside the desktop app", () => {
  expect(settingsSection("#/settings/app").id).toBe("interface");
  const { unmount } = render(<SettingsNavigation current="interface">{null}</SettingsNavigation>);
  expect(screen.queryByRole("link", { name: "Aplicativo" })).toBeNull();
  unmount();
  Object.defineProperty(window, "eleazarDesktop", { configurable: true, value: bridge() });
  expect(settingsSection("#/settings/app").id).toBe("app");
  render(<SettingsNavigation current="app">{null}</SettingsNavigation>);
  expect(screen.getByRole("link", { name: "Aplicativo" })).toHaveAttribute("aria-current", "page");
});

it("starts with everything off and shows the state the app answered, not the click", async () => {
  const setSetting = vi.fn<DesktopBridge["setSetting"]>().mockResolvedValueOnce(off).mockResolvedValueOnce({ ...off, closeToTray: true, trayWorking: true });
  render(<DesktopSettings bridge={bridge({}, setSetting)} />);
  const tray = await screen.findByRole("checkbox", { name: /Fechar para a bandeja/ });
  for (const box of screen.getAllByRole("checkbox")) expect(box).not.toBeChecked();
  expect(screen.getByRole("checkbox", { name: /Iniciar na bandeja/ })).toBeDisabled();
  expect(setSetting).not.toHaveBeenCalled();

  await userEvent.click(tray); // consent refused
  await waitFor(() => expect(screen.getByRole("region", { name: "Aplicativo" })).toHaveAttribute("aria-busy", "false"));
  expect(tray).not.toBeChecked();
  await userEvent.click(tray);
  await waitFor(() => expect(tray).toBeChecked());
  expect(setSetting.mock.calls).toEqual([["closeToTray", true], ["closeToTray", true]]);
});

it("explains failures, a missing icon and what Windows blocks", async () => {
  const setSetting = vi.fn(async () => ({ ...off, error: "O Windows não confirmou o ícone na bandeja." }));
  const { unmount } = render(<DesktopSettings bridge={bridge({}, setSetting)} />);
  await userEvent.click(await screen.findByRole("checkbox", { name: /Fechar para a bandeja/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("não confirmou o ícone");
  unmount();

  const second = render(<DesktopSettings bridge={bridge({ closeToTray: true, openAtLogin: true, loginBlocked: true })} />);
  expect(await screen.findByText(/ícone da bandeja não está disponível/)).toBeInTheDocument();
  expect(screen.getByText(/Gerenciador de Tarefas/)).toBeInTheDocument();
  second.unmount();

  render(<DesktopSettings bridge={{ ...bridge(), getSettings: async () => { throw new Error("sem resposta"); } }} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível falar com o aplicativo");
});
