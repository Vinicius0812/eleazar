import { useState } from "react";

import { isoDay } from "./ConsumptionChart.js";
import { hostReadError } from "./UsageHistory.js";
import type { CenterFilter } from "../../../../src/core/consumption-center-types.js";
import type { ControlRoomClient } from "../services/contracts.js";

/** Saves what the page is showing, with every group. The file is read again from the host, never copied from the table. */
export function ExportActions({ save, filter }: { save: NonNullable<ControlRoomClient["exportConsumption"]>; filter: CenterFilter }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (format: "csv" | "json") => {
    setBusy(true);
    setError("");
    try {
      const url = URL.createObjectURL(await save(filter, format));
      const link = document.createElement("a");
      link.href = url;
      link.download = `eleazar-consumo-${isoDay(new Date())}.${format}`;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch (reason) { setError(hostReadError(reason, "Não foi possível exportar o consumo.")); }
    finally { setBusy(false); }
  };
  return <section aria-label="Exportação do consumo">
    <div className="orchestration-actions">
      <button type="button" className="secondary" disabled={busy} onClick={() => void run("csv")}>Exportar CSV</button>
      <button type="button" className="secondary" disabled={busy} onClick={() => void run("json")}>Exportar JSON</button>
    </div>
    <p className="orchestration-meta">Usa o período, os filtros e o agrupamento desta página, com todos os grupos. O arquivo inclui nomes de projetos e tarefas, mas não custos nem orçamentos.</p>
    {error && <p role="alert">{error}</p>}
  </section>;
}
