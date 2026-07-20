import type fs from "node:fs";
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

export function registerSearchTools(runtime: any): void {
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
  // ── SEARCH TOOLS ───────────────────────────────────────────────────────
  server.tool(
    "search_glob",
    { pattern: z.string() },
    safe(async ({ pattern }: any) => {
      const re = globToRegex(pattern);
      const found: string[] = [];
      await walk(getRoot(), ignore, (full: string, rel: string) => {
        if (re.test(rel) || re.test(`/${rel}`)) found.push(full);
      });
      return {
        content: [
          txt(
            JSON.stringify({
              total: found.length,
              matches: found,
              summary: found.join("\n") || "(no matches)",
            }),
          ),
        ],
      };
    }),
  );

  server.tool(
    "search_grep",
    { query: z.string(), maxResults: z.number().int().optional() },
    safe(async ({ query, maxResults }: any) => {
      const q = query.toLowerCase();
      const cap = maxResults ?? 200;
      const hits: Array<{ file: string; line: number; text: string }> = [];
      await walk(getRoot(), ignore, async (full: string, rel: string) => {
        if (hits.length >= cap) return;
        try {
          const cached = await readCached(full);
          if (!cached.isText || cached.data.length > 2 * 1024 * 1024) return;
          const lines = cached.data.split(/\r?\n/);
          for (let i = 0; i < lines.length && hits.length < cap; i++) {
            if (lines[i].toLowerCase().includes(q))
              hits.push({ file: rel, line: i + 1, text: lines[i].slice(0, 300) });
          }
        } catch {}
      });
      const summary = hits.map((h) => `${h.file}:${h.line}: ${h.text}`).join("\n");
      return {
        content: [
          txt(
            JSON.stringify({
              total: hits.length,
              matches: hits,
              summary: summary || "(no matches)",
            }),
          ),
        ],
      };
    }),
  );

  server.tool(
    "explore_directory",
    {
      path: z.string().optional(),
      maxEntries: z.number().int().optional(),
      maxDepth: z.number().int().optional(),
    },
    safe(async ({ path: p, maxEntries, maxDepth }: any) => {
      const abs = resolveSafe(p || ".");
      const cap = maxEntries ?? 4000;
      const maxD = maxDepth ?? 20;
      let count = 0;
      let truncated = false;
      const tree: any[] = [];
      async function build(dir: string, node: any[], depth: number) {
        if (count >= cap) {
          truncated = true;
          return;
        }
        let entries: fs.Dirent[];
        try {
          entries = await fsp.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        const tasks: Promise<void>[] = [];
        for (const e of entries) {
          if (ignore.has(e.name)) continue;
          if (count >= cap) {
            truncated = true;
            return;
          }
          count++;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            const child: any = { name: e.name, type: "directory", children: [] };
            node.push(child);
            if (depth < maxD) tasks.push(build(full, child.children, depth + 1));
            else child.children = "[maxDepth reached]";
          } else node.push({ name: e.name, type: "file" });
        }
        await Promise.all(tasks);
      }
      await build(abs, tree, 0);
      return {
        content: [
          txt(
            JSON.stringify(tree, null, 2) +
              (truncated ? `\n\n[truncated: exceeded ${cap} entries or maxDepth ${maxD}]` : ""),
          ),
        ],
      };
    }),
  );
}
