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

export function registerMediaDatabaseTools(runtime: any): void {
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
    "read_media_base64",
    { path: z.string() },
    safe(async ({ path: p }: any) => {
      const abs = resolveSafe(p);
      const data = await fsp.readFile(abs);
      const ext = path.extname(abs).toLowerCase();
      const mime: Record<string, string> = {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".gif": "image/gif",
        ".webp": "image/webp",
        ".bmp": "image/bmp",
        ".svg": "image/svg+xml",
        ".mp3": "audio/mpeg",
        ".wav": "audio/wav",
        ".ogg": "audio/ogg",
        ".pdf": "application/pdf",
      };
      const mt = mime[ext] ?? "application/octet-stream";
      return {
        content: [
          {
            type: "resource",
            resource: {
              uri: `data:${mt};base64,${data.toString("base64")}`,
              mimeType: mt,
              text: abs,
            },
          } as any,
        ],
      };
    }),
  );

  server.tool(
    "db_query",
    { path: z.string(), sql: z.string(), params: z.array(z.any()).optional() },
    safe(async ({ path: dbPath, sql, params }: any) => {
      const abs = resolveSafe(dbPath);
      if (!fs.existsSync(abs)) return { content: [txt(`Database not found: ${abs}`)] };
      try {
        const { DatabaseSync } = (await import("node:sqlite")) as any;
        const db = new DatabaseSync(abs);
        try {
          const stmt = db.prepare(sql);
          const method = sql.trim().toUpperCase().split(/\s+/)[0];
          if (["INSERT", "UPDATE", "DELETE", "CREATE", "DROP", "ALTER"].includes(method)) {
            const info = params ? stmt.run(...params) : stmt.run();
            return {
              content: [
                txt(
                  `Executed ${method}. Changes: ${info.changes}, LastInsertRowID: ${info.lastInsertRowid}`,
                ),
              ],
            };
          }
          const rows = params ? stmt.all(...params) : stmt.all();
          return {
            content: [
              txt(rows.length ? JSON.stringify(rows, null, 2).slice(0, 200000) : "(no rows)"),
            ],
          };
        } finally {
          db.close();
        }
      } catch (e: any) {
        return {
          content: [
            txt(`db_query unavailable: ${e.message}. (Requires Node 22+ with node:sqlite)`),
          ],
        };
      }
    }),
  );
}
