export type OperationClass = "read" | "write" | "process" | "browser" | "system";

interface Waiter {
  kind: OperationClass;
  resolve: (release: () => void) => void;
}

const configured = Number(process.env.MAX_CONCURRENT_OPS || 64);
const MAX_CONCURRENT = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 64;
const queue: Waiter[] = [];
let active = 0;
let writerActive = false;

function isWrite(kind: OperationClass): boolean {
  return kind === "write";
}

function pump(): void {
  for (let index = 0; index < queue.length && active < MAX_CONCURRENT; ) {
    const waiter = queue[index];
    if (isWrite(waiter.kind) && writerActive) {
      index++;
      continue;
    }
    queue.splice(index, 1);
    active++;
    if (isWrite(waiter.kind)) writerActive = true;
    let released = false;
    waiter.resolve(() => {
      if (released) return;
      released = true;
      active--;
      if (isWrite(waiter.kind)) writerActive = false;
      pump();
    });
  }
}

export const operationGate = {
  async run<T>(kind: OperationClass, operation: () => Promise<T>): Promise<T> {
    const release = await new Promise<() => void>((resolve) => {
      queue.push({ kind, resolve });
      pump();
    });
    try {
      return await operation();
    } finally {
      release();
    }
  },
  stats() {
    return { active, queued: queue.length, writerActive, maxConcurrent: MAX_CONCURRENT };
  },
};

export function classifyOperation(tool: string): OperationClass {
  if (
    /^(write_|delete_|move_|copy_|make_directory|apply_patch|workspace_edit|lsp_rename_apply|batch_(write|delete)|set_workspace_root|git_(commit|push)|db_query|extract_archive|compress_archive)/.test(
      tool,
    )
  )
    return "write";
  if (/^(shell_|project_run|job_|task_|execute_command|spawn_|kill_|run_tests)/.test(tool))
    return "process";
  if (/^browser_/.test(tool)) return "browser";
  if (/^(registry_|service_|process_|memory_|pe_|hook_|dll_|etw_)/.test(tool)) return "system";
  return "read";
}
