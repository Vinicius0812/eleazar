import { pathNames, profileNames, ruleText } from "../services/autonomy.js";
import type { EffectiveAutonomy, ProviderStatus } from "../services/contracts.js";

export function AutonomySummary({ policy, review, conflict, error, providers }: {
  policy: EffectiveAutonomy | null | undefined;
  review?: boolean; conflict?: string; error?: string | undefined; providers?: ProviderStatus[];
}) {
  if (!policy) return error ? <small className="autonomy-warning">{error}</small> : null;
  const supported = providers?.filter((item) => item.supportsAutonomy && item.preferences.enabled && item.roles.implementer);
  return <div className="autonomy-summary">
    <strong>Autonomia · {profileNames[policy.profile]}</strong>
    <div>{ruleText(policy.rules, review)}</div>
    {policy.paths.length > 0 && <details>
      <summary>Restrições de caminho ({policy.paths.length})</summary>
      <ul>{policy.paths.map((entry) => <li key={entry.path}><code>{entry.path}</code> · {pathNames[entry.access]}</li>)}</ul>
    </details>}
    <div>Sessão nova a cada rodada. Comandos, internet, exclusões e publicação ficam bloqueados.</div>
    {supported && <div>Compatíveis e habilitados · {supported.map((item) => item.label).join(", ") || "nenhum identificado"}</div>}
    {conflict && <div className="autonomy-warning" role="alert">{conflict}</div>}
  </div>;
}

export function recordedPolicy(value: unknown): EffectiveAutonomy | null {
  if (!value || typeof value !== "object") return null;
  const { profile, rules, paths } = value as Partial<EffectiveAutonomy>;
  return profile && Object.hasOwn(profileNames, profile) && rules &&
    [rules.read, rules.create, rules.edit].every((rule) => ["allow", "ask", "deny"].includes(rule)) &&
    Array.isArray(paths) && paths.every((entry) => entry && typeof entry.path === "string" && Object.hasOwn(pathNames, entry.access))
    ? { profile, rules, paths } : null;
}
