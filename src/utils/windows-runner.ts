import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

export type WindowsShell = "powershell" | "cmd" | "bash";
export interface RunnerSpec {
  shell: WindowsShell;
  executable: string;
  args: string[];
}
export interface Diagnostic {
  file?: string;
  line?: number;
  column?: number;
  severity: "error" | "warning";
  message: string;
  raw: string;
}

export function selectShell(command: string, requested?: WindowsShell): WindowsShell {
  if (requested) return requested;
  if (process.platform !== "win32") return "bash";
  if (/\.(bat|cmd)(\s|$)/i.test(command) || /(^|\s)(call|set|if|for)\s/i.test(command))
    return "cmd";
  return "powershell";
}

export function makeRunner(command: string, requested?: WindowsShell): RunnerSpec {
  const shell = selectShell(command, requested);
  if (shell === "cmd") return { shell, executable: "cmd.exe", args: ["/d", "/s", "/c", command] };
  if (shell === "powershell")
    return {
      shell,
      executable: "powershell.exe",
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        `$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); & { ${command} }; exit $LASTEXITCODE`,
      ],
    };
  return { shell, executable: "bash", args: ["-lc", command] };
}

export function spawnCommand(
  command: string,
  options: { cwd: string; env?: NodeJS.ProcessEnv; shell?: WindowsShell },
): ChildProcess {
  const spec = makeRunner(command, options.shell);
  return spawn(spec.executable, spec.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

export function parseDiagnostics(text: string): Diagnostic[] {
  const results: Diagnostic[] = [];
  const patterns = [
    /^(.*?)(?:\((\d+),(\d+)\)|:(\d+)(?::(\d+))?):\s*(error|warning)\s*[: ]?\s*(.*)$/i,
    /^(.*?):(\d+):(\d+):\s*(error|warning):\s*(.*)$/i,
  ];
  for (const raw of text.split(/\r?\n/)) {
    for (const re of patterns) {
      const m = raw.match(re);
      if (!m) continue;
      const file = path.normalize(m[1].trim());
      const line = Number(m[2] || m[4]);
      const column = Number(m[3] || m[5] || 0) || undefined;
      const severity = String(m[6] || m[4]).toLowerCase() === "warning" ? "warning" : "error";
      const message = m[7] || m[6] || "";
      results.push({ file, line, column, severity, message: message.trim(), raw });
      break;
    }
  }
  return results;
}
