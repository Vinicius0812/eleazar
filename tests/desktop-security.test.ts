import { createRequire } from "node:module";

import { expect, it } from "vitest";

const { activeWork, externalUrl, permissionAllowed, safeOutput } =createRequire(import.meta.url)("../apps/desktop/security.cjs") as {
  activeWork(status: unknown): string[];
  externalUrl(value: unknown): string | null;
  permissionAllowed(permission: string, requester: unknown, ui: string): boolean;
  safeOutput(text: unknown, env?: Record<string, string | undefined>, homes?: string[]): string;
};
const ui = "http://127.0.0.1:4173";

it("hands only plain HTTPS addresses to the system browser", () => {
  expect(externalUrl("https://github.com/org/repo/pull/1")).toBe("https://github.com/org/repo/pull/1");
  for (const refused of ["http://example.com", "file:///C:/Windows/system32/calc.exe", "javascript:alert(1)", "ms-settings:privacy", "data:text/html,x",
    "https://user:secret@example.com", `https://example.com/${"a".repeat(2_000)}`, "/relative", "", undefined, null]) {
    expect(externalUrl(refused), String(refused)).toBeNull();
  }
});

it("grants notices and copying to the local interface only", () => {
  expect(permissionAllowed("notifications", `${ui}/`, ui)).toBe(true);
  expect(permissionAllowed("clipboard-sanitized-write", `${ui}/#/tasks`, ui)).toBe(true);
  for (const permission of ["clipboard-read", "media", "geolocation", "openExternal", "fileSystem"]) {
    expect(permissionAllowed(permission, `${ui}/`, ui), permission).toBe(false);
  }
  for (const requester of ["https://example.com", "http://127.0.0.1:4317", "http://127.0.0.1:4173.example.com", "null", "", undefined]) {
    expect(permissionAllowed("notifications", requester, ui), String(requester)).toBe(false);
  }
});

it("keeps the reason of a failure in the smoke output, without secrets or the user's folder", () => {
  const output = safeOutput("\x1b[31mError: porta ocupada\x1b[0m\r\n em C:\\Users\\Ana\\app valor-secreto Bearer abc.def https://ana:senha@host/x",
    { SERVICE_TOKEN: "valor-secreto", LANG: "ocupada" }, ["C:\\Users\\Ana"]);
  expect(output).toBe("Error: porta ocupada\n em ~\\app *** Bearer *** https://***@host/x");
  expect(safeOutput(undefined)).toBe("");
  expect(safeOutput(`${"a".repeat(9_000)}fim`)).toMatch(/^a{3997}fim$/);
});

it("asks before closing over real work, and never takes an unknown answer for idle", () => {
  expect(activeWork({ busy: [] })).toEqual([]);
  expect(activeWork({ busy: ["requisições em andamento"] })).toEqual([]);
  expect(activeWork({ busy: ["requisições em andamento", "terminais abertos"] })).toEqual(["terminais abertos"]);
  for (const unknown of [null, undefined, {}, { busy: "não" }, { busy: [1] }]) expect(activeWork(unknown)).toHaveLength(1);
});
