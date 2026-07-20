import fsp from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { repoMap } from "./tools/dev/repo-map.js";
import { ripgrep } from "./utils/ripgrep.js";
import { workspaceTransaction } from "./tools/dev/workspace-transaction.js";

export interface BenchmarkResult {
  name: string;
  duration: number;
  operations: number;
  opsPerSecond: number;
  details?: Record<string, unknown>;
}
async function measure<T>(
  name: string,
  operations: number,
  fn: () => Promise<T>,
): Promise<BenchmarkResult> {
  const started = performance.now();
  const value = await fn();
  const duration = performance.now() - started;
  return {
    name,
    duration,
    operations,
    opsPerSecond: operations / (duration / 1000),
    details: { resultCount: Array.isArray(value) ? value.length : undefined },
  };
}
async function collectFiles(dir: string, files: string[]): Promise<void> {
  for (const entry of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (["node_modules", "dist", "build", ".git"].includes(entry.name) || files.length >= 100)
      continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await collectFiles(full, files);
    else if (entry.isFile() && /\.(ts|js|json)$/.test(entry.name)) files.push(full);
  }
}
export const benchmark = {
  async run(root = process.cwd()): Promise<BenchmarkResult[]> {
    const results: BenchmarkResult[] = [];
    results.push(await measure("Cold repository map", 1, () => repoMap.summary(root, true)));
    results.push(await measure("Warm repository map", 1, () => repoMap.summary(root, false)));
    if (ripgrep.isAvailable())
      results.push(
        await measure("Global code search (500 max)", 500, () =>
          ripgrep.search("import", root, { allowedRoot: root, maxResults: 500 }),
        ),
      );
    const files: string[] = [];
    await collectFiles(root, files);
    results.push(
      await measure("Parallel read 100 source files", files.length, () =>
        Promise.all(files.map((file) => fsp.readFile(file))),
      ),
    );
    const temp = path.join(root, ".benchmark_agent");
    await fsp.mkdir(temp, { recursive: true });
    try {
      const targets = Array.from({ length: 20 }, (_, index) => ({
        path: path.join(temp, `${index}.ts`),
        content: `export const value${index} = ${index};\n`,
      }));
      results.push(
        await measure("Transactional 20-file edit + validation", 20, () =>
          workspaceTransaction.execute(root, targets, [
            { name: "validate", command: 'node -e "process.exit(0)"' },
          ]),
        ),
      );
    } finally {
      await fsp.rm(temp, { recursive: true, force: true });
    }
    return results;
  },
  formatResults(results: BenchmarkResult[]): string {
    return `=== FREYA CODING-AGENT BENCHMARK ===\n\n${results.map((result) => `${result.name}: ${result.duration.toFixed(2)}ms | ${result.operations} ops | ${result.opsPerSecond.toFixed(2)} ops/s`).join("\n")}`;
  },
  isAvailable(): boolean {
    return true;
  },
};
