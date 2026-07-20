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

export function registerPatchTools(runtime: any): void {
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
  // ── PATCH TOOLS ────────────────────────────────────────────────────────
  server.tool(
    "write_file_complete",
    {
      path: z.string(),
      content: z.string(),
      expectedMtime: z
        .string()
        .optional()
        .describe("ISO timestamp of expected mtime — rejects if file changed since read"),
    },
    safe(async ({ path: p, content, expectedMtime }: any) => {
      const abs = resolveSafe(p);
      if (expectedMtime) {
        const st = await fsp.stat(abs);
        const actual = st.mtime.toISOString();
        if (actual !== expectedMtime)
          throw new Error(
            `CONFLICT: ${p} modified since read (expected ${expectedMtime}, actual ${actual})`,
          );
      }
      await backupIfExists(abs);
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      const tmp = `${abs}.tmp-${Date.now()}`;
      await fsp.writeFile(tmp, content, "utf8");
      await fsp.rename(tmp, abs);
      fileCache.invalidate(abs);
      return {
        content: [txt(`Wrote ${content.length} bytes to ${abs} (backup saved if it existed)`)],
      };
    }),
  );

  server.tool(
    "patch_file_line_based",
    {
      path: z.string(),
      startLine: z.number().int(),
      endLine: z.number().int(),
      newContent: z.string(),
      dryRun: z.boolean().optional(),
      expectedMtime: z
        .string()
        .optional()
        .describe("ISO timestamp of expected mtime — rejects if file changed since read"),
    },
    safe(async ({ path: p, startLine, endLine, newContent, dryRun, expectedMtime }: any) => {
      const abs = resolveSafe(p);
      if (expectedMtime) {
        const st = await fsp.stat(abs);
        const actual = st.mtime.toISOString();
        if (actual !== expectedMtime)
          throw new Error(
            `CONFLICT: ${p} modified since read (expected ${expectedMtime}, actual ${actual})`,
          );
      }
      if (startLine < 1 || endLine < startLine) throw new Error("Invalid line range");
      const raw = await fsp.readFile(abs, "utf8");
      const eol = raw.includes("\r\n") ? "\r\n" : "\n";
      const lines = raw.split(/\r?\n/);
      if (endLine > lines.length)
        throw new Error(`endLine ${endLine} exceeds file length ${lines.length}`);
      const replaced = lines.slice(startLine - 1, endLine);
      const newLines = newContent.split(/\r?\n/);
      const updated = [...lines.slice(0, startLine - 1), ...newLines, ...lines.slice(endLine)];
      if (dryRun)
        return {
          content: [
            txt(
              `[DRY RUN] Would replace lines ${startLine}-${endLine} (${replaced.length}->${newLines.length}) in ${abs}.`,
            ),
          ],
        };
      await backupIfExists(abs);
      await fsp.writeFile(abs, updated.join(eol), "utf8");
      fileCache.invalidate(abs);
      const delta = newLines.length - replaced.length;
      return {
        content: [
          txt(
            `Replaced lines ${startLine}-${endLine} (delta ${delta >= 0 ? "+" : ""}${delta}) in ${abs}. New total: ${updated.length} lines.`,
          ),
        ],
      };
    }),
  );

  server.tool(
    "patch_file_string_replace",
    {
      path: z.string(),
      search: z.string(),
      replace: z.string(),
      dryRun: z.boolean().optional(),
      expectedMtime: z
        .string()
        .optional()
        .describe("ISO timestamp of expected mtime — rejects if file changed since read"),
    },
    safe(async ({ path: p, search, replace, dryRun, expectedMtime }: any) => {
      const abs = resolveSafe(p);
      if (expectedMtime) {
        const st = await fsp.stat(abs);
        const actual = st.mtime.toISOString();
        if (actual !== expectedMtime)
          throw new Error(
            `CONFLICT: ${p} modified since read (expected ${expectedMtime}, actual ${actual})`,
          );
      }
      if (!search) throw new Error("search must be non-empty");
      const original = await fsp.readFile(abs, "utf8");
      const idx = original.indexOf(search);
      if (idx < 0) {
        const normSearch = search.replace(/\s+/g, " ").trim();
        const normLines = original.split(/\r?\n/).map((l: string) => l.replace(/\s+/g, " ").trim());
        let best = { line: -1, score: 0, snippet: "" };
        for (let i = 0; i < normLines.length; i++) {
          const score = similarity(normSearch, normLines[i]);
          if (score > best.score)
            best = { line: i + 1, score, snippet: original.split(/\r?\n/)[i].trim().slice(0, 200) };
        }
        return {
          content: [
            txt(
              `search string not found. Closest line ${best.line}? (score ${(best.score * 100).toFixed(0)}%) Context: "${best.snippet}"`,
            ),
          ],
          isError: true,
        };
      }
      const count = original.split(search).length - 1;
      if (dryRun)
        return { content: [txt(`[DRY RUN] Would replace ${count} occurrence(s) in ${abs}.`)] };
      await backupIfExists(abs);
      await fsp.writeFile(abs, original.split(search).join(replace), "utf8");
      fileCache.invalidate(abs);
      return { content: [txt(`Replaced ${count} occurrence(s) in ${abs}`)] };
    }),
  );

  server.tool(
    "apply_patch",
    {
      baseDir: z.string().optional(),
      diff: z.string(),
    },
    safe(async ({ baseDir, diff }: any) => {
      const root = baseDir ? resolveSafe(baseDir) : getRoot();
      const parsed: any[] = parseUnifiedDiff(diff);
      if (!parsed.length) throw new Error("No valid unified-diff hunks found");
      const targets: string[] = [
        ...new Set(parsed.map((file: any) => resolveSafe(path.resolve(root, file.target)))),
      ];
      const snapshots = new Map<string, Buffer | null>();
      for (const target of targets) {
        try {
          snapshots.set(target, await fsp.readFile(target));
          await backupIfExists(target);
        } catch (error: any) {
          if (error?.code === "ENOENT") snapshots.set(target, null);
          else throw error;
        }
      }
      const options = {
        cwd: root,
        input: diff,
        encoding: "utf8" as const,
        maxBuffer: 16 * 1024 * 1024,
        timeout: 120000,
      };
      try {
        execFileSync(
          "git",
          [
            "-c",
            "core.autocrlf=false",
            "apply",
            "--check",
            "--recount",
            "--whitespace=nowarn",
            "-",
          ],
          options,
        );
        execFileSync(
          "git",
          ["-c", "core.autocrlf=false", "apply", "--recount", "--whitespace=nowarn", "-"],
          options,
        );
      } catch (error: any) {
        for (const [target, snapshot] of snapshots) {
          if (snapshot) {
            await fsp.mkdir(path.dirname(target), { recursive: true });
            await fsp.writeFile(target, snapshot);
          } else await fsp.rm(target, { recursive: true, force: true });
          fileCache.invalidate(target);
        }
        throw new Error(
          `Patch rejected and rolled back: ${error?.stderr || error?.message || error}`,
        );
      }
      for (const target of targets) fileCache.invalidate(target);
      return {
        content: [
          txt(`Patch applied transactionally to ${targets.length} file(s):\n${targets.join("\n")}`),
        ],
      };
    }),
  );
}
