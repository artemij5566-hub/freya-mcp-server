export interface CompressionResult {
  original: string;
  compressed: string;
  ratio: number;
  method: string;
}

export const compressor = {
  smartCompress(text: string, maxLength = 5000): CompressionResult {
    if (text.length <= maxLength) {
      return {
        original: text,
        compressed: text,
        ratio: 1.0,
        method: "none",
      };
    }

    const lines = text.split("\n");
    const errors = this.extractErrors(lines);
    const summary = this.extractSummary(lines);

    let compressed = "";

    if (errors.length > 0) {
      compressed += "=== ERRORS ===\n";
      compressed += `${errors.join("\n")}\n\n`;
    }

    if (summary.length > 0) {
      compressed += "=== SUMMARY ===\n";
      compressed += `${summary.join("\n")}\n\n`;
    }

    const remaining = maxLength - compressed.length;
    if (remaining > 500) {
      const headLines = lines.slice(0, Math.floor(remaining / 2 / 50));
      const tailLines = lines.slice(-Math.floor(remaining / 2 / 50));

      compressed += "=== HEAD ===\n";
      compressed += `${headLines.join("\n")}\n\n`;
      compressed += "=== TAIL ===\n";
      compressed += tailLines.join("\n");
    }

    return {
      original: text,
      compressed,
      ratio: compressed.length / text.length,
      method: "smart",
    };
  },

  extractErrors(lines: string[]): string[] {
    const errorPatterns = [/error/i, /exception/i, /failed/i, /fatal/i, /critical/i, /warning/i];

    return lines.filter((line) => errorPatterns.some((pattern) => pattern.test(line))).slice(0, 20);
  },

  extractSummary(lines: string[]): string[] {
    const summary: string[] = [];

    const firstLines = lines.slice(0, 5);
    summary.push(...firstLines);

    const lastLines = lines.slice(-5);
    summary.push(...lastLines);

    return summary;
  },

  compressJson(obj: any, maxDepth = 2): string {
    const compress = (item: any, depth: number): any => {
      if (depth > maxDepth) return "...";

      if (Array.isArray(item)) {
        if (item.length > 10) {
          return item
            .slice(0, 5)
            .map((i) => compress(i, depth + 1))
            .concat([`... ${item.length - 5} more items`]);
        }
        return item.map((i) => compress(i, depth + 1));
      }

      if (typeof item === "object" && item !== null) {
        const result: any = {};
        const keys = Object.keys(item).slice(0, 10);
        for (const key of keys) {
          result[key] = compress(item[key], depth + 1);
        }
        if (Object.keys(item).length > 10) {
          result["..."] = `${Object.keys(item).length - 10} more properties`;
        }
        return result;
      }

      return item;
    };

    return JSON.stringify(compress(obj, 0), null, 2);
  },

  isAvailable(): boolean {
    return true;
  },
};
