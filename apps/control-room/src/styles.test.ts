import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

describe("Control Room typography", () => {
  it("does not declare font sizes below 12px", async () => {
    const stylesheet = await readFile(resolve(process.cwd(), "src", "styles.css"), "utf8");
    const sizes = [...stylesheet.matchAll(/font-size:\s*(\d+)px/g), ...stylesheet.matchAll(/font:\s*(\d+)px/g)].map((match) => Number(match[1]));
    expect(sizes.length).toBeGreaterThan(0);
    expect(sizes.every((size) => size >= 12)).toBe(true);
  });

  it("sizes the orchestration panel only through the type tokens", async () => {
    const stylesheet = await readFile(resolve(process.cwd(), "src", "components", "orchestration.css"), "utf8");
    const sizes = [...stylesheet.matchAll(/font(?:-size)?:\s*([^;]+);/g)].map((match) => match[1]!);
    expect(sizes.length).toBeGreaterThan(0);
    expect(sizes.every((size) => size.startsWith("var(--type-"))).toBe(true);
  });

  it("sizes and colors the goals only through the shared tokens", async () => {
    const stylesheet = await readFile(resolve(process.cwd(), "src", "components", "goals.css"), "utf8");
    const sizes = [...stylesheet.matchAll(/font(?:-size)?:\s*([^;]+);/g)].map((match) => match[1]!);
    expect(sizes.length).toBeGreaterThan(0);
    expect(sizes.every((size) => size.startsWith("var(--type-"))).toBe(true);
    expect(stylesheet).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
  });

  it("centers the empty chat title despite the flex layout of every h1", async () => {
    const stylesheet = await readFile(resolve(process.cwd(), "src", "styles.css"), "utf8");
    expect(stylesheet).toMatch(/\.chat-empty h1 \{[^}]*justify-content: center;[^}]*text-align: center/);
  });

  it("never shows a loading cursor on disabled controls", async () => {
    const stylesheet = await readFile(resolve(process.cwd(), "src", "styles.css"), "utf8");
    expect(stylesheet).not.toMatch(/cursor:\s*wait/);
    expect(stylesheet).toMatch(/button:disabled,[^}]*cursor: not-allowed/);
  });

  it("defines semantic themes for the complete interface", async () => {
    const stylesheet = await readFile(resolve(process.cwd(), "src", "styles.css"), "utf8");
    expect(stylesheet).toContain("--surface:");
    expect(stylesheet).toContain(":root[data-theme=\"dark\"]");
    expect(stylesheet).toContain(".markdown-output pre");
    expect(stylesheet).not.toContain("var(--muted)");
    expect(stylesheet).toMatch(/tr:hover td \{\s*background: var\(--surface-hover\);/);
    expect(stylesheet).toMatch(/\.execution-meta \{[^}]*background: var\(--border\)/);
  });

  it("themes components through tokens, not per-component dark overrides", async () => {
    const stylesheet = await readFile(resolve(process.cwd(), "src", "styles.css"), "utf8");
    // Text on the accent follows the theme: white on the light accent, dark on the light-violet dark accent.
    expect(stylesheet).toMatch(/\.primary \{[^}]*color: var\(--on-accent\)/);
    expect(stylesheet).toMatch(/:root\[data-theme="dark"\] \{[^}]*--on-accent: #17112e/);
    // The old muted gray (#707d90) was 4.2:1 on white, below AA.
    expect(stylesheet).not.toMatch(/#707d90/i);
    expect(stylesheet).not.toMatch(/color:\s*white\b/);
    // Status colors carry the same meaning in both themes.
    expect(stylesheet).toMatch(/\.status\.completed \{\s*background: var\(--success-soft\);\s*color: var\(--success\);/);
    expect(stylesheet).not.toMatch(/:root\[data-theme="dark"\] \.status/);
  });

  it.each(["light", "dark"] as const)("keeps every diff text at AA contrast over its row in the %s theme", async (theme) => {
    const stylesheet = (await readFile(resolve(process.cwd(), "src", "styles.css"), "utf8")).replace(/\r\n/g, "\n");
    const find = (pattern: RegExp) => {
      const value = pattern.exec(stylesheet)?.[1];
      if (!value) throw new Error(`Regra ausente: ${pattern}`);
      return value;
    };
    const root = find(theme === "dark" ? /^:root\[data-theme="dark"\] \{([^}]*)\}/m : /^:root \{([^}]*)\}/m);
    const resolveColor = (value: string): number[] => {
      const token = /^var\((--[\w-]+)\)$/.exec(value)?.[1];
      const hex = token ? new RegExp(`${token}: (#[0-9a-f]{6});`, "i").exec(root)?.[1] : value;
      if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) throw new Error(`Cor não resolvida: ${value}`);
      return [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16));
    };
    const luminance = (color: number[]) => {
      const [r, g, b] = color.map((value) => value / 255).map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const base = resolveColor(find(/^\.explorer-code \{[^}]*background: ([^;]+);/m));
    const tinted = (kind: "add" | "del") => {
      const [, token, percent] = new RegExp(`^\\.diff-${kind} \\{ background: color-mix\\(in srgb, (var\\(--[\\w-]+\\)) (\\d+)%, transparent\\);`, "m").exec(stylesheet) ?? [];
      if (!token || !percent) throw new Error(`Fundo ausente: ${kind}`);
      const alpha = Number(percent) / 100;
      return resolveColor(token).map((value, index) => value * alpha + base[index]! * (1 - alpha));
    };
    const syntax = ["comment", "string", "keyword", "number", "variable"].map((name) => [name,
      find(new RegExp(`^${theme === "dark" ? '\\[data-theme="dark"\\] ' : ""}\\.syntax-${name}\\b[^{]*\\{ color: ([^;]+);`, "m"))] as const);
    const plain = ["text", find(/^\.diff-table \{[^}]*[; ]color: ([^;]+);/m)] as const;
    const muted = ["line number", find(/^\.diff-number \{[^}]*[; ]color: ([^;]+);/m)] as const;
    const changedNumber = ["line number", find(/^\.diff-add \.diff-number, \.diff-del \.diff-number \{ color: ([^;]+);/m)] as const;
    const sign = (kind: "add" | "del") => ["sign", find(new RegExp(`^\\.diff-${kind} \\.diff-sign \\{ color: ([^;]+);`, "m"))] as const;
    const rows: { row: string; back: number[]; texts: (readonly [string, string])[] }[] = [
      { row: "context", back: base, texts: [plain, muted, ...syntax] },
      { row: "add", back: tinted("add"), texts: [plain, changedNumber, sign("add"), ...syntax] },
      { row: "del", back: tinted("del"), texts: [plain, changedNumber, sign("del"), ...syntax] },
      { row: "hunk", back: resolveColor(find(/^\.diff-hunk \{ background: ([^;]+);/m)), texts: [muted, ["text", find(/^\.diff-hunk \{[^}]*; color: ([^;]+);/m)] as const] }
    ];
    const failures = rows.flatMap(({ row, back, texts }) => texts.flatMap(([name, color]) => {
      const [a, b] = [luminance(resolveColor(color)), luminance(back)];
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      return ratio >= 4.5 ? [] : [`${row} ${name} ${ratio.toFixed(2)}`];
    }));
    expect(failures).toEqual([]);
  });
});
