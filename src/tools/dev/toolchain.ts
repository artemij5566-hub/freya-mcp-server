import fsp from "node:fs/promises";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { taskManager } from "../agents/task.js";

const execFileAsync = promisify(execFile);
const detectCache = new Map<string, { expires: number; value: unknown }>();
export type ProjectOperation = "install" | "check" | "build" | "test" | "lint" | "format" | "run";
interface ToolInfo {
  name: string;
  available: boolean;
  path?: string;
  version?: string;
}
interface ProjectPlan {
  kind: string;
  manager: string;
  operation: ProjectOperation;
  command: string;
  cwd: string;
}
const tools: Array<{ name: string; command: string; versionArgs: string[] }> = [
  { name: "node", command: "node", versionArgs: ["--version"] },
  { name: "npm", command: "npm", versionArgs: ["--version"] },
  { name: "pnpm", command: "pnpm", versionArgs: ["--version"] },
  { name: "yarn", command: "yarn", versionArgs: ["--version"] },
  { name: "bun", command: "bun", versionArgs: ["--version"] },
  { name: "python", command: "python", versionArgs: ["--version"] },
  { name: "uv", command: "uv", versionArgs: ["--version"] },
  { name: "poetry", command: "poetry", versionArgs: ["--version"] },
  { name: "ruff", command: "ruff", versionArgs: ["--version"] },
  { name: "cargo", command: "cargo", versionArgs: ["--version"] },
  { name: "rustc", command: "rustc", versionArgs: ["--version"] },
  { name: "go", command: "go", versionArgs: ["version"] },
  { name: "cmake", command: "cmake", versionArgs: ["--version"] },
  { name: "ninja", command: "ninja", versionArgs: ["--version"] },
  { name: "dotnet", command: "dotnet", versionArgs: ["--version"] },
  { name: "java", command: "java", versionArgs: ["-version"] },
  { name: "gradle", command: "gradle", versionArgs: ["--version"] },
  { name: "mvn", command: "mvn", versionArgs: ["--version"] },
  { name: "docker", command: "docker", versionArgs: ["--version"] },
  { name: "git", command: "git", versionArgs: ["--version"] },
  { name: "msbuild", command: "msbuild", versionArgs: ["-version"] },
  { name: "vswhere", command: "vswhere", versionArgs: ["-version"] },
];
function findMsBuild(): string {
  if (process.platform !== "win32") return "msbuild";
  const candidates = [
    process.env.MSBUILD_PATH,
    "C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\MSBuild\\Current\\Bin\\MSBuild.exe",
    "C:\\Program Files\\Microsoft Visual Studio\\2022\\Professional\\MSBuild\\Current\\Bin\\MSBuild.exe",
    "C:\\Program Files\\Microsoft Visual Studio\\2022\\Enterprise\\MSBuild\\Current\\Bin\\MSBuild.exe",
    "C:\\Program Files (x86)\\Microsoft Visual Studio\\2019\\BuildTools\\MSBuild\\Current\\Bin\\MSBuild.exe",
  ].filter(Boolean) as string[];
  return candidates.find((candidate) => fs.existsSync(candidate)) || "msbuild";
}
async function exists(root: string, name: string) {
  return fsp.access(path.join(root, name)).then(
    () => true,
    () => false,
  );
}
async function inspectTool(item: (typeof tools)[number]): Promise<ToolInfo> {
  try {
    const locator = process.platform === "win32" ? "where.exe" : "which";
    const located = await execFileAsync(locator, [item.command], {
      windowsHide: true,
      timeout: 5000,
    });
    const result = await execFileAsync(item.command, item.versionArgs, {
      windowsHide: true,
      timeout: 8000,
    });
    return {
      name: item.name,
      available: true,
      path: String(located.stdout).split(/\r?\n/)[0].trim(),
      version: `${result.stdout || ""}${result.stderr || ""}`.trim().split(/\r?\n/)[0],
    };
  } catch {
    return { name: item.name, available: false };
  }
}
async function jsPlan(root: string, operation: ProjectOperation): Promise<ProjectPlan> {
  const pkg = JSON.parse(await fsp.readFile(path.join(root, "package.json"), "utf8"));
  const manager = (await exists(root, "pnpm-lock.yaml"))
    ? "pnpm"
    : (await exists(root, "yarn.lock"))
      ? "yarn"
      : (await exists(root, "bun.lockb")) || (await exists(root, "bun.lock"))
        ? "bun"
        : "npm";
  const scripts = pkg.scripts || {};
  const run = (name: string) => (manager === "npm" ? `npm run ${name}` : `${manager} ${name}`);
  let command: string;
  if (operation === "install")
    command =
      manager === "npm"
        ? (await exists(root, "package-lock.json"))
          ? "npm ci"
          : "npm install"
        : `${manager} install --frozen-lockfile`;
  else if (operation === "check" && scripts.check) command = run("check");
  else if (scripts[operation]) command = run(operation);
  else if (operation === "check")
    command = scripts.typecheck ? run("typecheck") : "npx tsc --noEmit";
  else if (operation === "test") command = "node --test";
  else if (operation === "run")
    command = scripts.start ? run("start") : scripts.dev ? run("dev") : "node .";
  else throw new Error(`No ${operation} script in package.json`);
  return { kind: "javascript", manager, operation, command, cwd: root };
}
async function plan(root: string, operation: ProjectOperation): Promise<ProjectPlan> {
  if (await exists(root, "package.json")) return jsPlan(root, operation);
  if (await exists(root, "Cargo.toml")) {
    const commands: Record<ProjectOperation, string> = {
      install: "cargo fetch",
      check: "cargo check --all-targets",
      build: "cargo build",
      test: "cargo test",
      lint: "cargo clippy --all-targets -- -D warnings",
      format: "cargo fmt --all",
      run: "cargo run",
    };
    return { kind: "rust", manager: "cargo", operation, command: commands[operation], cwd: root };
  }
  if (
    (await exists(root, "pyproject.toml")) ||
    (await exists(root, "requirements.txt")) ||
    (await exists(root, "setup.py"))
  ) {
    const uv = await exists(root, "uv.lock");
    const prefix = uv ? "uv run " : "";
    const commands: Record<ProjectOperation, string> = {
      install: uv
        ? "uv sync"
        : (await exists(root, "requirements.txt"))
          ? "python -m pip install -r requirements.txt"
          : "python -m pip install -e .",
      check: `${prefix}python -m compileall -q .`,
      build: `${prefix}python -m build`,
      test: `${prefix}python -m pytest`,
      lint: `${prefix}ruff check .`,
      format: `${prefix}ruff format .`,
      run: `${prefix}python -m main`,
    };
    return {
      kind: "python",
      manager: uv ? "uv" : "pip",
      operation,
      command: commands[operation],
      cwd: root,
    };
  }
  if (await exists(root, "go.mod")) {
    const commands: Record<ProjectOperation, string> = {
      install: "go mod download",
      check: "go vet ./...",
      build: "go build ./...",
      test: "go test ./...",
      lint: "go vet ./...",
      format: "gofmt -w .",
      run: "go run .",
    };
    return { kind: "go", manager: "go", operation, command: commands[operation], cwd: root };
  }
  if (await exists(root, "CMakeLists.txt")) {
    const commands: Record<ProjectOperation, string> = {
      install: "cmake --version",
      check: "cmake -S . -B build -G Ninja",
      build: "cmake --build build --parallel",
      test: "ctest --test-dir build --output-on-failure",
      lint: "cmake --build build --target lint",
      format: "cmake --build build --target format",
      run: "cmake --build build --parallel",
    };
    return { kind: "cmake", manager: "cmake", operation, command: commands[operation], cwd: root };
  }
  if (
    (await exists(root, "gradlew")) ||
    (await exists(root, "gradlew.bat")) ||
    (await exists(root, "build.gradle"))
  ) {
    const gradle =
      process.platform === "win32" && (await exists(root, "gradlew.bat"))
        ? ".\\gradlew.bat"
        : (await exists(root, "gradlew"))
          ? "./gradlew"
          : "gradle";
    const task =
      operation === "check"
        ? "check"
        : operation === "install"
          ? "dependencies"
          : operation === "format"
            ? "spotlessApply"
            : operation;
    return {
      kind: "gradle",
      manager: "gradle",
      operation,
      command: `${gradle} ${task} --parallel`,
      cwd: root,
    };
  }
  const windowsEntries = await fsp.readdir(root);
  if (
    process.platform === "win32" &&
    windowsEntries.some((name) => name.endsWith(".sln") || name.endsWith(".vcxproj"))
  ) {
    const solution =
      windowsEntries.find((name) => name.endsWith(".sln")) ||
      windowsEntries.find((name) => name.endsWith(".vcxproj"));
    const target = solution ? `\"${solution}\"` : ".";
    const targetName = operation === "check" || operation === "run" ? "Build" : operation;
    const command = `"${findMsBuild()}" ${target} /t:${targetName} /m /v:minimal`;
    return { kind: "msbuild", manager: "msbuild", operation, command, cwd: root };
  }
  if (windowsEntries.some((name) => name.endsWith(".sln") || name.endsWith(".csproj"))) {
    const command =
      operation === "install"
        ? "dotnet restore"
        : operation === "check"
          ? "dotnet build --no-restore"
          : operation === "format"
            ? "dotnet format"
            : `dotnet ${operation}`;
    return { kind: "dotnet", manager: "dotnet", operation, command, cwd: root };
  }
  throw new Error("No supported project manifest found");
}
export const toolchain = {
  async detect(root: string) {
    const cached = detectCache.get(root);
    if (cached && cached.expires > Date.now()) return cached.value;
    const installed = await Promise.all(tools.map(inspectTool));
    let project: ProjectPlan | undefined;
    try {
      project = await plan(root, "check");
    } catch {}
    const result = {
      root,
      project: project ? { kind: project.kind, manager: project.manager } : null,
      tools: installed,
    };
    detectCache.set(root, { expires: Date.now() + 30_000, value: result });
    return result;
  },
  plan,
  async run(
    root: string,
    operation: ProjectOperation,
    options: { command?: string; timeoutMs?: number } = {},
  ) {
    const selected = options.command
      ? { kind: "custom", manager: "shell", operation, command: options.command, cwd: root }
      : await plan(root, operation);
    const task = await taskManager.create(`${selected.kind}:${operation}`, selected.command, {
      cwd: root,
      timeoutMs: options.timeoutMs,
    });
    const started = await taskManager.start(task.id);
    return { plan: selected, job: started };
  },
};
