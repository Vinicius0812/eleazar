export type DesktopSetting = "closeToTray" | "openAtLogin" | "startHidden" | "notifications";

/** State in effect, read from the desktop shell (apps/desktop/shell.cjs). */
export interface DesktopSettingsState extends Record<DesktopSetting, boolean> {
  trayWorking: boolean;
  loginAvailable: boolean;
  /** Registered, but turned off in the Windows Task Manager. */
  loginBlocked: boolean;
  notificationsAvailable: boolean;
  /** Health and memory in one line, without names or paths. */
  diagnostics: string;
  problem: string;
  /** Why the last change is not in effect. */
  error?: string;
}

export interface DesktopBridge {
  getSettings(): Promise<DesktopSettingsState>;
  setSetting(key: DesktopSetting, value: boolean): Promise<DesktopSettingsState>;
  /** A native notice was clicked. Both answer how to stop listening. */
  onOpen(listener: (hash: string) => void): () => void;
  /** The local server ended by itself and a new one is ready. */
  onRecovered(listener: () => void): () => void;
}

/** Exists only inside the desktop app; in the browser there is nothing to configure. */
export function desktopBridge(): DesktopBridge | undefined {
  return (window as Window & { eleazarDesktop?: DesktopBridge }).eleazarDesktop;
}

const screens = /^#\/(?:tasks(?:\/[\w.~%-]+(?:\/publish)?)?|goals(?:\/[\w.~%-]+)?|inbox|automations|providers|settings\/diagnostics)$/;
const written = 'textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="search"]), [contenteditable]';

/** Opens the screen of a clicked notice, asking first when something typed on the current one could be lost. */
export function followDesktop(bridge: DesktopBridge | undefined, onRecovered: () => void): () => void {
  if (!bridge) return () => undefined;
  let edited: Element | null = null;
  const onInput = (event: Event) => { if (event.target instanceof Element && event.target.matches(written)) edited = event.target; };
  const onLeave = () => { edited = null; };
  document.addEventListener("input", onInput, true);
  window.addEventListener("hashchange", onLeave);
  const stopOpen = bridge.onOpen((hash) => {
    if (!screens.test(hash) || hash === window.location.hash) return;
    const pending = edited?.isConnected && (!("value" in edited) || edited.value !== "");
    if (pending && !window.confirm("Há texto nesta tela que pode não ter sido salvo. Abrir o aviso mesmo assim?")) return;
    window.location.hash = hash.slice(1);
  });
  const stopRecovered = bridge.onRecovered(onRecovered);
  return () => {
    document.removeEventListener("input", onInput, true);
    window.removeEventListener("hashchange", onLeave);
    stopOpen();
    stopRecovered();
  };
}
