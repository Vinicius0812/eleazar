import { useEffect, useRef, useState, type ReactNode } from "react";
import { commitTypes, formatCommitMessage, validateCommitDraft, type CommitDraft, type CommitSuggestion } from "../../../../src/core/commit-message.js";
import type { OperationChoice } from "../services/contracts.js";
import { operationChoice } from "../services/purpose-defaults.js";
import { SuggestionChoice, type SuggestionScope } from "./PurposeFields.js";
import { Select } from "./Select.js";

const empty: CommitDraft = { type: "feat", scope: "", summary: "", details: [] };
const steps = ["Tipo", "Escopo", "Resumo", "Detalhes", "Revisão"];

/**
 * The commit message, ready to edit: it opens straight on the message (suggested when a suggestion
 * is available), and the step-by-step builder stays one click away. The screen around it is the
 * review: what is shown here is exactly what runs when the operator confirms.
 */
export function CommitAssistant({ branch, disabled, onSuggest, scope, explicitSuggestion = false, onReview, onCancel, submitLabel = "Fazer commit", children }: {
  branch: string; disabled: boolean; onSuggest?: ((context?: string, choice?: OperationChoice) => Promise<CommitSuggestion>) | undefined;
  scope?: SuggestionScope | undefined;
  explicitSuggestion?: boolean;
  onReview(input: { kind: "commit"; title: string; body: string }): void; onCancel(): void;
  /** Label of the confirming button: this screen is the approval. */
  submitLabel?: string;
  /** Extra fields of a longer flow (the pull request of "Commit, enviar e abrir PR"). */
  children?: ReactNode;
}) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [draft, setDraft] = useState<CommitDraft>(empty);
  const [step, setStep] = useState<number | null>(null);
  const [choice, setChoice] = useState<OperationChoice>({});
  const [context, setContext] = useState("");
  const [loading, setLoading] = useState(Boolean(onSuggest) && !explicitSuggestion);
  const [error, setError] = useState("");
  const [provider, setProvider] = useState("");
  const [reviewDate, setReviewDate] = useState(() => new Date());
  const form = useRef<HTMLFormElement>(null);
  const heading = useRef<HTMLElement>(null);
  const asked = useRef(false);
  const edits = useRef(0);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { (form.current?.querySelector<HTMLElement>("input:not([type=hidden]), select, textarea, [role=combobox]") ?? heading.current)?.focus(); }, [step]);
  function message(source = draft) { return formatCommitMessage({ ...source, details: source.details.filter((detail) => detail.trim()) }, branch, reviewDate); }
  const blocked = disabled || (explicitSuggestion && loading);
  async function suggest() {
    if (!onSuggest) return;
    const version = edits.current;
    const hasManualText = !provider && Boolean(title || body);
    setLoading(true); setError("");
    try {
      const suggestion = await onSuggest(explicitSuggestion ? context.trim() : undefined, operationChoice(choice.provider ?? "", choice.model));
      const valid = validateCommitDraft(suggestion.draft);
      const formatted = formatCommitMessage({ ...valid, details: valid.details.filter((detail) => detail.trim()) }, branch, new Date());
      if (!mounted.current || edits.current !== version) return;
      if (hasManualText && !window.confirm("Substituir a mensagem atual pela nova sugestão?")) return;
      setDraft(valid); setProvider(suggestion.provider); setTitle(formatted.title); setBody(formatted.body); setStep(null);
    } catch { setError("Sugestão indisponível. Você pode escrever a mensagem e fazer o commit."); }
    finally { setLoading(false); }
  }
  useEffect(() => { if (!explicitSuggestion && onSuggest && !asked.current) { asked.current = true; void suggest(); } }, []);
  const invalidScope = /[()\r\n]/.test(draft.scope);
  const nextDisabled = step === 1 ? invalidScope : step === 2 ? !draft.summary.trim() : false;
  return <form ref={form} className="task-publishing-form" aria-label="Assistente de commit" onSubmit={(event) => {
    event.preventDefault();
    if (blocked || step !== null) return;
    if (!title.trim()) { setError("Escreva a mensagem do commit."); return; }
    onReview({ kind: "commit", title: title.trim(), body: body.trim() });
  }}>
    <strong ref={step === null ? heading : undefined} tabIndex={-1}>Mensagem do commit{provider ? ` · sugerida por ${provider}` : ""}</strong>
    {step === null ? <>
      {loading && <p role="status">Gerando a sugestão da mensagem…</p>}
      <label>Título<input value={title} maxLength={200} onChange={(event) => { edits.current++; setProvider(""); setTitle(event.target.value); }} placeholder="Ex.: ✨ feat(login): aceita e-mail com maiúsculas" /></label>
      <label>Descrição (opcional)<textarea value={body} rows={4} onChange={(event) => { edits.current++; setProvider(""); setBody(event.target.value); }} /></label>
      {onSuggest && scope && <SuggestionChoice scope={scope} purpose="commit" value={choice} onChange={setChoice} disabled={loading || disabled} />}
      {onSuggest && (explicitSuggestion ? <>
        <label>Contexto para a IA (opcional)<textarea value={context} rows={2} maxLength={280} disabled={loading}
          aria-describedby="commit-context" onChange={(event) => setContext(event.target.value)} /></label>
        <p className="task-publishing-note" id="commit-context">Ao clicar em “Sugerir com IA”, você envia apenas as estatísticas das alterações selecionadas e o contexto acima. O conteúdo dos arquivos fica no computador.</p>
      </> : <p className="task-publishing-note" id="commit-context">A sugestão usa só o título da tarefa e estatísticas resumidas das alterações, sem conteúdo de arquivos.</p>)}
      {children}
      <div className="permission-options">
        <button type="submit" className="primary" disabled={blocked || !title.trim()}>{submitLabel}</button>
        <button type="button" className="secondary" disabled={loading} onClick={() => setStep(0)}>Montar passo a passo</button>
        {onSuggest && <button type="button" className="text-button" disabled={loading || disabled} onClick={() => void suggest()}>{explicitSuggestion ? "Sugerir com IA" : "Sugerir novamente"}</button>}
      </div>
    </> : <>
      <p ref={(node) => { heading.current = node; }} tabIndex={-1} aria-live="polite">{steps[step]} · {step + 1} de 5</p>
      {step === 0 && <label>Tipo<Select value={draft.type} onChange={(type) => setDraft({ ...draft, type })} options={commitTypes.map((type) => ({ value: type.id, label: `${type.id} ${type.emoji} ${type.label}` }))} /></label>}
      {step === 1 && <><label>Escopo (opcional)<input maxLength={80} value={draft.scope} onChange={(event) => setDraft({ ...draft, scope: event.target.value })} placeholder="Ex.: PHP 8.5" aria-invalid={invalidScope} aria-describedby={invalidScope ? "commit-scope-error" : undefined} /></label>{invalidScope && <p id="commit-scope-error" role="alert">Use um escopo sem parênteses ou quebras de linha.</p>}</>}
      {step === 2 && <label>Resumo<input required maxLength={160} value={draft.summary} onChange={(event) => setDraft({ ...draft, summary: event.target.value })} /></label>}
      {step === 3 && <label>Detalhes (um por linha, até 12)<textarea rows={4} value={draft.details.join("\n")} onChange={(event) => setDraft({ ...draft, details: event.target.value.split("\n") })} /></label>}
      {step === 4 && <pre className="commit-preview" aria-label="Mensagem montada">{message().title}{"\n\n"}{message().body}</pre>}
      <div className="permission-options">
        <button type="button" className="secondary" disabled={blocked} onClick={() => { setError(""); setStep(step === 0 ? null : step - 1); }}>Voltar</button>
        {step < 3 && <button type="button" className="primary" disabled={blocked || nextDisabled} onClick={() => setStep(step + 1)}>Continuar</button>}
        {step === 3 && <button type="button" className="primary" disabled={blocked} onClick={() => { try { message(); setReviewDate(new Date()); setStep(4); setError(""); } catch (cause) { setError((cause as Error).message); } }}>Revisar mensagem</button>}
        {step === 4 && <button type="button" className="primary" disabled={blocked} onClick={() => { const built = message(); setProvider(""); setTitle(built.title); setBody(built.body); setStep(null); }}>Usar esta mensagem</button>}
      </div>
    </>}
    {error && <div role="alert"><p>{error}</p></div>}
    <button type="button" className="secondary" onClick={onCancel}>Cancelar</button>
  </form>;
}
