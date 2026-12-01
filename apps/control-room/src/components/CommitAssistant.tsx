import { useEffect, useRef, useState } from "react";
import { commitTypes, formatCommitMessage, validateCommitDraft, type CommitDraft, type CommitSuggestion } from "../../../../src/core/commit-message.js";

const empty: CommitDraft = { type: "feat", scope: "", summary: "", details: [] };
const steps = ["Tipo", "Escopo", "Resumo", "Detalhes", "Revisão"];

export function CommitAssistant({ branch, disabled, onSuggest, onReview, onCancel }: {
  branch: string; disabled: boolean; onSuggest?: (() => Promise<CommitSuggestion>) | undefined;
  onReview(input: { kind: "commit"; title: string; body: string }): void; onCancel(): void;
}) {
  const [draft, setDraft] = useState<CommitDraft>(empty);
  const [step, setStep] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [provider, setProvider] = useState("");
  const [reviewDate, setReviewDate] = useState(() => new Date());
  const form = useRef<HTMLFormElement>(null);
  const heading = useRef<HTMLElement>(null);
  useEffect(() => { (form.current?.querySelector<HTMLElement>("input, select, textarea") ?? heading.current)?.focus(); }, [step]);
  function message() { return formatCommitMessage({ ...draft, details: draft.details.filter((detail) => detail.trim()) }, branch, reviewDate); }
  const blocked = disabled || loading;
  async function suggest() {
    if (!onSuggest) return;
    setLoading(true); setError("");
    try {
      const suggestion = await onSuggest();
      const valid = validateCommitDraft(suggestion.draft);
      setDraft(valid); setProvider(suggestion.provider); setReviewDate(new Date()); setStep(4);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Sugestão indisponível. Continue manualmente."); }
    finally { setLoading(false); }
  }
  const invalidScope = /[()\r\n]/.test(draft.scope);
  const nextDisabled = step === 1 ? invalidScope : step === 2 ? !draft.summary.trim() : false;
  return <form ref={form} className="task-publishing-form" aria-label="Assistente de commit" onSubmit={(event) => { event.preventDefault(); if (!blocked && step === 4) { try { onReview({ kind: "commit", ...message() }); } catch (cause) { setError((cause as Error).message); } } }}>
    <strong ref={step === null ? heading : undefined} tabIndex={-1}>Assistente de commit</strong>
    {step === null ? <>
      {onSuggest && <><p id="commit-context">Ao pedir uma sugestão, o título da tarefa e estatísticas resumidas serão enviados ao provedor escolhido pelo Automático. Sem prompts, conteúdo de arquivos ou diffs. A sugestão deve ser revisada. Exige um provedor com sessão sem ferramentas; atualmente Claude Code. Se o Automático escolher outro provedor, continue pelo passo a passo.</p>
      <button type="button" className="primary" disabled={blocked} aria-describedby="commit-context" onClick={() => void suggest()}>{loading ? "Gerando sugestão…" : "Sugerir mensagem completa"}</button></>}
      <button type="button" className="secondary" disabled={blocked} onClick={() => setStep(0)}>Montar passo a passo</button>
    </> : <>
      <p ref={(node) => { heading.current = node; }} tabIndex={-1} aria-live="polite">{steps[step]} · {step + 1} de 5{provider ? ` · Sugestão: ${provider}` : ""}</p>
      {step === 0 && <label>Tipo<select value={draft.type} onChange={(event) => setDraft({ ...draft, type: event.target.value })}>{commitTypes.map((type) => <option key={type.id} value={type.id}>{type.id} {type.emoji} {type.label}</option>)}</select></label>}
      {step === 1 && <><label>Escopo (opcional)<input maxLength={80} value={draft.scope} onChange={(event) => setDraft({ ...draft, scope: event.target.value })} placeholder="Ex.: PHP 8.5" aria-invalid={invalidScope} aria-describedby={invalidScope ? "commit-scope-error" : undefined} /></label>{invalidScope && <p id="commit-scope-error" role="alert">Use um escopo sem parênteses ou quebras de linha.</p>}</>}
      {step === 2 && <label>Resumo<input required maxLength={160} value={draft.summary} onChange={(event) => setDraft({ ...draft, summary: event.target.value })} /></label>}
      {step === 3 && <label>Detalhes (um por linha, até 12)<textarea rows={4} value={draft.details.join("\n")} onChange={(event) => setDraft({ ...draft, details: event.target.value.split("\n") })} /></label>}
      {step === 4 && <>
        <pre className="commit-preview" aria-label="Mensagem do commit">{message().title}{"\n\n"}{message().body}</pre>
        <p>A próxima etapa mostra os arquivos e exige sua aprovação local. Este formulário não executa o commit.</p>
      </>}
      <div className="permission-options">
        <button type="button" className="secondary" disabled={blocked} onClick={() => { setError(""); setStep(step === 0 ? null : step - 1); }}>Voltar</button>
        {step < 3 && <button type="button" className="primary" disabled={blocked || nextDisabled} onClick={() => setStep(step + 1)}>Continuar</button>}
        {step === 3 && <button type="button" className="primary" disabled={blocked} onClick={() => { try { message(); setReviewDate(new Date()); setStep(4); setError(""); } catch (cause) { setError((cause as Error).message); } }}>Revisar mensagem</button>}
        {step === 4 && <button type="submit" className="primary" disabled={blocked}>Revisar antes de executar</button>}
        {step === 4 && <button type="button" className="text-button" disabled={blocked} onClick={() => setStep(0)}>Editar mensagem por etapas</button>}
      </div>
    </>}
    {error && <div role="alert"><p>{error}</p><p>Você pode montar passo a passo.</p></div>}
    <button type="button" className="secondary" disabled={loading} onClick={onCancel}>Cancelar</button>
  </form>;
}
