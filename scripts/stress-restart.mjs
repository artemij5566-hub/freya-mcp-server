import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const port = await new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    server.close(() => resolve(address.port));
  });
});
const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-restart-"));
const base = `http://127.0.0.1:${port}`;
let child;
const start = () => {
  child = spawn(process.execPath, ["--import", "tsx", "src/index.v2.ts", "--http"], {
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
};
const stop = async (force = false) => {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/PID", String(child.pid), "/T", ...(force ? ["/F"] : [])], {
      stdio: "ignore",
      windowsHide: true,
    });
  } else child.kill(force ? "SIGKILL" : "SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 700));
};
const healthy = async () => {
  for (let index = 0; index < 120; index++) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("health timeout");
};
const connect = async (name) => {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { "X-Freya-Workspace-Root": root } },
  });
  const client = new Client({ name, version: "1" });
  await client.connect(transport);
  return { client, transport };
};
let first;
let second;
let jobId;
try {
  start();
  await healthy();
  first = await connect("before-restart");
  const created = await first.client.callTool({
    name: "job_create",
    arguments: {
      name: "restart-resume",
      command: `node -e "require('fs').appendFileSync('resume.txt','run\\n');setTimeout(()=>process.exit(0),15000)"`,
      cwd: root,
      timeoutMs: 30000,
    },
  });
  const payload = JSON.parse(created.content.find((item) => item.type === "text").text);
  jobId = payload.id;
  await new Promise((resolve) => setTimeout(resolve, 800));
  await stop(true);
  await first.transport.close().catch(() => {});
  first = undefined;
  start();
  await healthy();
  second = await connect("after-restart");
  const statusResult = await second.client.callTool({ name: "job_list", arguments: {} });
  const jobs = JSON.parse(statusResult.content.find((item) => item.type === "text").text);
  const interrupted = jobs.find((item) => item.id === jobId);
  if (interrupted?.status !== "interrupted")
    throw new Error(`Expected interrupted, got ${JSON.stringify(interrupted)}`);
  await second.client.callTool({ name: "job_resume", arguments: { id: jobId } });
  const awaited = await second.client.callTool({
    name: "job_await",
    arguments: { id: jobId, timeoutMs: 30000 },
  });
  const completed = JSON.parse(awaited.content.find((item) => item.type === "text").text);
  if (completed.status !== "completed")
    throw new Error(`Resume failed: ${JSON.stringify(completed)}`);
  const runs = (await fsp.readFile(path.join(root, "resume.txt"), "utf8"))
    .trim()
    .split(/\r?\n/).length;
  if (runs !== 2) throw new Error(`Expected two executions, got ${runs}`);
  await second.client.callTool({ name: "job_delete", arguments: { id: jobId } }).catch(() => {});
  console.log(
    JSON.stringify(
      { restartRecovery: "ok", jobId, finalStatus: completed.status, executions: runs },
      null,
      2,
    ),
  );
} finally {
  await first?.transport.close().catch(() => {});
  await second?.transport.close().catch(() => {});
  await stop(true);
  await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
