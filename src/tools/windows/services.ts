import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CONFIG } from "../../core/config.js";
import { logger } from "../../core/logger.js";
const run = promisify(execFile);

export interface ServiceInfo {
  name: string;
  displayName: string;
  status: "running" | "stopped" | "paused" | "unknown";
  startType: "auto" | "manual" | "disabled" | "unknown";
  path?: string;
}

class ServiceOperations {
  private available = process.platform === "win32" && CONFIG.windows.enableServices;
  isAvailable(): boolean {
    return this.available;
  }
  private async sc(args: string[]): Promise<string> {
    const { stdout } = await run("sc.exe", args, {
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  }

  async list(filter?: string): Promise<ServiceInfo[]> {
    if (!this.available) throw new Error("Service operations are not available on this platform");
    const services = this.parseServiceOutput(
      await this.sc(["query", "type=", "service", "state=", "all"]),
    );
    return filter
      ? services.filter((s) =>
          `${s.name} ${s.displayName}`.toLowerCase().includes(filter.toLowerCase()),
        )
      : services;
  }

  async getInfo(serviceName: string): Promise<ServiceInfo | null> {
    if (!this.available) throw new Error("Service operations are not available on this platform");
    try {
      const config = this.parseServiceConfig(await this.sc(["qc", serviceName]));
      const status = this.parseServiceStatus(await this.sc(["query", serviceName]));
      return {
        name: serviceName,
        displayName: config.displayName || serviceName,
        status,
        startType: config.startType || "unknown",
        path: config.path,
      };
    } catch (error: any) {
      logger.error(`Get service info failed: ${error.message}`);
      return null;
    }
  }

  async start(name: string): Promise<boolean> {
    await this.sc(["start", name]);
    logger.info(`Service started: ${name}`);
    return true;
  }
  async stop(name: string, _force = false): Promise<boolean> {
    await this.sc(["stop", name]);
    logger.info(`Service stopped: ${name}`);
    return true;
  }
  async restart(name: string): Promise<boolean> {
    await this.stop(name);
    await new Promise((r) => setTimeout(r, 1500));
    return this.start(name);
  }

  async setStartType(name: string, type: "auto" | "manual" | "disabled"): Promise<boolean> {
    const mapped = type === "manual" ? "demand" : type;
    await this.sc(["config", name, "start=", mapped]);
    return true;
  }

  async create(
    name: string,
    displayName: string,
    binPath: string,
    type: "auto" | "manual" | "disabled" = "manual",
  ): Promise<boolean> {
    const mapped = type === "manual" ? "demand" : type;
    await this.sc([
      "create",
      name,
      "binPath=",
      binPath,
      "DisplayName=",
      displayName,
      "start=",
      mapped,
    ]);
    return true;
  }

  async delete(name: string): Promise<boolean> {
    await this.stop(name, true).catch(() => false);
    await this.sc(["delete", name]);
    return true;
  }

  private parseServiceOutput(output: string): ServiceInfo[] {
    const services: ServiceInfo[] = [];
    let current: Partial<ServiceInfo> = {};
    for (const raw of output.split(/\r?\n/)) {
      const line = raw.trim();
      if (/^(SERVICE_NAME|NOM_SERVICE|ИМЯ_СЛУЖБЫ)\s*:/i.test(line)) {
        if (current.name)
          services.push({
            name: current.name,
            displayName: current.displayName || current.name,
            status: current.status || "unknown",
            startType: "unknown",
          });
        current = { name: line.slice(line.indexOf(":") + 1).trim() };
      } else if (/^(DISPLAY_NAME|NOM_AFFICHAGE|ОТОБРАЖАЕМОЕ_ИМЯ)\s*:/i.test(line))
        current.displayName = line.slice(line.indexOf(":") + 1).trim();
      else if (/^(STATE|ETAT|СОСТОЯНИЕ)\s*:/i.test(line))
        current.status = this.normalizeStatus(line);
    }
    if (current.name)
      services.push({
        name: current.name,
        displayName: current.displayName || current.name,
        status: current.status || "unknown",
        startType: "unknown",
      });
    return services;
  }

  private parseServiceConfig(output: string): {
    displayName?: string;
    path?: string;
    startType?: ServiceInfo["startType"];
  } {
    const result: { displayName?: string; path?: string; startType?: ServiceInfo["startType"] } =
      {};
    for (const raw of output.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith("BINARY_PATH_NAME"))
        result.path = line.slice(line.indexOf(":") + 1).trim();
      else if (line.startsWith("DISPLAY_NAME"))
        result.displayName = line.slice(line.indexOf(":") + 1).trim();
      else if (line.startsWith("START_TYPE")) result.startType = this.normalizeStartType(line);
    }
    return result;
  }

  private parseServiceStatus(output: string): ServiceInfo["status"] {
    const line = output
      .split(/\r?\n/)
      .find((value) => /^(\s*)(STATE|ETAT|СОСТОЯНИЕ)\s*:/i.test(value));
    return line ? this.normalizeStatus(line) : "unknown";
  }
  private normalizeStatus(value: string): ServiceInfo["status"] {
    const v = value.toLowerCase();
    if (/\b4\b|running|en_cours|работает/.test(v)) return "running";
    if (/\b1\b|stopped|arrêt|останов/.test(v)) return "stopped";
    if (/\b7\b|paused|pause|приостанов/.test(v)) return "paused";
    return "unknown";
  }
  private normalizeStartType(value: string): ServiceInfo["startType"] {
    const v = value.toLowerCase();
    if (/\b2\b|auto/.test(v)) return "auto";
    if (/\b3\b|demand|manual/.test(v)) return "manual";
    if (/\b4\b|disabled/.test(v)) return "disabled";
    return "unknown";
  }
}

export const services = new ServiceOperations();
