import { randomUUID } from "node:crypto";
import { memoryStore } from "../../core/sqlite-store.js";

const PREFIX = "durable-agent:";
const active = new Map<string, Promise<void>>();
const LEASE_MS = Math.max(15_000, Number(process.env.AGENT_LEASE_MS || 60_000));
const HEARTBEAT_MS = Math.max(5_000, Number(process.env.AGENT_HEARTBEAT_MS || 15_000));

export type DurableAgentRole = "reader" | "writer";
export type DurableAgentStatus =
  | "pending"
  | "running"
  | "completed"
  | "blocked"
  | "cancelled"
  | "interrupted";

export interface DurableAgentRun {
  id: string;
  name: string;
  objective: string;
  context?: string;
  root?: string;
  role: DurableAgentRole;
  status: DurableAgentStatus;
  iteration: number;
  maxIterations: number;
  maxTokens: number;
  heartbeatAt?: string;
  leaseUntil?: string;
  leaseOwner?: string;
  messages: any[];
  checkpoints: Array<{ at: string; iteration: number; note: string }>;
  result?: string;
  error?: string;
  created: string;
  updated: string;
}

export interface DurableAgentRuntime {
  sample: (params: any) => Promise<any>;
  execute: (name: string, args: Record<string, unknown>) => Promise<any>;
  tools: any[];
}

const now = () => new Date().toISOString();
const key = (id: string) => `${PREFIX}${id}`;
function save(run: DurableAgentRun): DurableAgentRun {
  run.updated = now();
  memoryStore.save(key(run.id), JSON.stringify(run));
  return run;
}
function load(id: string): DurableAgentRun | null {
  const entry = memoryStore.load(key(id));
  if (!entry || Array.isArray(entry)) return null;
  try {
    return JSON.parse(entry.value) as DurableAgentRun;
  } catch {
    return null;
  }
}
function blocks(content: any): any[] {
  return Array.isArray(content) ? content : content ? [content] : [];
}
function textOf(content: any): string {
  return blocks(content)
    .filter((item) => item?.type === "text")
    .map((item) => item.text)
    .join("\n")
    .trim();
}
function checkpoint(run: DurableAgentRun, note: string): void {
  run.checkpoints.push({ at: now(), iteration: run.iteration, note: note.slice(0, 500) });
  if (run.checkpoints.length > 100) run.checkpoints.splice(0, run.checkpoints.length - 100);
  save(run);
}

async function loop(id: string, runtime: DurableAgentRuntime): Promise<void> {
  const owner = randomUUID();
  let run = load(id);
  if (!run || ["completed", "cancelled"].includes(run.status)) return;
  const lease = run.leaseUntil ? Date.parse(run.leaseUntil) : 0;
  if (run.status === "running" && lease > Date.now() && run.leaseOwner !== owner)
    throw new Error("Agent already has an active lease");
  run.status = "running";
  run.leaseOwner = owner;
  run.error = undefined;
  save(run);
  const heartbeat = () => {
    const current = load(id);
    if (!current || current.leaseOwner !== owner || current.status !== "running") return;
    current.heartbeatAt = now();
    current.leaseUntil = new Date(Date.now() + LEASE_MS).toISOString();
    save(current);
  };
  heartbeat();
  const timer = setInterval(heartbeat, HEARTBEAT_MS);
  timer.unref();
  try {
    while (run.iteration < run.maxIterations) {
      run = load(id)!;
      if (run.status === "cancelled") return;
      run.iteration++;
      heartbeat();
      checkpoint(run, "sampling");
      const response = await runtime.sample({
        messages: run.messages,
        maxTokens: run.maxTokens,
        temperature: 0.15,
        includeContext: "thisServer",
        tools: runtime.tools,
        toolChoice: { mode: "auto" },
      });
      const assistantContent = blocks(response.content);
      run.messages.push({ role: "assistant", content: assistantContent });
      const uses = assistantContent.filter((item) => item?.type === "tool_use");
      if (!uses.length) {
        run.result = textOf(assistantContent) || "Agent completed without a text result";
        run.status = "completed";
        run.leaseUntil = undefined;
        checkpoint(run, `completed: ${response.stopReason || "endTurn"}`);
        return;
      }
      const results: any[] = [];
      for (const use of uses) {
        heartbeat();
        try {
          const value = await runtime.execute(use.name, use.input || {});
          results.push({
            type: "tool_result",
            toolUseId: use.id,
            content: value?.content || [{ type: "text", text: JSON.stringify(value) }],
            structuredContent: value?.structuredContent,
            isError: Boolean(value?.isError),
          });
          checkpoint(run, `tool ${use.name} ${value?.isError ? "failed" : "ok"}`);
        } catch (error: any) {
          results.push({
            type: "tool_result",
            toolUseId: use.id,
            content: [{ type: "text", text: error?.message || String(error) }],
            isError: true,
          });
          checkpoint(run, `tool ${use.name} threw`);
        }
      }
      run = load(id)!;
      run.messages.push({ role: "user", content: results });
      save(run);
    }
    run = load(id)!;
    run.status = "blocked";
    run.error = `Iteration budget exhausted (${run.maxIterations})`;
    run.leaseUntil = undefined;
    checkpoint(run, "blocked: iteration budget exhausted");
  } catch (error: any) {
    run = load(id) || run;
    run.status = "interrupted";
    run.error = error?.message || String(error);
    run.leaseUntil = undefined;
    checkpoint(run, `interrupted: ${run.error}`);
  } finally {
    clearInterval(timer);
  }
}

export const durableAgent = {
  create(input: {
    name: string;
    objective: string;
    context?: string;
    root?: string;
    role?: DurableAgentRole;
    maxIterations?: number;
    maxTokens?: number;
  }): DurableAgentRun {
    const timestamp = now();
    const role = input.role || "reader";
    if (
      role === "writer" &&
      this.list().some(
        (run) => run.role === "writer" && !["completed", "cancelled"].includes(run.status),
      )
    )
      throw new Error("Only one non-terminal durable writer agent is allowed");
    return save({
      id: `agent_${randomUUID()}`,
      name: input.name,
      objective: input.objective,
      context: input.context,
      root: input.root,
      role,
      status: "pending",
      iteration: 0,
      maxIterations: Math.max(1, Math.min(input.maxIterations || 12, 50)),
      maxTokens: Math.max(128, Math.min(input.maxTokens || 4000, 32_000)),
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `You are a durable engineering ${role} agent. Objective: ${input.objective}\n${input.context ? `Context:\n${input.context}\n` : ""}Use tools to inspect reality. ${role === "reader" ? "You are read-only. Never request a mutating tool." : "You are the only writer. Apply changes only through workspace_edit_validate with expected hashes and validation commands."} Continue until you have concrete verified results.`,
          },
        },
      ],
      checkpoints: [],
      created: timestamp,
      updated: timestamp,
    });
  },
  start(id: string, runtime: DurableAgentRuntime): DurableAgentRun | null {
    const run = load(id);
    if (!run || ["completed", "cancelled"].includes(run.status)) return run;
    if (!active.has(id)) {
      const execution = loop(id, runtime).finally(() => active.delete(id));
      active.set(id, execution);
    }
    return load(id);
  },
  resume(id: string, runtime: DurableAgentRuntime): DurableAgentRun | null {
    const run = load(id);
    if (!run || !["pending", "interrupted", "blocked", "running"].includes(run.status)) return run;
    if (run.status === "running" && run.leaseUntil && Date.parse(run.leaseUntil) > Date.now())
      return run;
    run.status = "pending";
    run.leaseUntil = undefined;
    run.leaseOwner = undefined;
    save(run);
    return this.start(id, runtime);
  },
  get: load,
  list(): DurableAgentRun[] {
    const entries = memoryStore.load();
    if (!Array.isArray(entries)) return [];
    return entries
      .filter((entry) => entry.key.startsWith(PREFIX))
      .map((entry) => {
        try {
          return JSON.parse(entry.value) as DurableAgentRun;
        } catch {
          return null;
        }
      })
      .filter((run): run is DurableAgentRun => Boolean(run));
  },
  cancel(id: string): DurableAgentRun | null {
    const run = load(id);
    if (!run) return null;
    run.status = "cancelled";
    run.leaseUntil = undefined;
    return save(run);
  },
  delete(id: string): boolean {
    if (active.has(id)) return false;
    return memoryStore.delete(key(id));
  },
};
