import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { execSync, execFileSync, spawn } from "node:child_process";
import { z } from "zod";
import { fileCache } from "../../core/cache.js";
import { sanitizeShellCommand } from "../../core/permission.js";
import { artifactStore } from "../../core/artifact-store.js";

export function registerGitTools(runtime: any): void {
  const {
    ctx,
    ignore,
    procs,
    appendLog,
    killProc,
    txt,
    safe,
    globToRegex,
    walk,
    readCached,
    parseUnifiedDiff,
    similarity,
    stripHtml,
    hasTool,
    getBrowserSession,
    getPage,
    browserSessions,
  } = runtime;
  const { server, resolveSafe, getRoot, backupIfExists, sessionEnv, browserPath, sessionId } = ctx;
  // ── GIT ────────────────────────────────────────────────────────────────
  const gitSafe = (cmd: string, workdir: string) =>
    execSync(cmd, {
      cwd: workdir,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
  const gitRun = (args: string[], workdir: string): string => {
    try {
      return execFileSync("git", args, {
        cwd: workdir,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        timeout: 15000,
      }).trim();
    } catch (e: any) {
      return (e.stdout ?? "") + (e.stderr ?? "");
    }
  };

  server.tool(
    "git_status",
    { path: z.string().optional() },
    safe(async ({ path: p }: any) => {
      return { content: [txt(gitSafe("git status", p ? resolveSafe(p) : getRoot()))] };
    }),
  );
  server.tool(
    "git_diff",
    { path: z.string().optional(), staged: z.boolean().optional(), file: z.string().optional() },
    safe(async ({ path: p, staged, file }: any) => {
      const wd = p ? resolveSafe(p) : getRoot();
      const args = ["diff"];
      if (staged) args.push("--staged");
      if (file) args.push("--", resolveSafe(file));
      return { content: [txt(gitRun(args, wd) || "(no changes)")] };
    }),
  );
  server.tool(
    "git_commit",
    { path: z.string().optional(), message: z.string() },
    safe(async ({ path: p, message }: any) => {
      const wd = p ? resolveSafe(p) : getRoot();
      if (typeof message !== "string" || !message.trim())
        throw new Error("Commit message required");
      gitRun(["add", "-A"], wd);
      return { content: [txt(gitRun(["commit", "-m", message], wd) || "(committed)")] };
    }),
  );
  server.tool(
    "git_branch",
    { path: z.string().optional(), newBranch: z.string().optional() },
    safe(async ({ path: p, newBranch }: any) => {
      const wd = p ? resolveSafe(p) : getRoot();
      if (newBranch) {
        if (!/^[a-zA-Z0-9._\/-]+$/.test(newBranch)) throw new Error("Invalid branch name");
        return {
          content: [
            txt(
              gitRun(["checkout", "-b", newBranch], wd) || `Switched to new branch: ${newBranch}`,
            ),
          ],
        };
      }
      return { content: [txt(gitRun(["branch"], wd))] };
    }),
  );
  server.tool(
    "git_push",
    { path: z.string().optional(), remote: z.string().optional(), branch: z.string().optional() },
    safe(async ({ path: p, remote, branch }: any) => {
      const wd = p ? resolveSafe(p) : getRoot();
      const r = remote || "origin";
      const b = branch || "HEAD";
      if (!/^[a-zA-Z0-9._\/-]+$/.test(r) || !/^[a-zA-Z0-9._\/-]+$/.test(b))
        throw new Error("Invalid remote/branch name");
      return { content: [txt(gitRun(["push", r, b], wd))] };
    }),
  );
}
