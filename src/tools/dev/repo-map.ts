import ts from "typescript";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

export interface SymbolEntry {
  name: string;
  kind: string;
  line: number;
  exported: boolean;
}
interface FileEntry {
  path: string;
  language: string;
  hash: string;
  bytes: number;
  imports: string[];
  exports: string[];
  symbols: SymbolEntry[];
}
interface RepoIndex {
  root: string;
  created: string;
  files: FileEntry[];
  edges: Array<{ from: string; to: string; specifier: string }>;
}
const IGNORE = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  "target",
  ".mcp_backup",
  ".mcp_artifacts",
  "vendor",
  ".venv",
  "venv",
  "__pycache__",
]);
const LANGUAGES: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".php": "php",
};
let cache: { root: string; stamp: number; index: RepoIndex } | null = null;

async function walk(dir: string, out: string[]): Promise<void> {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  await Promise.all(
    entries.map(async (entry) => {
      if (IGNORE.has(entry.name)) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, out);
      else if (entry.isFile() && LANGUAGES[path.extname(entry.name).toLowerCase()]) out.push(full);
    }),
  );
}
const unique = (values: string[]) => [...new Set(values)];
const lineOf = (text: string, offset: number) => text.slice(0, offset).split(/\r?\n/).length;

function parseTs(file: string, root: string, content: string, language: string): FileEntry {
  const extension = path.extname(file).toLowerCase();
  const scriptKind =
    extension === ".tsx"
      ? ts.ScriptKind.TSX
      : extension === ".jsx"
        ? ts.ScriptKind.JSX
        : language === "javascript"
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, scriptKind);
  const imports: string[] = [];
  const exports: string[] = [];
  const symbols: SymbolEntry[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier))
      imports.push(node.moduleSpecifier.text);
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === "require" &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    )
      imports.push(node.arguments[0].text);
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      imports.push(node.moduleSpecifier.text);
    if (ts.isExportAssignment(node)) exports.push("default");
    const named =
      ts.isFunctionDeclaration(node) ||
      ts.isClassDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isEnumDeclaration(node) ||
      ts.isVariableStatement(node);
    if (named) {
      const exported = Boolean(
        node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword),
      );
      if (ts.isVariableStatement(node)) {
        for (const declaration of node.declarationList.declarations) {
          if (!ts.isIdentifier(declaration.name)) continue;
          symbols.push({
            name: declaration.name.text,
            kind: "Variable",
            line: source.getLineAndCharacterOfPosition(declaration.getStart()).line + 1,
            exported,
          });
          if (exported) exports.push(declaration.name.text);
        }
      } else if (node.name && ts.isIdentifier(node.name)) {
        symbols.push({
          name: node.name.text,
          kind: ts.SyntaxKind[node.kind] || "Unknown",
          line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          exported,
        });
        if (exported) exports.push(node.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return makeEntry(file, root, content, language, imports, exports, symbols);
}

function parsePython(file: string, root: string, content: string): FileEntry {
  const imports: string[] = [];
  const symbols: SymbolEntry[] = [];
  const exports: string[] = [];
  for (const match of content.matchAll(/^\s*(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)/gm)) {
    const name = match[2];
    const exported = !name.startsWith("_");
    symbols.push({
      name,
      kind: match[1] === "def" ? "Function" : "Class",
      line: lineOf(content, match.index),
      exported,
    });
    if (exported) exports.push(name);
  }
  for (const match of content.matchAll(/^\s*(?:from\s+([.\w]+)\s+import|import\s+([^#\r\n]+))/gm)) {
    if (match[1]) imports.push(match[1]);
    else for (const item of match[2].split(",")) imports.push(item.trim().split(/\s+as\s+/)[0]);
  }
  const all = content.match(/^__all__\s*=\s*[[(]([\s\S]*?)[\])]/m)?.[1];
  if (all) for (const match of all.matchAll(/["']([A-Za-z_]\w*)["']/g)) exports.push(match[1]);
  return makeEntry(file, root, content, "python", imports, exports, symbols);
}

function parseGo(file: string, root: string, content: string): FileEntry {
  const imports: string[] = [];
  const symbols: SymbolEntry[] = [];
  const exports: string[] = [];
  for (const block of content.matchAll(/\bimport\s*(?:\(([^)]*)\)|(?:[\w.]+\s+)?"([^"]+)")/gs)) {
    if (block[2]) imports.push(block[2]);
    if (block[1]) for (const item of block[1].matchAll(/"([^"]+)"/g)) imports.push(item[1]);
  }
  for (const match of content.matchAll(
    /^\s*(?:func\s+(?:\([^)]*\)\s*)?|type\s+|var\s+|const\s+)([A-Za-z_]\w*)/gm,
  )) {
    const prefix = match[0].trim();
    const name = match[1];
    const exported = /^[A-Z]/.test(name);
    const kind = prefix.startsWith("func")
      ? "Function"
      : prefix.startsWith("type")
        ? "Type"
        : prefix.startsWith("const")
          ? "Constant"
          : "Variable";
    symbols.push({ name, kind, line: lineOf(content, match.index), exported });
    if (exported) exports.push(name);
  }
  return makeEntry(file, root, content, "go", imports, exports, symbols);
}

function parseRust(file: string, root: string, content: string): FileEntry {
  const imports: string[] = [];
  const symbols: SymbolEntry[] = [];
  const exports: string[] = [];
  for (const match of content.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/gm))
    imports.push(`mod:${match[1]}`);
  for (const match of content.matchAll(/^\s*use\s+([^;]+);/gm)) imports.push(match[1].trim());
  for (const match of content.matchAll(
    /^\s*(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait|type|const|static|mod)\s+([A-Za-z_]\w*)/gm,
  )) {
    const exported = Boolean(match[1]);
    const name = match[3];
    symbols.push({
      name,
      kind: match[2][0].toUpperCase() + match[2].slice(1),
      line: lineOf(content, match.index),
      exported,
    });
    if (exported) exports.push(name);
  }
  return makeEntry(file, root, content, "rust", imports, exports, symbols);
}

function parsePhp(file: string, root: string, content: string): FileEntry {
  const imports: string[] = [];
  const symbols: SymbolEntry[] = [];
  const exports: string[] = [];
  for (const match of content.matchAll(/^\s*use\s+([^;]+);/gm)) imports.push(match[1].trim());
  for (const match of content.matchAll(
    /\b(?:require|require_once|include|include_once)\s*\(?\s*["']([^"']+)["']/g,
  ))
    imports.push(match[1]);
  for (const match of content.matchAll(
    /^\s*(?:(?:final|abstract|readonly)\s+)?(class|interface|trait|enum|function)\s+([A-Za-z_]\w*)/gm,
  )) {
    const name = match[2];
    symbols.push({
      name,
      kind: match[1][0].toUpperCase() + match[1].slice(1),
      line: lineOf(content, match.index),
      exported: true,
    });
    exports.push(name);
  }
  return makeEntry(file, root, content, "php", imports, exports, symbols);
}

function makeEntry(
  file: string,
  root: string,
  content: string,
  language: string,
  imports: string[],
  exports: string[],
  symbols: SymbolEntry[],
): FileEntry {
  return {
    path: path.relative(root, file).replace(/\\/g, "/"),
    language,
    hash: createHash("sha256").update(content).digest("hex"),
    bytes: Buffer.byteLength(content),
    imports: unique(imports),
    exports: unique(exports),
    symbols,
  };
}
function parse(file: string, root: string, content: string): FileEntry {
  const language = LANGUAGES[path.extname(file).toLowerCase()];
  if (language === "typescript" || language === "javascript")
    return parseTs(file, root, content, language);
  if (language === "python") return parsePython(file, root, content);
  if (language === "go") return parseGo(file, root, content);
  if (language === "rust") return parseRust(file, root, content);
  return parsePhp(file, root, content);
}

function firstExisting(candidates: string[], files: Set<string>): string | null {
  for (const candidate of candidates.map((value) => path.posix.normalize(value)))
    if (files.has(candidate)) return candidate;
  return null;
}
function resolveImport(from: FileEntry, specifier: string, files: Set<string>): string | null {
  const dir = path.posix.dirname(from.path);
  if (from.language === "typescript" || from.language === "javascript") {
    if (!specifier.startsWith(".")) return null;
    const base = path.posix.join(dir, specifier);
    return firstExisting(
      [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.js`,
        `${base}.jsx`,
        `${base}.mjs`,
        `${base}.cjs`,
        `${base}/index.ts`,
        `${base}/index.tsx`,
        `${base}/index.js`,
        base.replace(/\.js$/, ".ts"),
      ],
      files,
    );
  }
  if (from.language === "python") {
    const relative = specifier.startsWith(".");
    const dots = relative ? specifier.match(/^\.+/)?.[0].length || 1 : 0;
    const module = specifier.slice(dots).replace(/\./g, "/");
    const ancestor = relative
      ? path.posix.join(dir, ...Array(Math.max(0, dots - 1)).fill(".."))
      : "";
    const base = path.posix.join(ancestor, module);
    return firstExisting([`${base}.py`, `${base}/__init__.py`], files);
  }
  if (from.language === "rust") {
    if (specifier.startsWith("mod:")) {
      const name = specifier.slice(4);
      return firstExisting([`${dir}/${name}.rs`, `${dir}/${name}/mod.rs`], files);
    }
    const local = specifier
      .replace(/^(crate|self)::/, "")
      .split("::{")[0]
      .split("::")
      .join("/");
    return firstExisting(
      [`${local}.rs`, `${local}/mod.rs`, `${dir}/${local}.rs`, `${dir}/${local}/mod.rs`],
      files,
    );
  }
  if (from.language === "php" && /^(?:\.?\.?\/)/.test(specifier))
    return firstExisting([path.posix.join(dir, specifier)], files);
  if (from.language === "go") {
    const parts = specifier.split("/");
    for (let start = 0; start < parts.length; start++) {
      const suffix = parts.slice(start).join("/");
      const found = [...files].find(
        (candidate) =>
          candidate.endsWith(`/${suffix}.go`) ||
          candidate.includes(`/${suffix}/`) ||
          candidate.startsWith(`${suffix}/`),
      );
      if (found) return found;
    }
  }
  return null;
}
async function build(root: string): Promise<RepoIndex> {
  const paths: string[] = [];
  await walk(root, paths);
  const files = await Promise.all(
    paths.map(async (file) => parse(file, root, await fsp.readFile(file, "utf8"))),
  );
  files.sort((a, b) => a.path.localeCompare(b.path));
  const fileSet = new Set(files.map((file) => file.path));
  const edges: RepoIndex["edges"] = [];
  for (const file of files)
    for (const specifier of file.imports) {
      const to = resolveImport(file, specifier, fileSet);
      if (to) edges.push({ from: file.path, to, specifier });
    }
  return { root, created: new Date().toISOString(), files, edges };
}

export const repoMap = {
  async index(root: string, refresh = false): Promise<RepoIndex> {
    const normalized = path.resolve(root);
    if (!refresh && cache?.root === normalized && Date.now() - cache.stamp < 30_000)
      return cache.index;
    const index = await build(normalized);
    cache = { root: normalized, stamp: Date.now(), index };
    return index;
  },
  async summary(root: string, refresh = false) {
    const index = await this.index(root, refresh);
    const languages = Object.fromEntries(
      Object.entries(
        index.files.reduce<Record<string, number>>((counts, file) => {
          counts[file.language] = (counts[file.language] || 0) + 1;
          return counts;
        }, {}),
      ).sort(),
    );
    return {
      root: index.root,
      created: index.created,
      fileCount: index.files.length,
      totalBytes: index.files.reduce((sum, file) => sum + file.bytes, 0),
      symbolCount: index.files.reduce((sum, file) => sum + file.symbols.length, 0),
      edgeCount: index.edges.length,
      languages,
      files: index.files.map((file) => ({
        path: file.path,
        language: file.language,
        bytes: file.bytes,
        exports: file.exports,
        symbolCount: file.symbols.length,
        dependencies: index.edges.filter((edge) => edge.from === file.path).map((edge) => edge.to),
      })),
    };
  },
  async symbols(root: string, query: string, limit = 100) {
    const index = await this.index(root);
    const needle = query.toLowerCase();
    return index.files
      .flatMap((file) =>
        file.symbols.map((symbol) => ({ ...symbol, file: file.path, language: file.language })),
      )
      .filter((symbol) => symbol.name.toLowerCase().includes(needle))
      .slice(0, limit);
  },
  async impact(root: string, file: string) {
    const index = await this.index(root);
    const target = path.relative(index.root, path.resolve(file)).replace(/\\/g, "/");
    const reverse = new Map<string, string[]>();
    for (const edge of index.edges)
      reverse.set(edge.to, [...(reverse.get(edge.to) || []), edge.from]);
    const seen = new Set<string>();
    const queue = [target];
    while (queue.length) {
      const current = queue.shift()!;
      for (const dependent of reverse.get(current) || [])
        if (!seen.has(dependent)) {
          seen.add(dependent);
          queue.push(dependent);
        }
    }
    return { target, direct: reverse.get(target) || [], transitive: [...seen] };
  },
  invalidate() {
    cache = null;
  },
};
