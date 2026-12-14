import { useEffect, useState } from "react";

import type { ControlRoomClient, ProviderLoginState } from "../services/contracts.js";

const loginMessages: Record<ProviderLoginState, string> = {
  idle: "",
  waiting: "Conclua o login na janela oficial do Antigravity. Não cole códigos no Eleazar.",
  cancelling: "Encerrando a janela de login.",
  checking: "Conferindo se a conta foi conectada.",
  confirmed: "Conta conectada.",
  unconfirmed: "O Antigravity fechou sem confirmar a conta. Você pode tentar de novo ou entrar manualmente.",
  cancelled: "Tentativa cancelada. Uma conta já conectada não é desconectada.",
  expired: "O tempo para entrar acabou. Tente de novo quando estiver pronto.",
  failed: "O login não foi concluído. Tente novamente ou use o terminal."
};
const active = (state: ProviderLoginState | null) => state === "waiting" || state === "cancelling" || state === "checking";

export function AntigravityLogin({ request, onConfirmed, disabled, needsLogin }: {
  request: NonNullable<ControlRoomClient["antigravityLogin"]>; onConfirmed(): void; disabled: boolean; needsLogin: boolean;
}) {
  const [state, setState] = useState<ProviderLoginState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const polling = active(state);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const result = await request();
        if (!live) return;
        setState(result.state);
        if (polling && result.state === "confirmed") onConfirmed();
        setError("");
      } catch {
        if (live) setError("Não deu para consultar o login no host local.");
      } finally {
        if (live && polling) timer = setTimeout(() => void read(), 1500);
      }
    }
    if (polling) timer = setTimeout(() => void read(), 1500);
    else if (state === null) void read();
    return () => { live = false; clearTimeout(timer); };
  }, [request, onConfirmed, polling, state]);

  async function act(action: "start" | "cancel") {
    setBusy(true);
    setError("");
    try {
      const { state: next } = await request(action);
      setState(next);
      if (next === "confirmed") onConfirmed();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não deu para operar o login.");
    } finally { setBusy(false); }
  }

  if (!needsLogin && !polling && !error) return null;
  return <div className="provider-login" role="region" aria-label="Conectar Antigravity">
    {needsLogin && !polling && <button type="button" className="secondary" disabled={disabled || busy || state === null} onClick={() => void act("start")}>Abrir login oficial</button>}
    {state && (state !== "confirmed" || !needsLogin) && loginMessages[state] && <p role="status">{loginMessages[state]}</p>}
    {state === "waiting" && <button type="button" className="secondary" disabled={busy} onClick={() => void act("cancel")}>Cancelar login</button>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
