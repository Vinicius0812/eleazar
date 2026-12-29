import { useEffect, useState } from "react";
import type { DesktopBridge, DesktopSetting, DesktopSettingsState } from "../services/desktop.js";

const failure = "Não foi possível falar com o aplicativo. Feche e abra o Eleazar de novo.";

/** Turning on the tray, the start with Windows or the notices asks for consent in a native dialog, outside this page. */
export function DesktopSettings({ bridge }: { bridge: DesktopBridge }) {
  const [state, setState] = useState<DesktopSettingsState>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    bridge.getSettings().then((value) => { if (current) setState(value); }, () => { if (current) setError(failure); });
    return () => { current = false; };
  }, [bridge]);

  async function change(key: DesktopSetting, value: boolean) {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      const next = await bridge.setSetting(key, value);
      setState(next);
      setError(next.error ?? "");
    } catch { setError(failure); }
    finally { setPending(false); }
  }

  const option = (key: DesktopSetting, label: string, description: string, available = true) => <div>
    <label className="scope-option">
      <input type="checkbox" name={key} checked={state?.[key] ?? false} disabled={!available} aria-describedby={`desktop-${key}`}
        onChange={(event) => void change(key, event.target.checked)} />
      {label}
    </label>
    <small id={`desktop-${key}`}>{description}</small>
  </div>;

  return <section className="settings-interface desktop-settings" aria-label="Aplicativo" aria-busy={pending}>
    <h2>Aplicativo</h2>
    <p>Preferências deste computador, para o seu usuário do Windows. Todas começam desligadas.</p>
    {error && <div className="error" role="alert">{error}</div>}
    {state?.problem && <p role="status">{state.problem}</p>}
    {!state ? !error && <p role="status">Carregando preferências…</p> : <>
      {option("closeToTray", "Fechar para a bandeja e continuar em segundo plano",
        "Ao fechar a janela, o servidor local, as tarefas em andamento e as automações ativas continuam e podem consumir cota. Desligado, fechar a janela encerra tudo.")}
      {state.closeToTray && !state.trayWorking && <p role="status">O ícone da bandeja não está disponível agora. A janela não será escondida enquanto ele não voltar.</p>}
      {option("openAtLogin", "Abrir com o Windows",
        state.loginAvailable ? "Abre o Eleazar quando você entra no Windows. As automações ativas voltam a rodar nesse momento." : "Indisponível nesta cópia do aplicativo.",
        state.loginAvailable)}
      {state.loginBlocked && <p role="status">A abertura foi desativada no Gerenciador de Tarefas do Windows. Reative por lá, ou desligue e ligue a opção aqui.</p>}
      {option("startHidden", "Iniciar na bandeja ao entrar no Windows",
        "Sem abrir a janela. Exige as duas opções acima; se o ícone não aparecer, a janela é aberta.",
        state.startHidden || (state.closeToTray && state.openAtLogin))}
      {option("notifications", "Notificações do Windows",
        state.notificationsAvailable ? "Avisa sobre tarefas, decisões, automações, limites de uso e indisponibilidade quando a janela não está em uso. Não mostra títulos, pedidos nem nomes de projetos."
          : "As notificações do Windows não estão disponíveis agora.",
        state.notifications || state.notificationsAvailable)}
      {state.diagnostics && <p>{state.diagnostics}.</p>}
      <p>Para encerrar de verdade com a bandeja ligada, use <strong>Sair do Eleazar</strong> no ícone. Se houver trabalho em andamento, o aplicativo sempre pergunta antes.</p>
    </>}
  </section>;
}
