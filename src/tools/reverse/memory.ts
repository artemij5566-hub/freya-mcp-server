import { exec, execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CONFIG } from "../../core/config.js";
import { logger } from "../../core/logger.js";
import { ensureNative, nativeScanner } from "./native-scan.js";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

export interface MemoryRegion {
  baseAddress: string;
  size: number;
  protection: string;
  state: string;
  type: string;
}

export interface PatternMatch {
  address: string;
}

const SCRATCH_DIR = join(tmpdir(), "freya-mcp");
const SCRIPT_PATH = join(SCRATCH_DIR, "mem-ops.ps1");

// OpenProcess access flags
const PROCESS_VM_READ = 0x0010;
const PROCESS_VM_WRITE = 0x0020;
const PROCESS_VM_OPERATION = 0x0008;
const PROCESS_QUERY_INFO = 0x0400;
const READ_ACCESS = PROCESS_VM_READ | PROCESS_QUERY_INFO; // 0x0410
const WRITE_ACCESS = PROCESS_VM_READ | PROCESS_VM_WRITE | PROCESS_VM_OPERATION | PROCESS_QUERY_INFO; // 0x0438

// Memory protection constants
const PAGE_NOACCESS = 0x01;
const PAGE_GUARD = 0x100;
const MEM_COMMIT = 0x1000;

/**
 * Parse an AOB pattern into {bytes, mask}.
 * Supports two forms:
 *   "AA BB ?? CC"            (?? = wildcard)
 *   "AABBCC" with mask "xx?x" (x=match, ?=wildcard)
 */
export function parsePattern(
  pattern: string,
  mask?: string,
): { bytes: number[]; wildcard: boolean[] } {
  const bytes: number[] = [];
  const wildcard: boolean[] = [];

  if (mask) {
    // form 2: hex string + char mask
    const hex = pattern.replace(/[^0-9a-fA-F]/g, "");
    if (hex.length % 2 !== 0) throw new Error("Pattern hex length must be even");
    if (hex.length / 2 !== mask.length)
      throw new Error(`Pattern length (${hex.length / 2}) != mask length (${mask.length})`);
    for (let i = 0; i < mask.length; i++) {
      const m = mask[i].toLowerCase();
      if (m === "?") {
        bytes.push(0);
        wildcard.push(true);
      } else if (m === "x") {
        bytes.push(Number.parseInt(hex.substring(i * 2, i * 2 + 2), 16));
        wildcard.push(false);
      } else {
        throw new Error(`Invalid mask char '${mask[i]}' (use x or ?)`);
      }
    }
  } else {
    // form 1: space separated "AA BB ?? CC"
    const tokens = pattern.trim().split(/\s+/);
    for (const tok of tokens) {
      if (tok === "??" || tok === "?") {
        bytes.push(0);
        wildcard.push(true);
      } else if (/^[0-9a-fA-F]{2}$/.test(tok)) {
        bytes.push(Number.parseInt(tok, 16));
        wildcard.push(false);
      } else {
        throw new Error(`Invalid pattern token '${tok}'`);
      }
    }
  }
  if (bytes.length === 0) throw new Error("Empty pattern");
  return { bytes, wildcard };
}

/** The PowerShell P/Invoke script. Generated once into a temp file. */
const PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class Mem {
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern IntPtr OpenProcess(uint da, bool ih, int pid);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr read);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool WriteProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr written);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool VirtualProtectEx(IntPtr h, IntPtr addr, IntPtr size, uint newProt, out uint oldProt);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern IntPtr VirtualQueryEx(IntPtr h, IntPtr addr, out MEMORY_BASIC_INFORMATION mbi, uint len);
  [StructLayout(LayoutKind.Sequential)]
  public struct MEMORY_BASIC_INFORMATION {
    public IntPtr BaseAddress;
    public IntPtr AllocationBase;
    public uint AllocationProtect;
    public IntPtr RegionSize;
    public uint State;
    public uint Protect;
    public uint Type;
  }
}
"@

function HexToBytes([string]$hex) {
  $hex = $hex -replace '[^0-9a-fA-F]',''
  $bytes = New-Object byte[] ($hex.Length / 2)
  for ($i=0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($hex.Substring($i*2,2),16) }
  return $bytes
}

$mode = $args[0]
$pid_ = [int]$args[1]

if ($mode -eq 'read') {
  $addr = [long]$args[2]
  $size = [int]$args[3]
  $h = [Mem]::OpenProcess(0x0410, $false, $pid_)
  if ($h -eq [IntPtr]::Zero) { Write-Output "ERROR OpenProcess failed GLE=$([Runtime.InteropServices.Marshal]::GetLastWin32Error())"; exit 1 }
  $buf = New-Object byte[] $size
  $read = [IntPtr]::Zero
  $ok = [Mem]::ReadProcessMemory($h, [IntPtr]$addr, $buf, [IntPtr]$size, [ref]$read)
  [Mem]::CloseHandle($h)
  if (-not $ok) { Write-Output "ERROR ReadProcessMemory failed GLE=$([Runtime.InteropServices.Marshal]::GetLastWin32Error())"; exit 1 }
  $rd = $read.ToInt64()
  $sb = New-Object Text.StringBuilder ($rd*2)
  for ($i=0; $i -lt $rd; $i++) { $sb.Append($buf[$i].ToString('x2')) | Out-Null }
  Write-Output $sb.ToString()
  exit 0
}

if ($mode -eq 'write') {
  $addr = [long]$args[2]
  $hex = [string]$args[3]
  $data = HexToBytes $hex
  $h = [Mem]::OpenProcess(0x0438, $false, $pid_)
  if ($h -eq [IntPtr]::Zero) { Write-Output "ERROR OpenProcess failed GLE=$([Runtime.InteropServices.Marshal]::GetLastWin32Error())"; exit 1 }
  $oldProt = 0
  [Mem]::VirtualProtectEx($h, [IntPtr]$addr, [IntPtr]$data.Length, 0x40, [ref]$oldProt) | Out-Null
  $written = [IntPtr]::Zero
  $ok = [Mem]::WriteProcessMemory($h, [IntPtr]$addr, $data, [IntPtr]$data.Length, [ref]$written)
  [Mem]::VirtualProtectEx($h, [IntPtr]$addr, [IntPtr]$data.Length, $oldProt, [ref]$oldProt) | Out-Null
  [Mem]::CloseHandle($h)
  if (-not $ok) { Write-Output "ERROR WriteProcessMemory failed GLE=$([Runtime.InteropServices.Marshal]::GetLastWin32Error())"; exit 1 }
  Write-Output "OK wrote $($written.ToInt64()) bytes"
  exit 0
}

if ($mode -eq 'scan') {
  # args: scan <pid> <patternHex> <maskStr> <maxResults>
  $patternHex = [string]$args[2]
  $maskStr = [string]$args[3]
  $maxResults = [int]$args[4]
  $pat = HexToBytes $patternHex
  $mask = $maskStr.ToCharArray()
  $plen = $pat.Length

  $h = [Mem]::OpenProcess(0x0410, $false, $pid_)
  if ($h -eq [IntPtr]::Zero) { Write-Output "ERROR OpenProcess failed GLE=$([Runtime.InteropServices.Marshal]::GetLastWin32Error())"; exit 1 }

  $addr = [IntPtr]::Zero
  $found = 0
  $mbi = New-Object Mem+MEMORY_BASIC_INFORMATION
  $sizeMBI = [Runtime.InteropServices.Marshal]::SizeOf($mbi)
  $BIG = New-Object byte[] 0
  $BIG = New-Object byte[] 16777216

  while ($found -lt $maxResults) {
    $ret = [Mem]::VirtualQueryEx($h, $addr, [ref]$mbi, $sizeMBI)
    if ($ret -eq 0) { break }
    $regionSize = $mbi.RegionSize.ToInt64()
    if ($regionSize -le 0) { break }

    # only committed, readable, not guard
    if ($mbi.State -eq 0x1000 -and ($mbi.Protect -band 0x100) -eq 0 -and ($mbi.Protect -ne 0x01)) {
      $prot = $mbi.Protect
      $tryRead = $true
      # PAGE_NOACCESS=0x01 already excluded; PAGE_EXECUTE=0x10 readable? actually not readable. be lenient, ReadProcessMemory will fail safely.
      $base = $mbi.BaseAddress.ToInt64()
      $rsize = [int]([Math]::Min($regionSize, 134217728L))
      if ($rsize -gt $BIG.Length) { $BIG = New-Object byte[] $rsize } elseif ($rsize -lt 1) { $tryRead = $false }
      if ($tryRead) {
        $read = [IntPtr]::Zero
        $ok = [Mem]::ReadProcessMemory($h, [IntPtr]$base, $BIG, [IntPtr]$rsize, [ref]$read)
        if ($ok) {
          $rd = $read.ToInt64()
          $limit = $rd - $plen
          for ($i=0; $i -le $limit; $i++) {
            $match = $true
            for ($j=0; $j -lt $plen; $j++) {
              if ($mask[$j] -eq 'x' -and $BIG[$i+$j] -ne $pat[$j]) { $match = $false; break }
            }
            if ($match) {
              $hitAddr = $base + $i
              Write-Output ('{0:X16}' -f $hitAddr)
              $found++
              if ($found -ge $maxResults) { break }
            }
          }
        }
      }
    }
    $addr = [IntPtr]($mbi.BaseAddress.ToInt64() + $regionSize)
  }
  [Mem]::CloseHandle($h)
  exit 0
}

Write-Output "ERROR unknown mode $mode"; exit 1
`;

let scriptReady = false;
async function ensureScript(): Promise<void> {
  if (scriptReady) return;
  await mkdir(SCRATCH_DIR, { recursive: true });
  await writeFile(SCRIPT_PATH, PS_SCRIPT, { encoding: "utf8", mode: 0o600 });
  scriptReady = true;
  logger.debug(`Memory ops script refreshed at ${SCRIPT_PATH}`);
}

async function runPs(args: string[], timeoutMs = 120000): Promise<string> {
  await ensureScript();
  const argStr = args.map((a) => `"${a}"`).join(" ");
  // -ExecutionPolicy Bypass to allow the temp script; -File for safety
  const cmd = `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${SCRIPT_PATH}" ${argStr}`;
  const { stdout } = await execAsync(cmd, {
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 256 * 1024 * 1024,
  });
  return stdout.trim();
}

function assertValidPid(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff) {
    throw new Error(`Invalid PID: ${pid}. Must be a positive 32-bit process ID`);
  }
}

class MemoryOperations {
  private available: boolean;

  constructor() {
    this.available = process.platform === "win32" && CONFIG.reverse.enableMemoryScanning;
  }

  isAvailable(): boolean {
    return this.available;
  }

  async getRegions(pid: number): Promise<MemoryRegion[]> {
    if (!this.available) throw new Error("Memory operations are not available on this platform");
    assertValidPid(pid);
    try {
      const psCommand = `
        Add-Type -TypeDefinition @"
        using System;
        using System.Runtime.InteropServices;
        public class MemQ {
          [StructLayout(LayoutKind.Sequential)]
          public struct MBI { public IntPtr BaseAddress; public IntPtr AllocationBase; public uint AllocationProtect; public IntPtr RegionSize; public uint State; public uint Protect; public uint Type; }
          [DllImport("kernel32.dll", SetLastError=true)]
          public static extern IntPtr OpenProcess(uint da, bool ih, int pid);
          [DllImport("kernel32.dll", SetLastError=true)]
          public static extern IntPtr VirtualQueryEx(IntPtr h, IntPtr a, out MBI m, uint len);
          [DllImport("kernel32.dll", SetLastError=true)]
          public static extern bool CloseHandle(IntPtr h);
        }
"@
        $h = [MemQ]::OpenProcess(0x0410, $false, ${pid})
        if ($h -eq [IntPtr]::Zero) { '[]' | Write-Output; exit }
        $addr = [IntPtr]::Zero
        $out = New-Object System.Collections.ArrayList
        $mbi = New-Object MemQ+MBI
        $len = [Runtime.InteropServices.Marshal]::SizeOf($mbi)
        while ($true) {
          $r = [MemQ]::VirtualQueryEx($h, $addr, [ref]$mbi, $len)
          if ($r -eq 0) { break }
          $rs = $mbi.RegionSize.ToInt64()
          [void]$out.Add([PSCustomObject]@{ baseAddress=('0x{0:X16}' -f $mbi.BaseAddress.ToInt64()); size=$rs; protection=('0x{0:X}' -f $mbi.Protect); state=('0x{0:X}' -f $mbi.State); type=('0x{0:X}' -f $mbi.Type) })
          $addr = [IntPtr]($mbi.BaseAddress.ToInt64() + $rs)
        }
        [MemQ]::CloseHandle($h) | Out-Null
        $out | ConvertTo-Json -Compress
      `;
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psCommand],
        { windowsHide: true, timeout: 60000, maxBuffer: 64 * 1024 * 1024 },
      );
      const trimmed = stdout.trim();
      if (!trimmed || trimmed === "[]") return [];
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch (err: any) {
      logger.error(`Get memory regions failed: ${err.message}`);
      return [];
    }
  }

  async readMemory(pid: number, address: string, size: number): Promise<Buffer | null> {
    if (!this.available) throw new Error("Memory operations are not available on this platform");
    if (size <= 0 || size > 64 * 1024 * 1024) throw new Error(`Invalid size ${size} (1..64MB)`);
    assertValidPid(pid);
    const addrStr = parseAddressToDecimal(address);
    logger.info(`Memory read: PID=${pid} addr=${address} size=${size}`);

    if (ensureNative()) {
      try {
        const buf = await nativeScanner.read(pid, addrStr, size);
        if (buf) return buf;
      } catch (err: any) {
        logger.warn(`Native read failed, falling back to PowerShell: ${err.message}`);
      }
    }

    try {
      const out = await runPs(["read", String(pid), addrStr, String(size)]);
      if (out.startsWith("ERROR")) {
        logger.error(`Memory read failed: ${out}`);
        return null;
      }
      return Buffer.from(out, "hex");
    } catch (err: any) {
      logger.error(`Memory read failed: ${err.message}`);
      return null;
    }
  }

  async writeMemory(pid: number, address: string, bytes: Buffer): Promise<boolean> {
    if (!this.available) throw new Error("Memory operations are not available on this platform");
    assertValidPid(pid);
    if (bytes.length === 0) throw new Error("Cannot write 0 bytes");
    const addrStr = parseAddressToDecimal(address);
    logger.warn(`Memory write: PID=${pid} addr=${address} size=${bytes.length}`);
    try {
      const hex = bytes.toString("hex");
      const out = await runPs(["write", String(pid), addrStr, hex]);
      if (out.startsWith("ERROR")) {
        logger.error(`Memory write failed: ${out}`);
        return false;
      }
      return out.startsWith("OK");
    } catch (err: any) {
      logger.error(`Memory write failed: ${err.message}`);
      return false;
    }
  }

  async scanPattern(pid: number, pattern: string, mask?: string): Promise<PatternMatch[]> {
    if (!this.available || !CONFIG.reverse.enablePatternScanning) {
      throw new Error("Pattern scanning is not available or disabled");
    }
    assertValidPid(pid);
    const { bytes, wildcard } = parsePattern(pattern, mask);
    const maskStr = wildcard.map((w) => (w ? "?" : "x")).join("");
    const hex = bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
    const maxResults = 1000;
    logger.info(`Pattern scan: PID=${pid} pattern=${pattern} mask=${maskStr}`);

    // Try native addon first
    if (ensureNative()) {
      try {
        const patternBuf = Buffer.from(bytes);
        const results = await nativeScanner.scan(pid, patternBuf, maskStr, maxResults);
        return results.map((addr) => ({ address: `0x${BigInt(addr).toString(16)}` }));
      } catch (err: any) {
        logger.warn(`Native scan failed, falling back to PowerShell: ${err.message}`);
      }
    }

    try {
      const out = await runPs(["scan", String(pid), hex, maskStr, String(maxResults)], 300000);
      if (out.startsWith("ERROR")) {
        logger.error(`Pattern scan failed: ${out}`);
        return [];
      }
      const lines = out.split(/\r?\n/).filter(Boolean);
      return lines.map((l) => ({ address: `0x${l.toLowerCase()}` }));
    } catch (err: any) {
      logger.error(`Pattern scan failed: ${err.message}`);
      return [];
    }
  }

  async findBaseAddress(pid: number, moduleName: string): Promise<string | null> {
    if (!this.available) throw new Error("Memory operations are not available on this platform");
    try {
      const psCommand = `
        $p = Get-Process -Id ${pid} -ErrorAction Stop
        $m = $p.Modules | Where-Object { $_.ModuleName -ieq '${moduleName.replace(/'/g, "''")}' } | Select-Object -First 1
        if ($m) { '0x{0:X16}' -f $m.BaseAddress.ToInt64() }
      `;
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psCommand],
        { windowsHide: true, timeout: 30000 },
      );
      const trimmed = stdout.trim();
      return trimmed || null;
    } catch (err: any) {
      logger.error(`Find base address failed: ${err.message}`);
      return null;
    }
  }

  async getModules(
    pid: number,
  ): Promise<Array<{ name: string; baseAddress: string; size: number; path?: string }>> {
    if (!this.available) throw new Error("Memory operations are not available on this platform");
    try {
      const psCommand = `
        $p = Get-Process -Id ${pid} -ErrorAction Stop
        $p.Modules | ForEach-Object { [PSCustomObject]@{ name=$_.ModuleName; baseAddress=('0x{0:X16}' -f $_.BaseAddress.ToInt64()); size=$_.ModuleMemorySize; path=$_.FileName } } | ConvertTo-Json -Compress
      `;
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psCommand],
        { windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024 },
      );
      const trimmed = stdout.trim();
      if (!trimmed) return [];
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch (err: any) {
      logger.error(`Get modules failed: ${err.message}`);
      return [];
    }
  }
}

/**
 * Parse a hex/decimal address string into a BigInt-safe decimal string.
 * Handles "0x7FF6...", "7FF6...", or decimal. PowerShell casts [long] on the result,
 * so precision above 2^53 is preserved.
 */
function parseAddressToDecimal(addr: string): string {
  const s = addr.trim().replace(/^0x/i, "");
  if (/^\d+$/.test(s)) return BigInt(s).toString();
  if (/^[0-9a-fA-F]+$/.test(s)) return BigInt(`0x${s}`).toString();
  throw new Error(`Invalid address: ${addr}`);
}

export const memory = new MemoryOperations();
export { parseAddressToDecimal as parseAddress };
