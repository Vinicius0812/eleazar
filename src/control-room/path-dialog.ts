import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { dirname, isAbsolute, sep } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const windows = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
if ($env:MODE -eq 'folder') {
  $d = New-Object System.Windows.Forms.FolderBrowserDialog
  $d.Description = $env:CAPTION
  $d.SelectedPath = $env:INITIAL
  if ($d.ShowDialog() -eq 'OK') { $d.SelectedPath }
} else {
  $d = New-Object System.Windows.Forms.OpenFileDialog
  $d.Title = $env:CAPTION
  $d.InitialDirectory = $env:INITIAL
  if ($env:EXTENSIONS) { $d.Filter = "Arquivos|$env:EXTENSIONS" }
  if ($d.ShowDialog() -eq 'OK') { $d.FileName }
}
`;

let active = false;

export async function pickPath({ mode, title, initial = "", extensions = [] }: Record<string, unknown>) {
  if ((mode !== "folder" && mode !== "file") || typeof title !== "string" || title.length > 200 ||
      typeof initial !== "string" || !Array.isArray(extensions) || extensions.length > 30 ||
      !extensions.every(ext => typeof ext === "string" && /^[a-z0-9]{1,16}$/i.test(ext))) {
    throw new Error("Opções de seleção inválidas.");
  }
  if (active) throw new Error("Já existe uma seleção aberta.");
  active = true;
  try {
    let folder = isAbsolute(initial) ? initial : "";
    if (folder && !(await stat(folder).catch(() => null))?.isDirectory()) {
      folder = dirname(folder);
      if (!(await stat(folder).catch(() => null))?.isDirectory()) folder = "";
    }
    const patterns = mode === "file" ? extensions.map(ext => "*." + ext) : [];
    const options = { windowsHide: true, timeout: 300_000 };
    let stdout: string;
    if (process.platform === "win32") {
      ({ stdout } = await run("powershell.exe", ["-NoProfile", "-STA", "-Command", windows], {
        ...options, env: { ...process.env, MODE: mode, CAPTION: title, INITIAL: folder, EXTENSIONS: patterns.join(";") }
      }));
    } else if (process.platform === "darwin") {
      const script = `on run argv
        try
          set loc to path to home folder
          if item 2 of argv is not "" then set loc to POSIX file (item 2 of argv) as alias
          return POSIX path of (choose ${mode} with prompt (item 1 of argv) default location loc ${patterns.length ? "of type (items 3 thru -1 of argv)" : ""})
        on error number -128
          return ""
        end try
      end run`;
      ({ stdout } = await run("osascript", ["-e", script, "--", title, folder, ...extensions], options));
    } else {
      const args = ["--file-selection", "--title=" + title];
      if (mode === "folder") args.push("--directory");
      if (folder) args.push("--filename=" + folder + sep);
      if (patterns.length) args.push("--file-filter=" + patterns.join(" "));
      ({ stdout } = await run("zenity", args, options));
    }
    const path = stdout.replace(/\r?\n$/, "");
    if (!path) return null;
    if (!isAbsolute(path)) throw new Error();
    return path;
  } catch (error) {
    if (process.platform === "linux" && (error as { code?: number }).code === 1) return null;
    throw new Error("Não foi possível abrir o seletor de caminhos.");
  } finally {
    active = false;
  }
}
