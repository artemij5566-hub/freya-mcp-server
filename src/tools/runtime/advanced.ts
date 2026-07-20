import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";

export function registerAdvancedTools(runtime: any): void {
  const { ctx, txt, safe, getPage, browserPath, sessionId } = runtime;
  const { server, resolveSafe } = ctx;

  server.tool(
    "file_hash",
    { path: z.string(), algorithm: z.enum(["sha256", "sha1", "md5"]).optional() },
    safe(async ({ path: p, algorithm }: any) => {
      const handle = await fsp.open(resolveSafe(p), "r");
      const hash = createHash(algorithm || "sha256");
      let bytes = 0;
      try {
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        while (true) {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
          if (!bytesRead) break;
          bytes += bytesRead;
          hash.update(buffer.subarray(0, bytesRead));
        }
        return {
          content: [
            txt(
              JSON.stringify(
                { path: p, algorithm: algorithm || "sha256", bytes, hash: hash.digest("hex") },
                null,
                2,
              ),
            ),
          ],
        };
      } finally {
        await handle.close();
      }
    }),
  );

  server.tool(
    "batch_file_hash",
    {
      paths: z.array(z.string()).min(1).max(1000),
      algorithm: z.enum(["sha256", "sha1", "md5"]).optional(),
    },
    safe(async ({ paths, algorithm }: any) => {
      const results = await Promise.all(
        paths.map(async (p: string) => {
          try {
            const data = await fsp.readFile(resolveSafe(p));
            return {
              path: p,
              bytes: data.length,
              hash: createHash(algorithm || "sha256")
                .update(data)
                .digest("hex"),
            };
          } catch (error: any) {
            return { path: p, error: error?.message || String(error) };
          }
        }),
      );
      return {
        content: [txt(JSON.stringify({ algorithm: algorithm || "sha256", results }, null, 2))],
      };
    }),
  );

  server.tool(
    "read_file_chunk",
    {
      path: z.string(),
      offset: z.number().int().min(0),
      length: z
        .number()
        .int()
        .min(1)
        .max(16 * 1024 * 1024),
    },
    safe(async ({ path: p, offset, length }: any) => {
      const handle = await fsp.open(resolveSafe(p), "r");
      try {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, offset);
        return {
          content: [
            txt(
              JSON.stringify({
                path: p,
                offset,
                length: bytesRead,
                eof: bytesRead < length,
                encoding: "base64",
                data: buffer.subarray(0, bytesRead).toString("base64"),
              }),
            ),
          ],
        };
      } finally {
        await handle.close();
      }
    }),
  );

  server.tool(
    "browser_screenshot",
    {
      path: z.string().optional(),
      fullPage: z.boolean().optional(),
      type: z.enum(["png", "jpeg"]).optional(),
      quality: z.number().int().min(0).max(100).optional(),
    },
    safe(async ({ path: p, fullPage, type, quality }: any) => {
      const page = await getPage(browserPath, sessionId);
      const output = p ? resolveSafe(p) : undefined;
      if (output) await fsp.mkdir(path.dirname(output), { recursive: true });
      const data = await page.screenshot({
        path: output,
        fullPage: fullPage === true,
        type: type || "png",
        quality: type === "jpeg" ? quality : undefined,
      });
      return {
        content: [
          {
            type: "image" as const,
            data: Buffer.from(data).toString("base64"),
            mimeType: type === "jpeg" ? "image/jpeg" : "image/png",
          },
          txt(output ? `Screenshot saved: ${p}` : "Screenshot captured"),
        ],
      };
    }),
  );

  server.tool(
    "browser_accessibility_snapshot",
    {},
    safe(async () => {
      const page = await getPage(browserPath, sessionId);
      return {
        content: [txt((await page.locator("body").ariaSnapshot()) || "(empty accessibility tree)")],
      };
    }),
  );

  server.tool(
    "browser_wait_for_url",
    { url: z.string(), timeoutMs: z.number().int().min(1).max(120000).optional() },
    safe(async ({ url, timeoutMs }: any) => {
      const page = await getPage(browserPath, sessionId);
      await page.waitForURL(url, { timeout: timeoutMs || 30000 });
      return { content: [txt(`URL matched: ${page.url()}`)] };
    }),
  );

  server.tool(
    "browser_wait_for_text",
    {
      text: z.string(),
      selector: z.string().optional(),
      timeoutMs: z.number().int().min(1).max(120000).optional(),
    },
    safe(async ({ text, selector, timeoutMs }: any) => {
      const page = await getPage(browserPath, sessionId);
      await page
        .locator(selector || "body")
        .getByText(text, { exact: false })
        .waitFor({ state: "visible", timeout: timeoutMs || 30000 });
      return { content: [txt(`Text found: ${text}`)] };
    }),
  );
}
