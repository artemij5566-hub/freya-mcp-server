import { memoryStore, type MemoryEntry } from "../../core/sqlite-store.js";

export const projectMemory = {
  save(key: string, value: string): Promise<MemoryEntry> {
    return Promise.resolve(memoryStore.save(key, value));
  },

  load(key?: string): Promise<MemoryEntry | MemoryEntry[] | null> {
    return Promise.resolve(memoryStore.load(key));
  },

  delete(key: string): Promise<boolean> {
    return Promise.resolve(memoryStore.delete(key));
  },

  append(key: string, value: string): Promise<MemoryEntry> {
    return Promise.resolve(memoryStore.append(key, value));
  },

  clear(): Promise<number> {
    return Promise.resolve(memoryStore.clear());
  },

  isAvailable(): boolean {
    return true;
  },
};
