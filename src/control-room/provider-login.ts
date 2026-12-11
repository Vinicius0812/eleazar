import { spawn } from "node:child_process";
import { lstat, realpath, writeFile } from "node:fs/promises";
import { win32 } from "node:path";

import { operationalEnvironment } from "../adapters/runtime-environment.js";
import { inTemporaryDirectory } from "../adapters/temporary-directory.js";

export type ProviderLoginState = "idle" | "waiting" | "cancelling" | "checking" | "confirmed" | "unconfirmed" | "cancelled" | "expired" | "failed";
type FlowResult = "exited" | "cancelled" | "expired" | "failed";
export type LoginLauncher = (path: string, signal: AbortSignal) => Promise<FlowResult>;

/** Host-only coordinator; no process output, credentials or browser callbacks are accepted. */
export class ProviderLogin {
  state: ProviderLoginState = "idle";
  #controller: AbortController | null = null;
  #attempt: Promise<void> | null = null;

  constructor(private readonly launch: LoginLauncher = launchAntigravityLogin) {}

  get active(): boolean { return this.#controller !== null; }

  start(path: string, verify: () => Promise<boolean>): void {
    if (this.active) throw new Error("Já existe uma tentativa de login em andamento.");
    const controller = new AbortController();
    this.#controller = controller;
    this.state = "waiting";
    this.#attempt = (async () => {
      try {
        const result = await this.launch(path, controller.signal);
        if (result !== "exited") { this.state = result; return; }
        if (controller.signal.aborted) { this.state = "cancelled"; return; }
        this.state = "checking";
        this.state = await verify() ? "confirmed" : "unconfirmed";
      } catch { this.state = "failed"; }
      finally { this.#controller = null; }
    })();
  }

  cancel(): void {
    if (this.state !== "waiting") return;
    this.state = "cancelling";
    this.#controller?.abort();
  }

  async close(): Promise<void> {
    this.cancel();
    if (this.state !== "cancelling" || !this.#attempt) return;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([this.#attempt, new Promise<void>((resolve) => { deadline = setTimeout(resolve, 3000); })]);
    } finally { clearTimeout(deadline); }
  }
}

// Fixed script. Values travel as environment variables, never interpolated into PowerShell code.
// The CLI gets its own visible console without redirected input or output.
const loginScript = String.raw`
$ErrorActionPreference = 'Stop'
$process = $null
try {
  if (Test-Path -LiteralPath $env:ELEAZAR_LOGIN_STOP) { exit 20 }
  $process = Microsoft.PowerShell.Management\Start-Process -FilePath $env:ELEAZAR_LOGIN_EXE -ArgumentList @('acp','--login') -WorkingDirectory $env:ELEAZAR_LOGIN_CWD -WindowStyle Normal -PassThru
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while (!$process.WaitForExit(200)) {
    if (Test-Path -LiteralPath $env:ELEAZAR_LOGIN_STOP) { exit 20 }
    if ($clock.Elapsed.TotalMinutes -ge 5) { exit 21 }
  }
  if ($process.ExitCode -eq 0) { exit 0 }
  exit 22
} catch { exit 22 }
finally {
  if ($process) {
    if (!$process.HasExited) { $process.Kill(); $process.WaitForExit() }
    $process.Dispose()
  }
}
`;

export async function launchAntigravityLogin(path: string, signal: AbortSignal): Promise<FlowResult> {
  if (process.platform !== "win32") return "failed";
  const actual = await realpath(path).catch(() => null);
  const file = await lstat(path).catch(() => null);
  const root = process.env.SystemRoot;
  if (!actual || actual.toLowerCase() !== path.toLowerCase() || !file?.isFile() || file.isSymbolicLink() || !root || !/^[a-z]:[\\/]/i.test(root)) return "failed";
  const powershell = win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return inTemporaryDirectory(async (cwd) => {
    const stop = win32.join(cwd, "cancel");
    if (signal.aborted) return "cancelled";
    let cancellation: Promise<void> | undefined;
    const cancel = () => { cancellation = writeFile(stop, "").catch(() => undefined); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const code = await new Promise<number | null>((resolve) => {
        const child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(loginScript, "utf16le").toString("base64")], {
          cwd, shell: false, windowsHide: true, stdio: "ignore",
          env: { ...operationalEnvironment(), ELEAZAR_LOGIN_EXE: actual, ELEAZAR_LOGIN_CWD: cwd, ELEAZAR_LOGIN_STOP: stop }
        });
        child.once("error", () => resolve(null));
        child.once("exit", resolve);
      });
      return code === 0 ? "exited" : code === 20 ? "cancelled" : code === 21 ? "expired" : "failed";
    } finally {
      signal.removeEventListener("abort", cancel);
      await cancellation;
    }
  });
}
