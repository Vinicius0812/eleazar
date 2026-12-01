import type { ExecutionEvent } from "../services/contracts.js";

export function groupAutomaticEdits(events: ExecutionEvent[]): Array<{ path: string; approved: number; denied: number; events: ExecutionEvent[] }> {
  const groups = new Map<string, { path: string; approved: number; denied: number; events: ExecutionEvent[] }>();
  const seen = new Set<string>();
  for (const event of events) {
    if (seen.has(event.id) || event.kind !== "permission_auto_decision" || !["approved", "denied"].includes(String(event.payload.decision))) continue;
    seen.add(event.id);
    const paths = Array.isArray(event.payload.locations) ? event.payload.locations.filter((path): path is string => typeof path === "string") : [];
    const included = new Set<string>();
    for (const path of new Set(paths.length ? paths : ["Localização não verificável"])) {
      const key = /^[a-z]:[\\/]/i.test(path) ? path.replaceAll("\\", "/").toLowerCase() : path;
      if (included.has(key)) continue;
      included.add(key);
      const group = groups.get(key) ?? { path, approved: 0, denied: 0, events: [] };
      group[event.payload.decision === "approved" ? "approved" : "denied"] += 1;
      group.events.push(event); groups.set(key, group);
    }
  }
  return [...groups.values()];
}

export function AutomaticEditHistory({ events }: { events: ExecutionEvent[] }) {
  const groups = groupAutomaticEdits(events);
  if (!groups.length) return null;
  return <section className="session-tools automatic-edit-history" aria-label="Decisões automáticas por arquivo">
    <h3>Decisões automáticas · Eleazar</h3>
    <p>Somente neste turno, sem permissão persistente. Aprovar uma edição não confirma que a ferramenta terminou com sucesso.</p>
    <ul>{groups.map((group) => <li key={group.path}>
      <code>{group.path}</code>
      <span>{group.approved} aprovada(s) uma vez · {group.denied} negada(s)</span>
      <details><summary>Auditoria ({group.events.length} pedido(s))</summary><ol>{group.events.map((event) => <li key={event.id}>
        <time dateTime={event.createdAt}>{new Date(event.createdAt).toLocaleTimeString("pt-BR")}</time>{" · "}
        {String(event.payload.toolName ?? "Ferramenta")} · {event.payload.decision === "approved" ? "Aprovação automática (allow_once)" : "Negada automaticamente"}
        <p>{String(event.payload.reason ?? "Política deste turno")}</p>
        <code>Pedido: {String(event.payload.toolCallId ?? "")}</code>
      </li>)}</ol></details>
    </li>)}</ul>
  </section>;
}
