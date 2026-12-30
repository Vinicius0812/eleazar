import type Database from "better-sqlite3";

import type { RoutingSimulation, RoutingSimulationPlace } from "../src/core/routing-intelligence-types.js";
import type { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { seedRouting, syntheticHost, syntheticHypothesis, syntheticScope } from "./routing-synthetic.js";

const models = 2;

/** Synthetic data, the real executor over fake adapters and what the simulator must show for the hypothesis typed below. */
export async function prepareRouting(db: Database.Database, store: SqliteControlRoomStore, now: Date) {
  seedRouting(db, { executions: 400, models }, now);
  const { service, executor, asked } = syntheticHost(store, models);
  const expected = await executor.simulateRouting(syntheticScope, syntheticHypothesis, now);
  const version = () => db.pragma("data_version", { simple: true });
  const before = version();
  return { service, executor, expected, hash: `#/orchestration?project=${syntheticScope.projectId}&view=routing`,
    /** Checked after every page: the simulator may neither write nor run. */
    traces: () => [...(version() === before ? [] : ["o banco mudou"]), ...(asked.run === 0 ? [] : [`${asked.run} execuções`])] };
}

export const routingReady = `Boolean(document.querySelector('.orchestration-page [aria-label="Participantes e indicadores"]')) &&
  [...document.querySelectorAll(".orchestration-page button")].some((item) => item.textContent === "Abrir simulador") &&
  !/Consultando|Comparando|Carregando/.test(document.querySelector(".orchestration-page").textContent)`;

// Plain text, because functions compiled by tsx carry helpers that do not exist in the page. It uses the real fields and buttons.
export const runSimulator = String.raw`(async () => {
  const pause = (time) => new Promise((resolve) => setTimeout(resolve, time));
  const until = async (test, what) => { for (let turn = 0; turn < 150; turn += 1) { const found = test(); if (found) return found; await pause(100); } throw new Error(what); };
  const button = (name) => [...document.querySelectorAll(".orchestration-page button")].find((item) => item.textContent === name);
  const field = (name) => document.querySelector('[aria-label="' + name + '"]');
  const write = async (name, value) => {
    const input = await until(() => field(name), "O campo " + name + " não apareceu.");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await until(() => field(name)?.value === value, "O campo " + name + " não aceitou o valor.");
    await pause(50);
  };
  const stale = () => document.querySelector(".orchestration-page").textContent.includes("ainda não considera as últimas mudanças");
  button("Abrir simulador").click();
  const unavailable = await until(() => field("Claude indisponível"), "O simulador não abriu.");
  unavailable.click();
  await pause(50);
  await write("Cota usada de Codex, em %", "70");
  await write("Renovação de Codex, em horas", "48");
  await write("Execuções em andamento de Codex", "1");
  await until(stale, "O aviso de mudança pendente não apareceu.");
  button("Simular").click();
  await until(() => button("Simular") && !stale(), "A simulação não terminou.");
  const result = document.querySelector('[aria-label="Resultado da simulação"]');
  return { choice: result.querySelector("p strong").textContent,
    rows: [...result.querySelectorAll('[aria-label="Comparativo da simulação"] tbody tr')].map((row) => [...row.children].map((cell) => cell.textContent)) };
})()`;
export interface SimulatorReading { choice: string; rows: string[][] }

// Written here on its own: the texts of the interface are what is being checked.
const labels: Record<string, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity" };
const status = { compared: "Comparado", insufficient: "Amostra insuficiente", ineligible: "Não elegível" };
const name = ({ provider, model }: { provider: string; model: string | null }) => `${labels[provider]} · ${model ?? "modelo padrão"}`;
const place = (value: RoutingSimulationPlace | null) => !value ? "Fora do período"
  : `${value.score === null ? "Sem nota" : `${value.position}º, ${value.score.toLocaleString("pt-BR", { maximumFractionDigits: 2 })}`}${status[value.status]}`;

export function simulatorProblems({ choice, rows }: SimulatorReading, { baseline, simulated, comparison }: RoutingSimulation): { choice: string; rows: string[]; reasons: string[] } {
  const [before, after] = [baseline, simulated].map(({ selected }) => selected ? name(selected) : "nenhum provedor apto");
  const text = before === after ? `A escolha continua: ${after}.` : `A escolha mudaria de ${before} para ${after}.`;
  return {
    choice: choice === text ? "" : `"${choice}" em vez de "${text}"`,
    rows: rows.length !== comparison.length ? [`${rows.length} linhas em vez de ${comparison.length}`] : comparison.flatMap((row, index) => {
      const wanted = [name(row), place(row.before), place(row.after)];
      return wanted.every((cell, column) => cell === rows[index]![column]) ? [] : [`linha ${index + 1}: ${rows[index]!.join(" | ")}`];
    }),
    reasons: comparison.flatMap((row, index) => row.after?.note && !rows[index]?.[3]?.includes(row.after.note) ? [`${name(row)} sem o motivo`] : [])
  };
}
