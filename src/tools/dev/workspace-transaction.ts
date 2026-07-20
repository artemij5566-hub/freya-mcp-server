import fsp from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

export interface FileChange {
  path: string;
  content: string;
  expectedHash?: string;
}
export interface ValidationStep {
  name: string;
  command: string;
  timeoutMs?: number;
}
export interface StepResult {
  name: string;
  command: string;
  exitCode: number | null;
  durationMs: number;
  output: string;
  truncated: boolean;
}
export interface TransactionResult {
  id: string;
  committed: boolean;
  rolledBack: boolean;
  changedFiles: string[];
  steps: StepResult[];
  error?: string;
}

const MAX_FILES = Number(process.env.TRANSACTION_MAX_FILES || 200);
const MAX_BYTES = Number(process.env.TRANSACTION_MAX_BYTES || 64 * 1024 * 1024);
const MAX_OUTPUT = Number(process.env.VALIDATION_MAX_OUTPUT || 2 * 1024 * 1024);
const locks = new Map<string, Promise<unknown>>();
const hash = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

async function lock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) || Promise.resolve();
  const current = previous.then(fn, fn);
  const tail = current.then(
    () => undefined,
    () => undefined,
  );
  locks.set(key, tail);
  try {
    return await current;
  } finally {
    if (locks.get(key) === tail) locks.delete(key);
  }
}

async function runStep(step: ValidationStep, cwd: string): Promise<StepResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(step.command, {
      cwd,
      shell: true,
      windowsHide: true,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let truncated = false;
    const append = (chunk: unknown) => {
      output += String(chunk);
      if (output.length > MAX_OUTPUT) {
        output = `[earlier output truncated]\n${output.slice(-MAX_OUTPUT)}`;
        truncated = true;
      }
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const timer = setTimeout(
      () => {
        if (process.platform === "win32" && child.pid)
          spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
        else child.kill("SIGKILL");
      },
      step.timeoutMs || 15 * 60 * 1000,
    );
    child.once("error", (error) => {
      clearTimeout(timer);
      append(error.stack || error.message);
      resolve({
        name: step.name,
        command: step.command,
        exitCode: null,
        durationMs: Date.now() - started,
        output,
        truncated,
      });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({
        name: step.name,
        command: step.command,
        exitCode: code,
        durationMs: Date.now() - started,
        output,
        truncated,
      });
    });
  });
}

export const workspaceTransaction = {
  async execute(
    root: string,
    changes: FileChange[],
    steps: ValidationStep[],
  ): Promise<TransactionResult> {
    if (!changes.length) throw new Error("Transaction requires at least one file change");
    if (changes.length > MAX_FILES)
      throw new Error(`Too many files (${changes.length} > ${MAX_FILES})`);
    const total = changes.reduce((sum, f) => sum + Buffer.byteLength(f.content), 0);
    if (total > MAX_BYTES) throw new Error(`Transaction content exceeds ${MAX_BYTES} bytes`);
    const canonical = changes.map((f) => path.resolve(f.path));
    if (new Set(canonical.map((p) => p.toLowerCase())).size !== canonical.length)
      throw new Error("Duplicate transaction target");
    for (const target of canonical) {
      const rel = path.relative(root, target);
      if (rel.startsWith("..") || path.isAbsolute(rel))
        throw new Error(`Target escapes root: ${target}`);
    }

    return lock(path.resolve(root).toLowerCase(), async () => {
      const id = randomUUID();
      const journalDir = path.join(root, ".mcp_backup", "transactions", id);
      const records: Array<{ target: string; existed: boolean; backup?: string; temp: string }> =
        [];
      const results: StepResult[] = [];
      let committed = false;
      try {
        await fsp.mkdir(journalDir, { recursive: true });
        for (let i = 0; i < changes.length; i++) {
          const change = changes[i];
          const target = canonical[i];
          let existing: Buffer | null = null;
          try {
            existing = await fsp.readFile(target);
          } catch (e: any) {
            if (e?.code !== "ENOENT") throw e;
          }
          if (change.expectedHash && (!existing || hash(existing) !== change.expectedHash))
            throw new Error(`CONFLICT: ${change.path} hash differs from expected`);
          const backup = existing ? path.join(journalDir, `${i}.bak`) : undefined;
          if (backup && existing) await fsp.writeFile(backup, existing);
          await fsp.mkdir(path.dirname(target), { recursive: true });
          const temp = `${target}.freya-${id}.tmp`;
          await fsp.writeFile(temp, change.content, "utf8");
          records.push({ target, existed: existing !== null, backup, temp });
        }
        for (const r of records) {
          if (r.existed) await fsp.rm(r.target, { force: true });
          await fsp.rename(r.temp, r.target);
        }
        for (const step of steps) {
          const result = await runStep(step, root);
          results.push(result);
          if (result.exitCode !== 0)
            throw new Error(`Validation failed: ${step.name} (exit ${result.exitCode})`);
        }
        committed = true;
        await fsp.rm(journalDir, { recursive: true, force: true });
        return { id, committed: true, rolledBack: false, changedFiles: canonical, steps: results };
      } catch (error: any) {
        for (const r of [...records].reverse()) {
          await fsp.rm(r.temp, { force: true }).catch(() => {});
          if (r.backup) {
            await fsp.mkdir(path.dirname(r.target), { recursive: true });
            await fsp.copyFile(r.backup, r.target).catch(() => {});
          } else if (!r.existed)
            await fsp.rm(r.target, { force: true, recursive: true }).catch(() => {});
        }
        await fsp.rm(journalDir, { recursive: true, force: true }).catch(() => {});
        return {
          id,
          committed,
          rolledBack: true,
          changedFiles: canonical,
          steps: results,
          error: error?.message || String(error),
        };
      }
    });
  },
};
