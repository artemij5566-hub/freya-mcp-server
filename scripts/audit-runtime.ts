import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const defaultPort = process.env.PORT || "3000";
const url = new URL(
  process.argv[2] || process.env.FREYA_MCP_URL || `http://127.0.0.1:${defaultPort}/mcp`,
);
const transport = new StreamableHTTPClientTransport(url);
const client = new Client({ name: "freya-runtime-audit", version: "1.0.0" });
await client.connect(transport);
try {
  const [tools, resources, prompts] = await Promise.all([
    client.listTools(),
    client.listResources(),
    client.listPrompts(),
  ]);
  const instructions = client.getInstructions() || "";
  console.log(
    JSON.stringify(
      {
        sessionId: transport.sessionId,
        toolCount: tools.tools.length,
        toolNames: tools.tools.map((tool) => tool.name),
        resourceCount: resources.resources.length,
        resources: resources.resources.map((resource) => resource.uri),
        promptCount: prompts.prompts.length,
        prompts: prompts.prompts.map((prompt) => prompt.name),
        instructionChars: instructions.length,
        instructionBytes: Buffer.byteLength(instructions),
        hasCompactContract: instructions.includes("<freya_operating_contract>"),
        hasProjectContext: instructions.includes("<project_context>"),
      },
      null,
      2,
    ),
  );
} finally {
  await transport.terminateSession().catch(() => {});
  await client.close().catch(() => {});
}
