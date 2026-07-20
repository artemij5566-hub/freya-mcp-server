import { exec } from "node:child_process";
import { promisify } from "node:util";
import { writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CONFIG } from "../../core/config.js";
import { logger } from "../../core/logger.js";

const execAsync = promisify(exec);

const SCRATCH_DIR = join(tmpdir(), "freya-mcp");
const SCRIPT_PATH = join(SCRATCH_DIR, "inject.ps1");

/**
 * Classic DLL injection via CreateRemoteThread + LoadLibraryA.
 *
 * Steps:
 *   1. OpenProcess(PROCESS_ALL_ACCESS)
 *   2. VirtualAllocEx — allocate strlen(dllPath)+1 bytes in target
 *   3. WriteProcessMemory — write the ANSI dll path into the allocation
 *   4. GetProcAddress(GetModuleHandle("kernel32.dll"), "LoadLibraryA")
 *   5. CreateRemoteThread(threadProc=LoadLibraryA, arg=allocatedPath)
 *   6. WaitForSingleObject(thread) + GetExitCodeThread
 *   7. VirtualFreeEx — cleanup the allocation
 *
 * Returns the LoadLibraryA HMODULE (exit code), or 0 on failure.
 */
const PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class Inj {
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern IntPtr OpenProcess(uint da, bool ih, int pid);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Ansi)]
  public static extern IntPtr GetModuleHandle(string m);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Ansi)]
  public static extern IntPtr GetProcAddress(IntPtr m, string p);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern IntPtr VirtualAllocEx(IntPtr h, IntPtr addr, IntPtr size, uint alloc, uint prot);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool VirtualFreeEx(IntPtr h, IntPtr addr, IntPtr size, uint freeType);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool WriteProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr written);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern IntPtr CreateRemoteThread(IntPtr h, IntPtr sa, IntPtr stack, IntPtr start, IntPtr param, uint flags, out uint tid);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool GetExitCodeThread(IntPtr h, out uint code);
}
"@

$pid_ = [int]$args[0]
$dllPath = [string]$args[1]

if (-not (Test-Path $dllPath)) { Write-Output "ERROR dll not found: $dllPath"; exit 1 }

$h = [Inj]::OpenProcess(0x1F0FFF, $false, $pid_)   # PROCESS_ALL_ACCESS
if ($h -eq [IntPtr]::Zero) { Write-Output "ERROR OpenProcess failed GLE=$([Runtime.InteropServices.Marshal]::GetLastWin32Error())"; exit 1 }

$bytes = [Text.Encoding]::Unicode.GetBytes($dllPath + [char]0)
$size = $bytes.Length
$alloc = [Inj]::VirtualAllocEx($h, [IntPtr]::Zero, [IntPtr]$size, 0x3000, 0x04)  # MEM_COMMIT|RESERVE, PAGE_READWRITE
if ($alloc -eq [IntPtr]::Zero) { [Inj]::CloseHandle($h) | Out-Null; Write-Output "ERROR VirtualAllocEx failed GLE=$([Runtime.InteropServices.Marshal]::GetLastWin32Error())"; exit 1 }

$written = [IntPtr]::Zero
$ok = [Inj]::WriteProcessMemory($h, $alloc, $bytes, [IntPtr]$bytes.Length, [ref]$written)
if (-not $ok) { [Inj]::VirtualFreeEx($h, $alloc, [IntPtr]::Zero, 0x8000) | Out-Null; [Inj]::CloseHandle($h) | Out-Null; Write-Output "ERROR WriteProcessMemory failed"; exit 1 }

$k32 = [Inj]::GetModuleHandle("kernel32.dll")
$loadLib = [Inj]::GetProcAddress($k32, "LoadLibraryW")
if ($loadLib -eq [IntPtr]::Zero) { [Inj]::VirtualFreeEx($h, $alloc, [IntPtr]::Zero, 0x8000) | Out-Null; [Inj]::CloseHandle($h) | Out-Null; Write-Output "ERROR LoadLibraryW not found"; exit 1 }

$tid = 0
$thread = [Inj]::CreateRemoteThread($h, [IntPtr]::Zero, [IntPtr]::Zero, $loadLib, $alloc, 0, [ref]$tid)
if ($thread -eq [IntPtr]::Zero) { [Inj]::VirtualFreeEx($h, $alloc, [IntPtr]::Zero, 0x8000) | Out-Null; [Inj]::CloseHandle($h) | Out-Null; Write-Output "ERROR CreateRemoteThread failed GLE=$([Runtime.InteropServices.Marshal]::GetLastWin32Error())"; exit 1 }

$wait = [Inj]::WaitForSingleObject($thread, 30000)
if ($wait -eq 0x102) { [Inj]::CloseHandle($thread) | Out-Null; [Inj]::CloseHandle($h) | Out-Null; Write-Output "ERROR loader thread timed out; remote allocation retained to avoid use-after-free"; exit 1 }
$code = 0
[Inj]::GetExitCodeThread($thread, [ref]$code) | Out-Null
[Inj]::CloseHandle($thread) | Out-Null
[Inj]::VirtualFreeEx($h, $alloc, [IntPtr]::Zero, 0x8000) | Out-Null  # MEM_RELEASE
[Inj]::CloseHandle($h) | Out-Null

if ($code -ne 0) { Write-Output "OK LoadLibraryA returned hModule=0x$($code.ToString('X')) (DLL loaded)"; exit 0 }
else { Write-Output "WARN LoadLibraryA returned 0 — DLL may have failed to load (check arch/deps)"; exit 0 }
`;

let scriptReady = false;
async function ensureScript(): Promise<void> {
  if (scriptReady) return;
  await mkdir(SCRATCH_DIR, { recursive: true });
  await writeFile(SCRIPT_PATH, PS_SCRIPT, { encoding: "utf8", mode: 0o600 });
  scriptReady = true;
}

export interface InjectionResult {
  success: boolean;
  message: string;
  hModule?: string;
}

class DllInjector {
  private available: boolean;

  constructor() {
    this.available = process.platform === "win32" && CONFIG.windows.enableProcessInjection;
  }

  isAvailable(): boolean {
    return this.available;
  }

  /**
   * Inject a DLL into a running process via CreateRemoteThread + LoadLibraryA.
   * Requires admin / matching bitness (64-bit injector → 64-bit target).
   */
  async inject(pid: number, dllPath: string): Promise<InjectionResult> {
    if (!this.available) {
      return { success: false, message: "DLL injection is not available or disabled" };
    }
    // Basic path validation — reject obvious shell metacharacters
    if (
      !/^[A-Za-z]:[\\\/].*\.dll$/i.test(dllPath) &&
      !/^[A-Za-z][A-Za-z0-9_\-\/\\:]*\.dll$/i.test(dllPath)
    ) {
      return { success: false, message: `Invalid dllPath: ${dllPath}` };
    }
    if (!existsSync(dllPath)) {
      return { success: false, message: `DLL not found: ${dllPath}` };
    }

    logger.warn(`DLL injection: PID=${pid} DLL=${dllPath}`);
    try {
      await ensureScript();
      const cmd = `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${SCRIPT_PATH}" "${pid}" "${dllPath}"`;
      const { stdout } = await execAsync(cmd, {
        windowsHide: true,
        timeout: 30000,
        maxBuffer: 1024 * 1024,
      });
      const out = stdout.trim();
      const lines = out.split(/\r?\n/);
      const first = lines[0] ?? "";
      const hmodMatch = first.match(/hModule=(0x[0-9A-F]+)/i);
      const success = first.startsWith("OK");
      return {
        success,
        message: out,
        hModule: hmodMatch ? hmodMatch[1] : undefined,
      };
    } catch (err: any) {
      logger.error(`DLL injection failed: ${err.message}`);
      return { success: false, message: `Injection error: ${err.message}` };
    }
  }
}

export const dllInjector = new DllInjector();
