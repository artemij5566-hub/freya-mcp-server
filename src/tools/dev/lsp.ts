import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { logger } from "../../core/logger.js";
interface Pending {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}
interface Doc {
  version: number;
  mtime: number;
}
interface Server {
  process: ChildProcess;
  pending: Map<string, Pending>;
  buffer: Buffer;
  needed: number;
  root: string;
  lang: string;
  docs: Map<string, Doc>;
  diagnostics: Map<string, any[]>;
  writeQueue: Promise<void>;
}
const servers = new Map<string, Server>();
const TIMEOUT = 30000;
const MAX = 64 * 1024 * 1024;
const EXT: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  js: "typescript",
  jsx: "typescript",
  mjs: "typescript",
  cjs: "typescript",
  rs: "rust",
};
const localTsServer = resolve(
  process.cwd(),
  "node_modules",
  ".bin",
  process.platform === "win32" ? "typescript-language-server.cmd" : "typescript-language-server",
);
const COMMANDS: Record<string, { run: string[]; version: string[] }> = {
  typescript:
    process.platform === "win32"
      ? {
          run: ["cmd.exe", "/d", "/s", "/c", localTsServer, "--stdio"],
          version: ["cmd.exe", "/d", "/s", "/c", localTsServer, "--version"],
        }
      : {
          run: [localTsServer, "--stdio"],
          version: [localTsServer, "--version"],
        },
  rust: { run: ["rust-analyzer"], version: ["rust-analyzer", "--version"] },
};
const MARKERS = ["package.json", "Cargo.toml", "pyproject.toml", "go.mod", ".git"];
let seq = 1;
function lang(p: string) {
  return EXT[p.split(".").pop()?.toLowerCase() || ""] || "unknown";
}
function rootOf(p: string) {
  let d = dirname(resolve(p));
  for (;;) {
    if (MARKERS.some((m) => existsSync(resolve(d, m)))) return d;
    const parent = dirname(d);
    if (parent === d) return d;
    d = parent;
  }
}
const uri = (p: string) => pathToFileURL(resolve(p)).href;
function encode(o: unknown) {
  const body = Buffer.from(JSON.stringify(o));
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}
function send(s: Server, msg: unknown): Promise<void> {
  const data = encode(msg);
  const action = () =>
    new Promise<void>((ok, bad) => {
      s.process.stdin?.write(data, (e) => (e ? bad(e) : ok()));
    });
  s.writeQueue = s.writeQueue.then(action, action);
  return s.writeQueue;
}
function request(s: Server, method: string, params: any) {
  return new Promise<any>((resolve, reject) => {
    const id = String(seq++);
    const timer = setTimeout(() => {
      s.pending.delete(id);
      reject(new Error(`LSP ${method} timed out`));
    }, TIMEOUT);
    s.pending.set(id, { resolve, reject, timer });
    void send(s, { jsonrpc: "2.0", id, method, params }).catch((e) => {
      clearTimeout(timer);
      s.pending.delete(id);
      reject(e);
    });
  });
}
const notify = (s: Server, method: string, params: any) =>
  send(s, { jsonrpc: "2.0", method, params });
function ingest(s: Server, chunk: Buffer) {
  s.buffer = Buffer.concat([s.buffer, chunk]);
  if (s.buffer.length > MAX) {
    s.buffer = Buffer.alloc(0);
    s.needed = 0;
    logger.warn("LSP buffer reset after overflow");
    return;
  }
  for (;;) {
    if (!s.needed) {
      const i = s.buffer.indexOf("\r\n\r\n");
      if (i < 0) return;
      const h = s.buffer.subarray(0, i).toString("ascii");
      const m = h.match(/Content-Length:\s*(\d+)/i);
      s.buffer = s.buffer.subarray(i + 4);
      if (!m) continue;
      s.needed = Number(m[1]);
      if (!Number.isSafeInteger(s.needed) || s.needed < 0 || s.needed > MAX) {
        s.needed = 0;
        continue;
      }
    }
    if (s.buffer.length < s.needed) return;
    const body = s.buffer.subarray(0, s.needed);
    s.buffer = s.buffer.subarray(s.needed);
    s.needed = 0;
    try {
      route(s, JSON.parse(body.toString("utf8")));
    } catch (e) {
      logger.warn(`LSP parse failed: ${e}`);
    }
  }
}
function route(s: Server, msg: any) {
  const id = msg.id != null ? String(msg.id) : undefined;
  if (id && s.pending.has(id)) {
    const p = s.pending.get(id)!;
    clearTimeout(p.timer);
    s.pending.delete(id);
    msg.error ? p.reject(new Error(msg.error.message || String(msg.error))) : p.resolve(msg.result);
    return;
  }
  if (msg.method === "textDocument/publishDiagnostics") {
    s.diagnostics.set(msg.params.uri, msg.params.diagnostics || []);
    return;
  }
  if (id && msg.method) {
    let result: any = null;
    if (msg.method === "workspace/configuration")
      result = (msg.params?.items || []).map(() => ({}));
    else if (
      msg.method === "client/registerCapability" ||
      msg.method === "client/unregisterCapability"
    )
      result = null;
    void send(s, { jsonrpc: "2.0", id, result });
  }
}
async function get(root: string, language: string) {
  const key = `${language}:${root}`;
  const old = servers.get(key);
  if (old && old.process.exitCode === null) return old;
  const cmd = COMMANDS[language];
  if (!cmd) throw new Error(`No LSP configured for ${language}`);
  const proc = spawn(cmd.run[0], cmd.run.slice(1), {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env },
    windowsHide: true,
  });
  const s: Server = {
    process: proc,
    pending: new Map(),
    buffer: Buffer.alloc(0),
    needed: 0,
    root,
    lang: language,
    docs: new Map(),
    diagnostics: new Map(),
    writeQueue: Promise.resolve(),
  };
  proc.stdout?.on("data", (d: Buffer) => ingest(s, d));
  proc.stderr?.on("data", (d) => logger.debug(`LSP ${language}: ${d.toString().trim()}`));
  proc.on("exit", () => {
    for (const p of s.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("LSP exited"));
    }
    servers.delete(key);
  });
  proc.on("error", (e) => logger.error(`LSP ${language}: ${e.message}`));
  servers.set(key, s);
  await request(s, "initialize", {
    processId: process.pid,
    rootUri: uri(root),
    capabilities: {
      workspace: { configuration: true },
      textDocument: {
        synchronization: { didOpen: true, didChange: true },
        definition: {},
        references: {},
        hover: {},
        documentSymbol: {},
        publishDiagnostics: {},
        rename: {},
        codeAction: {},
      },
    },
  });
  await notify(s, "initialized", {});
  return s;
}
async function sync(s: Server, p: string) {
  const u = uri(p);
  const [text, st] = await Promise.all([readFile(p, "utf8"), stat(p)]);
  const d = s.docs.get(u);
  const language = lang(p);
  if (!d) {
    s.docs.set(u, { version: 1, mtime: st.mtimeMs });
    await notify(s, "textDocument/didOpen", {
      textDocument: { uri: u, languageId: language, version: 1, text },
    });
  } else if (d.mtime !== st.mtimeMs) {
    d.version++;
    d.mtime = st.mtimeMs;
    await notify(s, "textDocument/didChange", {
      textDocument: { uri: u, version: d.version },
      contentChanges: [{ text }],
    });
  }
  return u;
}
async function call(p: string, method: string, params: (u: string) => any) {
  const language = lang(p);
  if (language === "unknown") throw new Error("Unsupported language");
  const s = await get(rootOf(p), language);
  const u = await sync(s, p);
  return request(s, method, params(u));
}
export const lsp = {
  async definition(p: string, line: number, col: number) {
    const r = await call(p, "textDocument/definition", (u) => ({
      textDocument: { uri: u },
      position: { line: line - 1, character: col - 1 },
    }));
    const a = r ? (Array.isArray(r) ? r : [r]) : [];
    return {
      found: a.length > 0,
      definitions: a.map((x: any) => ({
        uri: x.uri || x.targetUri,
        range: x.range || x.targetRange,
      })),
    };
  },
  async references(p: string, line: number, col: number) {
    const r =
      (await call(p, "textDocument/references", (u) => ({
        textDocument: { uri: u },
        position: { line: line - 1, character: col - 1 },
        context: { includeDeclaration: true },
      }))) || [];
    return { count: r.length, references: r };
  },
  async hover(p: string, line: number, col: number) {
    const r = await call(p, "textDocument/hover", (u) => ({
      textDocument: { uri: u },
      position: { line: line - 1, character: col - 1 },
    }));
    return r || { found: false };
  },
  async symbols(p: string) {
    const r =
      (await call(p, "textDocument/documentSymbol", (u) => ({ textDocument: { uri: u } }))) || [];
    return { count: r.length, symbols: r };
  },
  async diagnostics(p: string) {
    const language = lang(p);
    const s = await get(rootOf(p), language);
    const u = await sync(s, p);
    await new Promise((r) => setTimeout(r, 250));
    const d = s.diagnostics.get(u) || [];
    return { count: d.length, diagnostics: d };
  },
  async rename(p: string, line: number, col: number, newName: string) {
    return call(p, "textDocument/rename", (u) => ({
      textDocument: { uri: u },
      position: { line: line - 1, character: col - 1 },
      newName,
    }));
  },
  availability() {
    const out: Record<string, boolean> = {};
    for (const [k, c] of Object.entries(COMMANDS)) {
      try {
        out[k] =
          spawnSync(c.version[0], c.version.slice(1), {
            stdio: "ignore",
            timeout: 5000,
            windowsHide: true,
          }).status === 0;
      } catch {
        out[k] = false;
      }
    }
    return out;
  },
  isAvailable() {
    return Object.values(this.availability()).some(Boolean);
  },
  closeAll() {
    for (const s of servers.values()) {
      void notify(s, "shutdown", null).finally(() => {
        void notify(s, "exit", null);
        s.process.kill();
      });
    }
    servers.clear();
  },
};
