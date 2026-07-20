<p align="center">
  <img src="banner.svg" alt="Freya MCP Server" width="100%">
</p>

<p align="center">
  <a href="usecase.png" target="_blank">
    <img src="usecase.png" alt="Showcase" width="600">
    <br>
    <em>Click to view full screenshot</em>
  </a>
</p>

# Freya MCP Server

**The most powerful filesystem MCP server out there.** Period.

Freya gives AI agents full control over your dev environment. Filesystem, shell, browser, Windows internals, reverse engineering, code intelligence, agent orchestration. All in one server.

This is not a toy. This is a tool that outperforms Claude Code in raw filesystem capabilities. Native Windows support. Real process control. Real memory operations. Real LSP. Real browser automation.

## Why Freya?

Claude Code is good for what it does. But it runs in a sandbox. It cant do half of what Freya does out of the box. Need to read process memory? Patch a binary? Walk the registry? Inject a DLL? Control Windows services? Freya does it. Claude Code doesnt.

This is a real engineer tool for real engineering work.

## What it can do

**Filesystem**
Read, write, move, copy, delete. Atomic writes with conflict detection via SHA-256. Path traversal protection. Backup history. Everything you expect from a pro-level filesystem tool.

**Shell & Processes**
Run commands with smart timeouts, permission gating, injection-safe sanitization. Durable background jobs with streaming output. Cancel, resume, restart.

**Windows System Tools**
Registry (read, write, search, delete). Process management (list, kill, suspend, resume). Windows Services (start, stop, list). DLL injection. ETW tracing.

**Reverse Engineering**
Read/write process memory. Scan with AOB patterns. Enumerate modules. Resolve base addresses. PE analysis (headers, exports, imports, sections). Hook detection. Signature verification.

**Code Intelligence**
Full LSP integration. Go to definition, references, hover info, symbols, diagnostics. Rename across the whole workspace with validation pipelines.

**Agent Orchestration**
Durable task management with streaming output. Todo management. Context compression. Project memory. Multi-agent orchestration with persistent agents.

**Browser & Web**
Playwright automation. Clipboard access. File downloads. HTTP requests. Web scraping.

## Quick Start

```bash
git clone https://github.com/artemij5566-hub/freya-mcp-server.git
cd freya-mcp-server
npm install
cp .env.example .env

# Edit .env with your settings
# Start (stdio mode)
npm start

# Or start with HTTP mode (asks for port and ngrok settings)
start-http.bat
```

## Use with Claude Desktop

Add to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "freya": {
      "command": "node",
      "args": ["path/to/freya-mcp-server/dist/index.v2.js"],
      "env": {
        "ALLOWED_ROOT": "C:\\Projects",
        "FREYA_TOOL_PROFILE": "full"
      }
    }
  }
}
```

## Requirements

- Node.js >= 22
- Windows (for system tools and reverse engineering features)

## Dev Commands

```bash
npm run dev       # Watch mode with HTTP dashboard
npm run build     # Build TypeScript + native addon
npm run test      # Run tests
npm run check     # Full check (typecheck + test + lint + build)
```

## License

Custom license. You can use, modify, and share Freya freely. You cannot rebrand it as your own product and sell it. See [LICENSE](LICENSE) for details.
