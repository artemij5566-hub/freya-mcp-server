import { randomUUID } from "node:crypto";
import { memoryStore } from "../../core/sqlite-store.js";
import { taskManager } from "./task.js";

const PREFIX = "autonomy:run:";
export type RunStatus =
  | "planned"
  | "running"
  | "blocked"
  | "validating"
  | "review"
  | "completed"
  | "cancelled";
export type StepStatus = "pending" | "running" | "completed" | "failed" | "skipped";
export interface AutonomousStep {
  id: string;
  title: string;
  kind: "command" | "edit" | "delegate" | "review" | "manual";
  command?: string;
  cwd?: string;
  status: StepStatus;
  evidence?: string;
  jobId?: string;
}
export interface AutonomousRun {
  id: string;
  objective: string;
  acceptanceCriteria: string[];
  steps: AutonomousStep[];
  validation: Array<{ name: string; command: string; cwd?: string }>;
  status: RunStatus;
  checkpoint: number;
  notes: string[];
  created: string;
  updated: string;
}
const now = () => new Date().toISOString();
function key(id: string) {
  return `${PREFIX}${id}`;
}
function save(run: AutonomousRun) {
  run.updated = now();
  memoryStore.save(key(run.id), JSON.stringify(run));
  return run;
}
function parse(value: string): AutonomousRun | null {
  try {
    return JSON.parse(value) as AutonomousRun;
  } catch {
    return null;
  }
}
function load(id: string) {
  const entry = memoryStore.load(key(id));
  return entry && !Array.isArray(entry) ? parse(entry.value) : null;
}

export const autonomousLoop = {
  create(input: {
    objective: string;
    acceptanceCriteria: string[];
    steps: Array<Omit<AutonomousStep, "id" | "status">>;
    validation?: Array<{ name: string; command: string; cwd?: string }>;
  }): AutonomousRun {
    const timestamp = now();
    return save({
      id: `run_${randomUUID()}`,
      objective: input.objective,
      acceptanceCriteria: input.acceptanceCriteria,
      steps: input.steps.map((step, index) => ({
        ...step,
        id: `step_${index + 1}`,
        status: "pending",
      })),
      validation: input.validation || [],
      status: "planned",
      checkpoint: 0,
      notes: [],
      created: timestamp,
      updated: timestamp,
    });
  },
  get(id: string) {
    return load(id);
  },
  list(): AutonomousRun[] {
    const entries = memoryStore.load();
    if (!Array.isArray(entries)) return [];
    return entries
      .filter((entry) => entry.key.startsWith(PREFIX))
      .map((entry) => parse(entry.value))
      .filter((run): run is AutonomousRun => Boolean(run))
      .sort((a, b) => b.updated.localeCompare(a.updated));
  },
  checkpoint(
    id: string,
    input: {
      stepId?: string;
      status?: StepStatus;
      evidence?: string;
      note?: string;
      runStatus?: RunStatus;
    },
  ) {
    const run = load(id);
    if (!run) return null;
    if (input.stepId) {
      const step = run.steps.find((candidate) => candidate.id === input.stepId);
      if (!step) throw new Error(`Unknown step: ${input.stepId}`);
      if (input.status) step.status = input.status;
      if (input.evidence) step.evidence = input.evidence;
      const index = run.steps.indexOf(step);
      if (step.status === "completed" && index >= run.checkpoint) run.checkpoint = index + 1;
    }
    if (input.note) run.notes.push(`${now()} ${input.note}`);
    if (input.runStatus) run.status = input.runStatus;
    if (
      run.steps.every((step) => ["completed", "skipped"].includes(step.status)) &&
      run.status !== "validating"
    )
      run.status = run.validation.length ? "validating" : "review";
    return save(run);
  },
  async advance(id: string): Promise<AutonomousRun | null> {
    const run = load(id);
    if (!run || ["completed", "cancelled"].includes(run.status)) return run;
    run.status = "running";
    const active = run.steps.find((step) => step.status === "running");
    if (active?.jobId) {
      const job = await taskManager.status(active.jobId);
      if (job?.status === "running") return save(run);
      active.status = job?.status === "completed" ? "completed" : "failed";
      active.evidence = `job=${active.jobId} status=${job?.status || "missing"} exit=${job?.exitCode ?? "unknown"}`;
      if (active.status === "failed") {
        const retryMarker = `retry:${active.id}`;
        if (!run.notes.some((note) => note.includes(retryMarker))) {
          run.notes.push(
            `${now()} ${retryMarker} first command attempt failed; retrying once (${active.evidence})`,
          );
          active.status = "pending";
          active.jobId = undefined;
          active.evidence = undefined;
          save(run);
          return this.advance(id);
        }
        run.status = "blocked";
        return save(run);
      }
      run.checkpoint = Math.max(run.checkpoint, run.steps.indexOf(active) + 1);
    }
    const next = run.steps.find((step) => step.status === "pending");
    if (next) {
      if (next.kind !== "command" || !next.command) {
        next.status = "running";
        run.status = next.kind === "review" ? "review" : "blocked";
        run.notes.push(`${now()} awaiting ${next.kind} checkpoint: ${next.title}`);
        return save(run);
      }
      const job = await taskManager.create(`${run.id}:${next.id} ${next.title}`, next.command, {
        cwd: next.cwd,
      });
      next.jobId = job.id;
      next.status = "running";
      await taskManager.start(job.id);
      return save(run);
    }
    run.status = "validating";
    for (const validation of run.validation) {
      const marker = `validation:${validation.name}`;
      if (run.notes.some((note) => note.includes(`${marker}=passed`))) continue;
      const job = await taskManager.create(`${run.id} ${marker}`, validation.command, {
        cwd: validation.cwd,
      });
      await taskManager.start(job.id);
      const result = await taskManager.wait(job.id, 10 * 60 * 1000);
      const passed = result?.status === "completed";
      run.notes.push(`${now()} ${marker}=${passed ? "passed" : "failed"} job=${job.id}`);
      if (!passed) {
        run.status = "blocked";
        return save(run);
      }
    }
    run.status = "review";
    run.notes.push(`${now()} validation passed; self-review and acceptance evidence required`);
    return save(run);
  },
  complete(id: string, evidence: string[]) {
    const run = load(id);
    if (!run) return null;
    if (run.status !== "review")
      throw new Error("Run must pass validation and enter review before completion");
    if (evidence.length < run.acceptanceCriteria.length)
      throw new Error("Provide evidence for every acceptance criterion");
    run.notes.push(...evidence.map((item, index) => `${now()} acceptance[${index + 1}]=${item}`));
    run.status = "completed";
    return save(run);
  },
  cancel(id: string) {
    const run = load(id);
    if (!run) return null;
    run.status = "cancelled";
    return save(run);
  },
};
