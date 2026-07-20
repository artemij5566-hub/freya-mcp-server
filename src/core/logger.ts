import fsp from "node:fs/promises";
import path from "node:path";
import { CONFIG } from "./config.js";
export type LogLevel = "debug" | "info" | "warn" | "error";
const LEVELS: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
class Logger {
  private file = path.resolve(process.cwd(), CONFIG.logFile);
  private level = CONFIG.logLevel;
  private max = Number(process.env.LOG_MAX_BYTES || 20 * 1024 * 1024);
  private keep = Number(process.env.LOG_BACKUP_KEEP || 10);
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private redact(meta: unknown) {
    const secretKey = /token|password|secret|authorization|cookie|api.?key/i;
    const seen = new WeakSet<object>();
    return JSON.stringify(meta, (key, value) => {
      if (secretKey.test(key)) return "[redacted]";
      if (typeof value === "string" && /^(Bearer\s+|Basic\s+|gh[pousr]_|sk-)/i.test(value))
        return "[redacted]";
      if (value && typeof value === "object") {
        if (seen.has(value)) return "[circular]";
        seen.add(value);
      }
      return value;
    });
  }
  private format(level: LogLevel, message: string, meta?: unknown) {
    const m = meta === undefined ? "" : ` ${this.redact(meta)}`;
    return `[${new Date().toISOString()}] [${level.toUpperCase()}] ${message.replace(/\r/g, "\\r").replace(/\n/g, "\\n")}${m}\n`;
  }
  private async rotate(extra: number) {
    let size = 0;
    try {
      size = (await fsp.stat(this.file)).size;
    } catch {}
    if (size + extra <= this.max) return;
    const rotated = `${this.file}.${new Date().toISOString().replace(/[:.]/g, "-")}.rotated`;
    try {
      await fsp.rename(this.file, rotated);
    } catch (e: any) {
      if (e?.code !== "ENOENT") return;
    }
    const dir = path.dirname(this.file);
    const base = path.basename(this.file);
    const files = (await fsp.readdir(dir))
      .filter((f) => f.startsWith(`${base}.`) && f.endsWith(".rotated"))
      .sort();
    await Promise.all(
      files
        .slice(0, Math.max(0, files.length - this.keep))
        .map((f) => fsp.rm(path.join(dir, f), { force: true })),
    );
  }
  private log(level: LogLevel, message: string, meta?: unknown) {
    if (LEVELS[level] < LEVELS[this.level]) return;
    const line = this.format(level, message, meta);
    if (level === "error") console.error(line.trimEnd());
    else if (level === "warn") console.warn(line.trimEnd());
    else console.log(line.trimEnd());
    if (this.closed) return;
    this.queue = this.queue
      .then(async () => {
        await this.rotate(Buffer.byteLength(line));
        await fsp.appendFile(this.file, line, "utf8");
      })
      .catch((e) => console.error("Logger write failed:", e));
  }
  debug(m: string, x?: unknown) {
    this.log("debug", m, x);
  }
  info(m: string, x?: unknown) {
    this.log("info", m, x);
  }
  warn(m: string, x?: unknown) {
    this.log("warn", m, x);
  }
  error(m: string, x?: unknown) {
    this.log("error", m, x);
  }
  tool(n: string, a: unknown, d: number) {
    this.info(`Tool: ${n}`, { args: a, durationMs: d });
  }
  async close() {
    this.closed = true;
    await this.queue;
  }
}
export const logger = new Logger();
