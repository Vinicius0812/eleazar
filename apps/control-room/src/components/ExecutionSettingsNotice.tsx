/** Saved execution settings that apply to the next run, with the reason when they prevent it. */
export function ExecutionSettingsNotice({ summary, conflict, error }: { summary: string; conflict: string; error?: string | undefined }) {
  if (!summary && !conflict && !error) return null;
  return <div className="autonomy-summary">
    {summary && <div>{summary} <a href="#/settings/execution">Rever configurações de execução</a></div>}
    {error && <div className="autonomy-warning">{error}</div>}
    {conflict && <div className="autonomy-warning" role="alert">{conflict}</div>}
  </div>;
}
