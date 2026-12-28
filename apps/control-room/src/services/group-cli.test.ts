import { describe, expect, it } from "vitest";

import type { GroupCliProviderOption } from "./contracts.js";
import { cliReplyProvider, cliSelection, cliTask, emptyPick, isGroupReply, type CliPick } from "./group-cli.js";

const enabled: GroupCliProviderOption[] = [
  { id: "claude", label: "Claude", available: true, models: [{ id: "haiku", name: "Haiku" }, { id: "sonnet", name: "Sonnet" }] },
  { id: "codex", label: "Codex", available: true, models: [{ id: "mini", name: "Mini" }] }
];
const pick = (provider: CliPick["provider"], model: string): CliPick => ({ provider, model, task: "" });
const haiku = pick("claude", "haiku");
const sonnet = pick("claude", "sonnet");
const mini = pick("codex", "mini");

describe("cliSelection", () => {
  it("envia a todos sem menção e só aos provedores mencionados com ela", () => {
    expect(cliSelection([haiku, sonnet, mini], enabled, "Oi")).toMatchObject({ targets: [haiku, sonnet, mini], mentioned: [], ready: true });
    expect(cliSelection([haiku, sonnet, mini], enabled, "@CLAUDE oi")).toMatchObject({ targets: [haiku, sonnet], mentioned: ["claude"], ready: true });
  });

  it("não confunde e-mail nem nome maior com menção", () => {
    expect(cliSelection([haiku], enabled, "a@codex e @codex-dev").mentioned).toEqual([]);
  });

  it("bloqueia par repetido, menção sem participante e provedor indisponível", () => {
    expect(cliSelection([haiku, haiku], enabled, "Oi")).toMatchObject({ duplicate: true, ready: false });
    expect(cliSelection([haiku], enabled, "@codex oi")).toMatchObject({ unselectedMention: true, unknownTarget: false, ready: false });
    expect(cliSelection([haiku], enabled, "@antigravity oi")).toMatchObject({ unselectedMention: false, unknownTarget: true, ready: false });
  });

  it("exige de um a três participantes com modelo anunciado", () => {
    for (const picks of [[], [emptyPick], [pick("claude", "mini")], [haiku, sonnet, mini, pick("codex", "outro")]]) {
      expect(cliSelection(picks, enabled, "Oi").ready).toBe(false);
    }
  });

  it("identifica o participante pelo nome ou, sem opção, pelo id", () => {
    const { label } = cliSelection([], enabled, "");
    expect(label(haiku)).toBe("Claude · Haiku");
    expect(label(pick("antigravity", "x"))).toBe("antigravity · x");
  });
});

it("retira as menções da tarefa padrão e substitui textos longos", () => {
  expect(cliTask("Oi @claude  tudo bem?", true)).toBe("Oi tudo bem?");
  expect(cliTask("@claude", true)).toBe("@claude");
  expect(cliTask("x".repeat(2_001), false)).toBe("Responda à mensagem atual.");
});

it("reconhece as respostas de grupo", () => {
  expect(cliReplyProvider("codex-acp")).toBe("codex");
  expect(cliReplyProvider("claude-api")).toBeUndefined();
  expect(["claude-cli", "claude-api", "codex-demo", "claude", undefined].map((provider) => isGroupReply(provider))).toEqual([true, true, true, false, false]);
});
