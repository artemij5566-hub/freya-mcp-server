import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

export interface ArtifactMeta {
  id: string;
  name: string;
  mimeType: string;
  bytes: number;
  created: string;
}
const ROOT = path.resolve(
  process.env.FREYA_ARTIFACT_DIR || path.join(process.cwd(), ".mcp_artifacts"),
);
const safeId = (id: string) => {
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error("Invalid artifact ID");
  return id;
};
const metaPath = (id: string) => path.join(ROOT, `${safeId(id)}.json`);
const dataPath = (id: string) => path.join(ROOT, `${safeId(id)}.bin`);
export const artifactStore = {
  async save(name: string, data: Buffer | string, mimeType = "text/plain"): Promise<ArtifactMeta> {
    const id = randomUUID();
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const meta: ArtifactMeta = {
      id,
      name: name.slice(0, 200),
      mimeType,
      bytes: buffer.length,
      created: new Date().toISOString(),
    };
    await fsp.mkdir(ROOT, { recursive: true });
    const tempData = path.join(ROOT, `${id}.${process.pid}.data.tmp`);
    const tempMeta = path.join(ROOT, `${id}.${process.pid}.meta.tmp`);
    try {
      await Promise.all([
        fsp.writeFile(tempData, buffer),
        fsp.writeFile(tempMeta, JSON.stringify(meta), "utf8"),
      ]);
      await fsp.rename(tempData, dataPath(id));
      await fsp.rename(tempMeta, metaPath(id));
      return meta;
    } catch (error) {
      await Promise.allSettled([
        fsp.rm(tempData, { force: true }),
        fsp.rm(tempMeta, { force: true }),
      ]);
      throw error;
    }
  },
  async get(
    id: string,
    offset = 0,
    length = 256 * 1024,
  ): Promise<{ meta: ArtifactMeta; offset: number; eof: boolean; data: Buffer }> {
    const meta = JSON.parse(await fsp.readFile(metaPath(id), "utf8")) as ArtifactMeta;
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 1 ||
      length > 1024 * 1024
    )
      throw new Error("Invalid artifact range");
    if (offset > meta.bytes)
      throw new Error(`Artifact offset ${offset} exceeds ${meta.bytes} bytes`);
    const handle = await fsp.open(dataPath(id), "r");
    try {
      const data = Buffer.alloc(Math.min(length, meta.bytes - offset));
      const { bytesRead } = await handle.read(data, 0, data.length, offset);
      return {
        meta,
        offset,
        eof: offset + bytesRead >= meta.bytes,
        data: data.subarray(0, bytesRead),
      };
    } finally {
      await handle.close();
    }
  },
  async list(limit = 100): Promise<ArtifactMeta[]> {
    try {
      const files = (await fsp.readdir(ROOT)).filter((file) => file.endsWith(".json"));
      const metas = await Promise.all(
        files.map(async (file) => {
          try {
            return JSON.parse(await fsp.readFile(path.join(ROOT, file), "utf8")) as ArtifactMeta;
          } catch {
            return null;
          }
        }),
      );
      return metas
        .filter((meta): meta is ArtifactMeta => Boolean(meta))
        .sort((a, b) => b.created.localeCompare(a.created))
        .slice(0, Math.max(1, Math.min(limit, 10000)));
    } catch (error: any) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
  },
  async delete(id: string): Promise<boolean> {
    const paths = [metaPath(id), dataPath(id)];
    const existed = (
      await Promise.all(
        paths.map((target) =>
          fsp.access(target).then(
            () => true,
            () => false,
          ),
        ),
      )
    ).some(Boolean);
    if (!existed) return false;
    await Promise.all(paths.map((target) => fsp.rm(target, { force: true })));
    return true;
  },
  async prune(maxArtifacts = 500): Promise<number> {
    const all = await this.list(10000);
    const remove = all.slice(Math.max(0, maxArtifacts));
    await Promise.all(remove.map((artifact) => this.delete(artifact.id)));
    return remove.length;
  },
};
