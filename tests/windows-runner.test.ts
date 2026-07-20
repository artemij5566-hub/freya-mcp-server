import test from "node:test";
import assert from "node:assert/strict";
import { makeRunner, parseDiagnostics, selectShell } from "../src/utils/windows-runner.js";
import { permission } from "../src/core/permission.js";

test("windows runner selects shells deterministically", () => {
  assert.equal(selectShell("npm run build", "cmd"), "cmd");
  assert.equal(selectShell("Write-Output ok", "powershell"), "powershell");
  const cmd = makeRunner("echo ok", "cmd");
  assert.equal(cmd.executable, "cmd.exe");
  assert.deepEqual(cmd.args.slice(0, 3), ["/d", "/s", "/c"]);
});

test("diagnostics parse MSBuild, TypeScript and gcc formats", () => {
  const result = parseDiagnostics(
    [
      "src\\main.cpp(12,4): error C2065: name undeclared",
      "src/app.ts:7:3: error TS2322: type mismatch",
      "lib.c:4:2: warning: unused variable",
    ].join("\n"),
  );
  assert.equal(result.length, 3);
  assert.equal(result[0].line, 12);
  assert.equal(result[1].column, 3);
  assert.equal(result[2].severity, "warning");
});

test("safe shell profile blocks dangerous mutations", () => {
  const previousProfile = process.env.FREYA_SHELL_PROFILE;
  const previousStrict = process.env.FREYA_STRICT;
  process.env.FREYA_SHELL_PROFILE = "safe";
  delete process.env.FREYA_STRICT;
  try {
    assert.equal(permission.checkShellCommand("taskkill /PID 1 /F").allowed, false);
  } finally {
    if (previousProfile === undefined) delete process.env.FREYA_SHELL_PROFILE;
    else process.env.FREYA_SHELL_PROFILE = previousProfile;
    if (previousStrict === undefined) delete process.env.FREYA_STRICT;
    else process.env.FREYA_STRICT = previousStrict;
  }
});
