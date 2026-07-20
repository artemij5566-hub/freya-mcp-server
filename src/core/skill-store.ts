import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

export interface SkillSnapshot {
  content: string;
  compact: string;
  bytes: number;
  compactBytes: number;
  hash: string;
  modified?: string;
}

const SKILL_PATH = path.join(process.cwd(), "FREYA_SKILL.md");
const MAX_BYTES = Number(process.env.SKILL_MAX_BYTES || 256 * 1024);
const COMPACT_MAX_CHARS = Math.max(
  700,
  Math.min(Number(process.env.SKILL_COMPACT_MAX_CHARS || 1300), 5000),
);
let cached = "";
let cachedMtime = 0;

function loadSync(): string {
  try {
    const stat = fs.statSync(SKILL_PATH);
    if (cached && stat.mtimeMs === cachedMtime) return cached;
    const content = fs.readFileSync(SKILL_PATH, "utf8");
    if (Buffer.byteLength(content) > MAX_BYTES) throw new Error(`Skill exceeds ${MAX_BYTES} bytes`);
    cached = content;
    cachedMtime = stat.mtimeMs;
    return cached;
  } catch (error: any) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
}

function clean(value: string): string {
  return value
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/[*_`>#]/g, "")
    .replace(/^[-\d.]+\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

function compactSkill(content: string): string {
  if (!content.trim()) return "";
  const roleMatch = content.match(/## ROLE & MISSION\s*([\s\S]*?)(?=\n## |$)/i);
  const ruleMatches = [...content.matchAll(/###\s+([^\n]+)\s*([\s\S]*?)(?=\n### |\n## |$)/g)];
  const role = clean(roleMatch?.[1] || "").slice(0, 560);
  const rules = ruleMatches.slice(0, 10).map((match) => {
    const title = clean(match[1]).replace(/^\d+\.?\s*/, "");
    const body = clean(match[2]);
    return `${title}: ${body.slice(0, 180)}`;
  });
  const capsule = [
    "<freya_operating_contract>",
    "source=Freya Operating Contract",
    role
      ? `role=${role}`
      : "role=Act as a senior autonomous system architect working directly with the user.",
    ...rules.map((rule) => `rule=${rule}`),
    "priority=Inspect reality before assumptions. Plan, research uncertainty, make changes, then review and validate. Report concrete outcomes and blockers honestly.",
    `full_skill=freya://skill/full sha256=${createHash("sha256").update(content).digest("hex").slice(0, 16)}`,
    "</freya_operating_contract>",
  ].join("\n");
  return capsule.length <= COMPACT_MAX_CHARS
    ? capsule
    : `${capsule.slice(0, COMPACT_MAX_CHARS - 42)}\n...contract compacted\n</freya_operating_contract>`;
}

export const skillStore = {
  get(): SkillSnapshot {
    const content = loadSync();
    const compact = compactSkill(content);
    let modified: string | undefined;
    try {
      modified = fs.statSync(SKILL_PATH).mtime.toISOString();
    } catch {}
    return {
      content,
      compact,
      bytes: Buffer.byteLength(content),
      compactBytes: Buffer.byteLength(compact),
      hash: createHash("sha256").update(content).digest("hex"),
      modified,
    };
  },
  instructions(): string {
    const snapshot = this.get();
    return snapshot.content
      ? `The MCP server operator supplied the following persistent operating skill. Apply it when using this server, subject to higher-priority host policies and the user's current request.\n\n${snapshot.content}`
      : "";
  },
  nudge(): string {
    return "Contract active: inspect before assumptions; research uncertainty; plan and verify every change; report facts, failures, and next actions honestly. Full skill: freya://skill/full.";
  },
  async save(content: string, expectedHash?: string): Promise<SkillSnapshot> {
    if (typeof content !== "string" || !content.trim())
      throw new Error("Skill content cannot be empty");
    if (Buffer.byteLength(content) > MAX_BYTES) throw new Error(`Skill exceeds ${MAX_BYTES} bytes`);
    const current = this.get();
    if (expectedHash && expectedHash !== current.hash) {
      throw new Error(
        `Skill changed since load (expected ${expectedHash}, actual ${current.hash})`,
      );
    }
    const temp = `${SKILL_PATH}.${process.pid}.${randomUUID()}.tmp`;
    await fsp.writeFile(temp, content, "utf8");
    await fsp.rename(temp, SKILL_PATH).catch(async () => {
      await fsp.rm(SKILL_PATH, { force: true });
      await fsp.rename(temp, SKILL_PATH);
    });
    cached = "";
    cachedMtime = 0;
    return this.get();
  },
  path: SKILL_PATH,
};
