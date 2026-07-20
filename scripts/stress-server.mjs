import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const AGENTS = Number(process.env.STRESS_AGENTS || 10);
const CALLS = Number(process.env.STRESS_CALLS || 1000);
const CONCURRENCY = Number(process.env.STRESS_CONCURRENCY || 50);
const port = await new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    server.close(() => resolve(address.port));
  });
});
const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-stress-"));
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ["--import", "tsx", "src/index.v2.ts", "--http"], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    PORT: String(port),
    HOST: "127.0.0.1",
    MCP_MODE: "http",
    NGROK_TOKEN: "",
    ALLOWED_ROOT: root,
    FREYA_TOOL_PROFILE: "daily",
    FREYA_DB_PATH: path.join(root, "data.db"),
    FREYA_JOB_LOG_DIR: path.join(root, "jobs"),
    FREYA_ARTIFACT_DIR: path.join(root, "artifacts"),
    FREYA_WORKSPACE_SETTINGS_PATH: path.join(root, "workspace.json"),
  },
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});
let serverErrors = "";
child.stderr.on("data", (chunk) => {
  serverErrors += String(chunk);
});
const kill = () => {
  if (process.platform === "win32" && child.pid)
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
  else child.kill("SIGKILL");
};
const clients = [];
try {
  for (let index = 0; index < 150; index++) {
    try {
      if ((await fetch(`${base}/health`)).ok) break;
    } catch {}
    if (index === 149) throw new Error(`Health timeout: ${serverErrors}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  for (let index = 0; index < AGENTS; index++) {
    const agentRoot = path.join(root, `agent-${index}`);
    await fsp.mkdir(agentRoot, { recursive: true });
    await fsp.writeFile(path.join(agentRoot, "seed.txt"), `agent-${index}`);
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { "X-Freya-Workspace-Root": agentRoot } },
    });
    const client = new Client({ name: `stress-${index}`, version: "1" });
    await client.connect(transport);
    clients.push({ client, transport, root: agentRoot, index });
  }
  const failures = [];
  const jobIds = [];
  for (const target of clients) {
    const created = await target.client.callTool({
      name: "job_create",
      arguments: {
        name: `isolated-${target.index}`,
        command: 'node -e "process.exit(0)"',
        start: false,
      },
    });
    const task = JSON.parse(created.content.find((item) => item.type === "text").text);
    jobIds.push(task.id);
  }
  for (const target of clients) {
    const listed = await target.client.callTool({ name: "job_list", arguments: {} });
    const jobs = JSON.parse(listed.content.find((item) => item.type === "text").text);
    if (!jobs.some((job) => job.id === jobIds[target.index]))
      failures.push({ agent: target.index, error: "own job missing" });
    if (jobs.some((job) => jobIds.includes(job.id) && job.id !== jobIds[target.index]))
      throw new Error(`job isolation failure for agent ${target.index}`);
  }
  const forbidden = await clients[0].client.callTool({
    name: "job_start",
    arguments: { id: jobIds[1] },
  });
  if (!forbidden.isError) throw new Error("cross-agent job control was allowed");
  for (const target of clients)
    await target.client.callTool({ name: "job_delete", arguments: { id: jobIds[target.index] } });

  const latencies = [];
  let cursor = 0;
  const started = performance.now();
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (true) {
      const callIndex = cursor++;
      if (callIndex >= CALLS) return;
      const target = clients[callIndex % clients.length];
      const began = performance.now();
      try {
        const result = await target.client.callTool({
          name: "file_info",
          arguments: { path: "seed.txt" },
        });
        const text = result.content
          .filter((item) => item.type === "text")
          .map((item) => item.text)
          .join("\n");
        if (result.isError || !text.includes("seed.txt"))
          throw new Error(text || "bad file_info response");
        latencies.push(performance.now() - began);
      } catch (error) {
        failures.push({ callIndex, agent: target.index, error: String(error) });
      }
    }
  });
  await Promise.all(workers);
  const elapsed = performance.now() - started;
  for (const target of clients) {
    const result = await target.client.callTool({
      name: "read_file",
      arguments: { path: "seed.txt" },
    });
    const text = result.content
      .filter((item) => item.type === "text")
      .map((item) => item.text)
      .join("\n");
    if (!text.includes(`agent-${target.index}`))
      failures.push({ agent: target.index, error: "workspace isolation failure" });
  }
  const health = await fetch(`${base}/health`).then((response) => response.json());
  const sessions = await fetch(`${base}/sessions`).then((response) => response.json());
  const metrics = await fetch(`${base}/metrics`).then((response) => response.json());
  latencies.sort((a, b) => a - b);
  const percentile = (p) =>
    latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))] || 0;
  const report = {
    agents: AGENTS,
    calls: CALLS,
    concurrency: CONCURRENCY,
    failures: failures.slice(0, 20),
    failureCount: failures.length,
    elapsedMs: Math.round(elapsed),
    callsPerSecond: Number((CALLS / (elapsed / 1000)).toFixed(1)),
    latencyMs: {
      p50: Number(percentile(0.5).toFixed(1)),
      p95: Number(percentile(0.95).toFixed(1)),
      p99: Number(percentile(0.99).toFixed(1)),
      max: Number((latencies.at(-1) || 0).toFixed(1)),
    },
    health,
    sessionCount: sessions.length,
    metricCalls: metrics.totalCalls,
    stderrTail: serverErrors.slice(-2000),
  };
  console.log(JSON.stringify(report, null, 2));
  if (failures.length || !health.ok || sessions.length !== AGENTS) process.exitCode = 1;
} finally {
  await Promise.allSettled(clients.map(({ transport }) => transport.close()));
  kill();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
