import { statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

/** Absolute folders of PATH, in order. Relative ones would depend on where the agent works. */
export function searchDirectories(searchPath = process.env.PATH ?? process.env.Path ?? ""): string[] {
  return [...new Set(searchPath.split(delimiter).map((item) => item.replace(/^"|"$/g, "")))].filter((item) => isAbsolute(item));
}

/**
 * Absolute path of a bare command found in PATH. Spawning the bare name would let Windows pick a file with
 * that name from the folder where the agent works, before PATH is searched.
 */
export function findOnPath(name: string, searchPath = process.env.PATH ?? process.env.Path ?? ""): string | null {
  const names = process.platform === "win32" && !/\.exe$/i.test(name) ? [`${name}.exe`] : [name];
  for (const directory of searchDirectories(searchPath)) {
    for (const candidate of names) {
      const path = join(directory, candidate);
      try { if (statSync(path).isFile()) return path; } catch { /* Not in this folder. */ }
    }
  }
  return null;
}
