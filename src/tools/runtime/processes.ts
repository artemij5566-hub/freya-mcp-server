import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { execSync, execFileSync, spawn } from "node:child_process";
import { z } from "zod";
import { fileCache } from "../../core/cache.js";
import { sanitizeShellCommand } from "../../core/permission.js";
import { artifactStore } from "../../core/artifact-store.js";

export function registerProcessTools(runtime: any): void {
  const {
    ctx,
    ignore,
    procs,
    appendLog,
    killProc,
    txt,
    safe,
    globToRegex,
    walk,
    readCached,
    parseUnifiedDiff,
    similarity,
    stripHtml,
    hasTool,
    getBrowserSession,
    getPage,
    browserSessions,
  } = runtime;
  const { server, resolveSafe, getRoot, backupIfExists, sessionEnv, browserPath, sessionId } = ctx;
  // ── BACKGROUND PROCESSES ───────────────────────────────────────────────
  server.tool(
    "spawn_background_process",
    { id: z.string(), command: z.string() },
    safe(async ({ id, command }: any) => {
      if (procs.has(id)) throw new Error(`Process id '${id}' already running`);
      const safeCmd = sanitizeShellCommand(command, { allowChaining: true });
      const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
      const shellArgs = process.platform === "win32" ? ["/c", safeCmd] : ["-c", safeCmd];
      const child = spawn(shell, shellArgs, {
        cwd: getRoot(),
        env: { ...process.env, ...sessionEnv },
        stdio: "pipe",
        windowsHide: true,
      });
      const rec = { child, logs: [] as string[] };
      procs.set(id, rec);
      child.on("error", (e) => appendLog(id, `\n[spawn error] ${e.message}`));
      child.stdout?.on("data", (d) => appendLog(id, d.toString()));
      child.stderr?.on("data", (d) => appendLog(id, d.toString()));
      child.on("exit", (code, signal) =>
        appendLog(id, `\n[process ${id} exited code=${code ?? "null"} signal=${signal ?? "null"}]`),
      );
      return { content: [txt(`Started background process '${id}' (pid ${child.pid})`)] };
    }),
  );

  server.tool(
    "read_background_logs",
    { id: z.string(), lines: z.number().int().optional() },
    safe(async ({ id, lines }: any) => {
      const p = procs.get(id);
      if (!p) throw new Error(`No background process with id '${id}'`);
      return { content: [txt(p.logs.slice(-(lines ?? 200)).join("\n") || "(no output yet)")] };
    }),
  );

  server.tool(
    "kill_process",
    { id: z.string() },
    safe(async ({ id }: any) => {
      if (!killProc(id)) throw new Error(`No background process with id '${id}'`);
      return { content: [txt(`Killed process '${id}'`)] };
    }),
  );

  server.tool(
    "send_input_to_process",
    { id: z.string(), text: z.string() },
    safe(async ({ id, text }: any) => {
      const p = procs.get(id);
      if (!p) throw new Error(`No background process with id '${id}'`);
      if (!p.child.stdin) throw new Error("This process has no stdin stream");
      p.child.stdin.write(text);
      appendLog(id, `\n[input sent] ${text.replace(/\r?\n/g, " ")}`);
      return { content: [txt(`Sent ${Buffer.byteLength(text)} bytes to '${id}'`)] };
    }),
  );
}
