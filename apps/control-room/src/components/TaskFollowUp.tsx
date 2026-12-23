import { useState, type FormEvent } from "react";
import { ArrowUp } from "lucide-react";

import { submitOnShortcut } from "./TaskComposer.js";
import { EditPolicyFields } from "./EditPolicyFields.js";
import { AutonomySummary } from "./AutonomySummary.js";
import type { EditPolicy, EffectiveAutonomy } from "../services/contracts.js";

/** Sends another message to a task whose last turn finished, keeping its folder or worktree. */
export function TaskFollowUp({ busy, resumesSession, onSend, primary = true, supportsScope = "auto", roots = [], worktree = false, policy, policyError }: {
  busy: boolean;
  /** True when the previous turn left an ACP session the agent may resume. */
  resumesSession: boolean;
  onSend(prompt: string, editPolicy?: EditPolicy): void;
  /** False when another action is the main one of the screen (a failed task: "Tentar de novo"). */
  primary?: boolean;
  supportsScope?: boolean | "auto";
  roots?: Array<{ name: string; path: string }>;
  worktree?: boolean;
  policy?: EffectiveAutonomy | null | undefined;
  policyError?: string | undefined;
}) {
  const [prompt, setPrompt] = useState("");
  const [editPolicy, setEditPolicy] = useState<EditPolicy>("scope");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = prompt.trim();
    if (!text) return;
    if (editPolicy === "review") onSend(text, editPolicy); else onSend(text);
    setPrompt("");
  }
  return (
    <form className="task-follow-up" onSubmit={submit}>
      <label>
        Nova mensagem para o agente
        <textarea value={prompt} rows={3} required placeholder="Peça um ajuste, uma correção ou o próximo passo (Ctrl+Enter envia)" onKeyDown={submitOnShortcut} onChange={(event) => setPrompt(event.target.value)} />
      </label>
      <AutonomySummary policy={policy} error={policyError} review={editPolicy === "review"} />
      <details className="advanced-options">
        <summary>Opções avançadas</summary>
        <EditPolicyFields profile={!!policy} value={editPolicy} onChange={setEditPolicy} busy={busy} supportsScope={supportsScope} roots={roots} worktree={worktree} />
      </details>
      <div className="task-follow-up-footer">
        <small>{policy ? "Continua nas mesmas pastas em uma sessão nova, com as permissões atuais do perfil."
          : resumesSession
          ? "Continua nas mesmas pastas e na mesma conversa com o agente."
          : "Continua nas mesmas pastas; o agente recebe o pedido original junto com esta mensagem."}</small>
        <button className={primary ? "primary" : "secondary"} disabled={busy || !prompt.trim()}><ArrowUp size={16} aria-hidden="true" /> {busy ? "Enviando…" : "Enviar"}</button>
      </div>
    </form>
  );
}
