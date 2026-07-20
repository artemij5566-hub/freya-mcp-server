import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freya-toolchains-"));
const run = (name, command, args, cwd, timeout = 120000) =>
  new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      output += String(chunk);
    });
    const timer = setTimeout(() => {
      if (process.platform === "win32" && child.pid)
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      else child.kill("SIGKILL");
    }, timeout);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        name,
        code,
        durationMs: Math.round(performance.now() - started),
        output: output.slice(-2000),
      });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({
        name,
        code: null,
        durationMs: Math.round(performance.now() - started),
        output: error.message,
      });
    });
  });
try {
  const nodeRoot = path.join(root, "node");
  const pythonRoot = path.join(root, "python");
  const rustRoot = path.join(root, "rust");
  const cmakeRoot = path.join(root, "cmake");
  await Promise.all(
    [nodeRoot, pythonRoot, rustRoot, cmakeRoot].map((dir) => fsp.mkdir(dir, { recursive: true })),
  );
  await fsp.writeFile(
    path.join(nodeRoot, "package.json"),
    JSON.stringify({ scripts: { check: "node --check index.js", test: "node --test" } }),
  );
  await fsp.writeFile(path.join(nodeRoot, "index.js"), "export const sum=(a,b)=>a+b;\n");
  await fsp.writeFile(
    path.join(nodeRoot, "sum.test.js"),
    "import test from 'node:test';import assert from 'node:assert';import {sum} from './index.js';test('sum',()=>assert.equal(sum(2,3),5));\n",
  );
  await fsp.writeFile(
    path.join(pythonRoot, "main.py"),
    "def add(a: int, b: int) -> int:\n    return a + b\n\nassert add(2, 3) == 5\n",
  );
  await fsp.writeFile(
    path.join(rustRoot, "Cargo.toml"),
    '[package]\nname="freya_stress"\nversion="0.1.0"\nedition="2021"\n',
  );
  await fsp.mkdir(path.join(rustRoot, "src"));
  await fsp.writeFile(
    path.join(rustRoot, "src", "lib.rs"),
    "pub fn add(a:i32,b:i32)->i32{a+b}\n#[cfg(test)] mod tests{use super::*;#[test] fn sum(){assert_eq!(add(2,3),5)}}\n",
  );
  await fsp.writeFile(
    path.join(cmakeRoot, "CMakeLists.txt"),
    "cmake_minimum_required(VERSION 3.20)\nproject(freya_stress LANGUAGES CXX)\nadd_executable(freya_stress main.cpp)\n",
  );
  await fsp.writeFile(
    path.join(cmakeRoot, "main.cpp"),
    '#include <iostream>\nint main(){std::cout << "ok";return 0;}\n',
  );
  const results = await Promise.all([
    run("node-check", "cmd.exe", ["/d", "/s", "/c", "npm run check"], nodeRoot),
    run("node-test", "cmd.exe", ["/d", "/s", "/c", "npm test"], nodeRoot),
    run("python-compile", "python", ["-m", "compileall", "-q", "."], pythonRoot),
    run("python-run", "python", ["main.py"], pythonRoot),
    run("rust-check", "cargo", ["check", "--all-targets"], rustRoot),
    run("rust-test", "cargo", ["test"], rustRoot),
    run("cmake-configure", "cmake", ["-S", ".", "-B", "build"], cmakeRoot),
  ]);
  const configure = results.find((item) => item.name === "cmake-configure");
  if (configure?.code === 0)
    results.push(await run("cmake-build", "cmake", ["--build", "build", "--parallel"], cmakeRoot));
  console.log(
    JSON.stringify(
      {
        root,
        results,
        failures: results.filter((item) => item.code !== 0).map((item) => item.name),
      },
      null,
      2,
    ),
  );
  if (results.some((item) => item.code !== 0)) process.exitCode = 1;
} finally {
  await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
