import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { logger } from "../../core/logger.js";
let addonPath: string | null = null;
function paths() {
  const d = dirname(fileURLToPath(import.meta.url));
  return [
    join(d, "..", "..", "..", "native", "memscan.node"),
    join(d, "..", "..", "native", "memscan.node"),
    join(process.cwd(), "native", "memscan.node"),
  ];
}
export function ensureNative(): boolean {
  if (addonPath) return true;
  for (const p of paths())
    if (existsSync(p)) {
      addonPath = p;
      logger.info(`Native memory scanner available at ${p}`);
      return true;
    }
  return false;
}
export function isNativeAvailable() {
  return ensureNative();
}
const WORKER = `const {parentPort,workerData}=require('node:worker_threads');try{const a=require(workerData.path);const x=workerData.op==='scan'?a.scan(workerData.pid,Buffer.from(workerData.pattern),workerData.mask,workerData.max):a.read(workerData.pid,workerData.address,workerData.size);parentPort.postMessage({ok:true,value:Buffer.isBuffer(x)?{buffer:x}:x});}catch(e){parentPort.postMessage({ok:false,error:e&&e.message||String(e)});}`;
function run<T>(data: Record<string, unknown>): Promise<T> {
  if (!ensureNative() || !addonPath) return Promise.reject(new Error("Native addon unavailable"));
  return new Promise((resolve, reject) => {
    const w = new Worker(WORKER, { eval: true, workerData: { ...data, path: addonPath } });
    const timer = setTimeout(
      () => {
        void w.terminate();
        reject(new Error("Native worker timed out"));
      },
      Number(process.env.NATIVE_SCAN_TIMEOUT || 300000),
    );
    w.once("message", (m) => {
      clearTimeout(timer);
      void w.terminate();
      m.ok
        ? resolve((m.value?.buffer ? Buffer.from(m.value.buffer) : m.value) as T)
        : reject(new Error(m.error));
    });
    w.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}
export const nativeScanner = {
  scan(pid: number, pattern: Buffer, mask: string, maxResults: number) {
    return run<string[]>({ op: "scan", pid, pattern: [...pattern], mask, max: maxResults });
  },
  read(pid: number, address: string, size: number) {
    return run<Buffer | null>({ op: "read", pid, address, size });
  },
};
