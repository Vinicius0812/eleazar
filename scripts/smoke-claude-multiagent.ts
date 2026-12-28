import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

import { createGroupAcp } from "../src/adapters/group-acp.js";
import { agentProcesses } from "../src/adapters/process-tree.js";
import { coordinationContext } from "../src/control-room/coordinations.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import type { TokenUsage } from "../src/core/contracts.js";
import { isEconomicalConversationModel } from "../src/core/conversations.js";
import { CoordinationService } from "../src/core/coordination-service.js";
import type { CoordinationIsolation, CoordinationParticipant } from "../src/core/coordination.js";
import type { GroupAcp } from "../src/core/group-chat.js";
import { isolatedGroup, isolationReader } from "../src/core/isolation.js";
import { createEleazar } from "../src/create-eleazar.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

/**
 * Manual smoke with the real Claude ACP. One coordination with one text subtask makes exactly two turns: the participant
 * answers and the coordinator consolidates that answer. It uses the production services and the text-only transport of the
 * group, so login check, isolation check and tool denial are the real ones. Without --send-prompts nothing is started.
 */
const maxPrompts = 2;
const turnTimeoutMs = 60_000;
const totalTimeoutMs = 150_000;

interface Report {
  schemaVersion: 1;
  ok: boolean;
  /** Stable code; null when everything passed. */
  reason: string | null;
  detail: string | null;
  promptsEnabled: boolean;
  promptsSent: number;
  model: string | null;
  /** The answer of the first role was in the request of the second. */
  answerDelivered: boolean;
  /** The second role repeated what only the first one knew. */
  answerUsed: boolean;
  isolation: Array<Pick<CoordinationIsolation, "role" | "guarantee" | "osSandbox">>;
  usage: { participant: TokenUsage | null; coordinator: TokenUsage | null };
  durationMs: number;
  projectUntouched: boolean | null;
  processesEnded: boolean | null;
  temporaryFolderRemoved: boolean | null;
}

const { values } = parseArgs({ options: { "send-prompts": { type: "boolean" }, model: { type: "string" }, json: { type: "boolean" } } });
const report: Report = { schemaVersion: 1, ok: false, reason: null, detail: null, promptsEnabled: values["send-prompts"] === true, promptsSent: 0, model: null,
  answerDelivered: false, answerUsed: false, isolation: [], usage: { participant: null, coordinator: null }, durationMs: 0,
  projectUntouched: null, processesEnded: null, temporaryFolderRemoved: null };
const startedAt = Date.now();

/** Ends the smoke with a code. `detail` only carries texts written by Eleazar, never output of the CLI. */
class Stop extends Error {
  constructor(readonly reason: string, readonly detail: string) { super(detail); }
}

if (!report.promptsEnabled) {
  report.reason = "opt_in_required";
  report.detail = `Nada foi iniciado. Acrescente --send-prompts para enviar ${maxPrompts} prompts mínimos ao Claude com a conta já conectada no CLI (usa cota).`;
} else {
  await smoke();
}
report.durationMs = Date.now() - startedAt;
report.ok = report.reason === null;
if (values.json) console.log(JSON.stringify(report));
else {
  console.log(report.ok ? "Smoke multiagente do Claude: aprovado." : `Smoke multiagente do Claude: não aprovado (${report.reason}). ${report.detail ?? ""}`);
  if (report.promptsEnabled) {
    const mark = (value: boolean | null) => value === null ? "não verificado" : value ? "sim" : "não";
    console.log([`Modelo: ${report.model ?? "nenhum"}`, `Prompts enviados: ${report.promptsSent} de ${maxPrompts}`,
      `Resposta do primeiro entregue ao segundo: ${mark(report.answerDelivered)}`, `Resposta usada pelo segundo: ${mark(report.answerUsed)}`,
      `Projeto sintético intacto: ${mark(report.projectUntouched)}`, `Processos encerrados: ${mark(report.processesEnded)}`,
      `Pasta temporária removida: ${mark(report.temporaryFolderRemoved)}`].join("\n"));
  }
}
process.exitCode = report.ok ? 0 : report.promptsEnabled ? 1 : 2;

async function smoke(): Promise<void> {
  const folder = await realpath(await mkdtemp(join(await realpath(tmpdir()), "eleazar-smoke-")));
  // The empty session folders and the temporary files of the CLI also stay inside the disposable folder.
  for (const name of ["TEMP", "TMP", "TMPDIR"]) process.env[name] = folder;
  const project = join(folder, "project");
  let db: SqliteControlRoomStore | undefined;
  let coordinations: CoordinationService | undefined;
  let interrupted: Stop | undefined;
  const assertRunning = () => { if (interrupted) throw interrupted; };
  const interrupt = (stop: Stop) => {
    if (interrupted) return;
    interrupted = stop;
    // From here on no turn and no ACP process can start.
    void coordinations?.closeAll().catch(() => {});
    void agentProcesses.close().catch(() => {});
  };
  const onSignal = () => interrupt(new Stop("interrupted", "Interrompido pelo operador."));
  const timer = setTimeout(() => interrupt(new Stop("timeout", `O limite total de ${totalTimeoutMs / 1000} s acabou.`)), totalTimeoutMs);
  process.on("SIGINT", onSignal);
  try {
    await mkdir(project);
    db = new SqliteControlRoomStore(join(folder, "smoke.sqlite"));
    const service = createLocalControlRoomService(db);
    // Built-in providers with default preferences: neither the local database nor custom providers are read.
    const isolation = isolationReader(createEleazar().registry);
    const transport = isolatedGroup(createGroupAcp(), isolation);
    const inputs: string[] = [];
    const groupAcp: GroupAcp = {
      options: () => transport.options(),
      respond: async (input) => {
        assertRunning();
        if (inputs.length >= maxPrompts) throw new Error("Limite de prompts do smoke atingido.");
        inputs.push(input.text);
        report.promptsSent = inputs.length;
        await transport.respond(input);
      }
    };

    const claude = (await groupAcp.options()).find((option) => option.id === "claude");
    assertRunning();
    if (!claude?.available || !claude.models?.length) throw new Stop("unavailable", claude?.reason ?? "O Claude não está disponível para sessões de texto.");
    const { models } = claude;
    const model = values.model !== undefined ? models.find((item) => item.id === values.model)
      : models.find((item) => item.id === "haiku") ?? models.find(isEconomicalConversationModel);
    if (!model) {
      throw values.model !== undefined ? new Stop("model_unavailable", "O modelo pedido não foi anunciado pela sessão.")
        : new Stop("no_economical_model", "Nenhum modelo Haiku foi anunciado. Escolha um com --model.");
    }
    report.model = model.id;

    const projectId = service.registerProject({ name: "Smoke sintético", path: project }).id;
    const conversationId = randomUUID();
    const at = new Date().toISOString();
    db.createConversation({ id: conversationId, title: "Smoke", space: "code", projectId, createdAt: at, updatedAt: at });
    // No writer: this service cannot run a subtask that touches files.
    coordinations = new CoordinationService(db, { context: coordinationContext(service), groupAcp, isolation, turnTimeoutMs });
    // The same model in both roles is a valid plan: only a reviewer must differ from the executor.
    const participant: CoordinationParticipant = { provider: "claude", model: model.id };
    const { id } = await coordinations.create(conversationId, { id: randomUUID(), text: "Teste sintético de comunicação. A síntese deve repetir o número escolhido pelo participante.",
      references: [], coordinator: participant, draft: "manual" }, true);
    const { revision } = await coordinations.save(conversationId, id, { expectedRevision: 1, plan: { coordinator: participant, subtasks: [{
      id: "s1", title: "Escolher um número", objective: "Escolha ao acaso um número inteiro de seis dígitos e responda somente com ele.",
      scope: "Somente texto.", criteria: ["A resposta tem um número de seis dígitos."], dependsOn: [], participant
    }] } }, true);
    assertRunning();
    // Running the script with --send-prompts is the operator's confirmation of this fixed plan.
    await coordinations.approve(conversationId, id, { revision, confirmExternal: true }, true);
    while (coordinations.hasActive()) await delay(100);

    const run = coordinations.list(conversationId)[0]?.runs[0];
    const result = run?.results[0];
    report.isolation = (run?.isolation ?? []).map(({ role, guarantee, osSandbox }) => ({ role, guarantee, osSandbox }));
    report.usage = { participant: result?.usage ?? null, coordinator: run?.consolidation?.usage ?? null };
    // Only the first role knows the number, so finding it in the summary proves that the answer was used.
    const number = /(?<!\d)\d{6}(?!\d)/.exec(result?.content ?? "")?.[0];
    report.answerDelivered = number !== undefined && inputs[1]?.includes(number) === true;
    report.answerUsed = number !== undefined && run?.report?.source === "model" && run.report.summary.includes(number);
    assertRunning();
    if (result?.status !== "done") throw new Stop("participant_failed", result?.error ?? "A subtarefa não terminou.");
    if (run?.status !== "done") throw new Stop("consolidation_failed", run?.report?.error ?? "A consolidação não terminou.");
    if (number === undefined) throw new Stop("unexpected_answer", "O participante respondeu sem um número de seis dígitos.");
    if (!report.answerDelivered || !report.answerUsed) throw new Stop("answer_not_used", "A síntese não repetiu a resposta do participante.");
  } catch (error) {
    // Other errors may quote paths or the CLI, so only their kind is shown.
    const stop = interrupted ?? (error instanceof Stop ? error : new Stop("error", `Falha local inesperada (${error instanceof Error ? error.name : "desconhecida"}).`));
    report.reason = stop.reason;
    report.detail = stop.detail;
  } finally {
    clearTimeout(timer);
    await coordinations?.closeAll().catch(() => {});
    const alive = await agentProcesses.close(5_000).catch(() => [0]);
    report.processesEnded = alive.length === 0 && agentProcesses.size === 0;
    report.projectUntouched = await readdir(project).then((items) => items.length === 0, () => null);
    try { db?.close(); } catch { /* the folder check below reports what is left */ }
    await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
    report.temporaryFolderRemoved = !existsSync(folder);
    process.off("SIGINT", onSignal);
  }
  if (report.reason === null && !(report.processesEnded && report.projectUntouched && report.temporaryFolderRemoved)) {
    report.reason = "cleanup_failed";
    report.detail = "O fluxo respondeu, mas um processo, arquivo ou pasta temporária ficou para trás.";
  }
}
