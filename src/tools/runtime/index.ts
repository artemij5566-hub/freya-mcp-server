/**
 * Runtime tool infrastructure shared by focused V2 registration modules. */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { exec, execSync, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { fileCache } from "../../core/cache.js";
import { logger } from "../../core/logger.js";
import { sanitizeShellCommand } from "../../core/permission.js";
import { browserRegistry } from "../../core/browser-registry.js";
import { artifactStore } from "../../core/artifact-store.js";

export interface RuntimeToolContext {
  server: McpServer;
  resolveSafe: (p: string) => string;
  getRoot: () => string;
  setRoot: (p: string) => void;
  backupIfExists: (abs: string) => Promise<void>;
  sessionEnv: Record<string, string>;
  browserPath: string;
  ignore: Set<string>;
  sessionId: string;
}

function txt(s: string) {
  return { type: "text" as const, text: s };
}

function safe<T extends Record<string, any>>(fn: (args: T) => Promise<any>) {
  return async (args: T) => {
    try {
      return await fn(args);
    } catch (e: any) {
      return { content: [txt(`ERROR: ${e?.message ?? String(e)}`)], isError: true };
    }
  };
}

// ── shared mutable state ──────────────────────────────────────────────────
interface BrowserSession {
  browser: any;
  context: any;
  pages: Map<string, any>;
  activeId: string;
  tracing: boolean;
  consoleLogs: Array<{ type: string; text: string; at: string; url?: string }>;
  networkLogs: Array<{
    method: string;
    url: string;
    status?: number;
    resourceType?: string;
    failed?: string;
    at: string;
  }>;
}
const browserSessions = new Map<string, BrowserSession>();

// ── file helpers ──────────────────────────────────────────────────────────
const IGNORE_DEFAULT = new Set([
  ".git",
  "target",
  "node_modules",
  ".DS_Store",
  ".mcp_backup",
  ".mcp_memory",
  "dist",
  "build",
  ".next",
  "out",
  "vendor",
  ".venv",
  "__pycache__",
]);

function globToRegex(pattern: string): RegExp {
  const p = pattern.replace(/\\/g, "/");
  let re = "";
  let i = 0;
  while (i < p.length) {
    const c = p[i];
    if (c === "*") {
      if (p[i + 1] === "*") {
        if (p[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i++;
      }
    } else if (c === "?") {
      re += "[^/]";
      i++;
    } else if ("[{()^$|".includes(c)) {
      re += `\\${c}`;
      i++;
    } else if (c === "]") {
      re += "\\]";
      i++;
    } else {
      re += c;
      i++;
    }
  }
  return new RegExp(`^${re}$`, "i");
}

const WALK_CONCURRENCY = 64;
let _walkActive = 0;
const _walkQueue: (() => void)[] = [];
function walkAcquire(): Promise<void> {
  if (_walkActive < WALK_CONCURRENCY) {
    _walkActive++;
    return Promise.resolve();
  }
  return new Promise((resolve) =>
    _walkQueue.push(() => {
      _walkActive++;
      resolve();
    }),
  );
}
function walkRelease() {
  _walkActive--;
  const next = _walkQueue.shift();
  if (next) next();
}

async function walk(
  root: string,
  ignore: Set<string>,
  onFile: (full: string, rel: string) => void | Promise<void>,
  base: string = root,
): Promise<void> {
  await walkAcquire();
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    walkRelease();
    return;
  }
  walkRelease();
  const tasks: Promise<void>[] = [];
  for (const e of entries) {
    if (ignore.has(e.name)) continue;
    const full = path.join(root, e.name);
    const rel = path.relative(base, full).split(path.sep).join("/");
    if (e.isDirectory()) tasks.push(walk(full, ignore, onFile, base));
    else tasks.push(Promise.resolve(onFile(full, rel)));
  }
  await Promise.all(tasks);
}

async function readCached(abs: string): Promise<{ data: string; isText: boolean }> {
  const cached = fileCache.get<string>(abs);
  if (cached) return { data: cached, isText: true };
  const buf = await fsp.readFile(abs);
  const isText = !buf.includes(0);
  const data = isText ? buf.toString("utf8") : "";
  fileCache.set(abs, data);
  return { data, isText };
}

// ── unified diff applier ──────────────────────────────────────────────────
interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  body: string[];
}
interface FileDiff {
  target: string;
  deleted: boolean;
  added: boolean;
  hunks: Hunk[];
}

function parseUnifiedDiff(diff: string): FileDiff[] {
  const lines = diff.split(/\r?\n/);
  const files: FileDiff[] = [];
  let cur: FileDiff | null = null;
  let curHunk: Hunk | null = null;
  const pushHunk = () => {
    if (cur && curHunk) cur.hunks.push(curHunk);
    curHunk = null;
  };
  const pushFile = () => {
    pushHunk();
    if (cur) files.push(cur);
    cur = null;
  };
  for (const line of lines) {
    const h = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (h) {
      if (!cur) cur = { target: "", deleted: false, added: false, hunks: [] };
      pushHunk();
      curHunk = {
        oldStart: +h[1],
        oldLines: h[2] !== undefined ? +h[2] : 1,
        newStart: +h[3],
        newLines: h[4] !== undefined ? +h[4] : 1,
        body: [],
      };
      continue;
    }
    if (line.startsWith("--- ")) {
      pushFile();
      const p = line.slice(4).replace(/^a\//, "").trim();
      cur = {
        target: p === "/dev/null" ? "" : p,
        deleted: false,
        added: p === "/dev/null",
        hunks: [],
      };
      continue;
    }
    if (line.startsWith("+++ ")) {
      if (!cur) cur = { target: "", deleted: false, added: false, hunks: [] };
      const p = line.slice(4).replace(/^b\//, "").trim();
      if (p === "/dev/null") cur.deleted = true;
      else cur.target = p;
      continue;
    }
    if (line.startsWith("Index: ")) {
      pushFile();
      cur = { target: line.slice(7).trim(), deleted: false, added: false, hunks: [] };
      continue;
    }
    if (line.startsWith("diff --git")) {
      pushFile();
      cur = { target: "", deleted: false, added: false, hunks: [] };
      continue;
    }
    if (
      curHunk &&
      (line.startsWith(" ") ||
        line.startsWith("+") ||
        line.startsWith("-") ||
        line.startsWith("\\"))
    ) {
      curHunk.body.push(line);
    }
  }
  pushFile();
  return files.filter((f) => f.target && f.hunks.length > 0);
}

function norm(s: string): string {
  return s.trimEnd().replace(/\t/g, "  ");
}
function fuzzyMatch(result: string[], required: string[], start: number, end: number): number {
  for (let p = start; p <= end && p + required.length <= result.length; p++) {
    let ok = true;
    for (let k = 0; k < required.length && ok; k++) {
      const a = norm(result[p + k]);
      const b = norm(required[k]);
      if (a !== b && a.trim() !== b.trim() && a.replace(/\s+/g, "") !== b.replace(/\s+/g, ""))
        ok = false;
    }
    if (ok) return p;
  }
  return -1;
}

function applyUnifiedDiff(
  root: string,
  diff: string,
  resolveSafe: (p: string) => string,
): string[] {
  const patches = parseUnifiedDiff(diff);
  const report: string[] = [];
  for (const f of patches) {
    const abs = resolveSafe(path.resolve(root, f.target));
    try {
      if (f.deleted) {
        if (fs.existsSync(abs)) {
          fs.rmSync(abs, { recursive: true, force: true });
          report.push(`[deleted] ${abs}`);
        } else report.push(`[error] delete target missing: ${abs}`);
        continue;
      }
      const exists = fs.existsSync(abs);
      const originalText = exists ? fs.readFileSync(abs, "utf8") : "";
      const original = originalText.split(/\r?\n/);
      let result = original;
      let offset = 0;
      for (const h of f.hunks) {
        const required = h.body.filter((l) => l[0] === " " || l[0] === "-").map((l) => l.slice(1));
        const expected = h.oldStart - 1 + offset;
        const fuzz = 60;
        let pos = fuzzyMatch(
          result,
          required,
          Math.max(0, expected - fuzz),
          Math.min(expected + fuzz, result.length - required.length),
        );
        if (pos < 0) pos = fuzzyMatch(result, required, 0, result.length - required.length);
        if (pos < 0) {
          let best = 0;
          let bestScore = -1;
          for (let p = 0; p + required.length <= result.length; p++) {
            let score = 0;
            for (let k = 0; k < required.length; k++)
              if (norm(result[p + k]).trim() === norm(required[k]).trim()) score++;
            if (score > bestScore) {
              bestScore = score;
              best = p;
            }
          }
          const ctx = result
            .slice(Math.max(0, best - 2), Math.min(best + 5, result.length))
            .join("\n  ");
          throw new Error(
            `hunk near line ${h.oldStart} not found (${bestScore}/${required.length} matched near line ${best + 1}). Context:\n  ${ctx}`,
          );
        }
        const replacement = h.body
          .filter((l) => l[0] === " " || l[0] === "+")
          .map((l) => l.slice(1));
        result = [...result.slice(0, pos), ...replacement, ...result.slice(pos + required.length)];
        const added = h.body.filter((l) => l[0] === "+").length;
        const removed = h.body.filter((l) => l[0] === "-").length;
        offset += added - removed;
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const eol = originalText.includes("\r\n") ? "\r\n" : "\n";
      const temp = `${abs}.freya-patch-${process.pid}-${Date.now()}.tmp`;
      fs.writeFileSync(temp, result.join(eol), "utf8");
      fs.renameSync(temp, abs);
      fileCache.invalidate(abs);
      report.push(`[${exists ? "patched" : "created"}] ${abs} (${result.length} lines)`);
    } catch (e: any) {
      report.push(`[error] ${abs}: ${e.message}`);
    }
  }
  return report;
}

function similarity(a: string, b: string): number {
  const at = a.toLowerCase().replace(/\s+/g, " ").trim().split(" ");
  const bt = b.toLowerCase().replace(/\s+/g, " ").trim().split(" ");
  if (!at.length || !bt.length) return 0;
  const setB = new Set(bt);
  const setA = new Set(at);
  let common = 0;
  for (const t of setA) if (setB.has(t)) common++;
  const bigram = (s: string): Set<string> => {
    const r = new Set<string>();
    for (let i = 0; i < s.length - 1; i++) r.add(s.slice(i, i + 2));
    return r;
  };
  const ab = bigram(a.toLowerCase());
  const bb = bigram(b.toLowerCase());
  let bc = 0;
  for (const t of ab) if (bb.has(t)) bc++;
  const bigramSim = (bc * 2) / (ab.size + bb.size || 1);
  const wordSim = common / Math.max(setA.size, setB.size);
  return Math.max(wordSim, bigramSim);
}

function stripHtml(html: string): string {
  let s = html.replace(/<script[\s\S]*?<\/script>/gi, " ");
  s = s.replace(/<style[\s\S]*?<\/style>/gi, " ");
  s = s.replace(/<head[\s\S]*?<\/head>/gi, " ");
  s = s.replace(/<[^>]+>/g, " ");
  s = s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
  return s
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

function hasTool(name: string): boolean {
  try {
    const cmd = process.platform === "win32" ? `where ${name}` : `command -v ${name}`;
    execSync(cmd, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function capBrowserLog<T>(items: T[], item: T, limit = 2000) {
  items.push(item);
  if (items.length > limit) items.splice(0, items.length - limit);
}
function attachBrowserPage(session: BrowserSession, page: any): string {
  for (const [id, known] of session.pages) if (known === page) return id;
  const id = randomUUID();
  session.pages.set(id, page);
  page.on("console", (message: any) =>
    capBrowserLog(session.consoleLogs, {
      type: message.type(),
      text: message.text(),
      at: new Date().toISOString(),
      url: page.url(),
    }),
  );
  page.on("pageerror", (error: Error) =>
    capBrowserLog(session.consoleLogs, {
      type: "pageerror",
      text: error.message,
      at: new Date().toISOString(),
      url: page.url(),
    }),
  );
  page.on("response", (response: any) =>
    capBrowserLog(session.networkLogs, {
      method: response.request().method(),
      url: response.url(),
      status: response.status(),
      resourceType: response.request().resourceType(),
      at: new Date().toISOString(),
    }),
  );
  page.on("requestfailed", (request: any) =>
    capBrowserLog(session.networkLogs, {
      method: request.method(),
      url: request.url(),
      resourceType: request.resourceType(),
      failed: request.failure()?.errorText || "request failed",
      at: new Date().toISOString(),
    }),
  );
  page.once("close", () => {
    session.pages.delete(id);
    if (session.activeId === id) session.activeId = session.pages.keys().next().value || "";
  });
  return id;
}
async function getBrowserSession(browserPath: string, sessionId: string): Promise<BrowserSession> {
  let session = browserSessions.get(sessionId);
  if (session) {
    const pages = session.context.pages().filter((page: any) => !page.isClosed());
    for (const page of pages) attachBrowserPage(session, page);
    if (pages.length) {
      if (!session.pages.has(session.activeId))
        session.activeId = attachBrowserPage(session, pages[0]);
      return session;
    }
    await session.context.close().catch(() => {});
    await session.browser?.close().catch(() => {});
    browserSessions.delete(sessionId);
  }
  const pw = await import("playwright");
  const selected = browserRegistry.launchOptions();
  const executablePath = browserPath || selected.executablePath;
  const browserType = selected.engine === "firefox" ? pw.firefox : pw.chromium;
  const chromiumArgs = [
    "--disable-blink-features=AutomationControlled",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate,MediaRouter,OptimizationHints",
  ];
  let browser: any;
  let context: any;
  const launchIsolated = async () => {
    const isolatedBrowser = await browserType.launch({
      executablePath,
      headless: selected.headless,
      args: selected.engine === "chromium" ? chromiumArgs : [],
    });
    const isolatedContext = await isolatedBrowser.newContext({
      acceptDownloads: true,
      viewport: selected.viewport,
      serviceWorkers: "allow",
      ignoreHTTPSErrors: selected.ignoreHTTPSErrors,
    });
    return { isolatedBrowser, isolatedContext };
  };
  if (selected.useProfile && selected.profilePath) {
    try {
      context = await browserType.launchPersistentContext(selected.profilePath, {
        executablePath,
        headless: false,
        acceptDownloads: true,
        args: selected.engine === "chromium" ? chromiumArgs : [],
        viewport: null,
      });
      browser = context.browser();
    } catch (error: any) {
      logger.warn(
        `Browser profile unavailable, falling back to isolated context: ${error?.message || error}`,
      );
      const isolated = await launchIsolated();
      browser = isolated.isolatedBrowser;
      context = isolated.isolatedContext;
    }
  } else {
    const isolated = await launchIsolated();
    browser = isolated.isolatedBrowser;
    context = isolated.isolatedContext;
  }
  session = {
    browser,
    context,
    pages: new Map(),
    activeId: "",
    tracing: false,
    consoleLogs: [],
    networkLogs: [],
  };
  browserSessions.set(sessionId, session);
  context.on("page", (page: any) => {
    const id = attachBrowserPage(session!, page);
    session!.activeId = id;
  });
  const page = context.pages()[0] || (await context.newPage());
  session.activeId = attachBrowserPage(session, page);
  return session;
}
async function getPage(browserPath: string, sessionId: string): Promise<any> {
  const session = await getBrowserSession(browserPath, sessionId);
  let page = session.pages.get(session.activeId);
  if (!page || page.isClosed()) {
    page =
      session.context.pages().find((candidate: any) => !candidate.isClosed()) ||
      (await session.context.newPage());
    session.activeId = attachBrowserPage(session, page);
  }
  return page;
}

import { registerPatchTools } from "./patch.js";
import { registerSearchTools } from "./search.js";
import { registerProcessTools } from "./processes.js";
import { registerWebTools } from "./web.js";
import { registerGitTools } from "./git.js";
import { registerBrowserTools } from "./browser.js";
import { registerSystemTools } from "./system.js";
import { registerArchiveTools } from "./archive.js";
import { registerMediaDatabaseTools } from "./media-db.js";
import { registerAdvancedTools } from "./advanced.js";

export function registerRuntimeTools(ctx: RuntimeToolContext): () => Promise<void> {
  const { server, resolveSafe, getRoot, backupIfExists, sessionEnv, browserPath, sessionId } = ctx;
  const ignore = ctx.ignore.size ? ctx.ignore : IGNORE_DEFAULT;
  const procs = new Map<string, { child: ChildProcess; logs: string[] }>();
  const appendLog = (id: string, chunk: string) => {
    const p = procs.get(id);
    if (!p) return;
    p.logs.push(...chunk.split(/\r?\n/));
    if (p.logs.length > 3000) p.logs = p.logs.slice(-3000);
  };
  const killProc = (id: string) => {
    const p = procs.get(id);
    if (!p) return false;
    try {
      if (process.platform === "win32" && p.child.pid)
        spawn("taskkill", ["/PID", String(p.child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      else p.child.kill("SIGKILL");
    } catch {}
    procs.delete(id);
    return true;
  };

  const runtime = {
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
    attachBrowserPage,
    browserSessions,
  };
  registerPatchTools(runtime);
  registerSearchTools(runtime);
  registerProcessTools(runtime);
  registerWebTools(runtime);
  registerGitTools(runtime);
  registerBrowserTools(runtime);
  registerSystemTools(runtime);
  registerArchiveTools(runtime);
  registerMediaDatabaseTools(runtime);
  registerAdvancedTools(runtime);
  logger.info(
    "V2 runtime tools registered (patch, search, processes, web, git, browser, system, archive, media, db)",
  );

  return async () => {
    for (const id of [...procs.keys()]) killProc(id);
    const browser = browserSessions.get(sessionId);
    if (browser) {
      await browser.context.close().catch(() => {});
      await browser.browser?.close().catch(() => {});
      browserSessions.delete(sessionId);
    }
  };
}
