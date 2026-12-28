import type { LogEntry, Run } from "../services/contracts.js";
import { failureHint, readableRunSummary } from "../services/run-messages.js";

export function ExecutionFeedback({ run, latestLog }: { run: Run; latestLog?: LogEntry | undefined }) {
  const failed = run.status === "failed";
  return (
    <section className={`execution-feedback ${failed ? "error" : ""}`} aria-label="Resultado da última rodada">
      <strong>{failed ? "Por que parou" : "Resultado da última rodada"}</strong>
      <p className="execution-summary">{readableRunSummary(run.summary)}</p>
      {failed && <p className="execution-hint">{failureHint(run.summary, run.transport)}</p>}
      <dl>
        <div><dt>Provedor</dt><dd>{run.provider ?? "Não informado"}</dd></div>
        <div><dt>Encerrada</dt><dd>{run.finishedAt ? new Date(run.finishedAt).toLocaleString("pt-BR") : "Ainda em andamento"}</dd></div>
      </dl>
      {latestLog && <p className="execution-log"><strong>Último log:</strong> {latestLog.message}</p>}
    </section>
  );
}
