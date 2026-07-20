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

export function registerArchiveTools(runtime: any): void {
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
  server.tool(
    "extract_archive",
    { archivePath: z.string(), destPath: z.string(), overwrite: z.boolean().optional() },
    safe(async ({ archivePath, destPath, overwrite }: any) => {
      const src = resolveSafe(archivePath);
      const dst = resolveSafe(destPath);
      await fsp.mkdir(dst, { recursive: true });
      const ext = path.extname(src).toLowerCase();
      if (ext === ".zip")
        execFileSync(
          "powershell",
          [
            "-NoProfile",
            "Expand-Archive",
            "-Path",
            src,
            "-DestinationPath",
            dst,
            ...(overwrite !== false ? ["-Force"] : []),
          ],
          { stdio: "pipe" },
        );
      else if (ext === ".gz" || src.endsWith(".tar.gz") || src.endsWith(".tgz"))
        execFileSync("tar", ["-xzf", src, "-C", dst], { stdio: "pipe" });
      else
        return { content: [txt(`Unsupported archive format: ${ext}. Use .zip, .tar.gz, or .tgz`)] };
      return { content: [txt(`Extracted ${src} → ${dst}`)] };
    }),
  );
  server.tool(
    "compress_archive",
    { sourcePath: z.string(), destArchive: z.string() },
    safe(async ({ sourcePath, destArchive }: any) => {
      const src = resolveSafe(sourcePath);
      const dst = resolveSafe(destArchive);
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      execFileSync(
        "powershell",
        ["-NoProfile", "Compress-Archive", "-Path", src, "-DestinationPath", dst, "-Force"],
        { stdio: "pipe" },
      );
      return { content: [txt(`Compressed ${src} → ${dst}`)] };
    }),
  );
}
