import { spawn, spawnSync } from "node:child_process";
import { resolve, relative } from "node:path";
import { existsSync } from "node:fs";
import { logger } from "../core/logger.js";
export interface SearchHit {
  file: string;
  line: number;
  text: string;
}
class RipgrepWrapper {
  private rgPath: string;
  private available = false;
  constructor() {
    const bundled = resolve(process.cwd(), "bin", "rg.exe");
    this.rgPath = existsSync(bundled) ? bundled : "rg";
    try {
      this.available =
        spawnSync(this.rgPath, ["--version"], { stdio: "ignore", timeout: 5000 }).status === 0;
    } catch {}
    if (this.available) logger.info(`Ripgrep is available at ${this.rgPath}`);
  }
  isAvailable() {
    return this.available;
  }
  async search(
    pattern: string,
    searchPath: string,
    options: {
      regex?: boolean;
      caseSensitive?: boolean;
      maxResults?: number;
      includePattern?: string;
      excludePattern?: string;
      allowedRoot?: string;
    } = {},
  ): Promise<SearchHit[]> {
    if (!this.available) throw new Error("Ripgrep is not available");
    const root = resolve(options.allowedRoot || process.cwd());
    const abs = resolve(searchPath);
    const rel = relative(root, abs);
    if (rel.startsWith("..") || resolve(rel) === rel)
      throw new Error(`Path '${searchPath}' escapes allowed root`);
    const args: string[] = [];
    if (!options.regex) args.push("--fixed-strings");
    if (!options.caseSensitive) args.push("--ignore-case");
    if (options.includePattern) args.push("--glob", options.includePattern);
    if (options.excludePattern) args.push("--glob", `!${options.excludePattern.replace(/^!/, "")}`);
    args.push("--json", "--", pattern, abs);
    const limit = Math.max(1, options.maxResults || 500);
    const results: SearchHit[] = [];
    return new Promise((ok, bad) => {
      const proc = spawn(this.rgPath, args, {
        cwd: root,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let carry = "";
      let stderr = "";
      let done = false;
      const timer = setTimeout(() => {
        done = true;
        proc.kill();
        bad(new Error("Ripgrep timed out after 120s"));
      }, 120000);
      const stop = () => {
        if (results.length >= limit && !done) {
          done = true;
          proc.kill();
        }
      };
      proc.stdout.on("data", (d) => {
        carry += d.toString();
        const lines = carry.split(/\r?\n/);
        carry = lines.pop() || "";
        for (const line of lines) {
          try {
            const j = JSON.parse(line);
            if (j.type === "match")
              results.push({
                file: j.data?.path?.text || "?",
                line: j.data?.line_number || 0,
                text: (j.data?.lines?.text || "").trimEnd(),
              });
          } catch {}
          if (results.length >= limit) {
            stop();
            break;
          }
        }
      });
      proc.stderr.on("data", (d) => {
        stderr += d.toString();
      });
      proc.on("error", (e) => {
        clearTimeout(timer);
        if (!done) bad(e);
      });
      proc.on("close", (code) => {
        clearTimeout(timer);
        if (done && results.length >= limit) return ok(results.slice(0, limit));
        if (done) return;
        if (code !== 0 && code !== 1) return bad(new Error(`Ripgrep failed (${code}): ${stderr}`));
        ok(results.slice(0, limit));
      });
    });
  }
}
export const ripgrep = new RipgrepWrapper();
