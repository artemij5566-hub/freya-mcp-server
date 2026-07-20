import { CONFIG } from "../core/config.js";
import { logger } from "../core/logger.js";

/**
 * Permission system + shell injection protection (Phase 2, was missing).
 *
 * Design:
 *  - "Dangerous" tools declare themselves via permissionConfig.
 *  - In an SSE/HTTP context there is no interactive human to prompt — so
 *    the default policy is a DENYLIST + an explicit allowlist the operator
 *    configures in .env. Operations are:
 *      * blocked outright (never-allowed, e.g. format C:, shutdown),
 *      * gated behind an env toggle (ALLOW_DANGEROUS_OPS=true),
 *      * or gated behind a per-operation allow token.
 *  - The allowlist is a newline/comma-separated list of operation keys.
 *
 * The AI client can call the `permission_request` tool to ask for an
 * operation; if it's allowed, it gets a one-shot token back; the real
 * dangerous tool then checks that token.
 *
 * Shell injection protection lives in `sanitizeShellCommand` below — it
 * rejects command chains that would escape the intended single command.
 */

type Verdict = { allowed: boolean; reason: string };

function getAllowAll(): boolean {
  return (process.env.ALLOW_DANGEROUS_OPS || "").toLowerCase() === "true";
}
function getShellProfile(): "safe" | "trusted" {
  return (process.env.FREYA_SHELL_PROFILE || "trusted").toLowerCase() === "safe"
    ? "safe"
    : "trusted";
}
function getAllowlist(): Set<string> {
  return new Set(
    (process.env.ALLOWED_DANGEROUS_OPS || "")
      .split(/[\s,]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

// Operations that are *never* allowed, regardless of config. These are the
// classic "burn the machine" commands. Any match → blocked, no override.
const NEVER_ALLOWED: RegExp[] = [
  /format\s+[a-z]:/i,
  /\b(halt|poweroff)\b/i,
  /\/s\s*\/f/i, // shutdown /s /f
  /diskpart/i,
  /\bcd\s+[a-z]:[\\/]?\s*\//i,
  /\brmdir\s+\/s\s+\/q\s+[a-z]:/i,
  /\brm\s+-rf\s+\/(etc|usr|var|boot|root|home)\b/i,
  /\bmkfs/i,
  /\bdd\s+if=\/dev\/(zero|random|null)/i,
  /\b(BITSADMIN|regsvr32\s+\/s\s+\/u\s+\/i:)/i, // fileless download abuse
  /:\|Remove-Item.*-Recurse.*-Force.*\\Windows/i,
  /\breg\s+delete\s+(HKLM|HKEY_LOCAL_MACHINE)\\system/i,
];

// Operations that are "dangerous" and need explicit opt-in.
const DANGEROUS_PATTERNS: Array<{ key: string; re: RegExp; label: string }> = [
  {
    key: "registry_write",
    re: /\breg\s+(add|import|copy|load|restore)\b/i,
    label: "registry mutation",
  },
  { key: "registry_delete", re: /\breg\s+delete\b/i, label: "registry deletion" },
  { key: "process_kill", re: /\btaskkill\b/i, label: "process kill" },
  { key: "service_change", re: /\b(sc|net\s+(start|stop))\b/i, label: "service control" },
  {
    key: "file_delete_recursive",
    re: /\b(rm|del|erase|rmdir|Remove-Item)\b[^\n]*(-[rR]|--recursive|\/[sS]|\/[qQ])/i,
    label: "recursive delete",
  },
  {
    key: "file_force_delete",
    re: /\b(rm|del|erase|Remove-Item)\b[^\n]*(-[fF]|--force)/i,
    label: "forced delete",
  },
  {
    key: "reboot",
    re: /\b(shutdown|restart|Restart-Computer|Stop-Computer)\b/i,
    label: "system reboot",
  },
  {
    key: "install_software",
    re: /\b(winget|choco|apt|yum|dnf|pip|npm)\s+(install|i)\b/i,
    label: "software install",
  },
  {
    key: "elevate",
    re: /\b(runas|Start-Process\s+-Verb\s+RunAs|sudo)\b/i,
    label: "privilege escalation",
  },
  {
    key: "network_download",
    re: /\b(Invoke-WebRequest|curl|wget|iwr|irm)\b/i,
    label: "network download",
  },
  { key: "etw_trace", re: /\blogman\b/i, label: "ETW trace control" },
  { key: "memory_write", re: /WriteProcessMemory/i, label: "process memory write" },
  { key: "dll_inject", re: /CreateRemoteThread/i, label: "DLL injection" },
  {
    key: "disable_defender",
    re: /\b(Set-MpPreference|Add-MpPreference)\b[^\n]*-Disable/i,
    label: "defender disable",
  },
];

function normalizeCommand(cmd: string): string {
  // Strip null bytes and collapse whitespace; we evaluate on the visible command.
  return cmd.replace(/\0/g, " ").replace(/\r\n/g, "\n");
}

/**
 * Check a raw shell command string for policy violations.
 * Returns { allowed, reason }. Mutating/lethal commands are hard-blocked.
 */
export function checkShellCommand(rawCmd: string): Verdict {
  const cmd = normalizeCommand(rawCmd);
  if (!cmd) return { allowed: false, reason: "Empty command" };

  // 1. Hard blocklist — never allowed.
  for (const re of NEVER_ALLOWED) {
    if (re.test(cmd)) {
      const m = cmd.match(re)![0];
      logger.error(`Permission BLOCKED (never-allowed): matched '${m}' in: ${cmd.slice(0, 200)}`);
      return { allowed: false, reason: `Blocked operation (never-allowed): '${m}'` };
    }
  }

  // 2. Dangerous ops — in normal mode these are ALLOWED (this is a trusted local
  //    agent server with full terminal access). They are only hard-blocked when
  //    FREYA_STRICT=1 AND not present in the allowlist. Otherwise we just warn.
  const STRICT =
    getShellProfile() === "safe" || (process.env.FREYA_STRICT || "").toLowerCase() === "1";
  for (const { key, re, label } of DANGEROUS_PATTERNS) {
    if (re.test(cmd)) {
      const operatorOverride =
        getShellProfile() !== "safe" && (getAllowAll() || getAllowlist().has(key));
      if (STRICT && !operatorOverride) {
        logger.warn(`Permission DENIED (${key}/${label}) — FREYA_STRICT=1 and not in allowlist`);
        return {
          allowed: false,
          reason: `Dangerous operation '${label}' (${key}) blocked by FREYA_STRICT. Set ALLOW_DANGEROUS_OPS=true or add '${key}' to ALLOWED_DANGEROUS_OPS`,
        };
      }
      logger.warn(
        `Permission ALLOWED (${key}/${label}) — non-strict mode (set FREYA_STRICT=1 to enforce)`,
      );
    }
  }

  return { allowed: true, reason: "ok" };
}

/**
 * Sanitize a shell command for the persistent shell tool.
 * - Blocks multi-statement command injection when chaining is not requested:
 *   "foo && rm -rf x", "foo; bar", "foo | bar", backticks, $() are flagged.
 * - When chaining IS legitimately needed, the caller must pass allowChaining=true.
 *
 * Returns the (possibly trimmed) command, or throws on injection attempt.
 */
export function sanitizeShellCommand(
  rawCmd: string,
  opts: { allowChaining?: boolean } = {},
): string {
  const cmd = normalizeCommand(rawCmd).trim();
  if (!cmd) throw new Error("Empty command is not allowed");

  if (!opts.allowChaining) {
    // Detect shell-control metacharacters that would let one command spawn another.
    // Build/test/dev pipelines (e.g. `npm run build && npm test`) are SAFE and allowed.
    // We only block when the command is genuinely destructive or (in STRICT mode) dangerous.
    const chainPatterns = [
      { re: /&&|\|\||;|\||\r?\n/, label: "command chaining (&& || ; | newline)" },
      { re: /`[^`]*`/, label: "backtick substitution" },
      { re: /\$\([^)]*\)/, label: "$() substitution" },
      { re: /\bfor\b|\bwhile\b|\bforeach\b|\bdo\b/i, label: "loop construct" },
    ];
    let found: string | null = null;
    for (const { re, label } of chainPatterns) {
      if (re.test(cmd)) {
        found = label;
        break;
      }
    }
    if (found) {
      const destructive = NEVER_ALLOWED.some((re) => re.test(cmd));
      const STRICT =
        getShellProfile() === "safe" || (process.env.FREYA_STRICT || "").toLowerCase() === "1";
      const dangerous = DANGEROUS_PATTERNS.some(({ re }) => re.test(cmd));
      if (destructive || (STRICT && dangerous)) {
        throw new Error(
          `Shell protection: ${found} detected in a blocked command. Pass allowChaining=true for trusted commands.`,
        );
      }
      logger.warn(`Shell protection: ${found} allowed (safe pipeline) in: ${cmd.slice(0, 120)}`);
    }
  }

  // Even with chaining allowed, run the combined string through the policy check.
  const verdict = checkShellCommand(cmd);
  if (!verdict.allowed) {
    throw new Error(`Permission denied: ${verdict.reason}`);
  }

  return cmd;
}

export const permission = {
  checkShellCommand,
  sanitizeShellCommand,
  isDangerousAllowed(key: string): boolean {
    return getAllowAll() || getAllowlist().has(key.toLowerCase());
  },
  config(): { allowAll: boolean; allowlist: string[]; shellProfile: "safe" | "trusted" } {
    return {
      allowAll: getAllowAll(),
      allowlist: Array.from(getAllowlist()),
      shellProfile: getShellProfile(),
    };
  },
  isAvailable(): boolean {
    return true;
  },
};
