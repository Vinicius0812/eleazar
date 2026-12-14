import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { ControlRoomClient, ExecutionLimits, ProviderStatus } from "../services/contracts.js";
import { ArrowRight, Bell, BellOff, BookOpen, Bot, Keyboard, Moon, PlugZap, Sun } from "lucide-react";
import { InterfaceQuestionnaire, type InterfacePreference } from "./InterfaceProfile.js";

export function SettingsPage({ client, providers, notificationsOn, theme, onToggleNotifications, onShortcuts, onToggleTheme, providersSummary, interfacePreference, onInterfacePreference, diagnostics }: {
  client: ControlRoomClient;
  providers: ProviderStatus[];
  notificationsOn: boolean;
  theme: "light" | "dark";
  onToggleNotifications(): void;
  onShortcuts(): void;
  onToggleTheme(): void;
  providersSummary: string;
  interfacePreference: InterfacePreference | null;
  onInterfacePreference(value: InterfacePreference): void;
  diagnostics?: ReactNode;
}) {
  const sections = [
    { href: "#/providers", icon: PlugZap, title: "Provedores", text: "Contas, versões dos CLIs e participação no Automático.", meta: providersSummary },
    { href: "#/agents", icon: Bot, title: "Agentes", text: "Função, instruções e skills que acompanham a tarefa." },
    { href: "#/skills", icon: BookOpen, title: "Skills", text: "Instruções reutilizáveis em agentes e tarefas." },
  ];
  return (
    <section className="settings-page" aria-label="Configurações">
      <nav className="settings-links" aria-label="Seções de configurações">
        {sections.map((section) => (
          <a key={section.href} className="settings-link" href={section.href}>
            <strong><section.icon size={20} aria-hidden="true" />{section.title}<ArrowRight size={16} aria-hidden="true" /></strong>
            <small>{section.text}</small>
            {section.meta && <small className="settings-link-meta">{section.meta}</small>}
          </a>
        ))}
      </nav>
      <div className="settings-panels">
        <ExecutionLimitSettings client={client} providers={providers} />
        <section className="settings-interface" aria-label="Interface">
          <h2>Interface</h2>
          <details className="interface-settings">
            <summary>Personalizar interface{interfacePreference ? ` · ${interfacePreference.mode === "guided" ? "Guiada" : "Técnica"}` : ""}</summary>
            <InterfaceQuestionnaire current={interfacePreference} onSave={onInterfacePreference} />
          </details>
          <button type="button" className="theme-toggle" aria-pressed={notificationsOn} onClick={onToggleNotifications} aria-label={notificationsOn ? "Desativar notificações" : "Ativar notificações"}>
            {notificationsOn ? <Bell size={17} aria-hidden="true" /> : <BellOff size={17} aria-hidden="true" />}
            <span>{notificationsOn ? "Notificações ativas" : "Notificações do navegador"}</span>
          </button>
          <button type="button" className="theme-toggle" onClick={onShortcuts} aria-keyshortcuts="Shift+?" aria-label="Atalhos de teclado">
            <Keyboard size={17} aria-hidden="true" />
            <span>Atalhos <kbd>?</kbd></span>
          </button>
          <button type="button" className="theme-toggle" aria-pressed={theme === "dark"} onClick={onToggleTheme} aria-label={theme === "dark" ? "Ativar modo claro" : "Ativar modo escuro"}>
            {theme === "dark" ? <Sun size={17} aria-hidden="true" /> : <Moon size={17} aria-hidden="true" />}
            <span>{theme === "dark" ? "Modo claro" : "Modo escuro"}</span>
          </button>
        </section>
      </div>
      {diagnostics}
    </section>
  );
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
