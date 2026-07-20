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

export function registerWebTools(runtime: any): void {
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
  // ── WEB ────────────────────────────────────────────────────────────────
  server.tool(
    "web_fetch_markdown",
    {
      url: z.string(),
      timeoutMs: z.number().int().optional(),
      maxBytes: z.number().int().optional(),
    },
    safe(async ({ url, timeoutMs, maxBytes }: any) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), Math.min(timeoutMs ?? 15000, 30000));
      try {
        const res = await fetch(url, {
          headers: { "User-Agent": "Mozilla/5.0 (compatible; FreyaMCP/2.0)" },
          signal: ctrl.signal,
        });
        const ct = res.headers.get("content-type") || "";
        const bufLimit = maxBytes ?? 5 * 1024 * 1024;
        let raw = "";
        const reader = res.body?.getReader();
        if (reader) {
          const dec = new TextDecoder();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            raw += dec.decode(value, { stream: true });
            if (raw.length > bufLimit) {
              raw = raw.slice(0, bufLimit);
              break;
            }
          }
        }
        const text = ct.includes("html") ? stripHtml(raw) : raw;
        return { content: [txt(`[${res.status}] ${url}\n\n${text.slice(0, 200000)}`)] };
      } finally {
        clearTimeout(timer);
      }
    }),
  );

  server.tool(
    "download_file",
    {
      url: z.string(),
      savePath: z.string(),
      timeoutMs: z.number().int().optional(),
      maxBytes: z.number().int().positive().optional(),
      expectedSha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/i)
        .optional(),
      expectedContentType: z.string().optional(),
    },
    safe(
      async ({ url, savePath, timeoutMs, maxBytes, expectedSha256, expectedContentType }: any) => {
        const abs = resolveSafe(savePath);
        await fsp.mkdir(path.dirname(abs), { recursive: true });
        const temp = `${abs}.${process.pid}.${randomUUID()}.download`;
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), Math.min(timeoutMs ?? 60000, 5 * 60 * 1000));
        const limit = maxBytes ?? 1024 * 1024 * 1024;
        let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;
        try {
          const res = await fetch(url, { signal: ctrl.signal, redirect: "follow" });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const contentType = res.headers.get("content-type") || "application/octet-stream";
          if (
            expectedContentType &&
            !contentType.toLowerCase().includes(expectedContentType.toLowerCase())
          )
            throw new Error(`Unexpected content type: ${contentType}`);
          const archiveLike = /\.(zip|tar|tgz|gz|bz2|xz|7z)$/i.test(abs);
          if (archiveLike && contentType.includes("text/html"))
            throw new Error(`Refusing HTML response for archive target (${contentType})`);
          const declared = Number(res.headers.get("content-length") || 0);
          if (declared > limit) throw new Error(`Download is ${declared} bytes; limit is ${limit}`);
          handle = await fsp.open(temp, "w");
          const hash = createHash("sha256");
          let bytes = 0;
          const reader = res.body?.getReader();
          if (!reader) throw new Error("Response has no body");
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.length;
            if (bytes > limit) throw new Error(`Download exceeded ${limit} bytes`);
            hash.update(value);
            await handle.write(value);
          }
          await handle.close();
          handle = undefined;
          const sha256 = hash.digest("hex");
          if (expectedSha256 && sha256.toLowerCase() !== expectedSha256.toLowerCase())
            throw new Error(`SHA-256 mismatch: expected ${expectedSha256}, got ${sha256}`);
          await fsp.rename(temp, abs).catch(async () => {
            await fsp.rm(abs, { force: true });
            await fsp.rename(temp, abs);
          });
          return {
            content: [txt(JSON.stringify({ path: abs, bytes, contentType, sha256 }, null, 2))],
          };
        } finally {
          clearTimeout(t);
          await handle?.close().catch(() => {});
          await fsp.rm(temp, { force: true }).catch(() => {});
        }
      },
    ),
  );

  server.tool(
    "http_request",
    {
      method: z.enum(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]).optional(),
      url: z.string(),
      headers: z.record(z.string()).optional(),
      body: z.string().optional(),
      timeoutMs: z.number().int().optional(),
    },
    safe(async ({ method, url, headers, body, timeoutMs }: any) => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), Math.min(timeoutMs ?? 30000, 120000));
      try {
        const res = await fetch(url, {
          method: method ?? "GET",
          headers: { ...(headers || {}), "User-Agent": "FreyaMCP/2.0" },
          body: body || undefined,
          signal: ctrl.signal,
        });
        const respBody = await res.text();
        const respHeaders: Record<string, string> = {};
        res.headers.forEach((v, k) => {
          respHeaders[k] = v;
        });
        const out = `HTTP ${res.status} ${res.statusText}\n${Object.entries(respHeaders)
          .map(([k, v]) => `${k}: ${v}`)
          .join("\n")}\n\n${respBody.slice(0, 200000)}`;
        return { content: [txt(out)] };
      } finally {
        clearTimeout(t);
      }
    }),
  );

  server.tool(
    "search_web_ddg",
    { query: z.string(), maxResults: z.number().int().optional() },
    safe(async ({ query, maxResults }: any) => {
      const cap = maxResults ?? 8;
      const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 20000);
      try {
        const res = await fetch(url, {
          headers: { "User-Agent": "Mozilla/5.0 (compatible; FreyaMCP/2.0)" },
          signal: ctrl.signal,
        });
        const html = await res.text();
        const results: string[] = [];
        const re = /<a rel="nofollow" class="result__a" href="([^"]+)">(.*?)<\/a>/gs;
        let m: RegExpExecArray | null = re.exec(html);
        while (m !== null && results.length < cap) {
          const href = m[1];
          const title = stripHtml(m[2]);
          results.push(`${title}\n  ${href}`);
          m = re.exec(html);
        }
        return { content: [txt(results.join("\n\n") || "(no results)")] };
      } finally {
        clearTimeout(t);
      }
    }),
  );
}
