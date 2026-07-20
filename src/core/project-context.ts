import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { activity } from "./activity.js";

export interface ProjectContextSnapshot {
  root: string;
  generatedAt: string;
  fingerprint: string;
  bytes: number;
  text: string;
}

const IGNORE = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  "target",
  "vendor",
  ".venv",
  "__pycache__",
  ".mcp_backup",
  ".mcp_artifacts",
  ".benchmarks",
]);
const CODE_EXT = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".go",
  ".php",
  ".java",
  ".cs",
  ".cpp",
  ".c",
  ".h",
]);
const MANIFESTS = [
  "package.json",
  "Cargo.toml",
  "pyproject.toml",
  "go.mod",
  "composer.json",
  "pom.xml",
  "build.gradle",
  "*.sln",
];
const ENTRY_NAMES = new Set([
  "index.ts",
  "index.js",
  "main.ts",
  "main.js",
  "main.py",
  "app.py",
  "server.ts",
  "server.js",
  "lib.rs",
  "main.rs",
]);
const cache = new Map<string, { expires: number; snapshot: ProjectContextSnapshot }>();

interface ScanState {
  files: Array<{ relative: string; bytes: number; mtimeMs: number; ext: string }>;
  dirs: Set<string>;
  manifests: string[];
  entries: string[];
  truncated: boolean;
}

function scan(root: string, maxFiles: number): ScanState {
  const state: ScanState = {
    files: [],
    dirs: new Set(),
    manifests: [],
    entries: [],
    truncated: false,
  };
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (queue.length && state.files.length < maxFiles) {
    const current = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort(
      (a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (IGNORE.has(entry.name) || entry.name.startsWith(".mcp-")) continue;
      const full = path.join(current.dir, entry.name);
      const relative = path.relative(root, full).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        if (current.depth < 5) {
          state.dirs.add(relative);
          queue.push({ dir: full, depth: current.depth + 1 });
        }
        continue;
      }
      if (!entry.isFile()) continue;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      state.files.push({ relative, bytes: stat.size, mtimeMs: stat.mtimeMs, ext });
      if (
        MANIFESTS.some((pattern) =>
          pattern.startsWith("*.") ? entry.name.endsWith(pattern.slice(1)) : entry.name === pattern,
        )
      )
        state.manifests.push(relative);
      if (
        ENTRY_NAMES.has(entry.name.toLowerCase()) ||
        /^(cli|server|app|main)\.(ts|js|py|rs|go)$/.test(entry.name.toLowerCase())
      )
        state.entries.push(relative);
      if (state.files.length >= maxFiles) {
        state.truncated = true;
        break;
      }
    }
  }
  return state;
}

function packageDetails(root: string, manifests: string[]): string[] {
  const output: string[] = [];
  const packageFile = manifests.find((item) => item === "package.json");
  if (packageFile) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, packageFile), "utf8"));
      const scripts = Object.keys(pkg.scripts || {}).slice(0, 12);
      const dependencies = [
        ...Object.keys(pkg.dependencies || {}),
        ...Object.keys(pkg.devDependencies || {}),
      ].slice(0, 18);
      output.push(
        `package=${pkg.name || path.basename(root)}${pkg.version ? `@${pkg.version}` : ""}`,
      );
      if (scripts.length) output.push(`scripts=${scripts.join(",")}`);
      if (dependencies.length) output.push(`deps=${dependencies.join(",")}`);
    } catch {}
  }
  if (manifests.includes("Cargo.toml")) output.push("stack=Rust/Cargo");
  if (manifests.includes("pyproject.toml")) output.push("stack=Python/pyproject");
  if (manifests.includes("go.mod")) output.push("stack=Go modules");
  if (manifests.includes("composer.json")) output.push("stack=PHP/Composer");
  return output;
}

function compactTree(state: ScanState, maxLines: number): string[] {
  const important = state.files
    .filter(
      (file) =>
        CODE_EXT.has(file.ext) ||
        state.manifests.includes(file.relative) ||
        /readme|config|dockerfile|makefile/i.test(file.relative),
    )
    .sort((a, b) => {
      const depthA = a.relative.split("/").length;
      const depthB = b.relative.split("/").length;
      return depthA - depthB || b.bytes - a.bytes || a.relative.localeCompare(b.relative);
    });
  return important.slice(0, maxLines).map((file) => file.relative);
}

export const projectContext = {
  snapshot(
    rootInput: string,
    options: { maxChars?: number; maxFiles?: number; refresh?: boolean } = {},
  ): ProjectContextSnapshot {
    const root = path.resolve(rootInput);
    const maxChars = Math.max(
      600,
      Math.min(options.maxChars || Number(process.env.PROJECT_CONTEXT_MAX_CHARS || 900), 12_000),
    );
    const maxFiles = Math.max(100, Math.min(options.maxFiles || 3000, 20_000));
    const cached = cache.get(root);
    if (!options.refresh && cached && cached.expires > Date.now()) return cached.snapshot;
    const state = scan(root, maxFiles);
    const codeFiles = state.files.filter((file) => CODE_EXT.has(file.ext));
    const recentActivity = activity.recentPaths(root, 10);
    const recentDisk = [...state.files]
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .map((file) => file.relative);
    const recent = [...new Set([...recentActivity, ...recentDisk])].slice(0, 10);
    const lines = [
      "<project_context>",
      `root=${root}`,
      `files=${state.files.length}${state.truncated ? "+" : ""}`,
      `map=${compactTree(state, 48).join(",")}`,
      recent.length ? `recent10=${recent.join(",")}` : "recent10=none",
      "deeper=repo_map/repo_symbols",
      "</project_context>",
    ].filter(Boolean);
    let text = lines.join("\n");
    if (text.length > maxChars)
      text = `${text.slice(0, maxChars - 36)}\n...context truncated\n</project_context>`;
    const snapshot: ProjectContextSnapshot = {
      root,
      generatedAt: new Date().toISOString(),
      fingerprint: createHash("sha256").update(text).digest("hex").slice(0, 16),
      bytes: Buffer.byteLength(text),
      text,
    };
    cache.set(root, { expires: Date.now() + 15_000, snapshot });
    return snapshot;
  },
  invalidate(root?: string): void {
    if (root) cache.delete(path.resolve(root));
    else cache.clear();
  },
};
