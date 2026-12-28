import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

const load = createRequire(import.meta.url);
const { createLog, failureMessage, wholeLines } = load("../apps/desktop/desktop-log.cjs") as {
  createLog(options: { path: string; clean(text: unknown): string; maxBytes?: number; files?: number; now?: () => Date }): { path: string; write(source: string, text: string): void };
  failureMessage(input: { step: string; cause?: string; exit?: string; output?: string; logPath: string }): string;
  wholeLines(deliver: (line: string) => void): { push(chunk: string): void; end(): void };
};
const { safeOutput } = load("../apps/desktop/security.cjs") as { safeOutput(text: unknown, env?: Record<string, string>, homes?: string[]): string };

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "eleazar-log-")); });
afterEach(() => rmSync(directory, { recursive: true, force: true }));
const now = () => new Date("2026-01-01T00:00:00.000Z");

it("rotates by size, keeps a limited number of files and continues an existing one", () => {
  const path = join(directory, "logs", "desktop.log");
  const options = { path, clean: String, maxBytes: 200, files: 3, now };
  for (let index = 0; index < 20; index += 1) createLog(options).write("app", `entrada ${index} ${"x".repeat(40)}`);
  expect(readdirSync(join(directory, "logs")).sort()).toEqual(["desktop.log", "desktop.log.1", "desktop.log.2"]);
  for (const name of readdirSync(join(directory, "logs"))) expect(statSync(join(directory, "logs", name)).size).toBeLessThanOrEqual(200);
  expect(readFileSync(path, "utf8")).toContain("entrada 19 ");
  expect(readFileSync(`${path}.1`, "utf8")).not.toContain("entrada 19 ");
});

it("writes only clean text, also when a secret arrives in two pieces", () => {
  const path = join(directory, "desktop.log");
  const log = createLog({ path, clean: (text) => safeOutput(text, { SERVICE_TOKEN: "valor-secreto" }, ["C:\\Users\\Ana"]), now });
  const lines = wholeLines((line) => log.write("servidor", line));
  lines.push("falha com valor-se");
  expect(existsSync(path)).toBe(false);
  lines.push("creto em C:\\Users\\Ana\\app\r\n\nBearer abc");
  lines.push(".def");
  lines.end();
  expect(readFileSync(path, "utf8")).toBe("2026-01-01T00:00:00.000Z [servidor] falha com *** em ~\\app\n2026-01-01T00:00:00.000Z [servidor] Bearer ***\n");
});

it("cuts an endless line at a whole word and resumes on the next one", () => {
  const received: string[] = [];
  const lines = wholeLines((line) => received.push(line));
  lines.push(`início ${"a".repeat(20_000)}`);
  lines.push("a".repeat(20_000));
  lines.push("fim\nseguinte\n");
  expect(received).toEqual(["início [linha cortada]", "seguinte"]);
});

it("never stops the app when the log cannot be written", () => {
  writeFileSync(join(directory, "ocupado"), "");
  expect(() => createLog({ path: join(directory, "ocupado", "desktop.log"), clean: String }).write("app", "texto")).not.toThrow();
});

it("shows the cause of a simulated failure and the path of the log", () => {
  const message = failureMessage({ step: "iniciar o servidor local", cause: "O servidor local encerrou sem ser solicitado.", exit: "O servidor local encerrou com o código 1, antes de ficar pronto.",
    output: "node:internal/errors:1\n    ^\nError: o banco foi criado por uma versão mais nova\n    at open (file:///x.js:1:1)\n\nNode.js v24.0.0\n", logPath: "C:\\dados\\logs\\desktop.log" });
  expect(message).toContain("Etapa: iniciar o servidor local.\nCausa: O servidor local encerrou sem ser solicitado.");
  expect(message).toContain("Última saída de erro do servidor local:\nError: o banco foi criado por uma versão mais nova\n\n");
  expect(message).toContain("Registro completo: C:\\dados\\logs\\desktop.log");
  expect(message).not.toMatch(/Node\.js v|at open|portas/);
  expect(failureMessage({ step: "abrir a interface local", logPath: "x" })).toContain("Causa: erro sem descrição.");
});

it("packages every module the shell loads", () => {
  const desktop = new URL("../apps/desktop/", import.meta.url);
  const { build } = JSON.parse(readFileSync(new URL("package.json", desktop), "utf8")) as { build: { files: string[] } };
  const used = [...readFileSync(new URL("main.cjs", desktop), "utf8").matchAll(/require\("\.\/([^"]+)"\)/g)].map((match) => match[1]);
  expect(used).toContain("desktop-log.cjs");
  expect(build.files).toEqual(expect.arrayContaining(used));
});
