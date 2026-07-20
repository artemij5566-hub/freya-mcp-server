import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-tests-"));
const env = {
  ...process.env,
  FREYA_DB_PATH: path.join(root, "data.db"),
  FREYA_JOB_LOG_DIR: path.join(root, "jobs"),
  FREYA_ARTIFACT_DIR: path.join(root, "artifacts"),
  FREYA_WORKSPACE_SETTINGS_PATH: path.join(root, "workspace.json"),
};
const child = spawn(process.execPath, ["--import", "tsx", "--test", "tests/**/*.test.ts"], {
  cwd: process.cwd(),
  env,
  stdio: "inherit",
  windowsHide: true,
});
let settled = false;
const exitCode = await new Promise((resolve) => {
  child.once("error", (error) => {
    if (settled) return;
    settled = true;
    console.error(error);
    resolve(1);
  });
  child.once("exit", (code, signal) => {
    if (settled) return;
    settled = true;
    resolve(code ?? (signal ? 1 : 0));
  });
});
await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
process.exitCode = exitCode;
