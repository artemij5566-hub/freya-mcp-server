import { statSync } from "node:fs";
import { CONFIG } from "./config.js";

interface CacheEntry<T> {
  data: T;
  mtime: number;
  timestamp: number;
  bytes: number;
}

class FileCache {
  private cache = new Map<string, CacheEntry<any>>();
  private totalBytes = 0;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly ttl = CONFIG.cacheTTL,
    private readonly maxEntries = Number(process.env.FILE_CACHE_SIZE || 1000),
    private readonly maxBytes = Number(process.env.FILE_CACHE_BYTES || 128 * 1024 * 1024),
  ) {
    this.cleanupTimer = setInterval(() => this.evictExpired(), this.ttl);
    if (this.cleanupTimer) this.cleanupTimer.unref();
  }

  private key(p: string): string {
    return p
      .replace(/\\/g, "/")
      .replace(/\/\.\.\//g, "/")
      .replace(/\.\//g, "");
  }

  private getMtime(filePath: string): number {
    try {
      return statSync(filePath).mtimeMs;
    } catch {
      return 0;
    }
  }

  get<T>(filePath: string): T | null {
    const k = this.key(filePath);
    const entry = this.cache.get(k);
    if (!entry) return null;
    if (Date.now() - entry.timestamp > this.ttl || this.getMtime(filePath) !== entry.mtime) {
      this.cache.delete(k);
      this.totalBytes -= entry.bytes;
      return null;
    }
    this.cache.delete(k);
    this.cache.set(k, entry);
    return entry.data as T;
  }

  set<T>(filePath: string, data: T): void {
    let json: string | null = null;
    try {
      json = typeof data === "string" ? data : JSON.stringify(data);
    } catch {
      return;
    }
    const bytes = Buffer.byteLength(json);
    if (bytes > this.maxBytes) return;
    const k = this.key(filePath);
    const old = this.cache.get(k);
    if (old) this.totalBytes -= old.bytes;
    this.cache.set(k, {
      data,
      mtime: this.getMtime(filePath),
      timestamp: Date.now(),
      bytes,
    });
    this.totalBytes += bytes;
    this.evict();
  }

  private evict(): void {
    while (this.cache.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.cache.keys().next().value;
      if (!oldest) break;
      const entry = this.cache.get(oldest);
      if (entry) this.totalBytes -= entry.bytes;
      this.cache.delete(oldest);
    }
  }

  private evictExpired(): void {
    const now = Date.now();
    for (const [k, entry] of this.cache) {
      if (now - entry.timestamp > this.ttl) {
        this.totalBytes -= entry.bytes;
        this.cache.delete(k);
      }
    }
  }

  invalidate(filePath: string): void {
    const entry = this.cache.get(this.key(filePath));
    if (entry) this.totalBytes -= entry.bytes;
    this.cache.delete(this.key(filePath));
  }

  clear(): void {
    this.cache.clear();
    this.totalBytes = 0;
  }

  size(): number {
    return this.cache.size;
  }
  getBytes(): number {
    return this.totalBytes;
  }

  destroy(): void {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.cache.clear();
    this.totalBytes = 0;
  }
}

export const fileCache = new FileCache();
