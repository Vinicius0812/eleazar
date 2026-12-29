import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32 } from "node:zlib";

import { afterEach, beforeEach, expect, it } from "vitest";

// 7-Zip is simulated and every file is made here: no installer is read or executed.
interface Result { name: string; version: string; hash: string; signed: boolean; files: number }
const { verifyInstaller } = createRequire(import.meta.url)("../apps/desktop/verify-installer.cjs") as {
  verifyInstaller(options: { desktop: string; work: string; run(args: string[]): string; expectedHash?: string }): Result;
};

const runtime = "resources\\runtime\\";
let desktop: string;
let work: string;
let payload: Map<string, Buffer>;

function put(path: string, content: Buffer | string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function executable(version: string): Buffer {
  const header = Buffer.alloc(512);
  header.write("MZ", 0, "latin1");
  header.writeUInt32LE(64, 60);
  header.write("PE\0\0", 64, "latin1");
  header.writeUInt16LE(0x10b, 88);
  return Buffer.concat([header, Buffer.from("ProductVersion\0\0" + version + "\0", "utf16le")]);
}

function asar(files: Record<string, string>): Buffer {
  let offset = 0;
  const entries = Object.entries(files).map(([name, text]) => {
    const item = [name, { size: Buffer.byteLength(text), offset: String(offset) }] as const;
    offset += Buffer.byteLength(text);
    return item;
  });
  const json = Buffer.from(JSON.stringify({ files: Object.fromEntries(entries) }));
  const head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(json.length + 8, 4);
  head.writeUInt32LE(json.length + 4, 8);
  head.writeUInt32LE(json.length, 12);
  return Buffer.concat([head, json, Buffer.from(Object.values(files).join(""))]);
}

const installer = () => join(desktop, "release", "Eleazar-Setup-1.2.3-x64.exe");

function run(args: string[]): string {
  const out = args.find((arg) => arg.startsWith("-o"))?.slice(2);
  if (args[0] === "e" && args[1] === installer()) writeFileSync(join(out!, "app-64.7z"), "7z");
  else if (args[0] === "e") writeFileSync(join(out!, "app.asar"), payload.get("resources\\app.asar")!);
  if (args[0] !== "l") return "";
  return "Path = app-64.7z\r\nType = 7z\r\n\r\n----------\r\nPath = resources\r\nSize = 0\r\nAttributes = D\r\nCRC = \r\n\r\n" +
    [...payload].map(([path, content]) => `Path = ${path}\r\nSize = ${content.length}\r\nAttributes = A\r\nCRC = ${content.length ? crc32(content).toString(16).toUpperCase().padStart(8, "0") : ""}\r\n`).join("\r\n");
}

const verify = (expectedHash?: string) => verifyInstaller({ desktop, work, run, ...(expectedHash ? { expectedHash } : {}) });

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "eleazar-installer-test-"));
  desktop = join(root, "desktop");
  work = join(root, "work");
  mkdirSync(work);
  put(join(desktop, "package.json"), JSON.stringify({ version: "1.2.3",
    build: { files: ["main.cjs"], nsis: { artifactName: "Eleazar-Setup-${version}-x64.exe" } } }));
  put(join(desktop, "main.cjs"), "atual");
  put(installer(), executable("1.2.3"));
  payload = new Map<string, Buffer>([
    ["Eleazar.exe", Buffer.from("app")],
    ["resources\\app.asar", asar({ "package.json": '{"version":"1.2.3"}', "main.cjs": "atual" })],
    [runtime + "node.exe", Buffer.from("node")], [runtime + "backend.mjs", Buffer.from("api")],
    [runtime + "ui\\index.html", Buffer.from("página")], [runtime + "vazio.js", Buffer.alloc(0)],
    [runtime + "node_modules\\better-sqlite3\\build\\Release\\better_sqlite3.node", Buffer.from("sqlite")]
  ]);
  for (const [path, content] of payload) put(join(desktop, "release", "win-unpacked", ...path.split("\\")), content);
});
afterEach(() => { rmSync(dirname(desktop), { recursive: true, force: true }); });

it("accepts the generated installer and reports its hash and the missing signature", () => {
  put(join(desktop, "release", "win-unpacked", "debug.log"), "registro de uma execução");
  const hash = createHash("sha256").update(executable("1.2.3")).digest("hex");
  expect(verify(hash.toUpperCase())).toEqual({ name: "Eleazar-Setup-1.2.3-x64.exe", version: "1.2.3", hash, signed: false, files: 7 });
});

it("refuses another hash, another version and a file that is not an executable", () => {
  expect(() => verify("0".repeat(64))).toThrow("SHA256");
  put(installer(), executable("1.2.2"));
  expect(() => verify()).toThrow("Encontrada: 1.2.2");
  put(installer(), "texto".repeat(100));
  expect(() => verify()).toThrow("não é um executável");
});

it("refuses a payload that is incomplete or differs from the unpacked app", () => {
  put(join(desktop, "release", "win-unpacked", "Eleazar.exe"), "apq");
  put(join(desktop, "release", "win-unpacked", "extra.dll"), "x");
  expect(() => verify()).toThrow(/conteúdo diferente: Eleazar\.exe\nausente no instalador: extra\.dll/);
  payload.delete(runtime + "node.exe");
  rmSync(work, { recursive: true });
  mkdirSync(work);
  expect(() => verify()).toThrow("Arquivo obrigatório ausente");
});

it("refuses an installer generated before the current source", () => {
  put(join(desktop, "main.cjs"), "alterado depois");
  expect(() => verify()).toThrow("outra versão de main.cjs");
});

it("stops when 7-Zip refuses the file", () => {
  expect(() => verifyInstaller({ desktop, work, run: () => { throw new Error("CRC Failed"); } })).toThrow("CRC Failed");
});
