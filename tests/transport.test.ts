import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}
async function waitHealth(url: string) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${url}/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server health timeout");
}
function kill(child: ChildProcess) {
  if (process.platform === "win32" && child.pid)
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
  else child.kill("SIGKILL");
}
function text(result: any): string {
  return (
    result.content
      ?.filter((x: any) => x.type === "text")
      .map((x: any) => x.text)
      .join("\n") || ""
  );
}

test(
  "three Streamable HTTP agents remain isolated under parallel calls",
  { timeout: 120000 },
  async () => {
    const port = await freePort();
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-mcp-http-"));
    const base = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.v2.ts", "--http"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        ALLOWED_ROOT: root,
        NGROK_TOKEN: "",
        MCP_MODE: "http",
        FREYA_TOOL_PROFILE: "daily",
        FREYA_WORKSPACE_SETTINGS_PATH: path.join(root, "workspace-settings.json"),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const clients: Array<{ client: Client; transport: StreamableHTTPClientTransport }> = [];
    try {
      await waitHealth(base);
      const roots = await Promise.all(
        Array.from({ length: 3 }, async (_, index) => {
          const agentRoot = path.join(root, `agent-${index}`);
          await fsp.mkdir(agentRoot, { recursive: true });
          await fsp.writeFile(
            path.join(agentRoot, "package.json"),
            JSON.stringify({ name: `agent-${index}`, scripts: { test: "echo ok" } }),
          );
          return agentRoot;
        }),
      );
      for (let i = 0; i < 3; i++) {
        const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
          requestInit: { headers: { "X-Freya-Workspace-Root": roots[i] } },
        });
        const client = new Client({ name: `stress-${i}`, version: "1.0.0" });
        await client.connect(transport);
        clients.push({ client, transport });
      }
      assert.equal(new Set(clients.map((x) => x.transport.sessionId)).size, 3);
      assert.ok(clients.every(({ client }) => Boolean(client.getInstructions()?.trim())));
      assert.ok(
        clients.every(({ client }) => client.getInstructions()?.includes("<project_context>")),
      );
      const toolLists = await Promise.all(clients.map((x) => x.client.listTools()));
      assert.ok(toolLists.every((x) => x.tools.some((t) => t.name === "workspace_edit_validate")));
      assert.ok(toolLists.every((x) => x.tools.some((t) => t.name === "capability_call")));

      for (let index = 0; index < clients.length; index++) {
        assert.ok(clients[index].client.getInstructions()?.includes(roots[index]));
        const firstResult = await clients[index].client.callTool({
          name: "write_file",
          arguments: { path: "shared-name.txt", content: `owned-by-${index}` },
        });
        assert.match(text(firstResult), /one-time Freya reminder/);
        const secondResult = await clients[index].client.callTool({
          name: "file_info",
          arguments: { path: "shared-name.txt" },
        });
        assert.doesNotMatch(text(secondResult), /one-time Freya reminder/);
      }
      for (let i = 0; i < roots.length; i++)
        assert.equal(
          await fsp.readFile(path.join(roots[i], "shared-name.txt"), "utf8"),
          `owned-by-${i}`,
        );

      const chained = await clients[0].client.callTool({
        name: "capability_call",
        arguments: {
          name: "execute_command",
          arguments: { command: "$value='chain-ok'; Write-Output $value", allowChaining: true },
        },
      });
      assert.match(text(chained), /chain-ok/);

      const results = await Promise.all(
        clients.map((x, i) =>
          x.client.callTool({
            name: "shell_execute",
            arguments: { command: `Write-Output agent-${i}` },
          }),
        ),
      );
      for (let i = 0; i < results.length; i++) {
        assert.match(text(results[i]), new RegExp(`agent-${i}`));
        for (let j = 0; j < results.length; j++)
          if (j !== i) assert.doesNotMatch(text(results[i]), new RegExp(`agent-${j}`));
      }

      await clients[0].client.callTool({
        name: "write_file",
        arguments: { path: "patch.txt", content: "alpha\nbeta\n" },
      });
      const patchResult = await clients[0].client.callTool({
        name: "apply_patch",
        arguments: {
          diff: "--- a/patch.txt\n+++ b/patch.txt\n@@ -1,2 +1,2 @@\n alpha\n-beta\n+gamma\n",
        },
      });
      assert.equal((patchResult as any).isError, undefined);
      assert.equal(
        (await fsp.readFile(path.join(roots[0], "patch.txt"), "utf8")).replace(/\r\n/g, "\n"),
        "alpha\ngamma\n",
      );
      const sessions = (await (await fetch(`${base}/sessions`)).json()) as any[];
      assert.deepEqual(new Set(sessions.map((session) => session.root)), new Set(roots));
      const events = (await (await fetch(`${base}/activity?limit=100`)).json()) as any[];
      assert.ok(
        events.some((event) =>
          event.paths.some((value: string) => value.includes("shared-name.txt")),
        ),
      );

      const newDefault = path.join(root, "new-default");
      await fsp.mkdir(newDefault);
      const workspaceUpdate = await fetch(`${base}/admin/workspace`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: newDefault }),
      });
      assert.equal(workspaceUpdate.ok, true);
      const defaultTransport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
      const defaultClient = new Client({ name: "default-workspace-check", version: "1.0.0" });
      await defaultClient.connect(defaultTransport);
      const hiddenFirst = await defaultClient.callTool({
        name: "capability_call",
        arguments: { name: "permission_status", arguments: {} },
      });
      assert.match(text(hiddenFirst), /one-time Freya reminder/);
      clients.push({ client: defaultClient, transport: defaultTransport });
      assert.ok(defaultClient.getInstructions()?.includes(newDefault));
      for (let index = 0; index < 3; index++)
        assert.ok(clients[index].client.getInstructions()?.includes(roots[index]));

      const health = (await (await fetch(`${base}/health`)).json()) as any;
      assert.equal(health.streamableHttpSessions, 4);
      const readinessResponse = await fetch(`${base}/readiness`);
      const readiness = (await readinessResponse.json()) as any;
      assert.equal(readinessResponse.status, 200);
      assert.equal(readiness.ready, true);
      assert.equal(readiness.durableAgents.stale.length, 0);
      assert.ok(readiness.operations.maxConcurrent > 0);
    } finally {
      await Promise.all(
        clients.map(async (x) => {
          try {
            await x.transport.terminateSession();
          } catch {}
          try {
            await x.client.close();
          } catch {}
        }),
      );
      kill(child);
      await new Promise((resolve) => setTimeout(resolve, 750));
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  },
);
