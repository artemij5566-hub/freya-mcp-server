import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { workspaceTransaction, type ValidationStep } from "./workspace-transaction.js";

interface Position {
  line: number;
  character: number;
}
interface TextEdit {
  range: { start: Position; end: Position };
  newText: string;
}
function offset(text: string, position: Position): number {
  if (position.line < 0 || position.character < 0) throw new Error("Invalid LSP position");
  let cursor = 0;
  for (let line = 0; line < position.line; line++) {
    const next = text.indexOf("\n", cursor);
    if (next < 0) throw new Error("LSP line outside document");
    cursor = next + 1;
  }
  return cursor + position.character;
}
function apply(text: string, edits: TextEdit[]): string {
  const normalized = edits
    .map((edit) => ({
      start: offset(text, edit.range.start),
      end: offset(text, edit.range.end),
      text: edit.newText,
    }))
    .sort((a, b) => b.start - a.start || b.end - a.end);
  let last = text.length + 1;
  let result = text;
  for (const edit of normalized) {
    if (edit.start > edit.end || edit.end > text.length || edit.end > last)
      throw new Error("Invalid or overlapping LSP edits");
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
    last = edit.start;
  }
  return result;
}
export async function applyWorkspaceEdit(
  root: string,
  edit: any,
  validation: ValidationStep[] = [],
) {
  const grouped = new Map<string, TextEdit[]>();
  for (const [uri, edits] of Object.entries(edit?.changes || {}))
    grouped.set(fileURLToPath(uri), edits as TextEdit[]);
  for (const change of edit?.documentChanges || []) {
    if (change?.textDocument?.uri && Array.isArray(change.edits))
      grouped.set(fileURLToPath(change.textDocument.uri), [
        ...(grouped.get(fileURLToPath(change.textDocument.uri)) || []),
        ...change.edits,
      ]);
    else if (change?.kind)
      throw new Error(`Workspace file operation '${change.kind}' is not supported yet`);
  }
  if (!grouped.size) throw new Error("LSP returned no text edits");
  const changes = [];
  for (const [file, edits] of grouped) {
    const rel = path.relative(root, file);
    if (rel.startsWith("..") || path.isAbsolute(rel))
      throw new Error(`LSP edit escapes workspace: ${file}`);
    const original = await fsp.readFile(file, "utf8");
    changes.push({
      path: file,
      content: apply(original, edits),
      expectedHash: createHash("sha256").update(original).digest("hex"),
    });
  }
  return workspaceTransaction.execute(root, changes, validation);
}
