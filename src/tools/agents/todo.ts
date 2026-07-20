import { todoStore, type Todo } from "../../core/sqlite-store.js";

const PRIORITY_ORDER = { high: 0, medium: 1, low: 2 };

export const todoManager = {
  write(text: string, priority: Todo["priority"] = "medium"): Promise<Todo> {
    return Promise.resolve(todoStore.write(text, priority));
  },

  update(
    id: number,
    updates: Partial<Pick<Todo, "text" | "status" | "priority">>,
  ): Promise<Todo | null> {
    return Promise.resolve(todoStore.update(id, updates));
  },

  delete(id: number): Promise<boolean> {
    return Promise.resolve(todoStore.delete(id));
  },

  async list(filter?: { status?: Todo["status"]; priority?: Todo["priority"] }): Promise<Todo[]> {
    const all = todoStore.list(filter);
    return all;
  },

  get(id: number): Promise<Todo | null> {
    return Promise.resolve(todoStore.get(id));
  },

  clear(completed = true): Promise<number> {
    return Promise.resolve(todoStore.clear(completed));
  },

  isAvailable(): boolean {
    return true;
  },
};
