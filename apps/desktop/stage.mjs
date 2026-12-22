import { Resvg } from "@resvg/resvg-js";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, relative, resolve } from "node:path";

if (process.platform !== "win32" || process.arch !== "x64") throw Error("Use Node para Windows x64.");
const root = resolve(import.meta.dirname, "../..");
const stage = join(import.meta.dirname, "stage");
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage);
copyFileSync(process.execPath, join(stage, "node.exe"));
copyFileSync(join(import.meta.dirname, "backend.mjs"), join(stage, "backend.mjs"));
writeFileSync(join(stage, "package.json"), JSON.stringify({ private: true, type: "module" }));
const icon = new Resvg(readFileSync(join(root, "apps/control-room/src/assets/icons/eleazar-mark.svg")));
writeFileSync(join(stage, "icon.png"), icon.render().asPng());

// Copy only current compiled modules and Vite assets, never the workspace or its state.
const compiled = join(root, "dist/src");
cpSync(compiled, join(stage, "src"), { recursive: true, filter(path) {
  return !path.endsWith(".js") ? !basename(path).includes(".") :
    existsSync(join(root, "src", relative(compiled, path).replace(/\.js$/, ".ts")));
} });
cpSync(join(root, "apps/control-room/dist"), join(stage, "ui"), {
  recursive: true, filter: path => !basename(path).includes(".") || /\.(js|css|html|svg|png|woff2?|ttf)$/.test(path)
});

// Keep nested versions and platform-specific binaries. Native addons run with the
// exact Node executable used here, independent of Electron's version of Node.
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
for (const [name, pkg] of Object.entries(lock.packages)) {
  if (!name || pkg.dev || !name.startsWith("node_modules/")) continue;
  const from = join(root, name);
  if (pkg.optional && !existsSync(from)) continue;
  cpSync(from, join(stage, name), { recursive: true, filter(path) {
    const file = basename(path);
    if (file === "node_modules" || file.startsWith(".") || /\.(map|ts|log|sqlite)$/.test(file)) return false;
    return name !== "node_modules/better-sqlite3" || !["src", "deps"].includes(file);
  } });
}
const require = createRequire(join(stage, "package.json"));
const db = new (require("better-sqlite3"))(":memory:");
db.close();
