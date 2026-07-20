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

export function registerBrowserTools(runtime: any): void {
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
    attachBrowserPage,
    browserSessions,
  } = runtime;
  const { server, resolveSafe, getRoot, backupIfExists, sessionEnv, browserPath, sessionId } = ctx;
  // ── BROWSER ────────────────────────────────────────────────────────────
  server.tool(
    "browser_tabs",
    {},
    safe(async () => {
      const session = await getBrowserSession(browserPath, sessionId);
      const tabs = await Promise.all(
        [...session.pages].map(async ([id, page]) => ({
          id,
          active: id === session.activeId,
          url: page.url(),
          title: await page.title().catch(() => ""),
        })),
      );
      return { content: [txt(JSON.stringify(tabs, null, 2))] };
    }),
  );
  server.tool(
    "browser_tab_new",
    { url: z.string().optional() },
    safe(async ({ url }: any) => {
      const session = await getBrowserSession(browserPath, sessionId);
      const page = await session.context.newPage();
      const id = attachBrowserPage(session, page);
      session.activeId = id;
      if (url) await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
      return { content: [txt(JSON.stringify({ id, url: page.url() }))] };
    }),
  );
  server.tool(
    "browser_tab_switch",
    { id: z.string() },
    safe(async ({ id }: any) => {
      const session = await getBrowserSession(browserPath, sessionId);
      if (!session.pages.has(id)) throw new Error(`Unknown tab: ${id}`);
      session.activeId = id;
      await session.pages.get(id).bringToFront();
      return { content: [txt(`Active tab: ${id}`)] };
    }),
  );
  server.tool(
    "browser_tab_close",
    { id: z.string().optional() },
    safe(async ({ id }: any) => {
      const session = await getBrowserSession(browserPath, sessionId);
      const target = id || session.activeId;
      const page = session.pages.get(target);
      if (!page) throw new Error(`Unknown tab: ${target}`);
      await page.close();
      session.pages.delete(target);
      if (!session.pages.size) {
        const next = await session.context.newPage();
        attachBrowserPage(session, next);
      }
      const nextActive = session.pages.keys().next().value;
      if (!nextActive) throw new Error("Failed to create replacement browser tab");
      session.activeId = nextActive;
      return { content: [txt(`Closed tab: ${target}`)] };
    }),
  );
  server.tool(
    "browser_trace_start",
    { screenshots: z.boolean().optional(), snapshots: z.boolean().optional() },
    safe(async ({ screenshots, snapshots }: any) => {
      const session = await getBrowserSession(browserPath, sessionId);
      if (session.tracing) throw new Error("Tracing already active");
      await session.context.tracing.start({
        screenshots: screenshots !== false,
        snapshots: snapshots !== false,
        sources: true,
      });
      session.tracing = true;
      return { content: [txt("Browser tracing started")] };
    }),
  );
  server.tool(
    "browser_trace_stop",
    { path: z.string() },
    safe(async ({ path: p }: any) => {
      const session = await getBrowserSession(browserPath, sessionId);
      if (!session.tracing) throw new Error("Tracing is not active");
      const output = resolveSafe(p);
      await fsp.mkdir(path.dirname(output), { recursive: true });
      await session.context.tracing.stop({ path: output });
      session.tracing = false;
      return { content: [txt(`Trace saved: ${output}`)] };
    }),
  );
  server.tool(
    "browser_console",
    { clear: z.boolean().optional(), limit: z.number().int().min(1).max(2000).optional() },
    safe(async ({ clear, limit }: any) => {
      const session = await getBrowserSession(browserPath, sessionId);
      const logs = session.consoleLogs.slice(-(limit || 500));
      if (clear) session.consoleLogs.length = 0;
      return { content: [txt(JSON.stringify(logs, null, 2))] };
    }),
  );

  server.tool(
    "browser_navigate",
    {
      url: z.string(),
      waitUntil: z.enum(["commit", "domcontentloaded", "load", "networkidle"]).optional(),
      timeoutMs: z.number().int().min(1).max(120000).optional(),
    },
    safe(async ({ url, waitUntil, timeoutMs }: any) => {
      const page = await getPage(browserPath, sessionId);
      const response = await page.goto(url, {
        waitUntil: waitUntil || "domcontentloaded",
        timeout: timeoutMs || 30000,
      });
      return {
        content: [
          txt(
            `Navigated: ${page.url()}\nTitle: ${await page.title()}\nStatus: ${response ? response.status() : "unknown"}`,
          ),
        ],
      };
    }),
  );
  server.tool(
    "browser_click",
    { selector: z.string() },
    safe(async ({ selector }: any) => {
      const page = await getPage(browserPath, sessionId);
      await page.click(selector, { timeout: 10000 });
      return { content: [txt(`Clicked ${selector}`)] };
    }),
  );
  server.tool(
    "browser_evaluate_js",
    { script: z.string() },
    safe(async ({ script }: any) => {
      const page = await getPage(browserPath, sessionId);
      const result = await page.evaluate(script);
      return {
        content: [txt(typeof result === "string" ? result : JSON.stringify(result, null, 2))],
      };
    }),
  );
  server.tool(
    "browser_close",
    {},
    safe(async () => {
      const session = browserSessions.get(sessionId);
      if (session) {
        await session.context.close().catch(() => {});
        await session.browser?.close().catch(() => {});
        browserSessions.delete(sessionId);
      }
      return { content: [txt("browser closed")] };
    }),
  );
  server.tool(
    "browser_type",
    { selector: z.string(), text: z.string(), clearBefore: z.boolean().optional() },
    safe(async ({ selector, text, clearBefore }: any) => {
      const page = await getPage(browserPath, sessionId);
      if (clearBefore !== false) await page.fill(selector, text);
      else await page.type(selector, text);
      return { content: [txt(`Typed ${text.length} chars into ${selector}`)] };
    }),
  );
  server.tool(
    "browser_wait",
    {
      selector: z.string(),
      timeoutMs: z.number().int().optional(),
      state: z.enum(["visible", "attached", "hidden"]).optional(),
    },
    safe(async ({ selector, timeoutMs, state }: any) => {
      const page = await getPage(browserPath, sessionId);
      await page.waitForSelector(selector, {
        timeout: timeoutMs ?? 15000,
        state: state ?? "visible",
      });
      return { content: [txt(`Element ${selector} is now ${state ?? "visible"}`)] };
    }),
  );
  server.tool(
    "browser_scroll",
    {
      selector: z.string().optional(),
      direction: z.enum(["up", "down"]).optional(),
      pixels: z.number().int().optional(),
    },
    safe(async ({ selector, direction, pixels }: any) => {
      const page = await getPage(browserPath, sessionId);
      if (selector) {
        await page.locator(selector).scrollIntoViewIfNeeded();
        return { content: [txt(`Scrolled ${selector} into view`)] };
      }
      const px = pixels ?? 500;
      await page.mouse.wheel(0, direction === "up" ? -px : px);
      return { content: [txt(`Scrolled ${direction ?? "down"} ${px}px`)] };
    }),
  );
  server.tool(
    "browser_get_text",
    { selector: z.string(), all: z.boolean().optional() },
    safe(async ({ selector, all }: any) => {
      const page = await getPage(browserPath, sessionId);
      if (all)
        return {
          content: [
            txt((await page.locator(selector).allInnerTexts()).join("\n---\n") || "(empty)"),
          ],
        };
      return { content: [txt((await page.locator(selector).first().innerText()) || "(empty)")] };
    }),
  );
  server.tool(
    "browser_get_url",
    {},
    safe(async () => {
      const page = await getPage(browserPath, sessionId);
      return { content: [txt(page.url())] };
    }),
  );
  server.tool(
    "browser_set_viewport",
    { width: z.number().int(), height: z.number().int() },
    safe(async ({ width, height }: any) => {
      const page = await getPage(browserPath, sessionId);
      await page.setViewportSize({ width, height });
      return { content: [txt(`Viewport set to ${width}x${height}`)] };
    }),
  );
  server.tool(
    "browser_select",
    { selector: z.string(), value: z.string().optional(), label: z.string().optional() },
    safe(async ({ selector, value, label }: any) => {
      const page = await getPage(browserPath, sessionId);
      if (value) await page.selectOption(selector, { value });
      else if (label) await page.selectOption(selector, { label });
      else throw new Error("Provide either value or label");
      return { content: [txt(`Selected option in ${selector}`)] };
    }),
  );

  server.tool(
    "browser_snapshot",
    {
      maxElements: z.number().int().min(1).max(2000).optional(),
      includeText: z.boolean().optional(),
    },
    safe(async ({ maxElements, includeText }: any) => {
      const page = await getPage(browserPath, sessionId);
      const cap = maxElements || 500;
      const withText = includeText !== false;
      const script = `(() => {
        const cap = ${cap};
        const withText = ${withText};
        const nodes = [...document.querySelectorAll('a,button,input,textarea,select,[role],[contenteditable=true],summary,iframe')];
        const elements = [];
        for (const element of nodes) {
          if (elements.length >= cap) break;
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          if (rect.width <= 0 || rect.height <= 0 || style.visibility === 'hidden' || style.display === 'none') continue;
          let selector = '';
          if (element.id) selector = '#' + CSS.escape(element.id);
          else if (element.getAttribute('data-testid')) selector = '[data-testid="' + CSS.escape(element.getAttribute('data-testid')) + '"]';
          else if (element.getAttribute('name')) selector = element.tagName.toLowerCase() + '[name="' + CSS.escape(element.getAttribute('name')) + '"]';
          else {
            const parts = []; let current = element;
            while (current && parts.length < 5) {
              let part = current.tagName.toLowerCase(); const parent = current.parentElement;
              if (parent) { const siblings = [...parent.children].filter(item => item.tagName === current.tagName); if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(current) + 1) + ')'; }
              parts.unshift(part); current = parent;
            }
            selector = parts.join(' > ');
          }
          elements.push({ selector, tag: element.tagName.toLowerCase(), role: element.getAttribute('role') || undefined, name: element.getAttribute('aria-label') || element.getAttribute('title') || element.innerText?.trim().slice(0, 200) || element.value || element.name || undefined, type: element.type || undefined, disabled: Boolean(element.disabled), checked: typeof element.checked === 'boolean' ? element.checked : undefined, box: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) } });
        }
        return { url: location.href, title: document.title, viewport: { width: innerWidth, height: innerHeight, scrollX, scrollY }, elements, text: withText ? document.body?.innerText.slice(0, 100000) : undefined };
      })()`;
      const snapshot = await page.evaluate(script);
      return { content: [txt(JSON.stringify(snapshot, null, 2))] };
    }),
  );
  server.tool(
    "browser_network",
    {
      clear: z.boolean().optional(),
      limit: z.number().int().min(1).max(2000).optional(),
      filter: z.string().optional(),
    },
    safe(async ({ clear, limit, filter }: any) => {
      const session = await getBrowserSession(browserPath, sessionId);
      const needle = filter?.toLowerCase();
      const logs = session.networkLogs
        .filter(
          (item: any) =>
            !needle ||
            item.url.toLowerCase().includes(needle) ||
            item.resourceType?.toLowerCase().includes(needle),
        )
        .slice(-(limit || 500));
      if (clear) session.networkLogs.length = 0;
      return { content: [txt(JSON.stringify(logs, null, 2))] };
    }),
  );
  server.tool(
    "browser_press",
    { key: z.string(), selector: z.string().optional() },
    safe(async ({ key, selector }: any) => {
      const page = await getPage(browserPath, sessionId);
      if (selector) await page.locator(selector).press(key);
      else await page.keyboard.press(key);
      return { content: [txt(`Pressed ${key}`)] };
    }),
  );
  server.tool(
    "browser_hover",
    { selector: z.string() },
    safe(async ({ selector }: any) => {
      const page = await getPage(browserPath, sessionId);
      await page.locator(selector).hover({ timeout: 10000 });
      return { content: [txt(`Hovered ${selector}`)] };
    }),
  );
  server.tool(
    "browser_history",
    {
      action: z.enum(["back", "forward", "reload"]),
      waitUntil: z.enum(["commit", "domcontentloaded", "load", "networkidle"]).optional(),
    },
    safe(async ({ action, waitUntil }: any) => {
      const page = await getPage(browserPath, sessionId);
      if (action === "back") await page.goBack({ waitUntil: waitUntil || "domcontentloaded" });
      else if (action === "forward")
        await page.goForward({ waitUntil: waitUntil || "domcontentloaded" });
      else await page.reload({ waitUntil: waitUntil || "domcontentloaded" });
      return { content: [txt(JSON.stringify({ url: page.url(), title: await page.title() }))] };
    }),
  );
  server.tool(
    "browser_wait_idle",
    { timeoutMs: z.number().int().min(1).max(120000).optional() },
    safe(async ({ timeoutMs }: any) => {
      const page = await getPage(browserPath, sessionId);
      await page.waitForLoadState("networkidle", { timeout: timeoutMs || 30000 });
      return { content: [txt("Browser network is idle")] };
    }),
  );
  server.tool(
    "browser_upload",
    { selector: z.string(), paths: z.array(z.string()).min(1).max(100) },
    safe(async ({ selector, paths }: any) => {
      const page = await getPage(browserPath, sessionId);
      const files = paths.map((item: string) => resolveSafe(item));
      await page.locator(selector).setInputFiles(files);
      return { content: [txt(`Uploaded ${files.length} file(s)`)] };
    }),
  );
  server.tool(
    "browser_download",
    {
      selector: z.string(),
      savePath: z.string(),
      timeoutMs: z.number().int().min(1).max(300000).optional(),
    },
    safe(async ({ selector, savePath, timeoutMs }: any) => {
      const page = await getPage(browserPath, sessionId);
      const output = resolveSafe(savePath);
      await fsp.mkdir(path.dirname(output), { recursive: true });
      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout: timeoutMs || 60000 }),
        page.locator(selector).click(),
      ]);
      await download.saveAs(output);
      return {
        content: [
          txt(
            JSON.stringify(
              {
                path: output,
                suggestedFilename: download.suggestedFilename(),
                failure: await download.failure(),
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
    "browser_cookies",
    { action: z.enum(["get", "clear"]), urls: z.array(z.string()).optional() },
    safe(async ({ action, urls }: any) => {
      const session = await getBrowserSession(browserPath, sessionId);
      if (action === "clear") {
        await session.context.clearCookies();
        return { content: [txt("Cookies cleared")] };
      }
      return { content: [txt(JSON.stringify(await session.context.cookies(urls || []), null, 2))] };
    }),
  );
  server.tool(
    "browser_storage",
    {
      action: z.enum(["get", "set", "clear"]),
      scope: z.enum(["local", "session"]).optional(),
      key: z.string().optional(),
      value: z.string().optional(),
    },
    safe(async ({ action, scope, key, value }: any) => {
      const page = await getPage(browserPath, sessionId);
      const result = await page.evaluate(
        ({ action, scope, key, value }: any) => {
          const storage = scope === "session" ? sessionStorage : localStorage;
          if (action === "clear") storage.clear();
          else if (action === "set") {
            if (!key) throw new Error("key is required");
            storage.setItem(key, value || "");
          }
          if (key) return storage.getItem(key);
          return Object.fromEntries(
            Array.from({ length: storage.length }, (_, index) => {
              const itemKey = storage.key(index)!;
              return [itemKey, storage.getItem(itemKey)];
            }),
          );
        },
        { action, scope: scope || "local", key, value },
      );
      return { content: [txt(JSON.stringify(result, null, 2))] };
    }),
  );
  server.tool(
    "browser_pdf",
    {
      path: z.string(),
      format: z.enum(["A4", "Letter", "Legal"]).optional(),
      printBackground: z.boolean().optional(),
    },
    safe(async ({ path: outputPath, format, printBackground }: any) => {
      const page = await getPage(browserPath, sessionId);
      const output = resolveSafe(outputPath);
      await fsp.mkdir(path.dirname(output), { recursive: true });
      await page.pdf({
        path: output,
        format: format || "A4",
        printBackground: printBackground !== false,
      });
      return { content: [txt(`PDF saved: ${output}`)] };
    }),
  );
}
