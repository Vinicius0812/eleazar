import { supportsAreaExecution, type ProviderDescriptor, type ProviderName } from "./contracts.js";
import type { GroupAcp } from "./group-chat.js";

/** What a participant does. `group` is any text-only answer, including the text subtasks of a coordination. */
export type IsolationRole = "group" | "coordinator" | "reviewer" | "area";

/**
 * Who guarantees the limits of a turn. `cooperative`: the provider applies the tool list and asks the host, so an agent
 * that acts without asking is not contained. `osSandbox` is a separate fact and is always false: no adapter confines the
 * agent process with the operating system, and neither a login, a `probe` nor an agent mode proves otherwise.
 */
export interface IsolationAssessment {
  role: IsolationRole;
  eligible: boolean;
  guarantee: "none" | "cooperative";
  osSandbox: false;
  /** Shown to the operator: what is guaranteed, or why the provider cannot take the role. */
  reason: string;
}
export type IsolationReader = (provider: ProviderName, role: IsolationRole) => IsolationAssessment;

const noSandbox = "Não é um sandbox do sistema operacional.";

/** Decided only by the policy the reviewed adapter declares. An unknown provider is never eligible. */
export function assessIsolation(descriptor: ProviderDescriptor | null | undefined, role: IsolationRole): IsolationAssessment {
  const refuse = (reason: string): IsolationAssessment => ({ role, eligible: false, guarantee: "none", osSandbox: false, reason });
  const accept = (reason: string): IsolationAssessment => ({ role, eligible: true, guarantee: "cooperative", osSandbox: false, reason: `${reason} ${noSandbox}` });
  if (!descriptor) return refuse("O provedor não está registrado neste host.");
  if (role === "area") {
    return supportsAreaExecution(descriptor) ? accept("Leituras e edições limitadas pelo provedor e autorizadas pelo Eleazar arquivo por arquivo.")
      : refuse("O provedor não comprova uma sessão limitada aos arquivos da Área.");
  }
  const { groupChat } = descriptor;
  if (groupChat !== "checked_on_open") return refuse(groupChat?.unavailable ?? "O provedor não tem uma sessão só de texto revisada para o grupo.");
  if (descriptor.transport !== "acp" || !descriptor.supportsToolDenial) return refuse("O provedor não oferece uma sessão ACP sem ferramentas.");
  return accept("Sessão sem ferramentas, aplicada pelo provedor.");
}

export function isolationReader(registry: { get(id: ProviderName): { descriptor: ProviderDescriptor } | null }): IsolationReader {
  return (provider, role) => assessIsolation(registry.get(provider)?.descriptor, role);
}

/**
 * The text transport shared by the group chat, the coordinator and the reviewers. It can only narrow what the transport
 * offers: login, version and session checks stay there, and an ineligible provider is refused even if it announces models.
 */
export function isolatedGroup(acp: GroupAcp, assess: IsolationReader): GroupAcp {
  return {
    options: async () => (await acp.options()).map((option) => {
      const { eligible, reason } = assess(option.id, "group");
      return eligible ? option : { id: option.id, label: option.label, available: false, reason: option.available === false && option.reason ? option.reason : reason };
    }),
    respond: async (input) => {
      const { eligible, reason } = assess(input.provider, "group");
      if (!eligible) throw new Error(reason);
      await acp.respond(input);
    }
  };
}
