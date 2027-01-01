import { spawn, type ChildProcess } from "node:child_process";
import { win32 } from "node:path";

import type { EndedProcess, ProcessIdentity, ProcessRow, ProcessSystem } from "./process-guard.js";
import { runProcess } from "./process-runner.js";
import { operationalEnvironment } from "./runtime-environment.js";

const requestTimeoutMs = 10_000;

/**
 * Fixed scripts. Values travel as an environment variable or as lines of numbers, never as PowerShell code.
 *
 * The job is created by a short helper outside it, which gives its only lasting handle to the host. When the host ends,
 * even by a crash, Windows closes that handle and ends every process of the job. The handle is given before the host
 * enters the job: in the opposite order, a failure in between would end the host.
 */
const containScript = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class EleazarJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic {
    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
    public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)] struct Counters {
    public ulong ReadOperations; public ulong WriteOperations; public ulong OtherOperations;
    public ulong ReadBytes; public ulong WriteBytes; public ulong OtherBytes;
  }
  [StructLayout(LayoutKind.Sequential)] struct Extended {
    public Basic BasicLimits; public Counters Io; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
  }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Extended info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess, out IntPtr target, uint access, bool inherit, uint options);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
  static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  public static void Contain(uint pid) {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
    Check(job != IntPtr.Zero);
    Extended info = new Extended();
    info.BasicLimits.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, without any breakaway
    Check(SetInformationJobObject(job, 9, ref info, (uint)Marshal.SizeOf(typeof(Extended))));
    IntPtr host = OpenProcess(0x1541, false, pid); // terminate, duplicate handle, set quota, query
    Check(host != IntPtr.Zero);
    IntPtr given;
    Check(DuplicateHandle(GetCurrentProcess(), job, host, out given, 0, false, 2));
    Check(AssignProcessToJobObject(job, host));
    bool inside;
    Check(IsProcessInJob(host, job, out inside));
    if (!inside) throw new InvalidOperationException();
  }
}
'@
[EleazarJob]::Contain([uint32]$env:ELEAZAR_CONTAIN_PID)
[Console]::Out.WriteLine('contained')
`;

/** One request per line. The ended processes stay open in $held, which keeps Windows from reusing their PIDs. */
const processScript = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$held = @{}
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $id = 0
  $value = New-Object System.Collections.ArrayList
  try {
    $request = $line | ConvertFrom-Json
    $id = [int]$request.id
    $key = [string]$request.key
    if ($request.op -eq 'snapshot') {
      foreach ($item in Get-CimInstance -ClassName Win32_Process -Property ProcessId, ParentProcessId, CreationDate) {
        if ($null -ne $item.CreationDate) { [void]$value.Add([string]$item.ProcessId + ' ' + $item.ParentProcessId + ' ' + $item.CreationDate.ToFileTimeUtc()) }
      }
    } elseif ($request.op -eq 'end') {
      if (!$held.ContainsKey($key)) { $held[$key] = New-Object System.Collections.ArrayList }
      foreach ($target in @($request.targets)) {
        $parts = ([string]$target).Split(' ')
        $state = 'alive'
        $process = $null
        try { $process = [Diagnostics.Process]::GetProcessById([int]$parts[0]) }
        catch { if ($_.Exception.GetBaseException() -is [ArgumentException]) { $state = 'gone' } }
        if ($null -ne $process) {
          try {
            if ($null -eq $process.Handle) { throw 'denied' }
            # CIM rounds the creation time. Two owners of one PID can never be 2 ms apart.
            if ([Math]::Abs($process.StartTime.ToFileTimeUtc() - [long]$parts[1]) -gt 20000) { $state = 'gone'; $process.Dispose() }
            else {
              [void]$held[$key].Add($process)
              try { $process.Kill() } catch { }
              if ($process.WaitForExit(2000)) { $state = 'ended' }
            }
          } catch { $state = 'alive' }
        }
        [void]$value.Add([string]$target + ' ' + $state)
      }
    } elseif ($request.op -eq 'release') {
      if ($held.ContainsKey($key)) { foreach ($process in $held[$key]) { $process.Dispose() }; $held.Remove($key) }
    } else { throw 'unknown' }
    $answer = @{ id = $id; ok = $true; value = @($value) }
  } catch { $answer = @{ id = $id; ok = $false; value = @() } }
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $answer -Compress -Depth 3))
}
`;

function powershell(): string {
  const root = process.env.SystemRoot;
  if (process.platform !== "win32" || !root || !/^[a-z]:[\\/]/i.test(root)) throw new Error("Windows PowerShell indisponível.");
  return win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}
/** Without "None", PowerShell itself would read the input meant for the script. */
const powershellArgs = (script: string): string[] =>
  ["-NoLogo", "-NoProfile", "-NonInteractive", "-InputFormat", "None", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];

/**
 * Puts this host in a Windows Job Object that ends everything in it together with the host. Everything the host starts
 * from here on enters it by inheritance. Returns why it was not possible, or null.
 */
export async function containHost(pid = process.pid): Promise<string | null> {
  try {
    const result = await runProcess(powershell(), powershellArgs(containScript),
      { timeoutMs: requestTimeoutMs, maxOutputBytes: 64 * 1024, env: { ...operationalEnvironment(), ELEAZAR_CONTAIN_PID: String(pid) } });
    if (result.exitCode === 0 && result.stdout.trim() === "contained") return null;
    return result.timedOut ? "o Windows PowerShell não respondeu a tempo" : "o Windows recusou o Job Object";
  } catch (error) { return error instanceof Error ? error.message : String(error); }
}

interface Pending { resolve(value: string[]): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
interface Helper { child: ChildProcess; pending: Map<number, Pending> }

/** Reads and ends processes through one PowerShell kept open while the host runs. It is started again if it fails. */
export class WindowsProcesses implements ProcessSystem {
  #helper: Helper | null = null;
  #sequence = 0;
  #closed = false;

  async snapshot(): Promise<ProcessRow[]> {
    const rows = (await this.#request({ op: "snapshot" })).map((line) => {
      const match = /^(\d+) (\d+) (\d+)$/.exec(line);
      if (!match) throw new Error("Lista de processos inválida.");
      return { pid: Number(match[1]), parent: Number(match[2]), startedAt: match[3]! };
    });
    // This process is always there: a list without it is not evidence of anything.
    if (!rows.some(({ pid }) => pid === process.pid)) throw new Error("Lista de processos incompleta.");
    return rows;
  }

  async end(key: string, targets: readonly ProcessIdentity[]): Promise<EndedProcess[]> {
    const lines = await this.#request({ op: "end", key, targets: targets.map(({ pid, startedAt }) => `${pid} ${startedAt}`) },
      requestTimeoutMs + targets.length * 2_000);
    return lines.map((line) => {
      const match = /^(\d+) (\d+) (ended|gone|alive)$/.exec(line);
      if (!match) throw new Error("Resposta inválida ao encerrar processos.");
      return { pid: Number(match[1]), startedAt: match[2]!, state: match[3] as EndedProcess["state"] };
    });
  }

  release(key: string): void {
    // A helper that ended has already released everything.
    if (this.#helper) void this.#request({ op: "release", key }).catch(() => undefined);
  }

  close(): void {
    this.#closed = true;
    if (this.#helper) this.#drop(this.#helper, new Error("O Eleazar está encerrando."));
  }

  #request(message: { op: string; key?: string; targets?: string[] }, timeoutMs = requestTimeoutMs): Promise<string[]> {
    return new Promise((resolve, reject) => {
      if (this.#closed) throw new Error("O Eleazar está encerrando.");
      const helper = this.#helper ??= this.#start();
      const id = this.#sequence += 1;
      const timer = setTimeout(() => this.#drop(helper, new Error("O Windows PowerShell não respondeu a tempo.")), timeoutMs);
      helper.pending.set(id, { resolve, reject, timer });
      helper.child.stdin!.write(`${JSON.stringify({ id, ...message })}\n`);
    });
  }

  #start(): Helper {
    const child = spawn(powershell(), powershellArgs(processScript),
      { stdio: ["pipe", "pipe", "ignore"], shell: false, windowsHide: true, env: operationalEnvironment() });
    const helper: Helper = { child, pending: new Map() };
    let buffer = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) if (line.trim()) this.#answer(helper, line);
    });
    const failed = () => this.#drop(helper, new Error("O Windows PowerShell encerrou antes de responder."));
    child.stdin!.on("error", failed);
    child.on("error", failed);
    child.once("exit", failed);
    return helper;
  }

  #answer(helper: Helper, line: string): void {
    let answer: { id?: unknown; ok?: unknown; value?: unknown };
    try { answer = JSON.parse(line) as typeof answer; }
    catch { return this.#drop(helper, new Error("Resposta inválida do Windows PowerShell.")); }
    const pending = helper.pending.get(Number(answer.id));
    if (!pending) return;
    helper.pending.delete(Number(answer.id));
    clearTimeout(pending.timer);
    if (answer.ok === true && Array.isArray(answer.value) && answer.value.every((item) => typeof item === "string")) pending.resolve(answer.value);
    else pending.reject(new Error("O Windows não concluiu a consulta de processos."));
  }

  #drop(helper: Helper, error: Error): void {
    if (this.#helper === helper) this.#helper = null;
    for (const { reject, timer } of helper.pending.values()) { clearTimeout(timer); reject(error); }
    helper.pending.clear();
    helper.child.kill();
  }
}
