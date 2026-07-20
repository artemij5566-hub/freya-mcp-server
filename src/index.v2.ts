import "dotenv/config";
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { exec, execFile, execSync, spawn, ChildProcess } from "node:child_process";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { randomUUID, createHash } from "node:crypto";
import { atomicWriteFile } from "./utils/atomic-store.js";
import { authtoken, connect } from "@ngrok/ngrok";
import { z } from "zod";
import net from "node:net";
import clipboard from "clipboardy";

// Import v2 modules
import { CONFIG, validateConfig } from "./core/config.js";
import { logger } from "./core/logger.js";
import { permission } from "./core/permission.js";
import { fileCache } from "./core/cache.js";
import { metrics } from "./core/metrics.js";
import { artifactStore } from "./core/artifact-store.js";
import { closeStore } from "./core/sqlite-store.js";
import { activity } from "./core/activity.js";
import { operationGate, classifyOperation } from "./core/operation-gate.js";
import { browserRegistry } from "./core/browser-registry.js";
import { skillStore } from "./core/skill-store.js";
import { projectContext } from "./core/project-context.js";
import { workspaceSettings } from "./core/workspace-settings.js";
import { registry } from "./tools/windows/registry.js";
import { processOps } from "./tools/windows/processes.js";
import { dllInjector } from "./tools/windows/injector.js";
import { services } from "./tools/windows/services.js";
import { memory } from "./tools/reverse/memory.js";
import { peAnalyzer } from "./tools/reverse/pe.js";
import { hookDetector } from "./tools/reverse/hooks.js";
import { ripgrep } from "./utils/ripgrep.js";
import { shellManager } from "./utils/shell-persist.js";
import type { ShellResult } from "./utils/shell-persist.js";

// Import LSP module
import { lsp as lspServer } from "./tools/dev/lsp.js";
import { workspaceTransaction } from "./tools/dev/workspace-transaction.js";
import { repoMap } from "./tools/dev/repo-map.js";
import { applyWorkspaceEdit } from "./tools/dev/workspace-edit.js";
import { toolchain } from "./tools/dev/toolchain.js";

// Import Phase 2 modules
import { todoManager } from "./tools/agents/todo.js";
import { taskManager } from "./tools/agents/task.js";
import { compressor } from "./tools/agents/compression.js";
import { projectMemory } from "./tools/agents/project-memory.js";
import { autonomousLoop } from "./tools/agents/autonomous-loop.js";
import { durableAgent, type DurableAgentRole } from "./tools/agents/durable-agent.js";
import { etw } from "./tools/windows/etw.js";
import { batch } from "./utils/batch.js";
import { benchmark } from "./benchmark.js";
import { registerRuntimeTools } from "./tools/runtime/index.js";

// Crash-proofing: an unhandled error must never kill the server silently.
const CRASH_LOG = path.resolve("server.err.log");
function logCrash(where: string, err: any) {
  try {
    const line = `[${new Date().toISOString()}] ${where}: ${(err && (err.stack || err.message)) || String(err)}\n`;
    fs.appendFileSync(CRASH_LOG, line);
  } catch {
    /* ignore */
  }
  try {
    console.error(`${where}:`, err);
  } catch {
    /* ignore */
  }
}
let fatalTriggered = false;
async function fatal(where: string, error: unknown) {
  logCrash(where, error);
  if (fatalTriggered) return;
  fatalTriggered = true;
  await Promise.allSettled(shutdownHooks.map((hook) => Promise.resolve().then(hook)));
  taskManager.shutdown();
  shellManager.killAll();
  lspServer.closeAll();
  closeStore();
  await metrics.close();
  void logger.close().finally(() => process.exit(1));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on("uncaughtException", (e) => void fatal("uncaughtException", e));
process.on("unhandledRejection", (e) => void fatal("unhandledRejection", e));

// Smart default timeout: build/test/install pipelines need minutes, not 90s.
function inferBuildTimeout(cmd: string): number {
  if (
    /\b(build|compile|make|cmake|cargo|tsc|webpack|vite|rollup|jest|pytest|test|install|pnpm|npm\s+i|yarn|dotnet|gradle|mvn|bundle|lint|rustc)\b/i.test(
      cmd,
    )
  ) {
    return 15 * 60 * 1000;
  }
  return 5 * 60 * 1000;
}

const STARTUP_ROOT = path.resolve(CONFIG.allowedRoot);
const PORT = CONFIG.port;
const HOST = CONFIG.host;
const BROWSER_PATH = CONFIG.browserPath;
const IGNORE = new Set([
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
const ACTION_LOG_PATH = path.resolve("actions.log");
const sessionEnv: Record<string, string> = {};
const shutdownHooks: Array<() => Promise<void> | void> = [];

function txt(s: string) {
  return { type: "text" as const, text: s };
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function resolveSafeAt(p: string, root: string): string {
  const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(root, p);
  const rel = path.relative(root, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path escapes workspace root (${root}): ${p}`);
  }
  const rootReal = safeRealpath(root);
  const targetReal = safeRealpath(fs.existsSync(abs) ? abs : path.dirname(abs));
  const relReal = path.relative(rootReal, targetReal);
  if (relReal.startsWith("..") || path.isAbsolute(relReal)) {
    throw new Error(`Path escapes workspace root via symlink (${root}): ${p}`);
  }
  return abs;
}

async function backupAt(abs: string, root: string): Promise<void> {
  try {
    const st = await fsp.stat(abs);
    if (!st.isFile()) return;
    const rel = path.relative(root, abs);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const dest = path.join(root, ".mcp_backup", `${rel}.${stamp}.bak`);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.copyFile(abs, dest);
    pruneBackups(path.dirname(dest)).catch(() => {});
  } catch {
    /* nothing to backup */
  }
}

const BACKUP_KEEP = Number(process.env.BACKUP_KEEP || 50);
async function pruneBackups(dir: string): Promise<void> {
  try {
    const files = (await fsp.readdir(dir)).filter((f) => f.endsWith(".bak"));
    if (files.length <= BACKUP_KEEP) return;
    // Get real mtimes for correct LRU cleanup
    const withMtime = await Promise.all(
      files.map(async (name) => {
        try {
          const st = await fsp.stat(path.join(dir, name));
          return { name, mtime: st.mtimeMs };
        } catch {
          return { name, mtime: 0 };
        }
      }),
    );
    withMtime.sort((a, b) => a.mtime - b.mtime);
    const toRemove = withMtime.slice(0, withMtime.length - BACKUP_KEEP);
    await Promise.all(
      toRemove.map((f) => fsp.rm(path.join(dir, f.name), { force: true }).catch(() => {})),
    );
  } catch {}
}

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
    } else if (".+[{()}*?^$|".includes(c)) {
      // These should not appear after the * and ? branches above, but escape defensively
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

async function walkDir(
  dir: string,
  maxDepth: number,
  curDepth: number,
  results: string[],
): Promise<void> {
  if (curDepth > maxDepth) return;
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (IGNORE.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkDir(full, maxDepth, curDepth + 1, results);
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
}

function logAction(tool: string, args: Record<string, any>, result: string) {
  const timestamp = new Date().toISOString();
  const entry = `[${timestamp}] ${tool} | args=${JSON.stringify(args)} | result=${result.slice(0, 200)}\n`;
  try {
    fs.appendFileSync(ACTION_LOG_PATH, entry);
  } catch {}
}

// Build an independent MCP protocol instance per client transport.
// McpServer instances are single-transport by design, so sharing one instance
// between browser agents causes reconnect storms and cross-session corruption.
function createMcpServer(initialRoot = workspaceSettings.get().defaultRoot): McpServer {
  const serverSessionId = randomUUID();
  let sessionRoot = path.resolve(initialRoot);
  const resolveSafe = (p: string) => resolveSafeAt(p, sessionRoot);
  const backupIfExists = (abs: string) => backupAt(abs, sessionRoot);
  const localSessionEnv: Record<string, string> = {};
  let successfulToolCalls = 0;
  const initialProjectContext = projectContext.snapshot(sessionRoot);
  const server = new McpServer(
    { name: "freya-mcp-server-v2", version: "2.9.1" },
    {
      instructions: `${skillStore.instructions()}\n\n${initialProjectContext.text}\n\nContext budget: ${initialProjectContext.bytes} bytes. Use context_snapshot after changing workspace roots or when repository structure changes.`,
    },
  );

  // Wrap every tool handler so a thrown error returns isError instead of crashing the process.
  const _origTool = (server as any).tool.bind(server);
  const hiddenTools = new Map<string, { schema: any; handler: any }>();
  const agentToolHandlers = new Map<string, (args: Record<string, unknown>) => Promise<any>>();
  const toolProfile = (process.env.FREYA_TOOL_PROFILE || "daily").toLowerCase();
  console.log(`[MCP] Tool profile: ${toolProfile}`);
  const dailyTools = new Set([
    "read_file",
    "write_file",
    "delete_file",
    "list_directory",
    "file_info",
    "search_fast",
    "apply_patch",
    "workspace_edit_validate",
    "shell_execute",
    "project_run",
    "job_create",
    "job_start",
    "job_tail",
    "job_await",
    "job_cancel",
    "job_resume",
    "job_delete",
    "job_list",
    "repo_map",
    "repo_symbols",
    "repo_impact",
    "lsp_diagnostics",
    "lsp_rename_apply",
    "context_snapshot",
    "set_workspace_root",
    "durable_agent_create",
    "durable_agent_status",
    "durable_agent_list",
    "durable_agent_resume",
    "durable_agent_cancel",
    "durable_agent_delete",
  ]);
  const reverse = /^(memory_|pe_|hook_|dll_inject|etw_)/;
  const osAdmin = /^(registry_|service_|process_(kill|suspend|resume))/;
  const browser = /^(browser_|clipboard_|notify)/;
  const extendedOps =
    /^(git_|db_query|extract_archive|compress_archive|read_media_base64|search_web_ddg|http_request|download_file|web_fetch_markdown)/;
  const excludedByProfile = (name: string) => {
    if (toolProfile === "full") return false;
    if (toolProfile === "daily") return !dailyTools.has(name);
    if (toolProfile === "coding") return reverse.test(name) || osAdmin.test(name);
    if (toolProfile === "reverse") return browser.test(name) || extendedOps.test(name);
    if (toolProfile === "minimal")
      return (
        reverse.test(name) ||
        osAdmin.test(name) ||
        browser.test(name) ||
        extendedOps.test(name) ||
        /^(todo_|project_memory_|compress_)/.test(name)
      );
    return false;
  };
  (server as any).tool = (name: string, schema: any, handler: any) => {
    agentToolHandlers.set(name, (args) =>
      operationGate.run<any>(classifyOperation(name), () => handler(args)),
    );
    if (excludedByProfile(name)) {
      hiddenTools.set(name, { schema, handler });
      return undefined;
    }
    return _origTool(name, schema, async (args: any) => {
      const start = Date.now();
      const activityEvent = activity.start(serverSessionId, name, args, sessionRoot);
      try {
        const inputBytes = Buffer.byteLength(JSON.stringify(args ?? {}));
        const result = await operationGate.run<any>(classifyOperation(name), () => handler(args));
        const isError =
          (Array.isArray(result?.content) && result.content.some((c: any) => c?.isError)) ||
          result?.isError;
        const duration = Date.now() - start;
        if (
          !isError &&
          successfulToolCalls === 0 &&
          Array.isArray(result?.content) &&
          !result.content.some((item: any) => item?.type === "image")
        ) {
          result.content.push({
            type: "text",
            text: `[one-time Freya reminder] ${skillStore.nudge()}`,
          });
        }
        if (!isError) successfulToolCalls++;
        const outputBytes = Buffer.byteLength(JSON.stringify(result ?? {}));
        if (
          !isError &&
          /^(write_file|delete_file|move_file|copy_file|make_directory|apply_patch|workspace_edit_validate|lsp_rename_apply|batch_write|batch_delete|set_workspace_root)$/.test(
            name,
          )
        ) {
          projectContext.invalidate(sessionRoot);
          void server.server
            .sendResourceUpdated({ uri: "freya://context/current" })
            .catch(() => {});
        }
        metrics.recordToolCall(name, duration, Boolean(isError), inputBytes, outputBytes);
        activity.finish(activityEvent, isError ? "error" : "ok", duration, result);
        return result;
      } catch (e: any) {
        const duration = Date.now() - start;
        metrics.recordToolCall(name, duration, true);
        activity.finish(activityEvent, "error", duration, { error: e?.message ?? String(e) });
        return {
          content: [{ type: "text", text: `ERROR: ${e?.message ?? String(e)}` }],
          isError: true,
        };
      }
    });
  };

  // ============================================================================
  // CORE FILESYSTEM TOOLS (ported from v1)
  // ============================================================================

  server.tool(
    "read_file",
    { path: z.string(), startLine: z.number().optional(), endLine: z.number().optional() },
    async ({ path: p, startLine, endLine }) => {
      const abs = resolveSafe(p);
      const st = await fsp.stat(abs);
      const mtime = st.mtime.toISOString();
      const cached = fileCache.get<string>(abs);
      let data: string;
      if (cached) {
        data = cached;
      } else {
        data = await fsp.readFile(abs, "utf8");
        fileCache.set(abs, data);
      }
      let content: string;
      if (startLine != null && endLine != null) {
        const lines = data.split(/\r?\n/);
        const slice = lines.slice(Math.max(0, startLine - 1), endLine);
        content = slice.join("\n");
      } else {
        content = data;
      }
      const sha256 = createHash("sha256").update(data).digest("hex");
      return { content: [txt(`mtime: ${mtime}\nsha256: ${sha256}\n\n${content}`)] };
    },
  );

  server.tool(
    "write_file",
    {
      path: z.string(),
      content: z.string(),
      expectedMtime: z.string().optional().describe("ISO timestamp from read_file"),
      expectedHash: z
        .string()
        .regex(/^[a-f0-9]{64}$/i)
        .optional()
        .describe("SHA-256 from read_file; preferred for concurrent edits"),
    },
    async ({ path: p, content, expectedMtime, expectedHash }) => {
      const abs = resolveSafe(p);
      if (expectedHash || expectedMtime) {
        try {
          const current = await fsp.readFile(abs);
          if (expectedHash) {
            const actualHash = createHash("sha256").update(current).digest("hex");
            if (actualHash !== expectedHash)
              return {
                content: [
                  txt(
                    `CONFLICT: ${p} hash changed (expected ${expectedHash}, actual ${actualHash}). Re-read and retry.`,
                  ),
                ],
                isError: true,
              };
          } else if (expectedMtime) {
            const actual = (await fsp.stat(abs)).mtime.toISOString();
            if (actual !== expectedMtime)
              return {
                content: [
                  txt(
                    `CONFLICT: ${p} mtime changed (expected ${expectedMtime}, actual ${actual}). Re-read and retry.`,
                  ),
                ],
                isError: true,
              };
          }
        } catch (error: any) {
          if (error?.code !== "ENOENT") throw error;
          return {
            content: [txt(`CONFLICT: ${p} no longer exists. Re-read workspace state.`)],
            isError: true,
          };
        }
      }
      await backupIfExists(abs);
      await atomicWriteFile(abs, content);
      fileCache.invalidate(abs);
      return { content: [txt(`Written ${content.length} bytes to ${p}`)] };
    },
  );

  server.tool(
    "delete_file",
    { path: z.string(), recursive: z.boolean().optional() },
    async ({ path: p, recursive }) => {
      const abs = resolveSafe(p);
      const st = await fsp.stat(abs);
      if (st.isDirectory()) {
        if (!recursive)
          return {
            content: [txt(`'${p}' is a directory. Set recursive: true to delete it.`)],
            isError: true,
          };
        await fsp.rm(abs, { recursive: true, force: true });
        return { content: [txt(`Deleted directory: ${p}`)] };
      }
      await fsp.unlink(abs);
      fileCache.invalidate(abs);
      return { content: [txt(`Deleted: ${p}`)] };
    },
  );

  server.tool(
    "list_directory",
    { path: z.string().optional(), showHidden: z.boolean().optional() },
    async ({ path: p, showHidden }) => {
      const abs = resolveSafe(p || ".");
      const entries = await fsp.readdir(abs, { withFileTypes: true });
      const sorted = entries
        .filter((e) => showHidden || !e.name.startsWith("."))
        .sort((a, b) => {
          if (a.isDirectory() && !b.isDirectory()) return -1;
          if (!a.isDirectory() && b.isDirectory()) return 1;
          return a.name.localeCompare(b.name);
        });
      const summary =
        sorted.map((e) => `${e.isDirectory() ? "[DIR] " : "[FILE]"} ${e.name}`).join("\n") ||
        "(empty)";
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              path: abs,
              total: sorted.length,
              dirs: sorted.filter((e) => e.isDirectory()).length,
              files: sorted.filter((e) => e.isFile()).length,
              entries: sorted.map((e) => e.name),
              summary,
            }),
          },
        ],
      };
    },
  );

  server.tool("make_directory", { path: z.string() }, async ({ path: p }) => {
    const abs = resolveSafe(p);
    await fsp.mkdir(abs, { recursive: true });
    return { content: [txt(`Created: ${p}`)] };
  });

  server.tool("move_file", { src: z.string(), dest: z.string() }, async ({ src, dest }) => {
    const absSrc = resolveSafe(src);
    const absDest = resolveSafe(dest);
    await fsp.mkdir(path.dirname(absDest), { recursive: true });
    await fsp.rename(absSrc, absDest);
    fileCache.invalidate(absSrc);
    fileCache.invalidate(absDest);
    return { content: [txt(`Moved ${src} -> ${dest}`)] };
  });

  server.tool("copy_file", { src: z.string(), dest: z.string() }, async ({ src, dest }) => {
    const absSrc = resolveSafe(src);
    const absDest = resolveSafe(dest);
    await fsp.mkdir(path.dirname(absDest), { recursive: true });
    const st = await fsp.stat(absSrc);
    if (st.isDirectory()) {
      await fsp.cp(absSrc, absDest, { recursive: true });
    } else {
      await fsp.copyFile(absSrc, absDest);
    }
    fileCache.invalidate(absDest);
    return { content: [txt(`Copied ${src} -> ${dest}`)] };
  });

  server.tool("file_info", { path: z.string() }, async ({ path: p }) => {
    const abs = resolveSafe(p);
    const st = await fsp.stat(abs);
    const info = {
      path: p,
      type: st.isDirectory() ? "directory" : st.isFile() ? "file" : "other",
      size: st.size,
      created: st.birthtime.toISOString(),
      modified: st.mtime.toISOString(),
      mode: st.mode.toString(8),
    };
    return { content: [txt(JSON.stringify(info, null, 2))] };
  });

  server.prompt("system-architect", {}, async () => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: `${skillStore.get().content}\n\n${projectContext.snapshot(sessionRoot).text}`,
        },
      },
    ],
  }));
  server.resource("full-skill", "freya://skill/full", async () => ({
    contents: [
      { uri: "freya://skill/full", mimeType: "text/markdown", text: skillStore.get().content },
    ],
  }));
  server.resource("compact-skill", "freya://skill/compact", async () => ({
    contents: [
      { uri: "freya://skill/compact", mimeType: "text/plain", text: skillStore.get().compact },
    ],
  }));
  server.resource("project-context", "freya://context/current", async () => ({
    contents: [
      {
        uri: "freya://context/current",
        mimeType: "text/plain",
        text: projectContext.snapshot(sessionRoot, { refresh: true }).text,
      },
    ],
  }));
  server.tool("session_instructions", {}, async () => ({
    content: [txt(skillStore.get().content)],
  }));
  server.tool(
    "context_snapshot",
    { refresh: z.boolean().optional(), maxChars: z.number().int().min(800).max(12000).optional() },
    async ({ refresh, maxChars }) => {
      const snapshot = projectContext.snapshot(sessionRoot, { refresh, maxChars });
      return { content: [txt(JSON.stringify(snapshot, null, 2))] };
    },
  );

  server.tool("tool_profile", {}, async () => ({
    content: [
      txt(
        JSON.stringify(
          {
            profile: toolProfile,
            available: ["daily", "full", "coding", "reverse", "minimal"],
            note: "Set FREYA_TOOL_PROFILE before server start",
          },
          null,
          2,
        ),
      ),
    ],
  }));

  server.tool(
    "artifact_save",
    { name: z.string().min(1), content: z.string(), mimeType: z.string().optional() },
    async ({ name, content, mimeType }) => ({
      content: [txt(JSON.stringify(await artifactStore.save(name, content, mimeType), null, 2))],
    }),
  );
  server.tool(
    "artifact_read",
    {
      id: z.string(),
      offset: z.number().int().min(0).optional(),
      length: z
        .number()
        .int()
        .min(1)
        .max(1024 * 1024)
        .optional(),
      encoding: z.enum(["utf8", "base64"]).optional(),
    },
    async ({ id, offset, length, encoding }) => {
      const result = await artifactStore.get(id, offset || 0, length || 256 * 1024);
      return {
        content: [
          txt(
            JSON.stringify(
              {
                ...result,
                data:
                  encoding === "base64"
                    ? result.data.toString("base64")
                    : result.data.toString("utf8"),
              },
              null,
              2,
            ),
          ),
        ],
      };
    },
  );
  server.tool(
    "artifact_list",
    { limit: z.number().int().min(1).max(1000).optional() },
    async ({ limit }) => ({
      content: [txt(JSON.stringify(await artifactStore.list(limit), null, 2))],
    }),
  );
  server.tool("artifact_delete", { id: z.string() }, async ({ id }) => ({
    content: [txt((await artifactStore.delete(id)) ? "Artifact deleted" : "Artifact not found")],
  }));

  // ============================================================================
  // WINDOWS TOOLS (v2)
  // ============================================================================

  if (registry.isAvailable()) {
    server.tool(
      "registry_read",
      {
        key: z.string(),
        valueName: z.string().optional(),
      },
      async ({ key, valueName }) => {
        const result = await registry.read(key, valueName);
        return { content: [txt(JSON.stringify(result, null, 2))] };
      },
    );

    server.tool(
      "registry_write",
      {
        key: z.string(),
        valueName: z.string(),
        type: z.string(),
        data: z.string(),
      },
      async ({ key, valueName, type, data }) => {
        const success = await registry.write(key, valueName, type, data);
        return { content: [txt(success ? "Registry write successful" : "Registry write failed")] };
      },
    );

    server.tool(
      "registry_delete",
      {
        key: z.string(),
        valueName: z.string().optional(),
      },
      async ({ key, valueName }) => {
        const success = await registry.delete(key, valueName);
        return {
          content: [txt(success ? "Registry delete successful" : "Registry delete failed")],
        };
      },
    );

    server.tool(
      "registry_search",
      {
        pattern: z.string(),
        rootKey: z.string().optional(),
      },
      async ({ pattern, rootKey }) => {
        const results = await registry.search(pattern, rootKey);
        return { content: [txt(JSON.stringify(results, null, 2))] };
      },
    );
  }

  if (processOps.isAvailable()) {
    server.tool("process_list_advanced", {}, async () => {
      const processes = await processOps.list();
      return { content: [txt(JSON.stringify(processes.slice(0, 50), null, 2))] };
    });

    server.tool("process_kill", { pid: z.number() }, async ({ pid }) => {
      const success = await processOps.kill(pid);
      return {
        content: [txt(success ? `Process ${pid} killed` : `Failed to kill process ${pid}`)],
      };
    });

    server.tool("process_suspend", { pid: z.number() }, async ({ pid }) => {
      const success = await processOps.suspend(pid);
      return {
        content: [txt(success ? `Process ${pid} suspended` : `Failed to suspend process ${pid}`)],
      };
    });

    server.tool("process_resume", { pid: z.number() }, async ({ pid }) => {
      const success = await processOps.resume(pid);
      return {
        content: [txt(success ? `Process ${pid} resumed` : `Failed to resume process ${pid}`)],
      };
    });
  }

  // DLL Injector (Phase 3)
  if (dllInjector.isAvailable()) {
    server.tool(
      "dll_inject",
      {
        pid: z.number(),
        dllPath: z.string().describe("Absolute path to the .dll to inject"),
      },
      async ({ pid, dllPath }) => {
        const result = await dllInjector.inject(pid, dllPath);
        return {
          content: [txt(`${result.success ? "OK" : "ERROR"}: ${result.message}`)],
          isError: !result.success,
        };
      },
    );
  }

  if (services.isAvailable()) {
    server.tool("service_list", {}, async () => {
      const servicesList = await services.list();
      return { content: [txt(JSON.stringify(servicesList.slice(0, 50), null, 2))] };
    });

    server.tool("service_start", { name: z.string() }, async ({ name }) => {
      const success = await services.start(name);
      return {
        content: [txt(success ? `Service ${name} started` : `Failed to start service ${name}`)],
      };
    });

    server.tool("service_stop", { name: z.string() }, async ({ name }) => {
      const success = await services.stop(name);
      return {
        content: [txt(success ? `Service ${name} stopped` : `Failed to stop service ${name}`)],
      };
    });
  }

  // ============================================================================
  // REVERSE ENGINEERING TOOLS (v2)
  // ============================================================================

  if (memory.isAvailable()) {
    server.tool("memory_list_regions", { pid: z.number() }, async ({ pid }) => {
      const regions = await memory.getRegions(pid);
      const summary = regions
        .slice(0, 200)
        .map((r) => `${r.baseAddress} size=${r.size} prot=${r.protection} state=${r.state}`);
      return {
        content: [
          txt(
            `Regions: ${regions.length} total (showing ${summary.length})\n${summary.join("\n")}`,
          ),
        ],
      };
    });

    server.tool(
      "memory_read",
      {
        pid: z.number(),
        address: z.string().describe("Hex address like 0x7FF60000 or decimal"),
        size: z
          .number()
          .int()
          .min(1)
          .max(1024 * 1024)
          .describe("Bytes to read per page (1..1048576). Call repeatedly for larger ranges."),
        format: z.enum(["hex", "base64"]).optional(),
      },
      async ({ pid, address, size, format }) => {
        const data = await memory.readMemory(pid, address, size);
        if (!data) return { content: [txt("Memory read failed")], isError: true };
        if (format === "base64")
          return {
            content: [
              txt(
                JSON.stringify({
                  address,
                  size: data.length,
                  encoding: "base64",
                  data: data.toString("base64"),
                }),
              ),
            ],
          };
        const hex =
          data
            .toString("hex")
            .match(/.{1,2}/g)
            ?.join(" ") ?? "";
        // biome-ignore lint/suspicious/noControlCharactersInRegex: Intentional control-char stripping for hexdump ASCII view
        const ascii = data.toString("latin1").replace(/[\x00-\x1f\x7f-\xff]/g, ".");
        return {
          content: [
            txt(`Read ${data.length} bytes from ${address}:\nHEX: ${hex}\nASCII: ${ascii}`),
          ],
        };
      },
    );

    server.tool(
      "memory_write",
      {
        pid: z.number(),
        address: z.string(),
        hex: z.string().describe("Bytes to write as hex string (no spaces)"),
      },
      async ({ pid, address, hex }) => {
        const cleanHex = hex.replace(/[^0-9a-fA-F]/g, "");
        if (cleanHex.length % 2 !== 0)
          return { content: [txt("Invalid hex length")], isError: true };
        const bytes = Buffer.from(cleanHex, "hex");
        const ok = await memory.writeMemory(pid, address, bytes);
        return {
          content: [txt(ok ? `Wrote ${bytes.length} bytes to ${address}` : "Memory write failed")],
          isError: !ok,
        };
      },
    );

    server.tool(
      "memory_scan_pattern",
      {
        pid: z.number(),
        pattern: z.string().describe('AOB pattern like "48 8B ?? A0" or hex string'),
        mask: z.string().optional().describe('Mask like "xx?x" (x=match, ?=wildcard)'),
      },
      async ({ pid, pattern, mask }) => {
        const results = await memory.scanPattern(pid, pattern, mask);
        const shown = results
          .slice(0, 100)
          .map((r) => r.address)
          .join("\n");
        return {
          content: [txt(`Found ${results.length} matches${results.length ? `:\n${shown}` : ""}`)],
        };
      },
    );

    server.tool(
      "memory_find_module",
      {
        pid: z.number(),
        moduleName: z.string(),
      },
      async ({ pid, moduleName }) => {
        const base = await memory.findBaseAddress(pid, moduleName);
        return {
          content: [
            txt(base ? `Module ${moduleName} base: ${base}` : `Module ${moduleName} not found`),
          ],
        };
      },
    );

    server.tool("memory_list_modules", { pid: z.number() }, async ({ pid }) => {
      const modules = await memory.getModules(pid);
      const shown = modules
        .slice(0, 100)
        .map((m) => `${m.baseAddress} ${m.name} (${m.size})`)
        .join("\n");
      return { content: [txt(`Modules: ${modules.length} total\n${shown}`)] };
    });
  }

  if (peAnalyzer.isAvailable()) {
    server.tool("pe_analyze", { filePath: z.string() }, async ({ filePath }) => {
      const abs = resolveSafe(filePath);
      const info = await peAnalyzer.analyze(abs);
      return { content: [txt(JSON.stringify(info, null, 2))] };
    });

    server.tool("pe_list_exports", { filePath: z.string() }, async ({ filePath }) => {
      const abs = resolveSafe(filePath);
      const exports = await peAnalyzer.listExports(abs);
      return { content: [txt(JSON.stringify(exports, null, 2))] };
    });

    server.tool("pe_list_imports", { filePath: z.string() }, async ({ filePath }) => {
      const abs = resolveSafe(filePath);
      const imports = await peAnalyzer.listImports(abs);
      return { content: [txt(JSON.stringify(imports, null, 2))] };
    });
  }

  if (hookDetector.isAvailable()) {
    server.tool(
      "hook_detect",
      {
        pid: z.number(),
        moduleName: z.string().optional(),
      },
      async ({ pid, moduleName }) => {
        const hooks = await hookDetector.detectHooks(pid, moduleName);
        return { content: [txt(`Found ${hooks.length} hooks`)] };
      },
    );

    server.tool("hook_scan_suspicious", { pid: z.number() }, async ({ pid }) => {
      const modules = await hookDetector.scanForSuspiciousModules(pid);
      return { content: [txt(`Found ${modules.length} suspicious modules`)] };
    });

    server.tool("hook_verify_signatures", { pid: z.number() }, async ({ pid }) => {
      const results = await hookDetector.verifyModuleSignatures(pid);
      return { content: [txt(JSON.stringify(results, null, 2))] };
    });
  }

  // ============================================================================
  // LSP TOOLS (Language Server Protocol)
  // ============================================================================

  server.tool(
    "lsp_definition",
    {
      path: z.string(),
      line: z.number().int().positive().describe("1-based line number"),
      column: z.number().int().positive().describe("1-based column number"),
    },
    async ({ path: p, line, column }) => {
      try {
        const abs = resolveSafe(p);
        const result = await lspServer.definition(abs, line, column);
        return { content: [txt(JSON.stringify(result, null, 2))] };
      } catch (e: any) {
        return {
          content: [
            txt(
              `LSP definition failed: ${e.message}. Install typescript-language-server or rust-analyzer in PATH.`,
            ),
          ],
          isError: true,
        };
      }
    },
  );

  server.tool(
    "lsp_references",
    {
      path: z.string(),
      line: z.number().int().positive(),
      column: z.number().int().positive(),
    },
    async ({ path: p, line, column }) => {
      try {
        const abs = resolveSafe(p);
        const result = await lspServer.references(abs, line, column);
        return { content: [txt(JSON.stringify(result, null, 2))] };
      } catch (e: any) {
        return { content: [txt(`LSP references failed: ${e.message}`)], isError: true };
      }
    },
  );

  server.tool(
    "lsp_hover",
    {
      path: z.string(),
      line: z.number().int().positive(),
      column: z.number().int().positive(),
    },
    async ({ path: p, line, column }) => {
      try {
        const abs = resolveSafe(p);
        const result = await lspServer.hover(abs, line, column);
        return { content: [txt(JSON.stringify(result, null, 2))] };
      } catch (e: any) {
        return { content: [txt(`LSP hover failed: ${e.message}`)], isError: true };
      }
    },
  );

  server.tool(
    "lsp_symbols",
    {
      path: z.string(),
    },
    async ({ path: p }) => {
      try {
        const abs = resolveSafe(p);
        const result = await lspServer.symbols(abs);
        return { content: [txt(JSON.stringify(result, null, 2))] };
      } catch (e: any) {
        return { content: [txt(`LSP symbols failed: ${e.message}`)], isError: true };
      }
    },
  );

  server.tool("lsp_diagnostics", { path: z.string() }, async ({ path: p }) => {
    const result = await lspServer.diagnostics(resolveSafe(p));
    return { content: [txt(JSON.stringify(result, null, 2))] };
  });

  server.tool(
    "lsp_rename",
    {
      path: z.string(),
      line: z.number().int().positive(),
      column: z.number().int().positive(),
      newName: z.string().min(1),
    },
    async ({ path: p, line, column, newName }) => {
      const result = await lspServer.rename(resolveSafe(p), line, column, newName);
      return { content: [txt(JSON.stringify(result, null, 2))] };
    },
  );

  server.tool(
    "lsp_rename_apply",
    {
      path: z.string(),
      line: z.number().int().positive(),
      column: z.number().int().positive(),
      newName: z.string().min(1),
      projectRoot: z.string().optional(),
      validation: z
        .array(
          z.object({
            name: z.string(),
            command: z.string(),
            timeoutMs: z.number().int().positive().optional(),
          }),
        )
        .optional(),
    },
    async ({ path: p, line, column, newName, projectRoot, validation }) => {
      const root = projectRoot ? resolveSafe(projectRoot) : sessionRoot;
      const edit = await lspServer.rename(resolveSafe(p), line, column, newName);
      const result = await applyWorkspaceEdit(root, edit, validation || []);
      fileCache.clear();
      repoMap.invalidate();
      return { content: [txt(JSON.stringify(result, null, 2))], isError: !result.committed };
    },
  );

  server.tool("lsp_availability", {}, async () => ({
    content: [txt(JSON.stringify(lspServer.availability(), null, 2))],
  }));

  server.tool(
    "repo_map",
    { projectRoot: z.string().optional(), refresh: z.boolean().optional() },
    async ({ projectRoot, refresh }) => {
      const root = projectRoot ? resolveSafe(projectRoot) : sessionRoot;
      return { content: [txt(JSON.stringify(await repoMap.summary(root, refresh), null, 2))] };
    },
  );
  server.tool(
    "repo_symbols",
    {
      projectRoot: z.string().optional(),
      query: z.string(),
      limit: z.number().int().min(1).max(1000).optional(),
    },
    async ({ projectRoot, query, limit }) => {
      const root = projectRoot ? resolveSafe(projectRoot) : sessionRoot;
      return { content: [txt(JSON.stringify(await repoMap.symbols(root, query, limit), null, 2))] };
    },
  );
  server.tool(
    "repo_impact",
    { projectRoot: z.string().optional(), path: z.string() },
    async ({ projectRoot, path: p }) => {
      const root = projectRoot ? resolveSafe(projectRoot) : sessionRoot;
      return {
        content: [txt(JSON.stringify(await repoMap.impact(root, resolveSafe(p)), null, 2))],
      };
    },
  );

  server.tool(
    "workspace_edit_validate",
    {
      projectRoot: z
        .string()
        .optional()
        .describe("Project directory used as cwd for validation commands"),
      files: z
        .array(
          z.object({
            path: z.string(),
            content: z.string(),
            expectedHash: z
              .string()
              .regex(/^[a-f0-9]{64}$/i)
              .optional(),
          }),
        )
        .min(1)
        .max(200),
      validation: z
        .array(
          z.object({
            name: z.string().min(1),
            command: z.string().min(1),
            timeoutMs: z
              .number()
              .int()
              .positive()
              .max(60 * 60 * 1000)
              .optional(),
          }),
        )
        .max(20)
        .optional(),
    },
    async ({ projectRoot, files, validation }) => {
      const root = projectRoot ? resolveSafe(projectRoot) : sessionRoot;
      const changes = files.map((file) => ({ ...file, path: resolveSafe(file.path) }));
      const result = await workspaceTransaction.execute(root, changes, validation || []);
      for (const file of changes) fileCache.invalidate(file.path);
      repoMap.invalidate();
      return { content: [txt(JSON.stringify(result, null, 2))], isError: !result.committed };
    },
  );

  server.tool(
    "toolchain_detect",
    { projectRoot: z.string().optional() },
    async ({ projectRoot }) => {
      const root = projectRoot ? resolveSafe(projectRoot) : sessionRoot;
      return { content: [txt(JSON.stringify(await toolchain.detect(root), null, 2))] };
    },
  );
  server.tool(
    "project_run",
    {
      projectRoot: z.string().optional(),
      operation: z.enum(["install", "check", "build", "test", "lint", "format", "run"]),
      command: z
        .string()
        .optional()
        .describe("Optional custom command; still runs as a durable job"),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .max(24 * 60 * 60 * 1000)
        .optional(),
    },
    async ({ projectRoot, operation, command, timeoutMs }) => {
      const root = projectRoot ? resolveSafe(projectRoot) : sessionRoot;
      const result = await toolchain.run(root, operation, { command, timeoutMs });
      return { content: [txt(JSON.stringify(result, null, 2))] };
    },
  );

  // Graceful shutdown for LSP servers (register only once)
  if (process.listeners("SIGINT").length === 0) process.once("SIGINT", () => lspServer.closeAll());
  if (process.listeners("SIGTERM").length === 0)
    process.once("SIGTERM", () => lspServer.closeAll());

  // ============================================================================
  // PERFORMANCE TOOLS (v2)
  // ============================================================================

  server.tool(
    "search_fast",
    {
      pattern: z.string(),
      path: z.string().optional(),
      filePattern: z.string().optional(),
      regex: z.boolean().optional().describe("Treat pattern as regex (default: fixed-string)"),
      maxResults: z.number().int().min(1).max(10000).optional(),
      caseSensitive: z.boolean().optional(),
    },
    async ({ pattern, path: searchPath, filePattern, regex, maxResults, caseSensitive }) => {
      const abs = resolveSafe(searchPath || ".");
      const results = await ripgrep.search(pattern, abs, {
        includePattern: filePattern,
        regex,
        maxResults,
        caseSensitive,
        allowedRoot: sessionRoot,
      });
      const total = results.length;
      const shown = results.slice(0, maxResults || 500);
      const formatted = shown.map((r) => `${r.file}:${r.line}: ${r.text}`);
      const summary =
        total > shown.length
          ? `\n[${total - shown.length} more matches, increase maxResults to see them]`
          : "";
      return { content: [txt(formatted.join("\n") || `No matches found${summary}`)] };
    },
  );

  server.tool(
    "shell_execute",
    {
      command: z.string(),
      sessionId: z.string().optional(),
      timeoutMs: z
        .number()
        .int()
        .min(1)
        .max(24 * 60 * 60 * 1000)
        .optional(),
      durable: z
        .boolean()
        .optional()
        .describe("Run as a durable background job and return its job id immediately."),
      allowChaining: z
        .boolean()
        .optional()
        .describe("Allow && || ; | chaining. Default false for injection safety."),
    },
    async ({ command, sessionId, timeoutMs, durable, allowChaining }) => {
      let safeCmd: string;
      try {
        safeCmd = permission.sanitizeShellCommand(command, {
          allowChaining: allowChaining === true,
        });
      } catch (err: any) {
        return { content: [txt(`ERROR: ${err.message}`)], isError: true };
      }
      if (durable) {
        const task = await taskManager.create(`shell: ${safeCmd.slice(0, 80)}`, safeCmd, {
          cwd: sessionRoot,
          timeoutMs,
        });
        const started = await taskManager.start(task.id);
        return { content: [txt(JSON.stringify(started, null, 2))] };
      }
      let result: ShellResult;
      try {
        result = await shellManager.execute(
          sessionId || serverSessionId,
          safeCmd,
          timeoutMs,
          sessionRoot,
        );
      } catch (error: any) {
        const message = error?.message ?? String(error);
        const hint = /timed out/i.test(message)
          ? "\nHint: retry with durable=true, then poll with job_tail or job_await."
          : "";
        return { content: [txt(`${message}${hint}`)], isError: true };
      }
      const suffix = result.truncated ? "\n[output truncated to shell buffer limit]" : "";
      const output = result.stdout + (result.stderr ? `\n${result.stderr}` : "") + suffix;
      if (Buffer.byteLength(output) > 200_000) {
        const artifact = await artifactStore.save(`shell-${Date.now()}.log`, output, "text/plain");
        return {
          content: [
            txt(
              `${output.slice(0, 20_000)}\n\n[full output saved as artifact ${artifact.id}, ${artifact.bytes} bytes]`,
            ),
          ],
          isError: result.exitCode !== 0,
        };
      }
      return {
        content: [txt(output || `(exit ${result.exitCode}, no output)`)],
        isError: result.exitCode !== 0,
      };
    },
  );

  // Permission system (Phase 2)
  server.tool("permission_status", {}, async () => {
    return {
      content: [
        txt(
          JSON.stringify(
            {
              allowAllDangerous: permission.config().allowAll,
              allowedDangerousOps: permission.config().allowlist,
              shellProfile: permission.config().shellProfile,
              note: "Set ALLOW_DANGEROUS_OPS=true in .env to allow all dangerous ops, or list specific keys in ALLOWED_DANGEROUS_OPS (comma/space separated). Dangerous keys: registry_write, registry_delete, process_kill, service_change, file_delete_recursive, file_force_delete, reboot, install_software, elevate, network_download, etw_trace, memory_write, dll_inject, disable_defender",
            },
            null,
            2,
          ),
        ),
      ],
    };
  });

  server.tool("permission_check_command", { command: z.string() }, async ({ command }) => {
    const verdict = permission.checkShellCommand(command);
    return {
      content: [txt(`Command: ${command}\nAllowed: ${verdict.allowed}\nReason: ${verdict.reason}`)],
    };
  });

  // ============================================================================
  // PHASE 2 TOOLS - AGENTS & SMART FEATURES
  // ============================================================================

  // Todo Management
  if (todoManager.isAvailable()) {
    server.tool(
      "todo_write",
      {
        text: z.string(),
        priority: z.enum(["low", "medium", "high"]).optional(),
      },
      async ({ text, priority }) => {
        const todo = await todoManager.write(text, priority || "medium");
        return { content: [txt(JSON.stringify(todo, null, 2))] };
      },
    );

    server.tool(
      "todo_update",
      {
        id: z.number(),
        text: z.string().optional(),
        status: z.enum(["pending", "in_progress", "done", "failed"]).optional(),
        priority: z.enum(["low", "medium", "high"]).optional(),
      },
      async ({ id, text, status, priority }) => {
        const todo = await todoManager.update(id, { text, status, priority });
        return { content: [txt(todo ? JSON.stringify(todo, null, 2) : "Todo not found")] };
      },
    );

    server.tool("todo_delete", { id: z.number() }, async ({ id }) => {
      const success = await todoManager.delete(id);
      return { content: [txt(success ? "Todo deleted" : "Todo not found")] };
    });

    server.tool(
      "todo_list",
      {
        status: z.enum(["pending", "in_progress", "done", "failed"]).optional(),
        priority: z.enum(["low", "medium", "high"]).optional(),
      },
      async ({ status, priority }) => {
        const todos = await todoManager.list({ status, priority });
        return { content: [txt(JSON.stringify(todos, null, 2))] };
      },
    );

    server.tool("todo_clear", { completed: z.boolean().optional() }, async ({ completed }) => {
      const count = await todoManager.clear(completed !== false);
      return { content: [txt(`Cleared ${count} todos`)] };
    });
  }

  const taskBelongsToSession = (task: any): boolean => {
    if (!task?.cwd) return false;
    const relative = path.relative(sessionRoot, path.resolve(task.cwd));
    return !relative.startsWith("..") && !path.isAbsolute(relative);
  };
  const ownedTask = async (id: string) => {
    const task = await taskManager.status(id);
    return taskBelongsToSession(task) ? task : null;
  };

  // Task Management (Sub-agents)
  if (taskManager.isAvailable()) {
    server.tool(
      "task_create",
      {
        name: z.string(),
        command: z.string().optional(),
        cwd: z.string().optional(),
        timeoutMs: z.number().int().positive().optional(),
      },
      async ({ name, command, cwd, timeoutMs }) => {
        const safeCwd = cwd ? resolveSafe(cwd) : sessionRoot;
        const task = await taskManager.create(name, command, { cwd: safeCwd, timeoutMs });
        return { content: [txt(JSON.stringify(task, null, 2))] };
      },
    );

    server.tool("task_start", { id: z.string() }, async ({ id }) => {
      const existing = await ownedTask(id);
      const task = existing ? await taskManager.start(id) : null;
      return {
        content: [txt(task ? JSON.stringify(task, null, 2) : "Task not found or no command")],
      };
    });

    server.tool("task_stop", { id: z.string() }, async ({ id }) => {
      const success = Boolean(await ownedTask(id)) && (await taskManager.stop(id));
      return { content: [txt(success ? "Task stopped" : "Task not running")] };
    });

    server.tool("task_status", { id: z.string() }, async ({ id }) => {
      const task = await ownedTask(id);
      return { content: [txt(task ? JSON.stringify(task, null, 2) : "Task not found")] };
    });

    server.tool("task_list", {}, async () => {
      const tasks = (await taskManager.list()).filter(taskBelongsToSession);
      return { content: [txt(JSON.stringify(tasks, null, 2))] };
    });

    server.tool("task_delete", { id: z.string() }, async ({ id }) => {
      const success = Boolean(await ownedTask(id)) && (await taskManager.delete(id));
      return { content: [txt(success ? "Task deleted" : "Task not found")] };
    });
  }

  // Durable command jobs: streaming tails, cancellation, restart recovery, and artifact logs.
  server.tool(
    "job_create",
    {
      name: z.string().min(1),
      command: z.string().min(1),
      cwd: z.string().optional(),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .max(24 * 60 * 60 * 1000)
        .optional(),
      start: z.boolean().optional(),
    },
    async ({ name, command, cwd, timeoutMs, start }) => {
      const task = await taskManager.create(name, command, {
        cwd: cwd ? resolveSafe(cwd) : sessionRoot,
        timeoutMs,
      });
      const result = start === false ? task : await taskManager.start(task.id);
      return { content: [txt(JSON.stringify(result, null, 2))] };
    },
  );
  server.tool("job_start", { id: z.string() }, async ({ id }) => {
    const result = (await ownedTask(id)) ? await taskManager.start(id) : null;
    return {
      content: [txt(result ? JSON.stringify(result, null, 2) : "Job not found or not startable")],
      isError: !result,
    };
  });
  server.tool(
    "job_tail",
    {
      id: z.string(),
      offset: z.number().int().min(0).optional(),
      length: z
        .number()
        .int()
        .min(1)
        .max(1024 * 1024)
        .optional(),
    },
    async ({ id, offset, length }) => {
      const result = (await ownedTask(id)) ? await taskManager.tail(id, offset, length) : null;
      return {
        content: [txt(result ? JSON.stringify(result, null, 2) : "Job not found")],
        isError: !result,
      };
    },
  );
  server.tool(
    "job_await",
    {
      id: z.string(),
      timeoutMs: z
        .number()
        .int()
        .min(1)
        .max(10 * 60 * 1000)
        .optional(),
    },
    async ({ id, timeoutMs }) => {
      const requestedWaitMs = timeoutMs ?? 30_000;
      const waitSliceMs = Math.min(
        requestedWaitMs,
        Number(process.env.MCP_TOOL_WAIT_SLICE_MS || 20_000),
      );
      const result = (await ownedTask(id)) ? await taskManager.wait(id, waitSliceMs) : null;
      const response = result
        ? {
            ...result,
            wait: {
              requestedMs: requestedWaitMs,
              elapsedSliceMs: waitSliceMs,
              complete: result.status !== "running",
              nextAction:
                result.status === "running" ? "Call job_await again or use job_tail" : null,
            },
          }
        : null;
      return {
        content: [txt(response ? JSON.stringify(response, null, 2) : "Job not found")],
        isError: !result,
      };
    },
  );
  server.tool("job_cancel", { id: z.string() }, async ({ id }) => {
    const stopped = Boolean(await ownedTask(id)) && (await taskManager.stop(id));
    return {
      content: [txt(stopped ? "Job cancelled" : "Job not found or not running")],
      isError: !stopped,
    };
  });
  server.tool("job_resume", { id: z.string() }, async ({ id }) => {
    const result = (await ownedTask(id)) ? await taskManager.resume(id) : null;
    return {
      content: [txt(result ? JSON.stringify(result, null, 2) : "Job not found or not resumable")],
      isError: !result,
    };
  });
  server.tool("job_delete", { id: z.string() }, async ({ id }) => {
    const deleted = Boolean(await ownedTask(id)) && (await taskManager.delete(id));
    return { content: [txt(deleted ? "Job deleted" : "Job not found")], isError: !deleted };
  });
  server.tool("job_list", {}, async () => ({
    content: [
      txt(JSON.stringify((await taskManager.list()).filter(taskBelongsToSession), null, 2)),
    ],
  }));

  server.tool(
    "autonomy_create",
    {
      objective: z.string().min(1),
      acceptanceCriteria: z.array(z.string().min(1)).min(1).max(50),
      steps: z
        .array(
          z.object({
            title: z.string().min(1),
            kind: z.enum(["command", "edit", "delegate", "review", "manual"]),
            command: z.string().optional(),
            cwd: z.string().optional(),
            evidence: z.string().optional(),
            jobId: z.string().optional(),
          }),
        )
        .min(1)
        .max(100),
      validation: z
        .array(
          z.object({
            name: z.string().min(1),
            command: z.string().min(1),
            cwd: z.string().optional(),
          }),
        )
        .max(20)
        .optional(),
    },
    async ({ objective, acceptanceCriteria, steps, validation }) => {
      const safeSteps = steps.map((step) => ({
        ...step,
        cwd: step.cwd ? resolveSafe(step.cwd) : undefined,
      }));
      const safeValidation = validation?.map((item) => ({
        ...item,
        cwd: item.cwd ? resolveSafe(item.cwd) : sessionRoot,
      }));
      const run = autonomousLoop.create({
        objective,
        acceptanceCriteria,
        steps: safeSteps,
        validation: safeValidation,
      });
      return { content: [txt(JSON.stringify(run, null, 2))] };
    },
  );
  server.tool("autonomy_get", { id: z.string() }, async ({ id }) => {
    const run = autonomousLoop.get(id);
    return { content: [txt(run ? JSON.stringify(run, null, 2) : "Run not found")], isError: !run };
  });
  server.tool("autonomy_list", {}, async () => ({
    content: [txt(JSON.stringify(autonomousLoop.list(), null, 2))],
  }));
  server.tool("autonomy_advance", { id: z.string() }, async ({ id }) => {
    const run = await autonomousLoop.advance(id);
    return { content: [txt(run ? JSON.stringify(run, null, 2) : "Run not found")], isError: !run };
  });
  server.tool(
    "autonomy_checkpoint",
    {
      id: z.string(),
      stepId: z.string().optional(),
      status: z.enum(["pending", "running", "completed", "failed", "skipped"]).optional(),
      evidence: z.string().optional(),
      note: z.string().optional(),
      runStatus: z
        .enum(["planned", "running", "blocked", "validating", "review", "completed", "cancelled"])
        .optional(),
    },
    async ({ id, stepId, status, evidence, note, runStatus }) => {
      const run = autonomousLoop.checkpoint(id, { stepId, status, evidence, note, runStatus });
      return {
        content: [txt(run ? JSON.stringify(run, null, 2) : "Run not found")],
        isError: !run,
      };
    },
  );
  server.tool(
    "autonomy_complete",
    { id: z.string(), evidence: z.array(z.string().min(1)).min(1).max(50) },
    async ({ id, evidence }) => {
      const run = autonomousLoop.complete(id, evidence);
      return {
        content: [txt(run ? JSON.stringify(run, null, 2) : "Run not found")],
        isError: !run,
      };
    },
  );
  server.tool("autonomy_cancel", { id: z.string() }, async ({ id }) => {
    const run = autonomousLoop.cancel(id);
    return { content: [txt(run ? JSON.stringify(run, null, 2) : "Run not found")], isError: !run };
  });

  server.tool(
    "agent_delegate",
    {
      objectives: z
        .array(
          z.object({
            name: z.string().min(1),
            objective: z.string().min(1),
            context: z.string().optional(),
            role: z.enum(["reader", "writer"]).optional(),
          }),
        )
        .min(1)
        .max(32),
      maxTokens: z.number().int().min(128).max(32000).optional(),
    },
    async ({ objectives, maxTokens }) => {
      const writers = objectives.filter((item) => item.role === "writer");
      if (writers.length > 1)
        return {
          content: [txt("Only one writer sub-agent is allowed per delegation batch")],
          isError: true,
        };
      const results = await Promise.all(
        objectives.map(async (item) => {
          try {
            const response = await (server.server as any).createMessage({
              messages: [
                {
                  role: "user",
                  content: {
                    type: "text",
                    text: `You are a focused engineering sub-agent with role=${item.role || "reader"}. Objective: ${item.objective}\n${item.context ? `Context:\n${item.context}` : ""}\nReaders must only analyze and report. The single writer may propose exact file changes, but must never claim they were applied. Return concrete findings, decisions, proposed changes, risks, and validation steps.`,
                  },
                },
              ],
              maxTokens: maxTokens || 4000,
              temperature: 0.2,
              includeContext: "thisServer",
            });
            return {
              name: item.name,
              role: item.role || "reader",
              ok: true,
              model: response.model,
              stopReason: response.stopReason,
              content: response.content,
            };
          } catch (error: any) {
            return {
              name: item.name,
              role: item.role || "reader",
              ok: false,
              error: error?.message || String(error),
              hint: "The connected MCP client must advertise sampling capability.",
            };
          }
        }),
      );
      const serialized = JSON.stringify(results, null, 2);
      if (Buffer.byteLength(serialized) > 200_000) {
        const artifact = await artifactStore.save(
          `agent-delegation-${Date.now()}.json`,
          serialized,
          "application/json",
        );
        return {
          content: [txt(JSON.stringify({ artifact, preview: results.slice(0, 2) }, null, 2))],
        };
      }
      return { content: [txt(serialized)], isError: results.every((r) => !r.ok) };
    },
  );

  const agentToolDefinitions = (role: DurableAgentRole) => {
    const definitions: any[] = [
      {
        name: "read_file",
        description: "Read a text file or line range",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            startLine: { type: "number" },
            endLine: { type: "number" },
          },
          required: ["path"],
        },
      },
      {
        name: "list_directory",
        description: "List directory entries",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" }, showHidden: { type: "boolean" } },
          required: ["path"],
        },
      },
      {
        name: "file_info",
        description: "Inspect file metadata and SHA-256",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
      {
        name: "search_fast",
        description: "Search repository text",
        inputSchema: {
          type: "object",
          properties: {
            pattern: { type: "string" },
            path: { type: "string" },
            filePattern: { type: "string" },
            regex: { type: "boolean" },
            maxResults: { type: "number" },
          },
          required: ["pattern"],
        },
      },
      {
        name: "repo_map",
        description: "Build compact repository map",
        inputSchema: {
          type: "object",
          properties: { projectRoot: { type: "string" }, refresh: { type: "boolean" } },
        },
      },
      {
        name: "repo_symbols",
        description: "Find repository symbols",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: { type: "string" },
            query: { type: "string" },
            limit: { type: "number" },
          },
          required: ["query"],
        },
      },
      {
        name: "repo_impact",
        description: "Find reverse dependency impact",
        inputSchema: {
          type: "object",
          properties: { projectRoot: { type: "string" }, file: { type: "string" } },
          required: ["file"],
        },
      },
      {
        name: "lsp_diagnostics",
        description: "Get language-server diagnostics",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    ];
    if (role === "writer")
      definitions.push({
        name: "workspace_edit_validate",
        description: "Atomically edit files, validate, and rollback on failure",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: { type: "string" },
            files: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  path: { type: "string" },
                  content: { type: "string" },
                  expectedHash: { type: "string" },
                },
                required: ["path", "content"],
              },
            },
            validation: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  command: { type: "string" },
                  timeoutMs: { type: "number" },
                },
                required: ["name", "command"],
              },
            },
          },
          required: ["files"],
        },
      });
    return definitions;
  };
  const durableRuntime = (role: DurableAgentRole) => ({
    sample: (params: any) => (server.server as any).createMessage(params),
    tools: agentToolDefinitions(role),
    execute: async (name: string, args: Record<string, unknown>) => {
      const allowed = new Set(agentToolDefinitions(role).map((tool) => tool.name));
      if (!allowed.has(name)) throw new Error(`Tool not allowed for ${role} agent: ${name}`);
      const handler = agentToolHandlers.get(name);
      if (!handler) throw new Error(`Tool unavailable: ${name}`);
      return handler(args);
    },
  });

  server.tool(
    "durable_agent_create",
    {
      name: z.string().min(1),
      objective: z.string().min(1),
      context: z.string().optional(),
      role: z.enum(["reader", "writer"]).optional(),
      maxIterations: z.number().int().min(1).max(50).optional(),
      maxTokens: z.number().int().min(128).max(32000).optional(),
      start: z.boolean().optional(),
    },
    async ({ name, objective, context, role, maxIterations, maxTokens, start }) => {
      const run = durableAgent.create({
        name,
        objective,
        context,
        root: sessionRoot,
        role,
        maxIterations,
        maxTokens,
      });
      if (start !== false) durableAgent.start(run.id, durableRuntime(run.role));
      return { content: [txt(JSON.stringify(durableAgent.get(run.id), null, 2))] };
    },
  );
  server.tool("durable_agent_status", { id: z.string() }, async ({ id }) => {
    const run = durableAgent.get(id);
    return {
      content: [txt(run ? JSON.stringify(run, null, 2) : "Agent not found")],
      isError: !run,
    };
  });
  server.tool("durable_agent_list", {}, async () => ({
    content: [txt(JSON.stringify(durableAgent.list(), null, 2))],
  }));
  server.tool("durable_agent_resume", { id: z.string() }, async ({ id }) => {
    const current = durableAgent.get(id);
    const run = current ? durableAgent.resume(id, durableRuntime(current.role)) : null;
    return {
      content: [txt(run ? JSON.stringify(run, null, 2) : "Agent not found")],
      isError: !run,
    };
  });
  server.tool("durable_agent_cancel", { id: z.string() }, async ({ id }) => {
    const run = durableAgent.cancel(id);
    return {
      content: [txt(run ? JSON.stringify(run, null, 2) : "Agent not found")],
      isError: !run,
    };
  });
  server.tool("durable_agent_delete", { id: z.string() }, async ({ id }) => ({
    content: [txt(durableAgent.delete(id) ? "Agent deleted" : "Agent active or not found")],
  }));

  setImmediate(() => {
    for (const run of durableAgent.list()) {
      if (run.root && path.resolve(run.root) !== sessionRoot) continue;
      if (!["pending", "interrupted", "running"].includes(run.status)) continue;
      const stale = !run.leaseUntil || Date.parse(run.leaseUntil) <= Date.now();
      if (run.status !== "running" || stale) durableAgent.resume(run.id, durableRuntime(run.role));
    }
  });

  // Smart Compression
  if (compressor.isAvailable()) {
    server.tool(
      "compress_output",
      {
        text: z.string(),
        maxLength: z.number().optional(),
      },
      async ({ text, maxLength }) => {
        const result = compressor.smartCompress(text, maxLength || 5000);
        return {
          content: [
            txt(
              JSON.stringify(
                {
                  method: result.method,
                  ratio: result.ratio.toFixed(2),
                  compressed: result.compressed,
                },
                null,
                2,
              ),
            ),
          ],
        };
      },
    );

    server.tool(
      "compress_json",
      {
        json: z.any(),
        maxDepth: z.number().optional(),
      },
      async ({ json, maxDepth }) => {
        const compressed = compressor.compressJson(json, maxDepth || 2);
        return { content: [txt(compressed)] };
      },
    );
  }

  // Project Memory
  if (projectMemory.isAvailable()) {
    server.tool(
      "project_memory_save",
      {
        key: z.string(),
        value: z.string(),
      },
      async ({ key, value }) => {
        const entry = await projectMemory.save(key, value);
        return { content: [txt(JSON.stringify(entry, null, 2))] };
      },
    );

    server.tool("project_memory_load", { key: z.string().optional() }, async ({ key }) => {
      const result = await projectMemory.load(key);
      return { content: [txt(JSON.stringify(result, null, 2))] };
    });

    server.tool("project_memory_delete", { key: z.string() }, async ({ key }) => {
      const success = await projectMemory.delete(key);
      return { content: [txt(success ? "Memory entry deleted" : "Key not found")] };
    });

    server.tool(
      "project_memory_append",
      {
        key: z.string(),
        value: z.string(),
      },
      async ({ key, value }) => {
        const entry = await projectMemory.append(key, value);
        return { content: [txt(JSON.stringify(entry, null, 2))] };
      },
    );

    server.tool("project_memory_clear", {}, async () => {
      const count = await projectMemory.clear();
      return { content: [txt(`Cleared ${count} memory entries`)] };
    });
  }

  // ETW Monitoring
  if (etw.isAvailable()) {
    server.tool("etw_list_providers", {}, async () => {
      const providers = await etw.listProviders();
      return { content: [txt(JSON.stringify(providers.slice(0, 50), null, 2))] };
    });

    server.tool(
      "etw_start_trace",
      {
        name: z.string(),
        providers: z.array(z.string()),
        outputFile: z.string().optional(),
      },
      async ({ name, providers, outputFile }) => {
        const safeFile = outputFile ? resolveSafe(outputFile) : undefined;
        const success = await etw.startTrace(name, providers, safeFile);
        return {
          content: [txt(success ? `Trace ${name} started` : `Failed to start trace ${name}`)],
        };
      },
    );

    server.tool("etw_stop_trace", { name: z.string() }, async ({ name }) => {
      const success = await etw.stopTrace(name);
      return { content: [txt(success ? `Trace ${name} stopped` : `Failed to stop trace ${name}`)] };
    });

    server.tool("etw_list_sessions", {}, async () => {
      const sessions = await etw.listSessions();
      return { content: [txt(JSON.stringify(sessions, null, 2))] };
    });

    server.tool("etw_delete_session", { name: z.string() }, async ({ name }) => {
      const success = await etw.deleteSession(name);
      return {
        content: [txt(success ? `Session ${name} deleted` : `Failed to delete session ${name}`)],
      };
    });
  }

  // Batch Operations
  if (batch.isAvailable()) {
    server.tool("batch_read", { paths: z.array(z.string()) }, async ({ paths }) => {
      const absPaths = paths.map((p) => resolveSafe(p));
      const results = await batch.readFiles(absPaths);
      return { content: [txt(JSON.stringify(results, null, 2))] };
    });

    server.tool(
      "batch_write",
      {
        files: z.array(
          z.object({ path: z.string(), content: z.string(), expectedMtime: z.string().optional() }),
        ),
      },
      async ({ files }) => {
        for (const f of files) {
          if (f.expectedMtime) {
            try {
              const abs = resolveSafe(f.path);
              const st = await fsp.stat(abs);
              const actual = st.mtime.toISOString();
              if (actual !== f.expectedMtime) {
                return {
                  content: [
                    txt(
                      `CONFLICT: ${f.path} modified since read (expected ${f.expectedMtime}, actual ${actual}). Re-read and retry.`,
                    ),
                  ],
                  isError: true,
                };
              }
            } catch {}
          }
        }
        const absFiles = files.map((f) => ({ path: resolveSafe(f.path), content: f.content }));
        const results = await batch.writeFiles(absFiles);
        for (const result of results) if (result.success) fileCache.invalidate(result.path);
        return {
          content: [txt(JSON.stringify(results, null, 2))],
          isError: results.some((r) => !r.success),
        };
      },
    );

    server.tool("batch_delete", { paths: z.array(z.string()) }, async ({ paths }) => {
      const absPaths = paths.map((p) => resolveSafe(p));
      const results = await batch.deleteFiles(absPaths);
      for (const result of results) if (result.success) fileCache.invalidate(result.path);
      return {
        content: [txt(JSON.stringify(results, null, 2))],
        isError: results.some((r) => !r.success),
      };
    });

    server.tool("batch_stat", { paths: z.array(z.string()) }, async ({ paths }) => {
      const absPaths = paths.map((p) => resolveSafe(p));
      const results = await batch.statFiles(absPaths);
      return { content: [txt(JSON.stringify(results, null, 2))] };
    });
  }

  // Benchmark
  if (benchmark.isAvailable()) {
    server.tool("benchmark_run", {}, async () => {
      const results = await benchmark.run();
      return { content: [txt(benchmark.formatResults(results))] };
    });
  }

  // Focused V2 runtime tool modules
  const cleanupRuntime = registerRuntimeTools({
    server: server as any,
    resolveSafe,
    getRoot: () => sessionRoot,
    setRoot: (p: string) => {
      sessionRoot = p;
    },
    backupIfExists,
    sessionEnv: localSessionEnv,
    browserPath: BROWSER_PATH,
    ignore: IGNORE,
    sessionId: serverSessionId,
  });

  server.tool(
    "execute_command",
    {
      command: z.string(),
      cwd: z.string().optional(),
      timeoutMs: z.number().optional(),
      allowChaining: z
        .boolean()
        .optional()
        .describe("Allow && || ; | chaining. Default false for injection safety."),
    },
    async ({ command, cwd, timeoutMs, allowChaining }) => {
      // Chaining is opt-in (allowChaining:true). Default blocks &&, ||, ;, |, etc.
      let safeCmd: string;
      try {
        safeCmd = permission.sanitizeShellCommand(command, {
          allowChaining: allowChaining === true,
        });
      } catch (err: any) {
        return { content: [txt(`ERROR: ${err.message}`)], isError: true };
      }
      return new Promise((resolve) => {
        const workDir = cwd ? resolveSafe(cwd) : sessionRoot;
        const timeout = timeoutMs || inferBuildTimeout(safeCmd);
        const options = {
          cwd: workDir,
          timeout,
          maxBuffer: 32 * 1024 * 1024,
          env: { ...process.env, ...localSessionEnv },
          windowsHide: true,
        };
        const callback = (err: Error | null, stdout: string | Buffer, stderr: string | Buffer) => {
          const combined = `${stdout || ""}${stderr ? `\n--- STDERR ---\n${stderr}` : ""}`;
          if (err) {
            const timedOut = !!(err as any).killed;
            resolve({
              content: [txt(`${timedOut ? "TIMEOUT (killed)\n" : ""}${combined || err.message}`)],
              isError: true,
            });
          } else {
            resolve({ content: [txt(combined || "(command completed with no output)")] });
          }
        };
        const powerShellSyntax =
          process.platform === "win32" &&
          /;|\$[A-Za-z_]|\b(Get|Set|New|Remove|Write|Invoke)-[A-Za-z]/i.test(safeCmd);
        if (powerShellSyntax) {
          execFile(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command", safeCmd],
            options,
            callback as any,
          );
        } else {
          exec(safeCmd, options, callback as any);
        }
      });
    },
  );

  server.tool("clipboard_read", {}, async () => {
    const text = clipboard.readSync();
    return { content: [txt(text)] };
  });

  server.tool("clipboard_write", { text: z.string() }, async ({ text }) => {
    clipboard.writeSync(text);
    return { content: [txt("Copied to clipboard")] };
  });

  server.tool("notify", { title: z.string(), message: z.string() }, async ({ title, message }) => {
    const body = `${title}: ${message}`.replace(/[\r\n]+/g, " ").slice(0, 1000);
    if (process.platform === "win32")
      spawn("msg.exe", ["*", body], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    else logger.info(`NOTIFY ${body}`);
    return { content: [txt("Notification sent")] };
  });

  server.tool("set_workspace_root", { path: z.string() }, async ({ path: p }) => {
    const abs = path.resolve(p);
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(abs);
    } catch {
      return { content: [txt(`Path does not exist: ${abs}`)] };
    }
    if (!st.isDirectory()) {
      return { content: [txt(`Path is not a directory: ${abs}`)] };
    }
    sessionRoot = abs;
    repoMap.invalidate();
    projectContext.invalidate();
    const snapshot = projectContext.snapshot(sessionRoot, { refresh: true });
    return { content: [txt(`Session workspace root changed to: ${abs}\n\n${snapshot.text}`)] };
  });

  _origTool(
    "capability_catalog",
    { query: z.string().optional() },
    async ({ query }: { query?: string }) => {
      const terms = (query || "")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((term) => term.length >= 2);
      const allCapabilities = [...hiddenTools];
      let matches = allCapabilities.filter(([name]) => {
        if (!terms.length) return true;
        const normalized = name.toLowerCase().replace(/_/g, " ");
        return terms.some((term) => normalized.includes(term));
      });
      const fallback = Boolean(terms.length && matches.length === 0);
      if (fallback) matches = allCapabilities;
      const capabilities = matches.map(([name, entry]) => ({
        name,
        arguments: Object.keys(entry.schema || {}),
      }));
      return {
        content: [
          txt(
            JSON.stringify(
              {
                profile: toolProfile,
                query: query || null,
                fallback,
                note: fallback
                  ? "No direct name match; returning all hidden capabilities."
                  : undefined,
                count: capabilities.length,
                capabilities,
              },
              null,
              2,
            ),
          ),
        ],
      };
    },
  );
  _origTool(
    "capability_call",
    { name: z.string(), arguments: z.record(z.any()).optional() },
    async ({ name, arguments: rawArgs }: { name: string; arguments?: Record<string, unknown> }) => {
      const entry = hiddenTools.get(name);
      if (!entry)
        return {
          content: [txt(`Hidden capability not found: ${name}. Use capability_catalog first.`)],
          isError: true,
        };
      const parsed = z.object(entry.schema).parse(rawArgs || {});
      const startedAt = Date.now();
      const event = activity.start(serverSessionId, name, parsed, sessionRoot);
      try {
        const result = await operationGate.run<any>(classifyOperation(name), () =>
          entry.handler(parsed),
        );
        const duration = Date.now() - startedAt;
        const isError = Boolean(result?.isError);
        if (
          !isError &&
          successfulToolCalls === 0 &&
          Array.isArray(result?.content) &&
          !result.content.some((item: any) => item?.type === "image")
        ) {
          result.content.push({
            type: "text",
            text: `[one-time Freya reminder] ${skillStore.nudge()}`,
          });
        }
        if (!isError) successfulToolCalls++;
        if (
          !isError &&
          /^(write_file_complete|patch_file_line_based|patch_file_string_replace|download_file|extract_archive|db_query)$/.test(
            name,
          )
        ) {
          projectContext.invalidate(sessionRoot);
          void server.server
            .sendResourceUpdated({ uri: "freya://context/current" })
            .catch(() => {});
        }
        metrics.recordToolCall(
          name,
          duration,
          isError,
          Buffer.byteLength(JSON.stringify(parsed)),
          Buffer.byteLength(JSON.stringify(result)),
        );
        activity.finish(event, isError ? "error" : "ok", duration, result);
        return result;
      } catch (error: any) {
        const duration = Date.now() - startedAt;
        activity.finish(event, "error", duration, { error: error?.message || String(error) });
        return { content: [txt(`ERROR: ${error?.message || String(error)}`)], isError: true };
      }
    },
  );

  (server as any).__freyaRoot = () => sessionRoot;
  (server as any).__freyaCleanup = async () => {
    shellManager.killSession(serverSessionId);
    await cleanupRuntime();
  };
  return server;
}

// ============================================================================
// SERVER STARTUP
// ============================================================================

async function startHttpServer() {
  const app = express();
  const legacySessions = new Map<
    string,
    {
      transport: SSEServerTransport;
      server: McpServer;
      connectedAt: number;
      lastSeen: number;
      root: string;
    }
  >();
  const httpSessions = new Map<
    string,
    {
      transport: StreamableHTTPServerTransport;
      server: McpServer;
      connectedAt: number;
      lastSeen: number;
      root: string;
    }
  >();

  const sessionTtl = Number(process.env.MCP_SESSION_TTL_MS || 24 * 60 * 60 * 1000);
  const sessionGc = setInterval(
    () => {
      const cutoff = Date.now() - sessionTtl;
      for (const [id, session] of httpSessions) {
        if (session.lastSeen >= cutoff) continue;
        httpSessions.delete(id);
        void session.transport.close();
        void (session.server as any).__freyaCleanup?.();
        logger.info(`Expired HTTP session: ${id}`);
      }
      metrics.setSessions(legacySessions.size + httpSessions.size);
    },
    Math.min(sessionTtl, 60_000),
  );
  sessionGc.unref();

  const requestedRoot = (req: express.Request): string => {
    const value = req.header("x-freya-workspace-root") || String(req.query.root || "");
    const resolved = path.resolve(value || workspaceSettings.get().defaultRoot);
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory())
      throw new Error(`Requested workspace root is not a directory: ${resolved}`);
    return resolved;
  };

  app.use(express.json({ limit: process.env.MAX_JSON_BODY || "16mb" }));
  app.use((_req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Accept, Mcp-Session-Id, Authorization, X-Freya-Workspace-Root",
    );
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    next();
  });
  app.options("*", (_req, res) => res.sendStatus(204));

  // Legacy SSE endpoint kept for existing browser clients. Every connection gets
  // its own McpServer because the SDK protocol instance is single-transport.
  app.get("/sse", async (req, res) => {
    let root: string;
    try {
      root = requestedRoot(req);
    } catch (error: any) {
      return void res.status(400).send(error?.message || String(error));
    }
    const mcp = createMcpServer(root);
    const transport = new SSEServerTransport("/messages", res);
    legacySessions.set(transport.sessionId, {
      transport,
      server: mcp,
      connectedAt: Date.now(),
      lastSeen: Date.now(),
      root: (mcp as any).__freyaRoot(),
    });
    metrics.setSessions(legacySessions.size + httpSessions.size);
    transport.onclose = () => {
      legacySessions.delete(transport.sessionId);
      metrics.setSessions(legacySessions.size + httpSessions.size);
      void (mcp as any).__freyaCleanup?.();
      logger.info(`SSE session closed: ${transport.sessionId}`);
    };
    logger.info(`SSE session opened: ${transport.sessionId}`);
    await mcp.connect(transport);
  });

  app.post("/messages", async (req, res) => {
    const sessionId = String(req.query.sessionId || "");
    const session = legacySessions.get(sessionId);
    if (!session) return void res.status(404).send("Unknown or expired SSE session");
    session.lastSeen = Date.now();
    await session.transport.handlePostMessage(req, res, req.body);
  });

  // Preferred MCP transport. Supports POST requests and standalone SSE streams.
  app.all("/mcp", async (req, res) => {
    const requestedId = req.header("mcp-session-id") || "";
    let session = requestedId ? httpSessions.get(requestedId) : undefined;

    if (!session) {
      if (requestedId || req.method !== "POST") {
        return void res.status(404).json({ error: "Unknown or expired MCP session" });
      }
      let root: string;
      try {
        root = requestedRoot(req);
      } catch (error: any) {
        return void res.status(400).json({ error: error?.message || String(error) });
      }
      const sessionId = randomUUID();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => sessionId });
      const mcp = createMcpServer(root);
      session = {
        transport,
        server: mcp,
        connectedAt: Date.now(),
        lastSeen: Date.now(),
        root: (mcp as any).__freyaRoot(),
      };
      httpSessions.set(sessionId, session);
      metrics.setSessions(legacySessions.size + httpSessions.size);
      transport.onclose = () => {
        httpSessions.delete(sessionId);
        metrics.setSessions(legacySessions.size + httpSessions.size);
        void (mcp as any).__freyaCleanup?.();
        logger.info(`HTTP session closed: ${sessionId}`);
      };
      await mcp.connect(transport);
      logger.info(`HTTP session opened: ${sessionId}`);
    }

    session.lastSeen = Date.now();
    await session.transport.handleRequest(req, res, req.body);
  });

  app.get("/health", (_req, res) =>
    res.json({
      ok: true,
      version: "2.9.1",
      legacySseSessions: legacySessions.size,
      streamableHttpSessions: httpSessions.size,
      uptimeSeconds: Math.floor(process.uptime()),
    }),
  );

  app.get("/readiness", (_req, res) => {
    const nowMs = Date.now();
    const agents = durableAgent.list();
    const running = agents.filter((agent) => agent.status === "running");
    const stale = running.filter(
      (agent) => !agent.leaseUntil || Date.parse(agent.leaseUntil) <= nowMs,
    );
    const blocked = agents.filter((agent) => agent.status === "blocked");
    const interrupted = agents.filter((agent) => agent.status === "interrupted");
    const writer = agents.find(
      (agent) => agent.role === "writer" && !["completed", "cancelled"].includes(agent.status),
    );
    const gate = operationGate.stats();
    const ready = stale.length === 0;
    res.status(ready ? 200 : 503).json({
      ready,
      version: "2.9.1",
      uptimeSeconds: Math.floor(process.uptime()),
      sessions: { legacySse: legacySessions.size, streamableHttp: httpSessions.size },
      operations: gate,
      durableAgents: {
        total: agents.length,
        running: running.length,
        blocked: blocked.length,
        interrupted: interrupted.length,
        stale: stale.map((agent) => agent.id),
        writer: writer
          ? { id: writer.id, status: writer.status, heartbeatAt: writer.heartbeatAt }
          : null,
      },
      checkedAt: new Date(nowMs).toISOString(),
    });
  });

  app.get("/metrics", (_req, res) => {
    res.json({
      ...metrics.getReport(),
      legacySseSessions: legacySessions.size,
      streamableHttpSessions: httpSessions.size,
    });
  });

  app.get("/activity", (req, res) => {
    const limit = Number(req.query.limit || 200);
    res.json(activity.list(limit));
  });
  app.get("/activity/stream", (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(": connected\n\n");
    const unsubscribe = activity.subscribe((event) =>
      res.write(`data: ${JSON.stringify(event)}\n\n`),
    );
    const keepalive = setInterval(() => res.write(": keepalive\n\n"), 20_000);
    req.on("close", () => {
      clearInterval(keepalive);
      unsubscribe();
    });
  });
  app.get("/sessions", (_req, res) => {
    const serialize = (
      id: string,
      type: string,
      session: { connectedAt: number; lastSeen: number; root: string; server?: McpServer },
    ) => ({
      id,
      type,
      root: (session.server as any)?.__freyaRoot?.() || session.root,
      connectedAt: new Date(session.connectedAt).toISOString(),
      lastSeen: new Date(session.lastSeen).toISOString(),
      idleMs: Date.now() - session.lastSeen,
    });
    res.json([
      ...[...legacySessions].map(([id, session]) => serialize(id, "legacy-sse", session)),
      ...[...httpSessions].map(([id, session]) => serialize(id, "streamable-http", session)),
    ]);
  });
  app.get("/admin/workspace", (_req, res) => res.json(workspaceSettings.get()));
  app.put("/admin/workspace", async (req, res) => {
    try {
      const settings = await workspaceSettings.setDefaultRoot(String(req.body?.path || ""));
      projectContext.invalidate();
      res.json({
        ...settings,
        note: "New sessions use this workspace. Existing sessions keep their current roots.",
      });
    } catch (error: any) {
      res.status(400).json({ error: error?.message || String(error) });
    }
  });
  app.post("/admin/workspace/pick", async (_req, res) => {
    try {
      const result = await workspaceSettings.pickFolder();
      if (!result.cancelled) projectContext.invalidate();
      res.json({
        ...result,
        note: result.cancelled
          ? "Selection cancelled"
          : "Default workspace updated for new sessions",
      });
    } catch (error: any) {
      res.status(500).json({ error: error?.message || String(error) });
    }
  });

  app.get("/admin/context", (req, res) => {
    try {
      const root = path.resolve(String(req.query.root || workspaceSettings.get().defaultRoot));
      if (!fs.statSync(root).isDirectory()) throw new Error(`Not a directory: ${root}`);
      res.json(projectContext.snapshot(root, { refresh: req.query.refresh === "true" }));
    } catch (error: any) {
      res.status(400).json({ error: error?.message || String(error) });
    }
  });
  app.get("/admin/skill", (_req, res) => res.json(skillStore.get()));
  app.put("/admin/skill", async (req, res) => {
    try {
      const saved = await skillStore.save(String(req.body?.content || ""), req.body?.expectedHash);
      res.json({
        ...saved,
        note: "New MCP sessions receive updated initialize instructions. Existing sessions retain their initial context.",
      });
    } catch (error: any) {
      res.status(409).json({ error: error?.message || String(error) });
    }
  });
  app.get("/admin/browsers", (_req, res) =>
    res.json({ browsers: browserRegistry.list(), settings: browserRegistry.settings() }),
  );
  app.post("/admin/browser", async (req, res) => {
    try {
      res.json(await browserRegistry.configure(req.body || {}));
    } catch (error: any) {
      res.status(400).json({ error: error?.message || String(error) });
    }
  });

  const dashboardPath = fs.existsSync(path.resolve("dist/dashboard.html"))
    ? path.resolve("dist/dashboard.html")
    : path.resolve("src/dashboard.html");
  app.get("/", (_req, res) => res.sendFile(dashboardPath));
  app.get("/dashboard", (_req, res) => {
    if (fs.existsSync(dashboardPath)) res.sendFile(dashboardPath);
    else res.status(404).send("<h1>Dashboard not found</h1><p>Run from project root directory</p>");
  });

  const httpServer = http.createServer(app);
  httpServer.requestTimeout = 0;
  httpServer.timeout = 0;
  httpServer.keepAliveTimeout = 75_000;
  httpServer.headersTimeout = 80_000;
  httpServer.listen(PORT, HOST, () => {
    logger.info(`Freya MCP Server v2.9.1 running on http://${HOST}:${PORT}`);
    logger.info(`Legacy SSE: http://${HOST}:${PORT}/sse`);
    logger.info(`Streamable HTTP: http://${HOST}:${PORT}/mcp`);
    logger.info(`Health: http://${HOST}:${PORT}/health`);
  });
  shutdownHooks.push(async () => {
    clearInterval(sessionGc);
    await Promise.allSettled(
      [...legacySessions.values()].map((session) => session.transport.close()),
    );
    await Promise.allSettled(
      [...httpSessions.values()].map((session) => session.transport.close()),
    );
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  if (process.env.NGROK_TOKEN && process.env.NGROK_TOKEN.length > 10) {
    try {
      await authtoken(process.env.NGROK_TOKEN);
      const opts: any = { addr: PORT };
      if (process.env.NGROK_DOMAIN) opts.domain = process.env.NGROK_DOMAIN;
      const listener = await connect(opts);
      logger.info("╔═══════════════════════════════════════════════════════════════╗");
      logger.info("║  PUBLIC URL (ngrok tunnel)                                   ║");
      logger.info(`║  Streamable HTTP: ${(`${listener.url()}/mcp`).padEnd(43)}║`);
      logger.info("╚═══════════════════════════════════════════════════════════════╝");
      logger.info(`Legacy SSE: ${listener.url()}/sse`);
      shutdownHooks.push(() => listener.close());
    } catch (e: any) {
      logger.error(`ngrok tunnel failed: ${e?.message ?? e}`);
    }
  } else {
    logger.warn("╔═══════════════════════════════════════════════════════════════╗");
    logger.warn(`║  NGROK NOT CONFIGURED - remote access unavailable            ║`);
    logger.warn("║  1. Get token: https://dashboard.ngrok.com/get-started/     ║");
    logger.warn("║  2. Edit .env: NGROK_TOKEN=your_token                       ║");
    logger.warn("║  3. Restart server                                           ║");
    logger.warn("╚═══════════════════════════════════════════════════════════════╝");
  }
}

async function startStdioServer() {
  const transport = new StdioServerTransport();
  const mcp = createMcpServer();
  await mcp.connect(transport);
  logger.info("Freya MCP Server v2.9.1 running on stdio");
}

async function gracefulShutdown(signal: string) {
  logger.info(`Graceful shutdown: ${signal}`);
  await Promise.allSettled(shutdownHooks.map((hook) => Promise.resolve().then(hook)));
  taskManager.shutdown();
  shellManager.killAll();
  lspServer.closeAll();
  closeStore();
  await metrics.close();
  await logger.close();
  process.exit(0);
}
process.once("SIGINT", () => void gracefulShutdown("SIGINT"));
process.once("SIGTERM", () => void gracefulShutdown("SIGTERM"));

validateConfig();
const mode = process.argv.includes("--http") ? "http" : CONFIG.mcpMode;
if (mode === "http") {
  startHttpServer();
} else {
  startStdioServer();
}
