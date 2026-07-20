import { readFile } from "node:fs/promises";
import path from "node:path";

export interface PEHeader {
  machine: string;
  numberOfSections: number;
  timestamp: string;
  characteristics: string[];
}
export interface PESection {
  name: string;
  virtualSize: number;
  virtualAddress: number;
  rawSize: number;
  rawAddress: number;
  characteristics: string[];
}
export interface PEExport {
  name: string;
  ordinal: number;
  rva: number;
}
export interface PEImport {
  dll: string;
  functions: string[];
}
export interface PEAnalysis {
  valid: boolean;
  reason?: string;
  type: "exe" | "dll" | "sys" | "unknown";
  architecture: "x86" | "x64" | "arm" | "arm64" | "unknown";
  header: PEHeader;
  sections: PESection[];
  exports: PEExport[];
  imports: PEImport[];
  entryPoint: string;
  imageSize: number;
}

function need(buffer: Buffer, offset: number, length: number, label: string): void {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + length > buffer.length)
    throw new Error(`Truncated PE while reading ${label} at 0x${offset.toString(16)}`);
}
function u16(b: Buffer, o: number, label: string): number {
  need(b, o, 2, label);
  return b.readUInt16LE(o);
}
function u32(b: Buffer, o: number, label: string): number {
  need(b, o, 4, label);
  return b.readUInt32LE(o);
}
function cString(b: Buffer, o: number, max = 4096): string {
  need(b, o, 1, "string");
  const endLimit = Math.min(b.length, o + max);
  let end = o;
  while (end < endLimit && b[end] !== 0) end++;
  return b.toString("utf8", o, end);
}

class PEAnalyzer {
  isAvailable(): boolean {
    return true;
  }
  async listExports(filePath: string): Promise<PEExport[]> {
    return (await this.analyze(filePath)).exports;
  }
  async listImports(filePath: string): Promise<PEImport[]> {
    return (await this.analyze(filePath)).imports;
  }

  async analyze(filePath: string): Promise<PEAnalysis> {
    try {
      const buffer = await readFile(filePath);
      need(buffer, 0, 64, "DOS header");
      if (buffer.toString("ascii", 0, 2) !== "MZ") return this.invalid("Missing MZ header");
      const peOffset = u32(buffer, 0x3c, "PE offset");
      need(buffer, peOffset, 24, "PE header");
      if (buffer.toString("ascii", peOffset, peOffset + 4) !== "PE\0\0")
        return this.invalid("Missing PE signature");

      const machine = u16(buffer, peOffset + 4, "machine");
      const numberOfSections = u16(buffer, peOffset + 6, "section count");
      if (numberOfSections > 96)
        return this.invalid(`Unreasonable section count: ${numberOfSections}`);
      const timestamp = u32(buffer, peOffset + 8, "timestamp");
      const optionalSize = u16(buffer, peOffset + 20, "optional header size");
      const characteristics = u16(buffer, peOffset + 22, "characteristics");
      const optional = peOffset + 24;
      need(buffer, optional, optionalSize, "optional header");
      const magic = u16(buffer, optional, "optional magic");
      if (magic !== 0x10b && magic !== 0x20b)
        return this.invalid(`Unsupported optional header magic: 0x${magic.toString(16)}`);
      const is64 = magic === 0x20b;
      const entryPoint = u32(buffer, optional + 16, "entry point");
      const imageSize = u32(buffer, optional + 56, "image size");
      const sectionTable = optional + optionalSize;
      need(buffer, sectionTable, numberOfSections * 40, "section table");

      const sections: PESection[] = [];
      for (let i = 0; i < numberOfSections; i++) {
        const o = sectionTable + i * 40;
        sections.push({
          name: buffer.toString("ascii", o, o + 8).replace(/\0/g, ""),
          virtualSize: u32(buffer, o + 8, "section virtual size"),
          virtualAddress: u32(buffer, o + 12, "section RVA"),
          rawSize: u32(buffer, o + 16, "section raw size"),
          rawAddress: u32(buffer, o + 20, "section raw address"),
          characteristics: this.parseSectionCharacteristics(
            u32(buffer, o + 36, "section characteristics"),
          ),
        });
      }

      const rvaToOffset = (rva: number): number | null => {
        for (const s of sections) {
          const span = Math.max(s.virtualSize, s.rawSize);
          if (rva >= s.virtualAddress && rva < s.virtualAddress + span) {
            const offset = s.rawAddress + (rva - s.virtualAddress);
            return offset < buffer.length ? offset : null;
          }
        }
        // Header RVAs map directly.
        return rva < sectionTable ? rva : null;
      };

      const dataDir = optional + (is64 ? 112 : 96);
      const exports = this.parseExports(buffer, dataDir, rvaToOffset);
      const imports = this.parseImports(buffer, dataDir, is64, rvaToOffset);
      const extension = path.extname(filePath).toLowerCase();

      return {
        valid: true,
        type:
          extension === ".sys"
            ? "sys"
            : characteristics & 0x2000
              ? "dll"
              : characteristics & 0x0002
                ? "exe"
                : "unknown",
        architecture: this.architecture(machine),
        header: {
          machine: this.getMachineName(machine),
          numberOfSections,
          timestamp: new Date(timestamp * 1000).toISOString(),
          characteristics: this.parseCharacteristics(characteristics),
        },
        sections,
        exports,
        imports,
        entryPoint: `0x${entryPoint.toString(16)}`,
        imageSize,
      };
    } catch (error: any) {
      return this.invalid(error?.message || String(error));
    }
  }

  private parseExports(
    buffer: Buffer,
    dataDir: number,
    rvaToOffset: (rva: number) => number | null,
  ): PEExport[] {
    const exportRva = u32(buffer, dataDir, "export directory RVA");
    if (!exportRva) return [];
    const o = rvaToOffset(exportRva);
    if (o === null) return [];
    need(buffer, o, 40, "export directory");
    const ordinalBase = u32(buffer, o + 16, "export ordinal base");
    const functionCount = Math.min(u32(buffer, o + 20, "export function count"), 1_000_000);
    const nameCount = Math.min(u32(buffer, o + 24, "export name count"), functionCount);
    const functions = rvaToOffset(u32(buffer, o + 28, "export functions RVA"));
    const names = rvaToOffset(u32(buffer, o + 32, "export names RVA"));
    const ordinals = rvaToOffset(u32(buffer, o + 36, "export ordinals RVA"));
    if (functions === null || names === null || ordinals === null) return [];
    need(buffer, functions, functionCount * 4, "export function table");
    need(buffer, names, nameCount * 4, "export name table");
    need(buffer, ordinals, nameCount * 2, "export ordinal table");
    const out: PEExport[] = [];
    for (let i = 0; i < nameCount; i++) {
      const nameOffset = rvaToOffset(u32(buffer, names + i * 4, "export name RVA"));
      const ordinalIndex = u16(buffer, ordinals + i * 2, "export ordinal");
      if (nameOffset === null || ordinalIndex >= functionCount) continue;
      out.push({
        name: cString(buffer, nameOffset),
        ordinal: ordinalBase + ordinalIndex,
        rva: u32(buffer, functions + ordinalIndex * 4, "export function RVA"),
      });
    }
    return out;
  }

  private parseImports(
    buffer: Buffer,
    dataDir: number,
    is64: boolean,
    rvaToOffset: (rva: number) => number | null,
  ): PEImport[] {
    const importRva = u32(buffer, dataDir + 8, "import directory RVA");
    if (!importRva) return [];
    const base = rvaToOffset(importRva);
    if (base === null) return [];
    const out: PEImport[] = [];
    for (let index = 0; index < 4096; index++) {
      const o = base + index * 20;
      need(buffer, o, 20, "import descriptor");
      const originalThunk = u32(buffer, o, "original thunk");
      const nameRva = u32(buffer, o + 12, "import DLL name");
      const firstThunk = u32(buffer, o + 16, "first thunk");
      if (!originalThunk && !nameRva && !firstThunk) break;
      const nameOffset = rvaToOffset(nameRva);
      const thunkOffset = rvaToOffset(originalThunk || firstThunk);
      if (nameOffset === null || thunkOffset === null) continue;
      const functions: string[] = [];
      const width = is64 ? 8 : 4;
      for (let i = 0; i < 100_000; i++) {
        need(buffer, thunkOffset + i * width, width, "import thunk");
        const value = is64
          ? buffer.readBigUInt64LE(thunkOffset + i * width)
          : BigInt(buffer.readUInt32LE(thunkOffset + i * width));
        if (value === 0n) break;
        const ordinalMask = is64 ? 0x8000000000000000n : 0x80000000n;
        if (value & ordinalMask) functions.push(`#${Number(value & 0xffffn)}`);
        else {
          const hintName = rvaToOffset(Number(value & 0x7fffffffn));
          if (hintName !== null) functions.push(cString(buffer, hintName + 2));
        }
      }
      out.push({ dll: cString(buffer, nameOffset), functions });
    }
    return out;
  }

  private invalid(reason: string): PEAnalysis {
    return {
      valid: false,
      reason,
      type: "unknown",
      architecture: "unknown",
      header: { machine: "unknown", numberOfSections: 0, timestamp: "", characteristics: [] },
      sections: [],
      exports: [],
      imports: [],
      entryPoint: "",
      imageSize: 0,
    };
  }
  private architecture(machine: number): PEAnalysis["architecture"] {
    return machine === 0x14c
      ? "x86"
      : machine === 0x8664
        ? "x64"
        : machine === 0x1c0
          ? "arm"
          : machine === 0xaa64
            ? "arm64"
            : "unknown";
  }
  private getMachineName(machine: number): string {
    return (
      ({ 332: "i386", 34404: "AMD64", 448: "ARM", 43620: "ARM64" } as Record<number, string>)[
        machine
      ] || `Unknown (0x${machine.toString(16)})`
    );
  }
  private parseCharacteristics(chars: number): string[] {
    const f: string[] = [];
    if (chars & 0x0002) f.push("EXECUTABLE_IMAGE");
    if (chars & 0x0020) f.push("LARGE_ADDRESS_AWARE");
    if (chars & 0x0100) f.push("32BIT_MACHINE");
    if (chars & 0x2000) f.push("DLL");
    return f;
  }
  private parseSectionCharacteristics(chars: number): string[] {
    const f: string[] = [];
    if (chars & 0x20000000) f.push("EXECUTE");
    if (chars & 0x40000000) f.push("READ");
    if (chars & 0x80000000) f.push("WRITE");
    if (chars & 0x20) f.push("CODE");
    if (chars & 0x40) f.push("INITIALIZED_DATA");
    if (chars & 0x80) f.push("UNINITIALIZED_DATA");
    return f;
  }
}

export const peAnalyzer = new PEAnalyzer();
