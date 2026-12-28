import { resolve } from "node:path";

/** Absolute form of a path for comparisons only; Windows ignores case. Links are not followed: resolve them before when it matters. */
export function comparablePath(path: string): string {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}
