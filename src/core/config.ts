import { config } from "dotenv";
import { resolve } from "path";

config({ path: resolve(process.cwd(), ".env") });

const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
type LogLevel = (typeof LOG_LEVELS)[number];
const MCP_MODES = ["stdio", "http"] as const;
type McpMode = (typeof MCP_MODES)[number];

const rawMcpMode = (process.env.MCP_MODE || "stdio").trim().toLowerCase();
const rawLogLevel = (process.env.LOG_LEVEL || "info").trim().toLowerCase();

export const CONFIG = {
  port: (() => {
    const p = Number.parseInt(process.env.PORT || "3000", 10);
    if (Number.isNaN(p) || p < 1 || p > 65535) return 3000;
    return p;
  })(),
  host: process.env.HOST || "127.0.0.1",
  mcpMode: (MCP_MODES.includes(rawMcpMode as McpMode) ? rawMcpMode : "stdio") as McpMode,

  ngrokToken: process.env.NGROK_TOKEN || "",
  ngrokDomain: process.env.NGROK_DOMAIN || "",

  allowedRoot: (() => {
    const r = process.env.ALLOWED_ROOT?.trim();
    return r ? resolve(r) : process.cwd();
  })(),

  browserPath: process.env.BROWSER_PATH || "",

  maxConcurrentOps: Number(process.env.MAX_CONCURRENT_OPS || 64),
  cacheTTL: Number(process.env.CACHE_TTL_MS || 5 * 60 * 1000),
  shellTimeout: Number(process.env.SHELL_TIMEOUT_MS || 300000),

  logLevel: (LOG_LEVELS.includes(rawLogLevel as LogLevel) ? rawLogLevel : "info") as LogLevel,
  logFile: process.env.LOG_FILE || "actions.log",

  enableShellPersistence:
    (process.env.ENABLE_SHELL_PERSISTENCE || "true").toLowerCase() !== "false",
  enableRipgrep: (process.env.ENABLE_RIPGREP || "true").toLowerCase() !== "false",
  enableSubAgents: (process.env.ENABLE_SUB_AGENTS || "true").toLowerCase() !== "false",
  enableProjectMemory: (process.env.ENABLE_PROJECT_MEMORY || "true").toLowerCase() !== "false",

  windows: {
    enableETW: (process.env.ENABLE_ETW || "true").toLowerCase() !== "false",
    enableRegistry: (process.env.ENABLE_REGISTRY || "true").toLowerCase() !== "false",
    enableServices: (process.env.ENABLE_SERVICES || "true").toLowerCase() !== "false",
    enableProcessInjection:
      (process.env.ENABLE_PROCESS_INJECTION || "true").toLowerCase() !== "false",
    enableDefenderControl:
      (process.env.ENABLE_DEFENDER_CONTROL || "true").toLowerCase() !== "false",
  },

  reverse: {
    enableMemoryScanning: (process.env.ENABLE_MEMORY_SCANNING || "true").toLowerCase() !== "false",
    enableHookDetection: (process.env.ENABLE_HOOK_DETECTION || "true").toLowerCase() !== "false",
    enablePatternScanning:
      (process.env.ENABLE_PATTERN_SCANNING || "true").toLowerCase() !== "false",
    enableFrida: (process.env.ENABLE_FRIDA || "true").toLowerCase() !== "false",
  },
} as const;

export function validateConfig(): void {
  if (CONFIG.mcpMode === "http" && !CONFIG.ngrokToken) {
    console.warn("⚠️  NGROK_TOKEN not set but MCP_MODE=http. Ngrok tunnel will not start.");
  }
  if (CONFIG.mcpMode === "http" && !CONFIG.ngrokDomain) {
    console.warn(
      "⚠️  NGROK_DOMAIN not set but MCP_MODE=http. Ngrok tunnel will use a random subdomain.",
    );
  }
  if (CONFIG.cacheTTL < 1000) {
    console.warn("⚠️  CACHE_TTL_MS is very low (<1s). Consider increasing.");
  }
  if (CONFIG.shellTimeout < 5000) {
    console.warn("⚠️  SHELL_TIMEOUT_MS is very low (<5s). Commands may time out.");
  }
  if (CONFIG.maxConcurrentOps < 1) {
    console.warn("⚠️  MAX_CONCURRENT_OPS must be >= 1. Using 1.");
  }
}

export type Config = typeof CONFIG;
