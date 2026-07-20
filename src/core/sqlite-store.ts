import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const DB_PATH = path.resolve(process.env.FREYA_DB_PATH || path.join(process.cwd(), ".mcp_data.db"));
mkdirSync(path.dirname(DB_PATH), { recursive: true });
let db: DatabaseSync | null = null;

function getDb(): DatabaseSync {
  if (!db) {
    db = new DatabaseSync(DB_PATH);
    db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;",
    );
    db.exec(`
      CREATE TABLE IF NOT EXISTS todos (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, status TEXT NOT NULL, priority TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL, command TEXT, cwd TEXT, timeout_ms INTEGER, output TEXT, error TEXT, exit_code INTEGER, created TEXT NOT NULL, updated TEXT NOT NULL, pid INTEGER);
      CREATE TABLE IF NOT EXISTS memory (key TEXT PRIMARY KEY, value TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
      CREATE INDEX IF NOT EXISTS idx_todos_status_priority ON todos(status, priority);
    `);
  }
  return db;
}
const now = () => new Date().toISOString();

export interface Todo {
  id: number;
  text: string;
  status: "pending" | "in_progress" | "done" | "failed";
  priority: "low" | "medium" | "high";
  created: string;
  updated: string;
}
const TODO_SELECT = "SELECT id,text,status,priority,created,updated FROM todos";
export const todoStore = {
  write(text: string, priority: Todo["priority"] = "medium"): Todo {
    const ts = now();
    const info = getDb()
      .prepare("INSERT INTO todos(text,status,priority,created,updated) VALUES(?,'pending',?,?,?)")
      .run(text, priority, ts, ts) as { lastInsertRowid: number | bigint };
    return {
      id: Number(info.lastInsertRowid),
      text,
      status: "pending",
      priority,
      created: ts,
      updated: ts,
    };
  },
  update(
    id: number,
    updates: { text?: string; status?: Todo["status"]; priority?: Todo["priority"] },
  ): Todo | null {
    const existing = this.get(id);
    if (!existing) return null;
    const updated = { ...existing, ...updates, updated: now() };
    getDb()
      .prepare("UPDATE todos SET text=?,status=?,priority=?,updated=? WHERE id=?")
      .run(updated.text, updated.status, updated.priority, updated.updated, id);
    return updated;
  },
  delete(id: number): boolean {
    return (
      (getDb().prepare("DELETE FROM todos WHERE id=?").run(id) as { changes: number }).changes > 0
    );
  },
  list(filter?: { status?: Todo["status"]; priority?: Todo["priority"] }): Todo[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter?.status) {
      where.push("status=?");
      args.push(filter.status);
    }
    if (filter?.priority) {
      where.push("priority=?");
      args.push(filter.priority);
    }
    return getDb()
      .prepare(
        `${TODO_SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,id DESC`,
      )
      .all(...args) as unknown as Todo[];
  },
  get(id: number): Todo | null {
    return (getDb().prepare(`${TODO_SELECT} WHERE id=?`).get(id) as Todo | undefined) || null;
  },
  clear(completed = true): number {
    return (
      getDb()
        .prepare(completed ? "DELETE FROM todos WHERE status='done'" : "DELETE FROM todos")
        .run() as { changes: number }
    ).changes;
  },
};

export interface Task {
  id: string;
  name: string;
  status: "pending" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
  command?: string;
  cwd?: string;
  timeoutMs?: number;
  output?: string;
  error?: string;
  exitCode?: number | null;
  created: string;
  updated: string;
  pid?: number;
}
type TaskRow = {
  id: string;
  name: string;
  status: Task["status"];
  command: string | null;
  cwd: string | null;
  timeoutMs: number | null;
  output: string | null;
  error: string | null;
  exitCode: number | null;
  created: string;
  updated: string;
  pid: number | null;
};
const TASK_SELECT =
  "SELECT id,name,status,command,cwd,timeout_ms AS timeoutMs,output,error,exit_code AS exitCode,created,updated,pid FROM tasks";
function mapTask(r: TaskRow | undefined): Task | null {
  if (!r) return null;
  return {
    id: r.id,
    name: r.name,
    status: r.status,
    command: r.command ?? undefined,
    cwd: r.cwd ?? undefined,
    timeoutMs: r.timeoutMs ?? undefined,
    output: r.output ?? undefined,
    error: r.error ?? undefined,
    exitCode: r.exitCode,
    pid: r.pid ?? undefined,
    created: r.created,
    updated: r.updated,
  };
}
export const taskStore = {
  create(name: string, command?: string, options: { cwd?: string; timeoutMs?: number } = {}): Task {
    const ts = now();
    const id = `task_${randomUUID()}`;
    getDb()
      .prepare(
        "INSERT INTO tasks(id,name,status,command,cwd,timeout_ms,created,updated) VALUES(?,?,'pending',?,?,?,?,?)",
      )
      .run(id, name, command ?? null, options.cwd ?? null, options.timeoutMs ?? null, ts, ts);
    return {
      id,
      name,
      status: "pending",
      command,
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      created: ts,
      updated: ts,
    };
  },
  get(id: string): Task | null {
    return mapTask(getDb().prepare(`${TASK_SELECT} WHERE id=?`).get(id) as TaskRow | undefined);
  },
  list(): Task[] {
    return (
      getDb().prepare(`${TASK_SELECT} ORDER BY created ASC`).all() as unknown as TaskRow[]
    ).map((r) => mapTask(r)!);
  },
  update(id: string, fields: Partial<Task>): Task | null {
    const existing = this.get(id);
    if (!existing) return null;
    const merged = { ...existing, ...fields, updated: now() };
    getDb()
      .prepare(
        "UPDATE tasks SET name=?,status=?,command=?,cwd=?,timeout_ms=?,output=?,error=?,exit_code=?,pid=?,updated=? WHERE id=?",
      )
      .run(
        merged.name,
        merged.status,
        merged.command ?? null,
        merged.cwd ?? null,
        merged.timeoutMs ?? null,
        merged.output ?? null,
        merged.error ?? null,
        merged.exitCode ?? null,
        merged.pid ?? null,
        merged.updated,
        id,
      );
    return merged;
  },
  transition(id: string, from: Task["status"][], fields: Partial<Task>): Task | null {
    const current = this.get(id);
    if (!current || !from.includes(current.status)) return null;
    return this.update(id, fields);
  },
  delete(id: string): boolean {
    return (
      (getDb().prepare("DELETE FROM tasks WHERE id=?").run(id) as { changes: number }).changes > 0
    );
  },
  clear(): number {
    return (getDb().prepare("DELETE FROM tasks").run() as { changes: number }).changes;
  },
};

export interface MemoryEntry {
  key: string;
  value: string;
  created: string;
  updated: string;
}
export const memoryStore = {
  save(key: string, value: string): MemoryEntry {
    const ts = now();
    getDb()
      .prepare(
        "INSERT INTO memory(key,value,created,updated) VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated=excluded.updated",
      )
      .run(key, value, ts, ts);
    return this.load(key) as MemoryEntry;
  },
  load(key?: string): MemoryEntry | MemoryEntry[] | null {
    if (key === undefined)
      return getDb()
        .prepare("SELECT key,value,created,updated FROM memory ORDER BY key")
        .all() as unknown as MemoryEntry[];
    return (
      (getDb().prepare("SELECT key,value,created,updated FROM memory WHERE key=?").get(key) as
        | MemoryEntry
        | undefined) || null
    );
  },
  delete(key: string): boolean {
    return (
      (getDb().prepare("DELETE FROM memory WHERE key=?").run(key) as { changes: number }).changes >
      0
    );
  },
  append(key: string, value: string): MemoryEntry {
    const ts = now();
    getDb()
      .prepare(
        "INSERT INTO memory(key,value,created,updated) VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=memory.value||char(10)||excluded.value,updated=excluded.updated",
      )
      .run(key, value, ts, ts);
    return this.load(key) as MemoryEntry;
  },
  clear(): number {
    return (getDb().prepare("DELETE FROM memory").run() as { changes: number }).changes;
  },
};
export function closeStore(): void {
  if (db) {
    db.close();
    db = null;
  }
}
