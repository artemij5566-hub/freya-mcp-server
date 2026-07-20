import { spawn } from "node:child_process";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const AGENTS = Number(process.env.BROWSER_STRESS_AGENTS || 3);
const ROUNDS = Number(process.env.BROWSER_STRESS_ROUNDS || 10);
const port = await new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    server.close(() => resolve(address.port));
  });
});
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ["--import", "tsx", "src/index.v2.ts", "--http"], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    PORT: String(port),
    HOST: "127.0.0.1",
    MCP_MODE: "http",
    NGROK_TOKEN: "",
    FREYA_TOOL_PROFILE: "full",
    BROWSER_HEADLESS: "true",
  },
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});
let stderr = "";
child.stderr.on("data", (chunk) => {
  stderr += String(chunk);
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
    if (index === 149) throw new Error(`health timeout: ${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  for (let index = 0; index < AGENTS; index++) {
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
    const client = new Client({ name: `browser-stress-${index}`, version: "1" });
    await client.connect(transport);
    clients.push({ client, transport, index });
  }
  const failures = [];
  const latencies = [];
  const started = performance.now();
  await Promise.all(
    clients.map(async ({ client, index }) => {
      for (let round = 0; round < ROUNDS; round++) {
        const began = performance.now();
        try {
          const html = encodeURIComponent(
            `<title>agent-${index}-${round}</title><main><button id="b-${index}">Round ${round}</button><input name="q" value="${round}"></main>`,
          );
          await client.callTool({
            name: "browser_navigate",
            arguments: { url: `data:text/html,${html}`, waitUntil: "load" },
          });
          const snapshot = await client.callTool({
            name: "browser_snapshot",
            arguments: { includeText: true },
          });
          const text = snapshot.content
            .filter((item) => item.type === "text")
            .map((item) => item.text)
            .join("\n");
          if (!text.includes(`agent-${index}-${round}`) || !text.includes(`#b-${index}`))
            throw new Error("snapshot isolation mismatch");
          const screenshot = await client.callTool({
            name: "browser_screenshot",
            arguments: { format: "jpeg", quality: 55, saveArtifact: false },
          });
          if (!screenshot.content.some((item) => item.type === "image"))
            throw new Error("image missing");
          latencies.push(performance.now() - began);
        } catch (error) {
          failures.push({ index, round, error: String(error) });
        }
      }
    }),
  );
  await Promise.all(
    clients.map(({ client }) => client.callTool({ name: "browser_close", arguments: {} })),
  );
  const elapsed = performance.now() - started;
  latencies.sort((a, b) => a - b);
  const p95 = latencies[Math.floor(latencies.length * 0.95)] || 0;
  console.log(
    JSON.stringify(
      {
        agents: AGENTS,
        rounds: ROUNDS,
        workflows: AGENTS * ROUNDS,
        failures: failures.slice(0, 10),
        failureCount: failures.length,
        elapsedMs: Math.round(elapsed),
        workflowsPerSecond: Number(((AGENTS * ROUNDS) / (elapsed / 1000)).toFixed(2)),
        p95Ms: Number(p95.toFixed(1)),
        stderrTail: stderr.slice(-2000),
      },
      null,
      2,
    ),
  );
  if (failures.length) process.exitCode = 1;
} finally {
  await Promise.allSettled(clients.map(({ transport }) => transport.close()));
  kill();
}
