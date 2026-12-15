export const startupOptions = [
  { value: "new-chat", label: "Nova conversa" },
  { value: "overview", label: "Início" },
  { value: "last-chat", label: "Última conversa" },
] as const;

export type StartupPage = (typeof startupOptions)[number]["value"];
export const isStartupPage = (value: unknown): value is StartupPage => startupOptions.some((option) => option.value === value);
export const lastChatKey = "eleazar.lastChat";
export const startupPageKey = "eleazar.startupPage";

export function lastChatHash(): string | null {
  try {
    const stored = window.localStorage.getItem(lastChatKey);
    return stored && /^(?:#\/chat\/|#\/projects\/[^/?#]+\/chat\/)[^/?#]+$/.test(stored) ? stored : null;
  } catch { return null; }
}
