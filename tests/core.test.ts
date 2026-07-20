import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { batch } from "../src/utils/batch.js";
import { parseAddress, parsePattern } from "../src/tools/reverse/memory.js";
import { peAnalyzer } from "../src/tools/reverse/pe.js";
import { checkShellCommand } from "../src/core/permission.js";

test("AOB patterns support wildcards and masks", () => {
  assert.deepEqual(parsePattern("48 8B ?? A0"), {
    bytes: [0x48, 0x8b, 0, 0xa0],
    wildcard: [false, false, true, false],
  });
  assert.deepEqual(parsePattern("488B00A0", "xx?x"), {
    bytes: [0x48, 0x8b, 0, 0xa0],
    wildcard: [false, false, true, false],
  });
  assert.throws(() => parsePattern("4"));
});

test("addresses preserve 64-bit precision", () => {
  assert.equal(parseAddress("0x7FF61234ABCD"), BigInt("0x7FF61234ABCD").toString());
  assert.equal(parseAddress("140733498807123"), "140733498807123");
});

test("catastrophic disk commands remain blocked", () => {
  assert.equal(checkShellCommand("format C: /q").allowed, false);
  assert.equal(checkShellCommand("npm run build").allowed, true);
});

test("batch write replaces all files atomically on success", async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-test-"));
  try {
    const a = path.join(dir, "a.txt");
    const b = path.join(dir, "nested", "b.txt");
    await fsp.writeFile(a, "old");
    const result = await batch.writeFiles([
      { path: a, content: "new-a" },
      { path: b, content: "new-b" },
    ]);
    assert.ok(result.every((r) => r.success));
    assert.equal(await fsp.readFile(a, "utf8"), "new-a");
    assert.equal(await fsp.readFile(b, "utf8"), "new-b");
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test(
  "PE analyzer parses the running Node executable",
  { skip: process.platform !== "win32" },
  async () => {
    const result = await peAnalyzer.analyze(process.execPath);
    assert.equal(result.valid, true, result.reason);
    assert.ok(result.sections.length > 0);
    assert.match(result.entryPoint, /^0x[0-9a-f]+$/i);
    assert.notEqual(result.architecture, "unknown");
  },
);
