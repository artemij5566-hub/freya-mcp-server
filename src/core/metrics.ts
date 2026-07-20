import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

interface ToolMetric {
  name: string;
  calls: number;
  errors: number;
  totalMs: number;
  maxMs: number;
  minMs: number;
  durations: number[];
  inputBytes: number;
  outputBytes: number;
}
interface Stored {
  startedAt: string;
  tools: ToolMetric[];
}
const FILE = path.join(process.cwd(), ".mcp_metrics.json");
const MAX_SAMPLES = 512;
const percentile = (values: number[], p: number) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
};
class Metrics {
  private tools = new Map<string, ToolMetric>();
  private sessions = 0;
  private startedAt = new Date().toISOString();
  private dirty = false;
  private timer: NodeJS.Timeout;
  constructor() {
    try {
      const stored = JSON.parse(fs.readFileSync(FILE, "utf8")) as Stored;
      this.startedAt = stored.startedAt || this.startedAt;
      for (const metric of stored.tools || []) {
        if (/^(blender_|screen_|take_screenshot$)/i.test(metric.name)) continue;
        this.tools.set(metric.name, {
          ...metric,
          durations: metric.durations || [],
          inputBytes: metric.inputBytes || 0,
          outputBytes: metric.outputBytes || 0,
        });
      }
    } catch {}
    this.timer = setInterval(() => void this.flush(), 10_000);
    this.timer.unref();
  }
  recordToolCall(
    name: string,
    durationMs: number,
    isError: boolean,
    inputBytes = 0,
    outputBytes = 0,
  ): void {
    let metric = this.tools.get(name);
    if (!metric) {
      metric = {
        name,
        calls: 0,
        errors: 0,
        totalMs: 0,
        maxMs: 0,
        minMs: Number.POSITIVE_INFINITY,
        durations: [],
        inputBytes: 0,
        outputBytes: 0,
      };
      this.tools.set(name, metric);
    }
    metric.calls++;
    metric.totalMs += durationMs;
    metric.maxMs = Math.max(metric.maxMs, durationMs);
    metric.minMs = Math.min(metric.minMs, durationMs);
    if (isError) metric.errors++;
    metric.inputBytes += inputBytes;
    metric.outputBytes += outputBytes;
    metric.durations.push(durationMs);
    if (metric.durations.length > MAX_SAMPLES)
      metric.durations.splice(0, metric.durations.length - MAX_SAMPLES);
    this.dirty = true;
  }
  setSessions(n: number): void {
    this.sessions = n;
  }
  async flush(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    const temp = `${FILE}.${process.pid}.tmp`;
    await fsp.writeFile(
      temp,
      JSON.stringify({
        startedAt: this.startedAt,
        tools: [...this.tools.values()],
      } satisfies Stored),
      "utf8",
    );
    await fsp.rename(temp, FILE).catch(async () => {
      await fsp.rm(FILE, { force: true });
      await fsp.rename(temp, FILE);
    });
  }
  getReport(): Record<string, unknown> {
    const tools = [...this.tools.values()]
      .map((m) => ({
        name: m.name,
        calls: m.calls,
        errors: m.errors,
        avgMs: m.calls ? Math.round(m.totalMs / m.calls) : 0,
        p50Ms: Math.round(percentile(m.durations, 0.5)),
        p95Ms: Math.round(percentile(m.durations, 0.95)),
        maxMs: m.maxMs,
        minMs: Number.isFinite(m.minMs) ? m.minMs : 0,
        inputBytes: m.inputBytes,
        outputBytes: m.outputBytes,
        errorRate: m.calls ? `${((m.errors / m.calls) * 100).toFixed(1)}%` : "0%",
      }))
      .sort((a, b) => b.calls - a.calls);
    const totalCalls = tools.reduce((s, t) => s + t.calls, 0);
    const totalErrors = tools.reduce((s, t) => s + t.errors, 0);
    return {
      activeSessions: this.sessions,
      startedAt: this.startedAt,
      totalCalls,
      totalErrors,
      totalInputBytes: tools.reduce((s, t) => s + t.inputBytes, 0),
      totalOutputBytes: tools.reduce((s, t) => s + t.outputBytes, 0),
      globalErrorRate: totalCalls ? `${((totalErrors / totalCalls) * 100).toFixed(1)}%` : "0%",
      uptimeSeconds: Math.floor(process.uptime()),
      topTools: tools.slice(0, 20),
      allTools: tools,
    };
  }
  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.flush();
  }
}
export const metrics = new Metrics();
