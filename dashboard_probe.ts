export type ProbeResult = {
  name: string;
  passed: boolean;
};

export function runProbe(name: string): ProbeResult {
  const normalized = name.trim();
  const passed = normalized.length > 0;
  return { name: normalized, passed };
}

export function summarize(results: ProbeResult[]): string {
  const passed = results.filter((result) => result.passed).length;
  return `${passed}/${results.length} probes passed`;
}

const probes = [runProbe("filesystem"), runProbe("browser")];
const checkedAt = new Date().toISOString();
console.log(checkedAt);
console.log(summarize(probes));
