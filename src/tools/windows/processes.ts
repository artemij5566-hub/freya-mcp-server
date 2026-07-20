import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { logger } from "../../core/logger.js";
const run = promisify(execFile);
export interface ProcessInfo {
  pid: number;
  name: string;
  cpu?: number;
  memory?: number;
  path?: string;
  commandLine?: string;
}
function pidOk(pid: number) {
  return Number.isSafeInteger(pid) && pid > 0 && pid <= 0xffffffff;
}
async function ps(script: string, timeout = 30000) {
  const { stdout } = await run(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 },
  );
  return stdout.trim();
}
class ProcessOperations {
  private available = process.platform === "win32";
  isAvailable() {
    return this.available;
  }
  async list(filter?: string): Promise<ProcessInfo[]> {
    if (!this.available) throw new Error("Process operations unavailable");
    const escaped = (filter || "").replace(/'/g, "''");
    const where = filter ? `|Where-Object {$_.Name -like '*${escaped}*'}` : "";
    const raw = await ps(
      `Get-CimInstance Win32_Process ${where}|Select-Object @{n='pid';e={$_.ProcessId}},@{n='name';e={$_.Name}},@{n='memory';e={$_.WorkingSetSize}},@{n='path';e={$_.ExecutablePath}},@{n='commandLine';e={$_.CommandLine}}|ConvertTo-Json -Compress`,
    );
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  async getDetails(pid: number) {
    if (!pidOk(pid)) throw new Error("Invalid PID");
    return (await this.list()).find((p) => p.pid === pid) || null;
  }
  async kill(pid: number, force = true) {
    if (!pidOk(pid)) throw new Error("Invalid PID");
    await run("taskkill.exe", [...(force ? ["/F"] : []), "/PID", String(pid)], {
      windowsHide: true,
    });
    logger.info(`Process killed: ${pid}`);
    return true;
  }
  async killByName(name: string, force = true) {
    if (!/^[\w .-]+\.exe$/i.test(name)) throw new Error("Invalid process image name");
    await run("taskkill.exe", [...(force ? ["/F"] : []), "/IM", name], { windowsHide: true });
    return true;
  }
  async suspend(pid: number) {
    return this.nt(pid, "NtSuspendProcess");
  }
  async resume(pid: number) {
    return this.nt(pid, "NtResumeProcess");
  }
  private async nt(pid: number, method: string) {
    if (!pidOk(pid)) throw new Error("Invalid PID");
    const code = `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class P{[DllImport("ntdll.dll")]public static extern uint ${method}(IntPtr h);}' ;$p=Get-Process -Id ${pid} -ErrorAction Stop;$r=[P]::${method}($p.Handle);if($r-ne0){throw 'NTSTATUS '+$r}`;
    await ps(code);
    return true;
  }
  async injectDLL(pid: number, dllPath: string) {
    if (!pidOk(pid)) throw new Error("Invalid PID");
    const { dllInjector } = await import("./injector.js");
    const r = await dllInjector.inject(pid, dllPath);
    if (!r.success) throw new Error(r.message);
    return true;
  }
}
export const processOps = new ProcessOperations();
