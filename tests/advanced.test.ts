import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { taskStore, memoryStore } from "../src/core/sqlite-store.js";
import { taskManager } from "../src/tools/agents/task.js";
import { autonomousLoop } from "../src/tools/agents/autonomous-loop.js";
import { workspaceTransaction } from "../src/tools/dev/workspace-transaction.js";
import { batch } from "../src/utils/batch.js";
import { shellManager } from "../src/utils/shell-persist.js";
import { ripgrep } from "../src/utils/ripgrep.js";
import { lsp } from "../src/tools/dev/lsp.js";
import { artifactStore } from "../src/core/artifact-store.js";
import { repoMap } from "../src/tools/dev/repo-map.js";
import { applyWorkspaceEdit } from "../src/tools/dev/workspace-edit.js";
import { pathToFileURL } from "node:url";
import { metrics } from "../src/core/metrics.js";
import { classifyInlineJump } from "../src/tools/reverse/hooks.js";
import { projectContext } from "../src/core/project-context.js";
import { toolchain } from "../src/tools/dev/toolchain.js";
import { operationGate } from "../src/core/operation-gate.js";
import { durableAgent } from "../src/tools/agents/durable-agent.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

test("dynamic project context stays compact and detects project metadata", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-context-"));
  try {
    await fsp.mkdir(path.join(root, "src"));
    await fsp.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "context-fixture",
        scripts: { test: "node --test", build: "tsc" },
        dependencies: { zod: "1.0.0" },
      }),
    );
    await fsp.writeFile(path.join(root, "src", "index.ts"), "export const value = 1;\n");
    const snapshot = projectContext.snapshot(root, { refresh: true, maxChars: 1600 });
    assert.ok(snapshot.text.includes("map="));
    assert.ok(snapshot.text.includes("src/index.ts"));
    assert.ok(snapshot.text.includes("recent10="));
    assert.ok(snapshot.bytes <= 1650);
    assert.match(snapshot.fingerprint, /^[a-f0-9]{16}$/);
  } finally {
    projectContext.invalidate(root);
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("operation gate serializes writers while readers can overlap", async () => {
  const timeline: string[] = [];
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  await Promise.all([
    operationGate.run("write", async () => {
      timeline.push("w1:start");
      await wait(40);
      timeline.push("w1:end");
    }),
    operationGate.run("write", async () => {
      timeline.push("w2:start");
      await wait(5);
      timeline.push("w2:end");
    }),
    operationGate.run("read", async () => {
      timeline.push("r:start");
      await wait(5);
      timeline.push("r:end");
    }),
  ]);
  assert.ok(timeline.indexOf("r:start") < timeline.indexOf("w1:end"));
  assert.ok(timeline.indexOf("w2:start") > timeline.indexOf("w1:end"));
  assert.equal(operationGate.stats().active, 0);
});

test("durable agent checkpoints tool use, heartbeats, and resumes after interruption", async () => {
  let calls = 0;
  const run = durableAgent.create({ name: "reader", objective: "inspect", maxIterations: 4 });
  const runtime = {
    tools: [{ name: "read_file", inputSchema: { type: "object" } }],
    execute: async () => ({ content: [{ type: "text", text: "file-data" }] }),
    sample: async () => {
      calls++;
      if (calls === 1)
        return {
          content: [{ type: "tool_use", id: "tool-1", name: "read_file", input: { path: "x" } }],
          stopReason: "toolUse",
        };
      if (calls === 2) throw new Error("simulated disconnect");
      return { content: [{ type: "text", text: "verified result" }], stopReason: "endTurn" };
    },
  };
  durableAgent.start(run.id, runtime);
  for (
    let i = 0;
    i < 100 && ["pending", "running"].includes(durableAgent.get(run.id)?.status || "");
    i++
  )
    await new Promise((resolve) => setTimeout(resolve, 10));
  const interrupted = durableAgent.get(run.id)!;
  assert.equal(interrupted.status, "interrupted");
  assert.ok(interrupted.heartbeatAt);
  assert.ok(interrupted.checkpoints.some((item) => item.note.includes("tool read_file ok")));
  durableAgent.resume(run.id, runtime);
  for (let i = 0; i < 100 && durableAgent.get(run.id)?.status !== "completed"; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(durableAgent.get(run.id)?.result, "verified result");
  assert.equal(durableAgent.delete(run.id), true);
});

test("durable agents allow only one non-terminal writer", () => {
  const writer = durableAgent.create({ name: "writer", objective: "propose edit", role: "writer" });
  try {
    assert.throws(
      () => durableAgent.create({ name: "writer-2", objective: "another edit", role: "writer" }),
      /Only one/,
    );
  } finally {
    durableAgent.cancel(writer.id);
    durableAgent.delete(writer.id);
  }
});

test("inline hook classifier recognizes common trampolines", () => {
  assert.equal(classifyInlineJump(Buffer.from([0xe9, 0x05, 0, 0, 0]), 0x1000n), "0x100a");
  assert.equal(classifyInlineJump(Buffer.from([0xff, 0x25, 0, 0, 0, 0]), 0x1000n), "indirect-jump");
  assert.equal(classifyInlineJump(Buffer.from([0x55, 0x48, 0x89, 0xe5]), 0x1000n), undefined);
});

test("metrics track percentiles and bytes", () => {
  const name = `test-metric-${Date.now()}`;
  metrics.recordToolCall(name, 10, false, 100, 200);
  metrics.recordToolCall(name, 30, true, 50, 75);
  const report = metrics.getReport() as any;
  const tool = report.allTools.find((entry: any) => entry.name === name);
  assert.equal(tool.calls, 2);
  assert.equal(tool.errors, 1);
  assert.equal(tool.inputBytes, 150);
  assert.equal(tool.outputBytes, 275);
  assert.ok(tool.p95Ms >= tool.p50Ms);
});

test("repo map builds symbols and reverse impact graph", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-map-"));
  try {
    await fsp.writeFile(path.join(root, "a.ts"), "export const alpha = 1;\n");
    await fsp.writeFile(
      path.join(root, "b.ts"),
      "import { alpha } from './a.js'; export const beta = alpha;\n",
    );
    const summary = await repoMap.summary(root, true);
    assert.equal(summary.fileCount, 2);
    const symbols = await repoMap.symbols(root, "alpha");
    assert.ok(symbols.some((s) => s.file === "a.ts"));
    const impact = await repoMap.impact(root, path.join(root, "a.ts"));
    assert.deepEqual(impact.direct, ["b.ts"]);
  } finally {
    repoMap.invalidate();
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("repo map indexes Python, Go, Rust, and PHP symbols and dependencies", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-polyglot-"));
  try {
    await fsp.mkdir(path.join(root, "pkg"));
    await fsp.writeFile(path.join(root, "pkg", "__init__.py"), "");
    await fsp.writeFile(path.join(root, "pkg", "util.py"), "def helper():\n    return 1\n");
    await fsp.writeFile(
      path.join(root, "main.py"),
      "from pkg.util import helper\nclass Runner:\n    pass\n",
    );
    await fsp.writeFile(path.join(root, "util.go"), "package demo\nfunc Exported() {}\n");
    await fsp.writeFile(path.join(root, "lib.rs"), "pub mod worker;\npub struct Engine;\n");
    await fsp.writeFile(path.join(root, "worker.rs"), "pub fn run() {}\n");
    await fsp.writeFile(path.join(root, "Service.php"), "<?php\nclass Service {}\n");
    const summary = await repoMap.summary(root, true);
    assert.deepEqual(summary.languages, { go: 1, php: 1, python: 3, rust: 2 });
    for (const symbol of ["helper", "Runner", "Exported", "Engine", "run", "Service"]) {
      assert.ok(
        (await repoMap.symbols(root, symbol)).some((entry) => entry.name === symbol),
        symbol,
      );
    }
    const pythonImpact = await repoMap.impact(root, path.join(root, "pkg", "util.py"));
    assert.deepEqual(pythonImpact.direct, ["main.py"]);
    const rustImpact = await repoMap.impact(root, path.join(root, "worker.rs"));
    assert.deepEqual(rustImpact.direct, ["lib.rs"]);
  } finally {
    repoMap.invalidate();
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("durable jobs support tailing, completion, and artifact-backed logs", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-job-"));
  let id = "";
  try {
    const task = await taskManager.create(
      "stream-test",
      `node -e "console.log('first');setTimeout(()=>console.log('second'),100)"`,
      { cwd: root, timeoutMs: 5000 },
    );
    id = task.id;
    const started = await taskManager.start(id);
    assert.equal(started?.status, "running");
    const completed = await taskManager.wait(id, 5000, 20);
    assert.equal(completed?.status, "completed");
    const tail = await taskManager.tail(id, 0, 1024 * 1024);
    assert.match(tail?.data || "", /first/);
    assert.match(tail?.data || "", /second/);
    assert.equal(tail?.eof, true);
    assert.match(completed?.output || "", /\[artifact [a-f0-9-]+,/);
    const artifactId = completed?.output?.match(/\[artifact ([a-f0-9-]{36}),/i)?.[1];
    assert.ok(artifactId);
    assert.equal(await taskManager.delete(id), true);
    id = "";
    await assert.rejects(artifactStore.get(artifactId!));
  } finally {
    if (id) await taskManager.delete(id);
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("durable jobs preserve non-zero process exit codes", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-job-exit-"));
  let id = "";
  try {
    const task = await taskManager.create(
      "exit-code-test",
      `node -e "console.error('intentional failure');process.exit(7)"`,
      { cwd: root, timeoutMs: 5000 },
    );
    id = task.id;
    await taskManager.start(id);
    const completed = await taskManager.wait(id, 5000, 20);
    assert.equal(completed?.status, "failed");
    assert.equal(completed?.exitCode, 7);
    assert.match(completed?.error || "", /intentional failure/);
  } finally {
    if (id) await taskManager.delete(id);
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("concurrent job starts execute a command only once", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-job-race-"));
  let id = "";
  try {
    const task = await taskManager.create(
      "single-start",
      `node -e "require('fs').appendFileSync('runs.txt','run\\n');setTimeout(()=>{},100)"`,
      { cwd: root, timeoutMs: 5000 },
    );
    id = task.id;
    const starts = await Promise.all(Array.from({ length: 20 }, () => taskManager.start(id)));
    assert.ok(starts.every((started) => started?.id === id));
    const completed = await taskManager.wait(id, 5000, 20);
    assert.equal(completed?.status, "completed");
    const runs = (await fsp.readFile(path.join(root, "runs.txt"), "utf8")).trim().split(/\r?\n/);
    assert.equal(runs.length, 1);
  } finally {
    if (id) await taskManager.delete(id);
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("autonomous runs persist checkpoints, validate, and require acceptance evidence", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-autonomy-"));
  const run = autonomousLoop.create({
    objective: "produce verified output",
    acceptanceCriteria: ["output exists"],
    steps: [
      {
        title: "write output",
        kind: "command",
        command: `node -e "require('fs').writeFileSync('done.txt','ok')"`,
        cwd: root,
      },
      { title: "self review", kind: "review" },
    ],
    validation: [
      {
        name: "output",
        command: `node -e "process.exit(require('fs').readFileSync('done.txt','utf8')==='ok'?0:1)"`,
        cwd: root,
      },
    ],
  });
  try {
    const started = await autonomousLoop.advance(run.id);
    const jobId = started?.steps[0].jobId;
    assert.ok(jobId);
    await taskManager.wait(jobId!, 5000, 20);
    const review = await autonomousLoop.advance(run.id);
    assert.equal(review?.steps[0].status, "completed");
    assert.equal(review?.steps[1].status, "running");
    assert.equal(autonomousLoop.get(run.id)?.checkpoint, 1);
    autonomousLoop.checkpoint(run.id, {
      stepId: "step_2",
      status: "completed",
      evidence: "reviewed generated file",
    });
    const validated = await autonomousLoop.advance(run.id);
    assert.equal(validated?.status, "review");
    assert.ok(validated?.notes.some((note) => note.includes("validation:output=passed")));
    const completed = autonomousLoop.complete(run.id, ["done.txt contains ok"]);
    assert.equal(completed?.status, "completed");
  } finally {
    const saved = autonomousLoop.get(run.id);
    for (const step of saved?.steps || []) if (step.jobId) await taskManager.delete(step.jobId);
    for (const task of await taskManager.list())
      if (task.name.startsWith(`${run.id} validation:`)) await taskManager.delete(task.id);
    memoryStore.delete(`autonomy:run:${run.id}`);
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("durable job status recovers orphaned running rows after restart", async () => {
  const task = taskStore.create("orphan", "echo never-runs");
  taskStore.update(task.id, { status: "running", pid: 999999 });
  try {
    const recovered = await taskManager.status(task.id);
    assert.equal(recovered?.status, "interrupted");
    assert.match(recovered?.error || "", /restarted/i);
  } finally {
    await taskManager.delete(task.id);
  }
});

test("persistent shell starts inside the requested workspace", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-shell-root-"));
  const id = `root-${Date.now()}`;
  try {
    const result = await shellManager.execute(
      id,
      process.platform === "win32" ? "(Get-Location).Path" : "pwd",
      5000,
      root,
    );
    assert.equal(path.resolve(result.stdout), path.resolve(root));
  } finally {
    shellManager.killSession(id);
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("persistent shell follows workspace changes and preserves UTF-8", async () => {
  const first = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-shell-first-"));
  const second = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-shell-second-"));
  const id = `root-switch-${Date.now()}`;
  try {
    await shellManager.execute(
      id,
      process.platform === "win32" ? "Write-Output first" : "echo first",
      5000,
      first,
    );
    const result = await shellManager.execute(
      id,
      process.platform === "win32"
        ? "Write-Output ((Get-Location).Path); Write-Output 'Привет'"
        : "pwd; printf 'Привет\\n'",
      5000,
      second,
    );
    const lines = result.stdout.split(/\r?\n/);
    assert.equal(path.resolve(lines[0]), path.resolve(second));
    assert.equal(lines[1], "Привет");
  } finally {
    shellManager.killSession(id);
    await Promise.all([
      fsp.rm(first, { recursive: true, force: true }),
      fsp.rm(second, { recursive: true, force: true }),
    ]);
  }
});

test("toolchain detects and plans the current Node project", async () => {
  const detected = await toolchain.detect(process.cwd());
  assert.equal(detected.project?.kind, "javascript");
  assert.ok(detected.tools.some((item) => item.name === "node" && item.available));
  const plan = await toolchain.plan(process.cwd(), "check");
  assert.equal(plan.command, "npm run check");
});

test("LSP WorkspaceEdit applies transactionally", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-edit-"));
  try {
    const file = path.join(root, "x.ts");
    await fsp.writeFile(file, "const oldName = 1;\nconsole.log(oldName);\n");
    const edit = {
      changes: {
        [pathToFileURL(file).href]: [
          {
            range: { start: { line: 1, character: 12 }, end: { line: 1, character: 19 } },
            newText: "newName",
          },
          {
            range: { start: { line: 0, character: 6 }, end: { line: 0, character: 13 } },
            newText: "newName",
          },
        ],
      },
    };
    const result = await applyWorkspaceEdit(root, edit, [
      {
        name: "syntax",
        command: "node -e \"new Function(require('fs').readFileSync('x.ts','utf8'))\"",
      },
    ]);
    assert.equal(result.committed, true, result.error);
    assert.match(await fsp.readFile(file, "utf8"), /newName/);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("artifact store supports bounded range reads", async () => {
  const meta = await artifactStore.save("range-test", "abcdefghij");
  try {
    const page = await artifactStore.get(meta.id, 3, 4);
    assert.equal(page.data.toString(), "defg");
    assert.equal(page.eof, false);
  } finally {
    await artifactStore.delete(meta.id);
  }
});

test("SQLite task mapper preserves camelCase fields", () => {
  const task = taskStore.create("mapping", "echo ok", { cwd: process.cwd(), timeoutMs: 12345 });
  try {
    const loaded = taskStore.get(task.id)!;
    assert.equal(loaded.timeoutMs, 12345);
    assert.equal("timeout_ms" in loaded, false);
    taskStore.update(task.id, { exitCode: 7 });
    assert.equal(taskStore.get(task.id)!.exitCode, 7);
  } finally {
    taskStore.delete(task.id);
  }
});

test("memory upsert preserves created timestamp", async () => {
  const key = `test-${Date.now()}`;
  try {
    const first = memoryStore.save(key, "one");
    await new Promise((r) => setTimeout(r, 5));
    const second = memoryStore.append(key, "two");
    assert.equal(second.created, first.created);
    assert.notEqual(second.updated, first.updated);
    assert.equal(second.value, "one\ntwo");
  } finally {
    memoryStore.delete(key);
  }
});

test("workspace transaction commits after successful validation", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-tx-"));
  try {
    const file = path.join(root, "a.txt");
    await fsp.writeFile(file, "old");
    const result = await workspaceTransaction.execute(
      root,
      [{ path: file, content: "new", expectedHash: sha("old") }],
      [
        {
          name: "verify",
          command: `node -e "process.exit(require('fs').readFileSync('a.txt','utf8')==='new'?0:1)"`,
        },
      ],
    );
    assert.equal(result.committed, true, result.error);
    assert.equal(await fsp.readFile(file, "utf8"), "new");
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("workspace transaction rolls every file back on validation failure", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-tx-"));
  try {
    const a = path.join(root, "a.txt");
    const b = path.join(root, "b.txt");
    await fsp.writeFile(a, "old-a");
    const result = await workspaceTransaction.execute(
      root,
      [
        { path: a, content: "new-a" },
        { path: b, content: "new-b" },
      ],
      [
        {
          name: "fail",
          command: process.platform === "win32" ? "cmd /c exit 9" : "sh -c 'exit 9'",
        },
      ],
    );
    assert.equal(result.rolledBack, true);
    assert.equal(await fsp.readFile(a, "utf8"), "old-a");
    await assert.rejects(fsp.access(b));
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("batch rejects duplicate targets before mutation", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-batch-"));
  try {
    const file = path.join(root, "x.txt");
    await assert.rejects(
      batch.writeFiles([
        { path: file, content: "one" },
        { path: file, content: "two" },
      ]),
      /duplicate/i,
    );
    await assert.rejects(fsp.access(file));
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("persistent shell keeps independent cwd per session", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-shell-"));
  try {
    const one = `test-a-${Date.now()}`;
    const two = `test-b-${Date.now()}`;
    const cd =
      process.platform === "win32" ? `Set-Location '${root.replace(/'/g, "''")}'` : `cd '${root}'`;
    await shellManager.execute(one, cd);
    const a = await shellManager.execute(
      one,
      process.platform === "win32" ? "(Get-Location).Path" : "pwd",
    );
    const b = await shellManager.execute(
      two,
      process.platform === "win32" ? "(Get-Location).Path" : "pwd",
    );
    assert.equal(path.resolve(a.stdout), path.resolve(root));
    assert.notEqual(path.resolve(b.stdout), path.resolve(root));
    shellManager.killSession(one);
    shellManager.killSession(two);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("ripgrep maxResults is global", async () => {
  if (!ripgrep.isAvailable()) return;
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-rg-"));
  try {
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        fsp.writeFile(path.join(root, `${i}.txt`), "needle\nneedle\nneedle"),
      ),
    );
    const results = await ripgrep.search("needle", root, { allowedRoot: root, maxResults: 7 });
    assert.equal(results.length, 7);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("TypeScript and Rust LSP capabilities are discoverable", () => {
  const availability = lsp.availability();
  assert.equal(availability.typescript, true);
  assert.equal(availability.rust, true);
});

test("TypeScript LSP returns real document symbols", { timeout: 30000 }, async () => {
  try {
    const result = await lsp.symbols(path.resolve("src/core/metrics.ts"));
    assert.ok(result.count > 0);
    assert.ok(result.symbols.some((symbol: any) => symbol.name === "metrics"));
  } finally {
    lsp.closeAll();
  }
});
