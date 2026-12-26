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
});
