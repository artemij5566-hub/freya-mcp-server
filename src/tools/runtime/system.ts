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

export function registerSystemTools(runtime: any): void {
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
  // ── SYSTEM / UTILS ─────────────────────────────────────────────────────
  server.tool(
    "get_system_info",
    {},
    safe(async () => {
      const tools = [
        "git",
        "cargo",
        "rustc",
        "node",
        "npm",
        "pnpm",
        "python",
        "python3",
        "go",
        "docker",
        "make",
        "cmake",
      ];
      const availability: Record<string, boolean> = {};
      for (const t of tools) availability[t] = hasTool(t);
      return {
        content: [
          txt(
            JSON.stringify(
              {
                os: os.type(),
                platform: os.platform(),
                arch: os.arch(),
                nodeVersion: process.version,
                workspaceRoot: getRoot(),
                tools: availability,
              },
              null,
              2,
            ),
          ),
        ],
      };
    }),
  );

  server.tool(
    "check_port",
    { host: z.string().optional(), port: z.number().int() },
    safe(
      ({ host, port }: any) =>
        new Promise((resolve) => {
          const h = host || "127.0.0.1";
          const sock = net.connect({ host: h, port });
          const done = (msg: string) => {
            try {
              sock.destroy();
            } catch {}
            resolve({ content: [txt(msg)] });
          };
          sock.setTimeout(3000);
          sock.on("connect", () => done(`port ${port} on ${h} is OPEN`));
          sock.on("timeout", () => done(`port ${port} on ${h} TIMED OUT`));
          sock.on("error", () => done(`port ${port} on ${h} is CLOSED/refused`));
        }),
    ),
  );

  server.tool(
    "run_tests",
    { path: z.string().optional(), custom: z.string().optional() },
    safe(async ({ path: p, custom }: any) => {
      const workdir = p ? resolveSafe(p) : getRoot();
      let rawCmd = custom;
      if (!rawCmd) {
        if (fs.existsSync(path.join(workdir, "Cargo.toml"))) rawCmd = "cargo test 2>&1";
        else if (fs.existsSync(path.join(workdir, "package.json"))) {
          const pkg = JSON.parse(fs.readFileSync(path.join(workdir, "package.json"), "utf8"));
          rawCmd = pkg.scripts?.test ? "npm test 2>&1" : "echo 'No test script in package.json'";
        } else if (
          fs.existsSync(path.join(workdir, "pytest.ini")) ||
          fs.existsSync(path.join(workdir, "setup.py")) ||
          fs.existsSync(path.join(workdir, "pyproject.toml"))
        )
          rawCmd = "python -m pytest 2>&1";
        else rawCmd = "echo 'Could not detect project type. Use custom param.'";
      }
      const cmd = sanitizeShellCommand(rawCmd, { allowChaining: true });
      try {
        const out = execSync(cmd, {
          cwd: workdir,
          encoding: "utf8",
          maxBuffer: 8 * 1024 * 1024,
          timeout: 300000,
        });
        return { content: [txt(`✅ Tests passed\n\n${out.slice(-5000)}`)] };
      } catch (e: any) {
        const out = (e.stdout ?? "") + (e.stderr ?? "");
        return {
          content: [txt(`❌ Tests FAILED (exit ${e.status})\n\n${out.slice(-5000)}`)],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "list_processes",
    { filter: z.string().optional() },
    safe(async ({ filter }: any) => {
      const cmd = process.platform === "win32" ? "tasklist /FO CSV /NH" : "ps aux";
      const out = execSync(cmd, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
      if (filter) {
        const f = filter.toLowerCase();
        return {
          content: [
            txt(
              out
                .split(/\r?\n/)
                .filter((l) => l.toLowerCase().includes(f))
                .join("\n") || "(no matching processes)",
            ),
          ],
        };
      }
      return { content: [txt(out.slice(0, 100000))] };
    }),
  );

  server.tool(
    "open_in_default_app",
    { target: z.string() },
    safe(async ({ target }: any) => {
      if (process.platform === "win32") {
        execFileSync("cmd.exe", ["/c", "start", "", target], {
          stdio: "ignore",
          windowsHide: true,
        });
      } else if (process.platform === "darwin") {
        execFileSync("open", [target], { stdio: "ignore" });
      } else {
        execFileSync("xdg-open", [target], { stdio: "ignore" });
      }
      return { content: [txt(`Opened: ${target}`)] };
    }),
  );

  server.tool(
    "env_get",
    { key: z.string().optional() },
    safe(async ({ key }: any) => {
      if (key) return { content: [txt(`${key}=${sessionEnv[key] ?? "(not set)"}`)] };
      return { content: [txt(JSON.stringify(sessionEnv, null, 2) || "(empty)")] };
    }),
  );
  server.tool(
    "env_set",
    { key: z.string(), value: z.string() },
    safe(async ({ key, value }: any) => {
      sessionEnv[key] = value;
      return { content: [txt(`Set ${key}=${value}`)] };
    }),
  );

  server.tool(
    "watch_changes",
    {
      path: z.string().optional(),
      sinceTimestamp: z.string(),
      maxResults: z.number().int().optional(),
    },
    safe(async ({ path: p, sinceTimestamp, maxResults }: any) => {
      const abs = resolveSafe(p || ".");
      const since = Number.isNaN(+sinceTimestamp) ? Date.parse(sinceTimestamp) : +sinceTimestamp;
      if (Number.isNaN(since))
        return { content: [txt("Invalid sinceTimestamp. Use ISO string or Unix epoch ms.")] };
      const cap = maxResults ?? 200;
      const changed: string[] = [];
      await walk(abs, ignore, async (full: string, rel: string) => {
        if (changed.length >= cap) return;
        try {
          if ((await fsp.stat(full)).mtimeMs > since) changed.push(`[modified] ${rel}`);
        } catch {
          changed.push(`[deleted/unreachable] ${rel}`);
        }
      });
      return { content: [txt(changed.join("\n") || "(no changes detected)")] };
    }),
  );
}
