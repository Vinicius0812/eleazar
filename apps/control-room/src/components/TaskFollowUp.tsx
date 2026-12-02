import { useState, type FormEvent } from "react";
import { ArrowUp } from "lucide-react";

import { submitOnShortcut } from "./TaskComposer.js";
import { EditPolicyFields } from "./EditPolicyFields.js";
import type { EditPolicy } from "../services/contracts.js";

/** Sends another message to a task whose last turn finished, keeping its folder or worktree. */
export function TaskFollowUp({ busy, resumesSession, onSend, onResume, supportsScope = "auto", roots = [], worktree = false }: {
  busy: boolean;
  /** True when the previous turn left an ACP session the agent may resume. */
  resumesSession: boolean;
  onSend(prompt: string, editPolicy?: EditPolicy): void;
  onResume?(editPolicy: EditPolicy): void;
  supportsScope?: boolean | "auto";
  roots?: Array<{ name: string; path: string }>;
  worktree?: boolean;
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
      <details className="advanced-options">
        <summary>Opções avançadas</summary>
        <EditPolicyFields value={editPolicy} onChange={setEditPolicy} busy={busy} supportsScope={supportsScope} roots={roots} worktree={worktree} />
      </details>
      <div className="task-follow-up-footer">
        <small>{resumesSession
          ? "Continua nas mesmas pastas e na mesma conversa com o agente."
          : "Continua nas mesmas pastas; o agente recebe o pedido original junto com esta mensagem."}</small>
        <button className="primary" disabled={busy || !prompt.trim()}><ArrowUp size={16} aria-hidden="true" /> {busy ? "Enviando…" : "Enviar"}</button>
        {onResume && <button type="button" className="secondary" disabled={busy} onClick={() => onResume(editPolicy)}>Retomar de onde parou</button>}
      </div>
    </form>
  );
}
