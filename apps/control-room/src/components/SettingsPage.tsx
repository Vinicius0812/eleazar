import { ArrowRight, Bell, BellOff, BookOpen, Bot, Keyboard, Moon, PlugZap, Sun } from "lucide-react";
import { InterfaceQuestionnaire, type InterfacePreference } from "./InterfaceProfile.js";

/** Everything that is set up once: agents and accounts, profiles, skills and the interface itself. */
export function SettingsPage({ notificationsOn, theme, onToggleNotifications, onShortcuts, onToggleTheme, providersSummary, interfacePreference, onInterfacePreference }: {
  notificationsOn: boolean;
  theme: "light" | "dark";
  onToggleNotifications(): void;
  onShortcuts(): void;
  onToggleTheme(): void;
  /** One line about the agents, such as "2 de 3 conectados". */
  providersSummary: string;
  interfacePreference: InterfacePreference | null;
  onInterfacePreference(value: InterfacePreference): void;
}) {
  const sections = [
    { href: "#/providers", icon: PlugZap, title: "Agentes", text: `Contas conectadas e quem participa do Automático. ${providersSummary}` },
    { href: "#/agents", icon: Bot, title: "Perfis", text: "Função, instruções e skills que acompanham o pedido." },
    { href: "#/skills", icon: BookOpen, title: "Skills", text: "Instruções reutilizáveis que qualquer agente segue." },
  ];
  return (
    <section className="settings-page" aria-label="Configurações">
      <div className="settings-links">
        {sections.map((section) => (
          <a key={section.href} className="settings-link" href={section.href}>
            <section.icon size={18} aria-hidden="true" />
            <span><strong>{section.title}</strong><small>{section.text}</small></span>
            <ArrowRight size={15} aria-hidden="true" />
          </a>
        ))}
      </div>
      <div className="settings-interface" role="group" aria-label="Interface">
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
      </div>
    </section>
  );
}
