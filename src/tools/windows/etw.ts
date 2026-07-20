import { execFile } from "node:child_process";
import { promisify } from "node:util";
const run = promisify(execFile);
export interface EtwProvider {
  name: string;
  guid: string;
}
export interface EtwSession {
  name: string;
  status: string;
  providers: string[];
}
function validName(n: string) {
  if (!/^[\w .-]{1,128}$/.test(n)) throw new Error("Invalid ETW session/provider name");
}
async function logman(args: string[], timeout = 60000) {
  const { stdout } = await run("logman.exe", args, {
    windowsHide: true,
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}
export const etw = {
  async listProviders() {
    const out = await logman(["query", "providers"]);
    const r: EtwProvider[] = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^(.+?)\s+\{([A-F0-9-]+)\}/i);
      if (m) r.push({ name: m[1].trim(), guid: m[2] });
    }
    return r;
  },
  async startTrace(name: string, providers: string[], outputFile?: string) {
    validName(name);
    if (!providers.length) throw new Error("At least one ETW provider required");
    const args = ["create", "trace", name];
    for (const p of providers) {
      validName(p);
      args.push("-p", p);
    }
    if (outputFile) args.push("-o", outputFile);
    await logman(args);
    await logman(["start", name]);
    return true;
  },
  async stopTrace(name: string) {
    validName(name);
    await logman(["stop", name]);
    return true;
  },
  async listSessions() {
    const out = await logman(["query"]);
    const r: EtwSession[] = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^(\S.*?)\s{2,}(Running|Stopped|Unknown|Выполняется|Остановлено)/i);
      if (m) r.push({ name: m[1].trim(), status: m[2], providers: [] });
    }
    return r;
  },
  async deleteSession(name: string) {
    validName(name);
    await logman(["delete", name]);
    return true;
  },
  isAvailable() {
    return process.platform === "win32";
  },
};
