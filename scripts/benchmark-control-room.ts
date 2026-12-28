/**
 * Benchmark of the Control Room reads, with synthetic data in a temporary database. It never opens
 * the operator's database nor calls a provider.
 *
 *   npm run benchmark:control-room -- --output depois.json
 *   npm run benchmark:control-room -- --source <pasta de outra versão> --output antes.json
 *   npm run benchmark:control-room -- --compare antes.json depois.json [--max-p95-ms 250]
 *
 * `--source` measures the code of another tree (extracted with `git archive`), which needs its own
 * node_modules. The data, the operations and the measures are always the ones of this script.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import type DatabaseType from "better-sqlite3";

import type { ControlRoomService as ServiceType } from "../src/core/control-room-service.js";
import type { SqliteControlRoomStore as StoreType } from "../src/persistence/sqlite-control-room-store.js";
import { describeDataset, fullDataset, seedControlRoom, smallDataset, type DatasetSize } from "./benchmark-data.js";

interface OperationResult {
  /** Statements sent to SQLite by one call, with the full data and with a tenth of the tasks. */
  queries: number; queriesSmall: number;
  p50Ms: number; p95Ms: number; maxMs: number;
  /** Heap still in use while the result is held, after a garbage collection. */
  retainedMb: number;
}
interface BenchmarkResult {
  format: 1; label: string; dataset: string; iterations: number;
  environment: { node: string; platform: string; cpu: string };
  operations: Record<string, OperationResult>;
  payloadMb: number;
  /** Peak resident memory of the process: `seeded` before the first measure, `peak` at the end. */
  memory: { seededMb: number; peakMb: number };
}
type Operations = Record<string, () => unknown>;

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  source: { type: "string" }, label: { type: "string" }, output: { type: "string" },
  iterations: { type: "string", default: "30" }, compare: { type: "boolean", default: false }, "max-p95-ms": { type: "string", default: "250" }
} });
const round = (value: number, digits = 2) => Number(value.toFixed(digits));
const megabytes = (bytes: number) => round(bytes / 1_048_576);
const positive = (value: string, name: string) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`Valor inválido para --${name}: ${value}`);
  return number;
};

if (values.compare) compare(positionals, positive(values["max-p95-ms"], "max-p95-ms"));
else await measure();

async function measure(): Promise<void> {
  const root = resolve(values.source ?? join(import.meta.dirname, ".."));
  const iterations = Math.trunc(positive(values.iterations, "iterations"));
  const load = (path: string) => import(pathToFileURL(join(root, path)).href) as Promise<Record<string, unknown>>;
  // The same module instance the measured tree uses, so its statements can be counted.
  const Database = createRequire(join(root, "package.json"))("better-sqlite3") as typeof DatabaseType;
  const { SqliteControlRoomStore } = await load("src/persistence/sqlite-control-room-store.ts") as { SqliteControlRoomStore: typeof StoreType };
  const { ControlRoomService } = await load("src/core/control-room-service.ts") as { ControlRoomService: typeof ServiceType };
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  const counter = countStatements(Database);
  const directory = mkdtempSync(join(tmpdir(), "eleazar-benchmark-"));
  const stores: StoreType[] = [];
  const open = (name: string, size: DatasetSize): Operations => {
    const path = join(directory, `${name}.sqlite`);
    new SqliteControlRoomStore(path).close(); // creates the schema of that version
    const db = new Database(path);
    try { seedControlRoom(db, size); } finally { db.close(); }
    const store = new SqliteControlRoomStore(path);
    stores.push(store);
    const service = new ControlRoomService(store);
    const operations: Operations = {
      "snapshot": () => service.snapshot(true),
      "snapshot em JSON": () => JSON.stringify(service.snapshot(true)),
      "publicação ativa": () => store.hasActivePublicationForDirectories(["project-000003-dir-0"])
    };
    // Versions before this benchmark have no paginated history.
    if (typeof store.listExecutionHistory === "function") operations["página do histórico"] = () => store.listExecutionHistory({ limit: 50 });
    return operations;
  };
  try {
    const small = open("small", smallDataset);
    const full = open("full", fullDataset);
    const peak = () => round(process.resourceUsage().maxRSS / 1024);
    collect();
    const seededMb = peak();
    const operations: Record<string, OperationResult> = {};
    for (const [name, run] of Object.entries(full)) {
      const queriesSmall = counter(small[name]!);
      const queries = counter(run);
      for (let index = 0; index < 3; index += 1) run();
      const times = Array.from({ length: iterations }, () => { const begin = performance.now(); run(); return performance.now() - begin; }).sort((a, b) => a - b);
      const percentile = (share: number) => round(times[Math.min(times.length - 1, Math.ceil(times.length * share) - 1)]!);
      collect();
      const before = process.memoryUsage().heapUsed;
      const held = [run()];
      collect();
      const retainedMb = megabytes(Math.max(0, process.memoryUsage().heapUsed - before));
      held.length = 0;
      operations[name] = { queries, queriesSmall, p50Ms: percentile(0.5), p95Ms: percentile(0.95), maxMs: round(times.at(-1)!), retainedMb };
    }
    const result: BenchmarkResult = {
      format: 1, label: values.label ?? (values.source ? "antes" : "depois"), dataset: describeDataset(fullDataset), iterations,
      environment: { node: process.version, platform: `${process.platform} ${process.arch}`, cpu: cpus()[0]?.model.trim() ?? "desconhecida" },
      operations, payloadMb: megabytes(Buffer.byteLength(full["snapshot em JSON"]!() as string)), memory: { seededMb, peakMb: peak() }
    };
    console.log(`${result.label}: ${result.dataset}`);
    console.table(operations);
    console.log(`Resposta do snapshot: ${result.payloadMb} MB. Memória residente máxima: ${seededMb} MB após criar os dados, ${result.memory.peakMb} MB no fim.`);
    if (values.output) {
      writeFileSync(resolve(values.output), JSON.stringify(result, null, 2) + "\n");
      console.log(`Resultado gravado em ${resolve(values.output)}`);
    }
  } finally {
    for (const store of stores) store.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** Counts every run of a prepared statement. Transaction control (BEGIN and COMMIT) is not included. */
function countStatements(Database: typeof DatabaseType): (run: () => unknown) => number {
  let count = 0;
  const prototype = Database.prototype as { prepare(sql: string): DatabaseType.Statement };
  const prepare = prototype.prepare;
  prototype.prepare = function counted(this: DatabaseType.Database, sql: string) {
    const statement = prepare.call(this, sql);
    const methods = statement as unknown as Record<string, (...parameters: unknown[]) => unknown>;
    for (const name of ["all", "get", "run", "iterate"]) {
      const original = methods[name]!;
      methods[name] = (...parameters) => { count += 1; return original.apply(statement, parameters); };
    }
    return statement;
  };
  return (run) => {
    count = 0;
    run();
    if (!count) throw new Error("Nenhuma consulta foi contada: a árvore medida não usa o better-sqlite3 da própria node_modules.");
    return count;
  };
}

function compare(files: string[], maxP95Ms: number): void {
  if (files.length !== 2) throw new Error("Informe os dois resultados: --compare antes.json depois.json");
  const [before, after] = files.map((file) => JSON.parse(readFileSync(resolve(file), "utf8")) as BenchmarkResult) as [BenchmarkResult, BenchmarkResult];
  if (before.format !== 1 || after.format !== 1 || before.dataset !== after.dataset) throw new Error("Os resultados usam dados diferentes; rode os dois com o mesmo script.");
  if (JSON.stringify(before.environment) !== JSON.stringify(after.environment)) console.warn("Aviso: os resultados vieram de ambientes diferentes; compare só o número de consultas.");
  console.log(after.dataset);
  console.table(Object.fromEntries(Object.entries(after.operations).map(([name, now]) => {
    const old = before.operations[name];
    const pair = (key: keyof OperationResult) => `${old ? old[key] : "—"} → ${now[key]}`;
    return [name, { "consultas SQL": pair("queries"), "p50 (ms)": pair("p50Ms"), "p95 (ms)": pair("p95Ms"), "memória retida (MB)": pair("retainedMb") }];
  })));
  console.log(`Resposta do snapshot: ${before.payloadMb} → ${after.payloadMb} MB. Memória residente máxima: ${before.memory.peakMb} → ${after.memory.peakMb} MB.`);
  const p95 = after.operations["snapshot em JSON"]!.p95Ms;
  const checks: Array<[string, boolean]> = [
    ["o número de consultas não depende da quantidade de registros", Object.values(after.operations).every((item) => item.queries === item.queriesSmall)],
    ["o snapshot faz menos consultas que antes", after.operations.snapshot!.queries < before.operations.snapshot!.queries],
    [`p95 do snapshot em JSON até ${maxP95Ms} ms (medido: ${p95} ms)`, p95 <= maxP95Ms]
  ];
  for (const [text, passed] of checks) console.log(`${passed ? "OK    " : "FALHOU"} ${text}`);
  if (checks.some(([, passed]) => !passed)) process.exitCode = 1;
}
