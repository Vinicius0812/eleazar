import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { AutonomySettings } from "./AutonomySettings.js";
import { ExecutionSettings } from "./ExecutionSettings.js";
import { PurposeSettings } from "./PurposeSettings.js";
import type { ControlRoomClient, ExecutionLimits, Project, ProviderStatus } from "../services/contracts.js";
import { DesktopSettings } from "./DesktopSettings.js";
import { desktopBridge } from "../services/desktop.js";
import { Activity, AppWindow, ShieldCheck, Bell, BellOff, BookOpen, Bot, Database, Gauge, Keyboard, Monitor, Moon, PlugZap, SlidersHorizontal, Sun } from "lucide-react";
import { InterfaceQuestionnaire, type InterfacePreference } from "./InterfaceProfile.js";
import { Select } from "./Select.js";
import { startupOptions, type StartupPage } from "../services/startup.js";

const settingsGroups = [
  { label: "Geral", entries: [
    { id: "interface", label: "Interface", href: "#/settings", icon: Monitor },
    { id: "shortcuts", label: "Atalhos", href: "#/settings/shortcuts", icon: Keyboard },
    { id: "notifications", label: "Notificações", href: "#/settings/notifications", icon: Bell },
  ] },
  { label: "Inteligência artificial", entries: [
    { id: "ai", label: "Padrões por finalidade", href: "#/settings/ai", icon: Bot },
    { id: "providers", label: "Provedores", href: "#/providers", icon: PlugZap },
    { id: "agents", label: "Agentes", href: "#/agents", icon: Bot },
    { id: "skills", label: "Skills", href: "#/skills", icon: BookOpen },
  ] },
  { label: "Execução", entries: [
    { id: "autonomy", label: "Autonomia e permissões", href: "#/settings/autonomy", icon: ShieldCheck },
    { id: "execution", label: "Modo e raciocínio", href: "#/settings/execution", icon: SlidersHorizontal },
    { id: "limits", label: "Limites de execução", href: "#/settings/limits", icon: Gauge }] },
  { label: "Sistema", entries: [
    { id: "app", label: "Aplicativo", href: "#/settings/app", icon: AppWindow },
    { id: "diagnostics", label: "Diagnóstico", href: "#/settings/diagnostics", icon: Activity },
    { id: "data", label: "Dados e backup", href: "#/settings/data", icon: Database },
  ] },
] as const;
const settingsEntries = settingsGroups.flatMap(({ entries }) => [...entries]);
export type SettingsSection = (typeof settingsEntries)[number]["id"];
/** "Aplicativo" belongs to the desktop shell and does not exist in the browser. */
const offered = (id: SettingsSection) => id !== "app" || desktopBridge() !== undefined;
export function settingsSection(hash: string) {
  return settingsEntries.find(({ id, href }) => href === hash && offered(id)) ?? settingsGroups[0].entries[0];
}

export function SettingsNavigation({ current, children }: { current: SettingsSection; children: ReactNode }) {
  return <section className="settings-page" aria-label="Configurações">
    <nav className="settings-nav" aria-label="Seções de configurações">
      {settingsGroups.map(({ label, entries }) => <div className="settings-group" role="group" aria-label={label} key={label}>
        <strong>{label}</strong>
        {entries.map(({ id, href, label, icon: Icon }) => offered(id) && <a key={id} href={href} aria-current={id === current ? "page" : undefined}>
          <Icon size={17} aria-hidden="true" /> <span>{label}</span>
        </a>)}
      </div>)}
    </nav>
    <div className="settings-content">{children}</div>
  </section>;
}

export function SettingsPage({ current, client, projects, providers, notificationsOn, theme, onToggleNotifications, onShortcuts, onToggleTheme, startup, onStartup, interfacePreference, onInterfacePreference, diagnostics }: {
  current: SettingsSection;
  client: ControlRoomClient;
  providers: ProviderStatus[];
  projects: Project[];
  notificationsOn: boolean;
  theme: "light" | "dark";
  onToggleNotifications(): void;
  onShortcuts(): void;
  onToggleTheme(): void;
  startup: StartupPage;
  onStartup(value: StartupPage): void;
  interfacePreference: InterfacePreference | null;
  onInterfacePreference(value: InterfacePreference): void;
  diagnostics?: ReactNode;
}) {
  const desktop = desktopBridge();
  switch (current) {
    case "app": return desktop ? <DesktopSettings bridge={desktop} /> : null;
    case "autonomy": return <AutonomySettings client={client} projects={projects} providers={providers} />;
    case "execution": return <ExecutionSettings client={client} projects={projects} />;
    case "ai": return <PurposeSettings client={client} projects={projects} providers={providers} />;
    case "limits": return <ExecutionLimitSettings client={client} providers={providers} />;
    case "diagnostics":
    case "data": return diagnostics;
    case "notifications": return <section className="settings-interface" aria-label="Notificações">
          <h2>Notificações</h2>
          <p>Receba avisos quando uma rodada terminar ou houver uma decisão pendente.</p>
          {desktop && <p>As notificações do Windows ficam em <a href="#/settings/app">Aplicativo</a>. Com elas ligadas, os avisos desta página não são repetidos.</p>}
          <button type="button" className="theme-toggle" aria-pressed={notificationsOn} onClick={onToggleNotifications} aria-label={notificationsOn ? "Desativar notificações" : "Ativar notificações"}>
            {notificationsOn ? <Bell size={17} aria-hidden="true" /> : <BellOff size={17} aria-hidden="true" />}
            <span>{notificationsOn ? "Notificações ativas" : "Notificações do navegador"}</span>
          </button>
        </section>;
    case "shortcuts": return <section className="settings-interface" aria-label="Atalhos">
          <h2>Atalhos</h2>
          <button type="button" className="theme-toggle" onClick={onShortcuts} aria-keyshortcuts="Shift+?" aria-label="Atalhos de teclado">
            <Keyboard size={17} aria-hidden="true" />
            <span>Atalhos de teclado <kbd>?</kbd></span>
          </button>
        </section>;
    default: return <section className="settings-interface" aria-label="Interface">
          <h2>Interface</h2>
          <div className="settings-startup">
            <label id="startup-page-label" htmlFor="startup-page">Ao abrir o Control Room</label>
            <Select id="startup-page" aria-labelledby="startup-page-label" value={startup} onChange={onStartup} options={startupOptions} />
          </div>
          <details className="interface-settings">
            <summary>Personalizar interface{interfacePreference ? ` · ${interfacePreference.mode === "guided" ? "Guiada" : "Técnica"}` : ""}</summary>
            <InterfaceQuestionnaire current={interfacePreference} onSave={onInterfacePreference} />
          </details>
          <button type="button" className="theme-toggle" aria-pressed={theme === "dark"} onClick={onToggleTheme} aria-label={theme === "dark" ? "Ativar modo claro" : "Ativar modo escuro"}>
            {theme === "dark" ? <Sun size={17} aria-hidden="true" /> : <Moon size={17} aria-hidden="true" />}
            <span>{theme === "dark" ? "Modo claro" : "Modo escuro"}</span>
          </button>
        </section>;
  }
}

function ExecutionLimitSettings({ client, providers }: { client: ControlRoomClient; providers: ProviderStatus[] }) {
  const [limits, setLimits] = useState<ExecutionLimits>();
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    let current = true;
    client.getExecutionLimits().then((value) => { if (current) setLimits(value); },
      (error: Error) => { if (current) setMessage(error.message); });
    return () => { current = false; };
  }, [client]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!limits || saving) return;
    const fields = new FormData(event.currentTarget);
    const next = { global: Number(fields.get("global")), providers: { ...limits.providers } };
    for (const provider of providers) next.providers[provider.provider] = Number(fields.get("provider-" + provider.provider));
    setSaving(true);
    setMessage("");
    try {
      setLimits(await client.saveExecutionLimits(next));
      setMessage("Limites salvos.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Falha ao salvar os limites.");
    } finally { setSaving(false); }
  }

  return <section className="settings-interface settings-limits" aria-label="Limites de execução">
    <h2>Limites de execução</h2>
    {limits ? <form onSubmit={(event) => void save(event)}>
      <div className="settings-limit-fields">
        <label>Execuções simultâneas no total<input name="global" type="number" min={1} max={100} required defaultValue={limits.global} /></label>
        {providers.map((provider) => <label key={provider.provider}>Limite de {provider.label}
          <input name={"provider-" + provider.provider} type="number" min={1} max={100} required defaultValue={Object.hasOwn(limits.providers, provider.provider) ? limits.providers[provider.provider] : 2} />
        </label>)}
      </div>
      <button className="secondary" disabled={saving}>Salvar limites</button>
    </form> : !message && <p role="status">Carregando limites…</p>}
    {message && <p role="status">{message}</p>}
  </section>;
}
