import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CONFIG } from "./config.js";

const execFileAsync = promisify(execFile);
const SETTINGS_PATH = path.resolve(
  process.env.FREYA_WORKSPACE_SETTINGS_PATH || path.join(process.cwd(), ".mcp_workspace.json"),
);
interface WorkspaceSettings {
  defaultRoot: string;
  recentRoots: string[];
}

function validDirectory(value: string): string {
  const resolved = path.resolve(value.trim());
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) throw new Error(`Not a directory: ${resolved}`);
  return resolved;
}
function load(): WorkspaceSettings {
  let stored: Partial<WorkspaceSettings> = {};
  try {
    stored = JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8"));
  } catch {}
  let defaultRoot = path.resolve(CONFIG.allowedRoot);
  try {
    if (stored.defaultRoot) defaultRoot = validDirectory(stored.defaultRoot);
  } catch {}
  const recentRoots = [...new Set([defaultRoot, ...(stored.recentRoots || [])])]
    .filter((root) => {
      try {
        return fs.statSync(root).isDirectory();
      } catch {
        return false;
      }
    })
    .slice(0, 12);
  return { defaultRoot, recentRoots };
}
let settings = load();
async function persist(): Promise<void> {
  const temp = `${SETTINGS_PATH}.${process.pid}.tmp`;
  await fsp.writeFile(temp, JSON.stringify(settings, null, 2), "utf8");
  await fsp.rename(temp, SETTINGS_PATH).catch(async () => {
    await fsp.rm(SETTINGS_PATH, { force: true });
    await fsp.rename(temp, SETTINGS_PATH);
  });
}

export const workspaceSettings = {
  get(): WorkspaceSettings {
    return { defaultRoot: settings.defaultRoot, recentRoots: [...settings.recentRoots] };
  },
  async setDefaultRoot(value: string): Promise<WorkspaceSettings> {
    const root = validDirectory(value);
    settings = {
      defaultRoot: root,
      recentRoots: [
        root,
        ...settings.recentRoots.filter((item) => item.toLowerCase() !== root.toLowerCase()),
      ].slice(0, 12),
    };
    await persist();
    return this.get();
  },
  async pickFolder(): Promise<{ cancelled: boolean; settings: WorkspaceSettings }> {
    if (process.platform !== "win32")
      throw new Error("Native folder picker is currently available on Windows only");
    const initial = settings.defaultRoot.replace(/'/g, "''");
    const script = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = 'Select the default Freya workspace folder'
$dialog.ShowNewFolderButton = $true
$dialog.SelectedPath = '${initial}'
$result = $dialog.ShowDialog()
if ($result -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [Text.Encoding]::UTF8; Write-Output $dialog.SelectedPath }
`;
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-STA", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { windowsHide: false, timeout: 10 * 60 * 1000, maxBuffer: 1024 * 1024, encoding: "utf8" },
    );
    const selected = stdout.trim();
    if (!selected) return { cancelled: true, settings: this.get() };
    return { cancelled: false, settings: await this.setDefaultRoot(selected) };
  },
};
