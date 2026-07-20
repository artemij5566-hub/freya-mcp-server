import { spawn, type ChildProcess } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { permission } from "../../core/permission.js";
import { artifactStore } from "../../core/artifact-store.js";
import { taskStore, type Task } from "../../core/sqlite-store.js";
import { parseDiagnostics, spawnCommand } from "../../utils/windows-runner.js";

const DEFAULT_TIMEOUT = Number(process.env.TASK_TIMEOUT || 30 * 60 * 1000);
const MAX_OUTPUT = Number(process.env.TASK_MAX_OUTPUT || 4 * 1024 * 1024);
const LOG_ROOT = path.resolve(process.env.FREYA_JOB_LOG_DIR || ".mcp_jobs");
const running = new Map<
  string,
  { child: ChildProcess; timer: NodeJS.Timeout; finalized: boolean }
>();
const starting = new Map<string, Promise<(Task & { logBytes?: number }) | null>>();

function cap(current: string, chunk: unknown) {
  const next = current + String(chunk);
  return Buffer.byteLength(next) > MAX_OUTPUT
    ? `[earlier output truncated]\n${next.slice(-MAX_OUTPUT)}`
    : next;
}
function logPath(id: string) {
  return path.join(LOG_ROOT, `${id.replace(/[^a-zA-Z0-9_-]/g, "_")}.log`);
}
async function appendLog(id: string, chunk: unknown) {
  await fsp.mkdir(LOG_ROOT, { recursive: true });
  await fsp.appendFile(logPath(id), String(chunk), "utf8");
}
function killTree(child: ChildProcess) {
  try {
    if (process.platform === "win32" && child.pid)
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    else child.kill("SIGKILL");
  } catch {}
}
async function enrich(task: Task | null) {
  if (!task) return null;
  const stat = await fsp.stat(logPath(task.id)).catch(() => null);
  return { ...task, logBytes: stat?.size || 0 };
}

async function recoverOrphan(task: Task | null): Promise<Task | null> {
  if (!task || task.status !== "running" || running.has(task.id)) return task;
  const error = cap(task.error || "", "\nServer restarted while job was running");
  const recovered = taskStore.update(task.id, {
    status: "interrupted",
    error,
    pid: undefined,
  });
  await appendLog(task.id, `\n[job interrupted by restart ${new Date().toISOString()}]\n`);
  return recovered;
}

export const taskManager = {
  create(
    name: string,
    command?: string,
    options: { cwd?: string; timeoutMs?: number } = {},
  ): Promise<Task> {
    return Promise.resolve(taskStore.create(name, command, options));
  },
  async start(id: string, resume = false): Promise<(Task & { logBytes?: number }) | null> {
    const activeStart = starting.get(id);
    if (activeStart) return activeStart;
    const operation = this.startUnlocked(id, resume);
    starting.set(id, operation);
    try {
      return await operation;
    } finally {
      if (starting.get(id) === operation) starting.delete(id);
    }
  },
  async startUnlocked(id: string, resume = false): Promise<(Task & { logBytes?: number }) | null> {
    if (running.has(id)) return this.status(id);
    const original = taskStore.get(id);
    if (!original?.command || original.status === "running") return null;
    if (!resume && !["pending", "interrupted"].includes(original.status)) return null;
    const safe = permission.sanitizeShellCommand(original.command, { allowChaining: true });
    await fsp.mkdir(LOG_ROOT, { recursive: true });
    if (!resume) await fsp.writeFile(logPath(id), "", "utf8");
    else await appendLog(id, `\n\n[resumed ${new Date().toISOString()}]\n`);
    const child = spawnCommand(safe, {
      cwd: original.cwd || process.cwd(),
      env: { ...process.env },
    });
    let output = resume ? original.output || "" : "";
    let error = "";
    let writeQueue = Promise.resolve();
    const record = (stream: "stdout" | "stderr", data: unknown) => {
      const text = String(data);
      if (stream === "stdout") output = cap(output, text);
      else error = cap(error, text);
      writeQueue = writeQueue.then(() =>
        appendLog(id, stream === "stderr" ? `[stderr] ${text}` : text),
      );
      taskStore.update(id, { output, error });
    };
    child.stdout?.on("data", (data) => record("stdout", data));
    child.stderr?.on("data", (data) => record("stderr", data));
    const timeoutMs = original.timeoutMs ?? DEFAULT_TIMEOUT;
    const rec = { child, timer: null as unknown as NodeJS.Timeout, finalized: false };
    const finalize = async (status: Task["status"], extra: Partial<Task> = {}) => {
      if (rec.finalized) return;
      rec.finalized = true;
      clearTimeout(rec.timer);
      await writeQueue;
      const footer = `\n[job ${status} ${new Date().toISOString()}${extra.exitCode == null ? "" : ` exit=${extra.exitCode}`}]\n`;
      await appendLog(id, footer);
      const fullLog = await fsp.readFile(logPath(id), "utf8").catch(() => output + error);
      const artifact = await artifactStore
        .save(`job-${id}.log`, fullLog, "text/plain")
        .catch(() => null);
      const artifactNote = artifact ? `\n[artifact ${artifact.id}, ${artifact.bytes} bytes]` : "";
      const diagnostics = parseDiagnostics(`${output}\n${error}`);
      const diagnosticNote = diagnostics.length
        ? `\n[diagnostics ${JSON.stringify(diagnostics.slice(0, 100))}]`
        : "";
      taskStore.update(id, {
        status,
        output: cap(output, artifactNote + diagnosticNote),
        error,
        pid: undefined,
        ...extra,
      });
      running.delete(id);
    };
    rec.timer = setTimeout(() => {
      void finalize("failed", { error: cap(error, `\nTimed out after ${timeoutMs}ms`) });
      killTree(child);
    }, timeoutMs);
    rec.timer.unref();
    running.set(id, rec);
    child.once("error", (event) => void finalize("failed", { error: cap(error, event.message) }));
    child.once(
      "close",
      (code) => void finalize(code === 0 ? "completed" : "failed", { exitCode: code ?? null }),
    );
    return enrich(
      taskStore.update(id, { status: "running", pid: child.pid, output, error, exitCode: null }),
    );
  },
  async resume(id: string) {
    const task = taskStore.get(id);
    if (!task || !["interrupted", "failed", "cancelled"].includes(task.status)) return null;
    return this.start(id, true);
  },
  async stop(id: string): Promise<boolean> {
    const rec = running.get(id);
    if (!rec) return false;
    if (!rec.finalized) {
      rec.finalized = true;
      clearTimeout(rec.timer);
      running.delete(id);
      taskStore.update(id, { status: "cancelled", pid: undefined });
      await appendLog(id, `\n[job cancelled ${new Date().toISOString()}]\n`);
      killTree(rec.child);
    }
    return true;
  },
  async tail(id: string, offset = 0, length = 64 * 1024) {
    const task = taskStore.get(id);
    if (!task) return null;
    const file = await fsp.open(logPath(id), "r").catch(() => null);
    if (!file) return { task: await enrich(task), offset: 0, nextOffset: 0, eof: true, data: "" };
    try {
      const stat = await file.stat();
      const start = Math.min(Math.max(0, offset), stat.size);
      const size = Math.min(Math.max(1, length), 1024 * 1024, stat.size - start);
      const buffer = Buffer.alloc(size);
      if (size) await file.read(buffer, 0, size, start);
      return {
        task: await enrich(taskStore.get(id)),
        offset: start,
        nextOffset: start + size,
        eof: start + size >= stat.size,
        data: buffer.toString("utf8"),
      };
    } finally {
      await file.close();
    }
  },
  async wait(id: string, timeoutMs = 30_000, pollMs = 200) {
    const deadline = Date.now() + Math.min(timeoutMs, 10 * 60 * 1000);
    while (Date.now() < deadline) {
      const task = await recoverOrphan(taskStore.get(id));
      if (!task || task.status !== "running") return enrich(task);
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    return enrich(await recoverOrphan(taskStore.get(id)));
  },
  async status(id: string) {
    return enrich(await recoverOrphan(taskStore.get(id)));
  },
  async list() {
    return Promise.all(taskStore.list().map(async (task) => enrich(await recoverOrphan(task))));
  },
  async delete(id: string): Promise<boolean> {
    if (running.has(id)) await this.stop(id);
    const task = taskStore.get(id);
    const artifactIds = [...(task?.output || "").matchAll(/\[artifact ([a-f0-9-]{36}),/gi)].map(
      (match) => match[1],
    );
    await Promise.all(artifactIds.map((artifactId) => artifactStore.delete(artifactId)));
    await fsp.rm(logPath(id), { force: true }).catch(() => {});
    const deleted = taskStore.delete(id);
    if (process.platform === "win32") await new Promise((resolve) => setTimeout(resolve, 100));
    return deleted;
  },
  async clear(): Promise<number> {
    for (const id of [...running.keys()]) await this.stop(id);
    const artifactIds = taskStore
      .list()
      .flatMap((task) =>
        [...(task.output || "").matchAll(/\[artifact ([a-f0-9-]{36}),/gi)].map((match) => match[1]),
      );
    await Promise.all(artifactIds.map((artifactId) => artifactStore.delete(artifactId)));
    await fsp.rm(LOG_ROOT, { recursive: true, force: true }).catch(() => {});
    return taskStore.clear();
  },
  shutdown(): void {
    for (const [id, rec] of running)
      if (!rec.finalized) {
        rec.finalized = true;
        clearTimeout(rec.timer);
        taskStore.update(id, {
          status: "interrupted",
          pid: undefined,
          error: cap(taskStore.get(id)?.error || "", "\nServer shutdown"),
        });
        void appendLog(id, `\n[job interrupted by shutdown ${new Date().toISOString()}]\n`);
        killTree(rec.child);
      }
    running.clear();
  },
  isAvailable(): boolean {
    return true;
  },
};
