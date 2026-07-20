import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";

export interface FileChange {
  path: string;
  kind: "created" | "modified" | "deleted" | "unchanged";
  addedLines: number;
  removedLines: number;
  beforeBytes: number;
  afterBytes: number;
}

export interface ActivityEvent {
  id: string;
  at: string;
  sessionId: string;
  tool: string;
  status: "running" | "ok" | "error";
  durationMs?: number;
  paths: string[];
  summary: string;
  inputBytes: number;
  outputBytes?: number;
  fileChanges?: FileChange[];
  command?: string;
  beforeFiles?: Record<string, { bytes: number; lines: number; content?: string }>;
}

const emitter = new EventEmitter();
emitter.setMaxListeners(200);
const history: ActivityEvent[] = [];
const MAX_HISTORY = Number(process.env.ACTIVITY_HISTORY_SIZE || 1000);
let sequence = 0;

function extractPaths(value: unknown, root: string, key = ""): string[] {
  if (typeof value === "string") {
    if (/path|file|src|dest|root|cwd/i.test(key) && value.trim())
      return [path.isAbsolute(value) ? path.normalize(value) : path.resolve(root, value)];
    return [];
  }
  if (Array.isArray(value)) return value.flatMap((item) => extractPaths(item, root, key));
  if (value && typeof value === "object")
    return Object.entries(value as Record<string, unknown>).flatMap(([childKey, child]) =>
      extractPaths(child, root, childKey),
    );
  return [];
}

function commandFromArgs(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ["command", "cmd", "script"])
    if (typeof record[key] === "string") return record[key] as string;
  for (const key of ["arguments", "args"]) {
    const nested = commandFromArgs(record[key]);
    if (nested) return nested;
  }
  return undefined;
}

function fileSnapshot(filePath: string) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return { bytes: stat.size, lines: 0 };
    const content = fs.readFileSync(filePath, "utf8");
    return {
      bytes: stat.size,
      lines: content ? content.replace(/\r?\n$/, "").split(/\r?\n/).length : 0,
      content,
    };
  } catch {
    return undefined;
  }
}

function computeChanges(event: ActivityEvent): FileChange[] {
  return event.paths.map((filePath) => {
    const before = event.beforeFiles?.[filePath];
    const after = fileSnapshot(filePath);
    if (!before && !after)
      return {
        path: filePath,
        kind: "unchanged",
        addedLines: 0,
        removedLines: 0,
        beforeBytes: 0,
        afterBytes: 0,
      };
    if (!before && after)
      return {
        path: filePath,
        kind: "created",
        addedLines: after.lines,
        removedLines: 0,
        beforeBytes: 0,
        afterBytes: after.bytes,
      };
    if (before && !after)
      return {
        path: filePath,
        kind: "deleted",
        addedLines: 0,
        removedLines: before.lines,
        beforeBytes: before.bytes,
        afterBytes: 0,
      };
    const beforeLines = before?.content?.split(/\r?\n/) || [];
    const afterLines = after?.content?.split(/\r?\n/) || [];
    let prefix = 0;
    while (
      prefix < beforeLines.length &&
      prefix < afterLines.length &&
      beforeLines[prefix] === afterLines[prefix]
    )
      prefix++;
    let suffix = 0;
    while (
      suffix < beforeLines.length - prefix &&
      suffix < afterLines.length - prefix &&
      beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
    )
      suffix++;
    return {
      path: filePath,
      kind:
        before?.bytes === after?.bytes && before?.content === after?.content
          ? "unchanged"
          : "modified",
      addedLines: Math.max(0, afterLines.length - prefix - suffix),
      removedLines: Math.max(0, beforeLines.length - prefix - suffix),
      beforeBytes: before?.bytes || 0,
      afterBytes: after?.bytes || 0,
    };
  });
}

function describe(tool: string, paths: string[], status: ActivityEvent["status"]): string {
  const target = paths[0] ? path.basename(paths[0]) : "workspace";
  const action = /read|search|list|inspect|map|symbol/.test(tool)
    ? "Inspecting"
    : /write|patch|edit|move|copy|delete|make_directory/.test(tool)
      ? "Changing"
      : /test|check|build|lint|run|command|shell|job/.test(tool)
        ? "Running"
        : "Using";
  if (status === "running") return `${action} ${target} with ${tool}`;
  return `${tool} ${status === "ok" ? "completed" : "failed"}${paths[0] ? ` on ${target}` : ""}`;
}

export const activity = {
  start(sessionId: string, tool: string, args: unknown, root = process.cwd()): ActivityEvent {
    const paths = [...new Set(extractPaths(args, root))].slice(0, 50);
    const beforeFiles = Object.fromEntries(
      paths
        .map((filePath) => [filePath, fileSnapshot(filePath)])
        .filter((entry): entry is [string, { bytes: number; lines: number; content?: string }] =>
          Boolean(entry[1]),
        ),
    );
    const event: ActivityEvent = {
      id: `${Date.now()}-${++sequence}`,
      at: new Date().toISOString(),
      sessionId,
      tool,
      status: "running",
      paths,
      summary: describe(tool, paths, "running"),
      inputBytes: Buffer.byteLength(JSON.stringify(args ?? {})),
      command: commandFromArgs(args),
      beforeFiles,
    };
    this.publish(event);
    return event;
  },
  finish(
    started: ActivityEvent,
    status: "ok" | "error",
    durationMs: number,
    result: unknown,
  ): ActivityEvent {
    const event: ActivityEvent = {
      ...started,
      at: new Date().toISOString(),
      status,
      durationMs,
      outputBytes: Buffer.byteLength(JSON.stringify(result ?? {})),
      summary: describe(started.tool, started.paths, status),
      fileChanges: computeChanges(started),
    };
    this.publish(event);
    return event;
  },
  publish(event: ActivityEvent): void {
    history.push(event);
    if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY);
    emitter.emit("event", event);
  },
  list(limit = 200): ActivityEvent[] {
    return history.slice(-Math.max(1, Math.min(limit, MAX_HISTORY))).reverse();
  },
  recentPaths(rootInput: string, limit = 10): string[] {
    const root = path.resolve(rootInput);
    const seen = new Set<string>();
    const result: string[] = [];
    for (const event of [...history].reverse()) {
      if (event.status !== "ok") continue;
      for (const item of event.paths) {
        const absolute = path.resolve(item);
        const relative = path.relative(root, absolute);
        if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
        const normalized = relative.replace(/\\/g, "/") || ".";
        if (seen.has(normalized)) continue;
        seen.add(normalized);
        result.push(normalized);
        if (result.length >= limit) return result;
      }
    }
    return result;
  },
  subscribe(listener: (event: ActivityEvent) => void): () => void {
    emitter.on("event", listener);
    return () => emitter.off("event", listener);
  },
};
