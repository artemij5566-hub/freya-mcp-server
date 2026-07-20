import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const queues = new Map<string, Promise<unknown>>();

export async function withFileLock<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
  const previous = queues.get(filePath) || Promise.resolve();
  const current = previous.then(operation, operation);
  const tail = current.then(
    () => undefined,
    () => undefined,
  );
  queues.set(filePath, tail);
  try {
    return await current;
  } finally {
    if (queues.get(filePath) === tail) queues.delete(filePath);
  }
}

export async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await fsp.writeFile(temp, content, "utf8");
  try {
    await fsp.rename(temp, filePath);
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function readJson<T>(
  filePath: string,
  fallback: T,
  validate?: (value: unknown) => value is T,
): Promise<T> {
  try {
    const parsed: unknown = JSON.parse(await fsp.readFile(filePath, "utf8"));
    if (validate && !validate(parsed)) throw new Error(`Invalid store schema: ${filePath}`);
    return parsed as T;
  } catch (error: any) {
    if (error?.code === "ENOENT") return fallback;
    throw error;
  }
}

export async function writeJson<T>(filePath: string, value: T): Promise<void> {
  await atomicWriteFile(filePath, JSON.stringify(value, null, 2));
}
