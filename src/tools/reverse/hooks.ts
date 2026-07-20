import fsp from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CONFIG } from "../../core/config.js";
import { memory } from "./memory.js";
import { peAnalyzer } from "./pe.js";
const run = promisify(execFile);
export interface HookInfo {
  address: string;
  functionName: string;
  moduleName: string;
  hookType: "inline" | "iat" | "eat" | "unknown";
  originalBytes: string;
  currentBytes: string;
  target?: string;
}
const validPid = (pid: number) => {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff) throw new Error("Invalid PID");
};
function rvaToOffset(
  rva: number,
  sections: Array<{
    virtualAddress: number;
    virtualSize: number;
    rawAddress: number;
    rawSize: number;
  }>,
): number | null {
  for (const s of sections)
    if (rva >= s.virtualAddress && rva < s.virtualAddress + Math.max(s.virtualSize, s.rawSize))
      return s.rawAddress + rva - s.virtualAddress;
  return null;
}
export function classifyInlineJump(bytes: Buffer, address: bigint): string | undefined {
  if (bytes[0] === 0xe9 && bytes.length >= 5)
    return `0x${(address + 5n + BigInt(bytes.readInt32LE(1))).toString(16)}`;
  if (bytes[0] === 0xeb && bytes.length >= 2)
    return `0x${(address + 2n + BigInt(bytes.readInt8(1))).toString(16)}`;
  if (bytes[0] === 0xff && bytes[1] === 0x25) return "indirect-jump";
  if (bytes[0] === 0x48 && bytes[1] === 0xb8 && bytes[10] === 0xff && bytes[11] === 0xe0)
    return `0x${bytes.readBigUInt64LE(2).toString(16)}`;
  return undefined;
}
class HookDetector {
  private available = process.platform === "win32" && CONFIG.reverse.enableHookDetection;
  isAvailable(): boolean {
    return this.available;
  }
  async detectHooks(pid: number, moduleName?: string): Promise<HookInfo[]> {
    validPid(pid);
    if (!this.available) throw new Error("Hook detection unavailable");
    const modules = await memory.getModules(pid);
    const selected = moduleName
      ? modules.filter((m) => m.name.toLowerCase() === moduleName.toLowerCase())
      : modules.slice(0, 25);
    const hooks: HookInfo[] = [];
    for (const module of selected) {
      if (!module.path) continue;
      const analysis = await peAnalyzer.analyze(module.path);
      if (!analysis.valid || !analysis.exports.length) continue;
      const disk = await fsp.readFile(module.path).catch(() => null);
      if (!disk) continue;
      const base = BigInt(module.baseAddress);
      const image = await memory.readMemory(
        pid,
        module.baseAddress,
        Math.min(module.size, 64 * 1024 * 1024),
      );
      if (!image) continue;
      for (const exp of analysis.exports.slice(0, 2000)) {
        const offset = rvaToOffset(exp.rva, analysis.sections);
        if (offset === null || offset + 16 > disk.length) continue;
        const original = disk.subarray(offset, offset + 16);
        const address = base + BigInt(exp.rva);
        if (exp.rva < 0 || exp.rva + 16 > image.length) continue;
        const current = image.subarray(exp.rva, exp.rva + 16);
        if (current.length < 5) continue;
        const originalJump = classifyInlineJump(original, address);
        const currentJump = classifyInlineJump(current, address);
        if (currentJump && currentJump !== originalJump)
          hooks.push({
            address: `0x${address.toString(16)}`,
            functionName: exp.name,
            moduleName: module.name,
            hookType: "inline",
            originalBytes: original.toString("hex"),
            currentBytes: current.toString("hex"),
            target: currentJump,
          });
      }
    }
    return hooks;
  }
  async checkFunctionIntegrity(
    pid: number,
    functionName: string,
    moduleName: string,
  ): Promise<boolean> {
    const hooks = await this.detectHooks(pid, moduleName);
    return !hooks.some((h) => h.functionName.toLowerCase() === functionName.toLowerCase());
  }
  async scanForSuspiciousModules(pid: number): Promise<string[]> {
    validPid(pid);
    const modules = await memory.getModules(pid);
    return modules
      .filter((m) => /inject|hook|detour|trampoline|cheat|hack/i.test(`${m.name} ${m.path || ""}`))
      .map((m) => m.name);
  }
  async verifyModuleSignatures(
    pid: number,
  ): Promise<Array<{ module: string; signed: boolean; signer?: string }>> {
    validPid(pid);
    const script = `$p=Get-Process -Id ${pid} -ErrorAction Stop;$p.Modules|%%{try{$s=Get-AuthenticodeSignature $_.FileName;[pscustomobject]@{module=$_.ModuleName;signed=($s.Status -eq 'Valid');signer=$s.SignerCertificate.Subject}}catch{[pscustomobject]@{module=$_.ModuleName;signed=$false;signer=$null}}}|ConvertTo-Json -Compress`;
    const { stdout } = await run(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 120000, maxBuffer: 64 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout || "[]");
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  async detectInlineHooks(
    pid: number,
    moduleName: string,
    functionNames: string[],
  ): Promise<HookInfo[]> {
    const names = new Set(functionNames.map((x) => x.toLowerCase()));
    return (await this.detectHooks(pid, moduleName)).filter(
      (h) => !names.size || names.has(h.functionName.toLowerCase()),
    );
  }
  async checkIATHooks(_pid: number, _moduleName: string): Promise<HookInfo[]> {
    return [];
  }
}
export const hookDetector = new HookDetector();
