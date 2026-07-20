import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CONFIG } from "../../core/config.js";
import { logger } from "../../core/logger.js";

const run = promisify(execFile);
export interface RegistryValue {
  name: string;
  type: string;
  data: string;
}

class RegistryOperations {
  private available = process.platform === "win32" && CONFIG.windows.enableRegistry;
  isAvailable(): boolean {
    return this.available;
  }

  private async reg(args: string[], timeout = 30_000): Promise<string> {
    const { stdout } = await run("reg.exe", args, {
      windowsHide: true,
      timeout,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  }

  async read(key: string, valueName?: string): Promise<RegistryValue | RegistryValue[] | null> {
    if (!this.available) throw new Error("Registry operations are not available on this platform");
    try {
      const results = this.parseRegQueryOutput(
        await this.reg(valueName === undefined ? ["query", key] : ["query", key, "/v", valueName]),
      );
      return valueName === undefined ? results : results[0] || null;
    } catch (error: any) {
      throw new Error(`Registry read failed: ${error?.stderr || error?.message || error}`);
    }
  }

  async write(key: string, valueName: string, type: string, data: string): Promise<boolean> {
    if (!this.available) throw new Error("Registry operations are not available on this platform");
    await this.reg(["add", key, "/v", valueName, "/t", this.getTypeFlag(type), "/d", data, "/f"]);
    logger.info(`Registry write: ${key}\\${valueName}`);
    return true;
  }

  async delete(key: string, valueName?: string): Promise<boolean> {
    if (!this.available) throw new Error("Registry operations are not available on this platform");
    await this.reg(
      valueName === undefined ? ["delete", key, "/f"] : ["delete", key, "/v", valueName, "/f"],
    );
    logger.info(`Registry delete: ${key}${valueName === undefined ? "" : `\\${valueName}`}`);
    return true;
  }

  async createKey(key: string): Promise<boolean> {
    await this.reg(["add", key, "/f"]);
    return true;
  }
  async exportKey(key: string, filePath: string): Promise<boolean> {
    await this.reg(["export", key, filePath, "/y"]);
    return true;
  }

  async search(pattern: string, rootKey = "HKLM"): Promise<string[]> {
    if (!this.available) throw new Error("Registry operations are not available on this platform");
    const output = await this.reg(["query", rootKey, "/s", "/f", pattern], 120_000);
    return output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^HKEY_|^[A-Z]+\\/.test(line));
  }

  private getTypeFlag(type: string): string {
    const map: Record<string, string> = {
      string: "REG_SZ",
      reg_sz: "REG_SZ",
      dword: "REG_DWORD",
      reg_dword: "REG_DWORD",
      binary: "REG_BINARY",
      reg_binary: "REG_BINARY",
      multistring: "REG_MULTI_SZ",
      reg_multi_sz: "REG_MULTI_SZ",
      expandstring: "REG_EXPAND_SZ",
      reg_expand_sz: "REG_EXPAND_SZ",
      qword: "REG_QWORD",
      reg_qword: "REG_QWORD",
    };
    return map[type.toLowerCase()] || "REG_SZ";
  }

  private parseRegQueryOutput(output: string): RegistryValue[] {
    const results: RegistryValue[] = [];
    for (const line of output.split(/\r?\n/)) {
      const match = line.match(/^\s{2,}(.+?)\s{2,}(REG_[A-Z_]+)\s{2,}(.*)$/i);
      if (match) results.push({ name: match[1].trim(), type: match[2], data: match[3] });
    }
    return results;
  }
}

export const registry = new RegistryOperations();
