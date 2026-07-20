import fsp from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export interface BatchResult<T> {
  path: string;
  success: boolean;
  data?: T;
  error?: string;
}

const MAX_FILES = Number(process.env.BATCH_MAX_FILES || 1000);
const MAX_TOTAL_BYTES = Number(process.env.BATCH_MAX_BYTES || 64 * 1024 * 1024);
const CONCURRENCY = Math.max(1, Number(process.env.BATCH_CONCURRENCY || 32));

function assertCount(count: number): void {
  if (count > MAX_FILES) throw new Error(`Batch contains ${count} entries; limit is ${MAX_FILES}`);
}

async function parallelMap<T, R>(
  items: T[],
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      out[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return out;
}

export const batch = {
  async readFiles(paths: string[]): Promise<BatchResult<string>[]> {
    assertCount(paths.length);
    // Pre-stat sequentially to avoid race on bytes accumulator
    const pre = new Array<{ stat: Stats } | { error: string }>(paths.length);
    let totalBytes = 0;
    for (let i = 0; i < paths.length; i++) {
      try {
        const s = await fsp.stat(paths[i]);
        totalBytes += s.size;
        if (totalBytes > MAX_TOTAL_BYTES) {
          pre[i] = { error: `Batch read exceeds ${MAX_TOTAL_BYTES} bytes` };
        } else {
          pre[i] = { stat: s };
        }
      } catch (error: any) {
        pre[i] = { error: error?.message || String(error) };
      }
    }
    if (pre.every((r) => "error" in r)) {
      return pre.map((r, i) => ({ path: paths[i], success: false, error: (r as any).error }));
    }
    // Read in parallel — bytes already checked
    return parallelMap(paths, async (p, i) => {
      const r = pre[i];
      if ("error" in r) return { path: p, success: false, error: r.error };
      try {
        return { path: p, success: true, data: await fsp.readFile(p, "utf8") };
      } catch (error: any) {
        return { path: p, success: false, error: error?.message || String(error) };
      }
    });
  },

  async writeFiles(files: Array<{ path: string; content: string }>): Promise<BatchResult<void>[]> {
    assertCount(files.length);
    const canonical = files.map((file) => path.resolve(file.path).toLowerCase());
    if (new Set(canonical).size !== canonical.length)
      throw new Error("Batch write contains duplicate target paths");
    const total = files.reduce((sum, file) => sum + Buffer.byteLength(file.content), 0);
    if (total > MAX_TOTAL_BYTES)
      throw new Error(`Batch write is ${total} bytes; limit is ${MAX_TOTAL_BYTES}`);

    const tx = randomUUID();
    const staged: Array<{ target: string; temp: string; backup?: string; existed: boolean }> = [];
    try {
      for (const file of files) {
        await fsp.mkdir(path.dirname(file.path), { recursive: true });
        const temp = `${file.path}.freya-${tx}.tmp`;
        await fsp.writeFile(temp, file.content, "utf8");
        let existed = true;
        try {
          await fsp.access(file.path);
        } catch {
          existed = false;
        }
        staged.push({ target: file.path, temp, existed });
      }

      for (const item of staged) {
        if (item.existed) {
          item.backup = `${item.target}.freya-${tx}.rollback`;
          await fsp.rename(item.target, item.backup);
        }
        await fsp.rename(item.temp, item.target);
      }
      await Promise.all(
        staged.map((item) =>
          item.backup ? fsp.rm(item.backup, { force: true }) : Promise.resolve(),
        ),
      );
      return files.map((file) => ({ path: file.path, success: true }));
    } catch (error: any) {
      for (const item of [...staged].reverse()) {
        try {
          await fsp.rm(item.temp, { force: true });
        } catch {}
        if (item.backup) {
          try {
            await fsp.rm(item.target, { force: true, recursive: true });
          } catch {}
          try {
            await fsp.rename(item.backup, item.target);
          } catch {}
        } else if (!item.existed) {
          try {
            await fsp.rm(item.target, { force: true, recursive: true });
          } catch {}
        }
      }
      return files.map((file) => ({
        path: file.path,
        success: false,
        error: `Transaction rolled back: ${error?.message || error}`,
      }));
    }
  },

  async deleteFiles(paths: string[]): Promise<BatchResult<void>[]> {
    assertCount(paths.length);
    if (!paths.length) return [];
    const canonical = paths.map((p) => path.resolve(p).toLowerCase());
    if (new Set(canonical).size !== canonical.length)
      throw new Error("Batch delete contains duplicate paths");
    const commonParent = path.dirname(path.resolve(paths[0]));
    const txDir = await fsp.mkdtemp(path.join(commonParent, ".freya-delete-"));
    const moved: Array<{ source: string; trash: string }> = [];
    try {
      for (let i = 0; i < paths.length; i++) {
        await fsp.stat(paths[i]);
        const trash = path.join(txDir, `${i}-${path.basename(paths[i])}`);
        await fsp.rename(paths[i], trash);
        moved.push({ source: paths[i], trash });
      }
      await fsp.rm(txDir, { recursive: true, force: true });
      return paths.map((p) => ({ path: p, success: true }));
    } catch (error: any) {
      for (const item of [...moved].reverse()) {
        try {
          await fsp.mkdir(path.dirname(item.source), { recursive: true });
          await fsp.rename(item.trash, item.source);
        } catch {}
      }
      await fsp.rm(txDir, { recursive: true, force: true }).catch(() => {});
      return paths.map((p) => ({
        path: p,
        success: false,
        error: `Transaction rolled back: ${error?.message || error}`,
      }));
    }
  },

  async statFiles(paths: string[]): Promise<BatchResult<any>[]> {
    assertCount(paths.length);
    return parallelMap(paths, async (p) => {
      try {
        const stat = await fsp.stat(p);
        return {
          path: p,
          success: true,
          data: {
            type: stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other",
            size: stat.size,
            created: stat.birthtime.toISOString(),
            modified: stat.mtime.toISOString(),
          },
        };
      } catch (error: any) {
        return { path: p, success: false, error: error?.message || String(error) };
      }
    });
  },

  isAvailable(): boolean {
    return true;
  },
};
