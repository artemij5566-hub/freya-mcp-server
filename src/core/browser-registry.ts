import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";

export interface BrowserDefinition {
  id: string;
  name: string;
  engine: "chromium" | "firefox";
  executablePath: string;
  profilePath?: string;
  installed: boolean;
  selected: boolean;
}
export interface BrowserSettings {
  selectedId: string;
  useProfile: boolean;
  headless: boolean;
  ignoreHTTPSErrors: boolean;
  viewportWidth: number;
  viewportHeight: number;
  customExecutable?: string;
  customProfile?: string;
}
const SETTINGS = path.join(process.cwd(), ".mcp_browser.json");
const home = os.homedir();
const candidates: Omit<BrowserDefinition, "installed" | "selected">[] = [
  {
    id: "thorium",
    name: "Thorium",
    engine: "chromium",
    executablePath: path.join(home, "AppData", "Local", "Thorium", "Application", "thorium.exe"),
    profilePath: path.join(home, "AppData", "Local", "Thorium", "User Data"),
  },
  {
    id: "thorium-portable",
    name: "Thorium (Program Files)",
    engine: "chromium",
    executablePath: "C:\\Program Files\\Thorium\\Application\\thorium.exe",
    profilePath: path.join(home, "AppData", "Local", "Thorium", "User Data"),
  },
  {
    id: "chrome",
    name: "Google Chrome",
    engine: "chromium",
    executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    profilePath: path.join(home, "AppData", "Local", "Google", "Chrome", "User Data"),
  },
  {
    id: "chrome-user",
    name: "Google Chrome (user)",
    engine: "chromium",
    executablePath: path.join(
      home,
      "AppData",
      "Local",
      "Google",
      "Chrome",
      "Application",
      "chrome.exe",
    ),
    profilePath: path.join(home, "AppData", "Local", "Google", "Chrome", "User Data"),
  },
  {
    id: "edge",
    name: "Microsoft Edge",
    engine: "chromium",
    executablePath: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    profilePath: path.join(home, "AppData", "Local", "Microsoft", "Edge", "User Data"),
  },
  {
    id: "edge-x64",
    name: "Microsoft Edge (x64)",
    engine: "chromium",
    executablePath: "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    profilePath: path.join(home, "AppData", "Local", "Microsoft", "Edge", "User Data"),
  },
  {
    id: "firefox",
    name: "Mozilla Firefox",
    engine: "firefox",
    executablePath: "C:\\Program Files\\Mozilla Firefox\\firefox.exe",
    profilePath: path.join(home, "AppData", "Roaming", "Mozilla", "Firefox", "Profiles"),
  },
];
let settings: BrowserSettings = {
  selectedId: "thorium",
  useProfile: false,
  headless: true,
  ignoreHTTPSErrors: false,
  viewportWidth: 1440,
  viewportHeight: 900,
};
try {
  settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS, "utf8")) };
} catch {}
export const browserRegistry = {
  list(): BrowserDefinition[] {
    const all = [...candidates];
    if (settings.customExecutable)
      all.push({
        id: "custom",
        name: "Custom browser",
        engine: "chromium",
        executablePath: settings.customExecutable,
        profilePath: settings.customProfile,
      });
    return all.map((browser) => ({
      ...browser,
      installed: fs.existsSync(browser.executablePath),
      selected: browser.id === settings.selectedId,
    }));
  },
  selected(): BrowserDefinition {
    const list = this.list();
    const browser =
      list.find((item) => item.id === settings.selectedId && item.installed) ||
      list.find((item) => item.id.startsWith("thorium") && item.installed) ||
      list.find((item) => item.installed);
    if (!browser) throw new Error("No supported browser installation found");
    return browser;
  },
  settings(): BrowserSettings {
    return { ...settings };
  },
  async configure(update: Partial<BrowserSettings>): Promise<BrowserSettings> {
    const next = { ...settings, ...update };
    if (
      !this.list().some((browser) => browser.id === next.selectedId) &&
      next.selectedId !== "custom"
    )
      throw new Error(`Unknown browser: ${next.selectedId}`);
    if (next.selectedId === "custom" && !next.customExecutable)
      throw new Error("customExecutable is required for custom browser");
    if (
      !Number.isInteger(next.viewportWidth) ||
      next.viewportWidth < 320 ||
      next.viewportWidth > 16384 ||
      !Number.isInteger(next.viewportHeight) ||
      next.viewportHeight < 240 ||
      next.viewportHeight > 16384
    )
      throw new Error("Viewport is outside supported bounds");
    settings = next;
    await fsp.writeFile(SETTINGS, JSON.stringify(settings, null, 2), "utf8");
    return this.settings();
  },
  launchOptions() {
    const browser = this.selected();
    return {
      engine: browser.engine,
      executablePath: browser.executablePath,
      profilePath: browser.profilePath,
      useProfile: settings.useProfile,
      headless: settings.headless,
      ignoreHTTPSErrors: settings.ignoreHTTPSErrors,
      viewport: { width: settings.viewportWidth, height: settings.viewportHeight },
    };
  },
};
