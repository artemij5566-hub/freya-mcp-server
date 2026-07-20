import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { CONFIG } from "../core/config.js";
import { logger } from "../core/logger.js";

interface ShellSession {
  process: ChildProcess;
  cwd: string;
  lastActivity: number;
  queue: Promise<unknown>;
  active?: {
    marker: string;
    chunks: string[];
    pending: string;
    bytes: number;
    truncated: boolean;
    resolve: (result: ShellResult) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  };
}
export interface ShellResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  truncated?: boolean;
  cwd?: string;
}
class ShellManager {
  private sessions = new Map<string, ShellSession>();
  private readonly shell = process.platform === "win32" ? "powershell.exe" : "bash";
  private readonly idle = 30 * 60 * 1000;
  private readonly max = Number(process.env.SHELL_MAX_BUFFER || 8 * 1024 * 1024);
  private timer: NodeJS.Timeout;
  constructor() {
    this.timer = setInterval(() => this.cleanup(), 60_000);
    this.timer.unref();
  }
  private cleanup() {
    const now = Date.now();
    for (const [id, session] of this.sessions)
      if (now - session.lastActivity > this.idle) this.killSession(id);
  }
  private create(id: string, cwd?: string) {
    const initialCwd = cwd || CONFIG.allowedRoot;
    const proc = spawn(
      this.shell,
      process.platform === "win32" ? ["-NoLogo", "-NoProfile", "-NoExit", "-Command", "-"] : [],
      {
        cwd: initialCwd,
        env: { ...process.env },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    const session: ShellSession = {
      process: proc,
      cwd: initialCwd,
      lastActivity: Date.now(),
      queue: Promise.resolve(),
    };
    if (process.platform === "win32") {
      proc.stdin?.write(
        "$utf8 = [System.Text.UTF8Encoding]::new($false); [Console]::InputEncoding = $utf8; [Console]::OutputEncoding = $utf8; $OutputEncoding = $utf8\n",
      );
    }
    const feed = (chunk: unknown) => {
      const active = session.active;
      if (!active) return;
      active.pending += String(chunk);
      const markerAt = active.pending.indexOf(active.marker);
      if (markerAt >= 0) {
        this.append(active, active.pending.slice(0, markerAt));
        const tail = active.pending.slice(markerAt + active.marker.length);
        const match = tail.match(/^(-?\d+)\|([^\r\n]*)/);
        if (match) {
          clearTimeout(active.timer);
          session.cwd = match[2] || session.cwd;
          session.active = undefined;
          active.resolve({
            stdout: active.chunks.join("").trim(),
            stderr: "",
            exitCode: Number(match[1]),
            truncated: active.truncated,
            cwd: session.cwd,
          });
        }
        return;
      }
      const safeLength = Math.max(0, active.pending.length - active.marker.length + 1);
      if (safeLength) {
        this.append(active, active.pending.slice(0, safeLength));
        active.pending = active.pending.slice(safeLength);
      }
    };
    proc.stdout?.on("data", feed);
    proc.stderr?.on("data", feed);
    proc.on("error", (error) => {
      const active = session.active;
      if (!active) return;
      clearTimeout(active.timer);
      session.active = undefined;
      active.reject(error);
    });
    proc.on("exit", (code) => {
      if (session.active) {
        clearTimeout(session.active.timer);
        session.active.reject(new Error(`Shell exited with code ${code}`));
        session.active = undefined;
      }
      if (this.sessions.get(id) === session) this.sessions.delete(id);
    });
    this.sessions.set(id, session);
    logger.info(`Created shell session: ${id}`);
    return session;
  }
  private append(active: NonNullable<ShellSession["active"]>, text: string) {
    if (!text) return;
    active.chunks.push(text);
    active.bytes += Buffer.byteLength(text);
    while (active.bytes > this.max && active.chunks.length) {
      const first = active.chunks.shift()!;
      active.bytes -= Buffer.byteLength(first);
      active.truncated = true;
    }
  }
  private get(id: string, cwd?: string) {
    let session = this.sessions.get(id);
    if (
      session &&
      cwd &&
      path.resolve(session.cwd).toLowerCase() !== path.resolve(cwd).toLowerCase()
    ) {
      this.killSession(id);
      session = undefined;
    }
    if (!session || session.process.exitCode !== null || session.process.killed)
      session = this.create(id, cwd);
    session.lastActivity = Date.now();
    return session;
  }
  execute(
    id: string,
    command: string,
    timeout: number = CONFIG.shellTimeout,
    cwd?: string,
  ): Promise<ShellResult> {
    const key = id || "default";
    const session = this.get(key, cwd);
    const run = () => this.run(key, session, command, timeout);
    const promise = session.queue.then(run, run);
    session.queue = promise.then(
      () => undefined,
      () => undefined,
    );
    return promise;
  }
  private run(
    id: string,
    session: ShellSession,
    command: string,
    timeout: number,
  ): Promise<ShellResult> {
    if (this.sessions.get(id) !== session || session.process.exitCode !== null)
      return this.execute(id, command, timeout, session.cwd);
    return new Promise((resolve, reject) => {
      const marker = `__FREYA_${randomUUID().replace(/-/g, "")}__`;
      const timer = setTimeout(() => {
        if (session.active?.marker === marker) session.active = undefined;
        this.killSession(id);
        reject(new Error(`Command timed out after ${timeout}ms; shell terminated`));
      }, timeout);
      session.active = {
        marker,
        chunks: [],
        pending: "",
        bytes: 0,
        truncated: false,
        resolve,
        reject,
        timer,
      };
      const encodedCommand = Buffer.from(command, "utf8").toString("base64");
      const payload =
        process.platform === "win32"
          ? `$cmd=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedCommand}')); & ([ScriptBlock]::Create($cmd)) 2>&1; $c=if($null-eq$LASTEXITCODE){if($?){0}else{1}}else{$LASTEXITCODE}; Write-Output "${marker}$c|$((Get-Location).Path)"\n`
          : `{ ${command}; } 2>&1; c=$?; printf '\\n${marker}%s|%s\\n' "$c" "$PWD"\n`;
      session.process.stdin?.write(payload, (error) => {
        if (!error) return;
        clearTimeout(timer);
        session.active = undefined;
        reject(error);
      });
    });
  }
  killSession(id: string) {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    if (session.active) {
      clearTimeout(session.active.timer);
      session.active.reject(new Error("Shell session terminated"));
      session.active = undefined;
    }
    try {
      if (process.platform === "win32" && session.process.pid)
        execFileSync("taskkill", ["/PID", String(session.process.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      if (process.platform === "win32")
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      else session.process.kill("SIGKILL");
    } catch {}
    logger.info(`Killed shell session: ${id}`);
  }
  killAll() {
    for (const id of [...this.sessions.keys()]) this.killSession(id);
  }
  listSessions() {
    return [...this.sessions].map(([id, session]) => ({
      id,
      cwd: session.cwd,
      active: Boolean(session.active),
      idleMs: Date.now() - session.lastActivity,
    }));
  }
}
export const shellManager = new ShellManager();
