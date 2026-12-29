import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { sha256, toPosixRelPath } from "../core/fs-atomic.js";
import { scanSecrets, SecurityError } from "../core/security.js";
import type { VaultDatabase } from "./db.js";
import {
  fetchGitHubCommitsAtSha,
  fetchGitHubRepoSnapshot,
  fetchGitHubTarballAtSha,
  parseGitHubRepo,
  resolveGitHubRefSha,
  type ParsedGitHubRepo,
} from "./github.js";
import { buildFtsMatchQuery, searchVaultNotes } from "./search.js";

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "target",
  ".next",
  ".vault",
  ".venv",
  "coverage",
  "__pycache__",
  "vendor",
  ".cache",
]);

const MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_FILES = 2000;
const DEFAULT_MAX_COMMITS = 100;
// Version the indexing policy so an existing unchanged SHA can be reindexed
// once when previously unsupported dependency files become supported.
const CODE_INDEX_POLICY = "json-imports-v1";

const EXT_TO_LANG: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".json": "json",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
  ".java": "java",
  ".kt": "kotlin",
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".hpp": "cpp",
};

const CONTROL_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "else",
  "do",
  "try",
  "return",
  "throw",
  "new",
  "await",
  "typeof",
  "delete",
  "case",
  "default",
  "with",
  "sizeof",
  "typedef",
  "constructor",
]);

const FIX_COMMIT_RE = /\b(fix(?:ed|es|ing)?|bug|patch|resolv(?:e|ed|es|ing)|error|hotfix|crash|issue|revert)\b/i;

export interface IndexRepoOptions {
  maxCommits?: number;
  maxFiles?: number;
}

export interface IndexGitHubRepoOptions extends IndexRepoOptions {
  branch?: string;
  expectedHeadSha?: string;
  token?: string;
  apiBase?: string;
}

export interface IndexRepoResult {
  repoRoot: string;
  headSha?: string;
  workingTreeFileCount?: number;
  filesScanned: number;
  filesUpdated: number;
  filesRemoved: number;
  symbolsIndexed: number;
  depsIndexed: number;
  commitsIndexed: number;
  gitAvailable: boolean;
  durationMs: number;
}

export interface IndexGitHubRepoResult extends IndexRepoResult {
  branch: string;
  headSha: string;
  headVerified: boolean;
  isPrivate: boolean;
  syncMode: "unchanged" | "incremental" | "tarball";
  fallbackReason?: string;
  apiCalls: number;
  filesSkipped: number;
}

export interface RemoteFileInput {
  path: string;
  content: string;
  sha256: string;
}

export interface RemoteCommitInput {
  sha: string;
  author?: string;
  committedAt?: string;
  subject: string;
  files?: string[];
}

export interface IngestRemoteFilesOptions {
  repoRoot: string;
  authIdentity: string;
  commitSha: string;
  baseSha?: string;
  files?: RemoteFileInput[];
  commits?: RemoteCommitInput[];
  removeFiles?: string[];
  replaceIndex?: boolean;
}

export interface IngestRemoteFilesResult extends IndexRepoResult {
  commitSha: string;
  baseSha: string | null;
  replaced: boolean;
  idempotentReplay: boolean;
  filesSkipped: number;
}

export interface ExtractedSymbol {
  name: string;
  kind: string;
  signature: string;
  startLine: number;
  endLine: number;
}

export interface CodeSymbolRecord {
  id: number;
  repoRoot: string;
  relPath: string;
  name: string;
  kind: string;
  signature: string;
  startLine: number;
  endLine: number;
}

export interface SearchCodeSymbolsOptions {
  query: string;
  repoRoot?: string;
  kind?: string;
  limit?: number;
}

export interface CodeCommitRecord {
  repoRoot: string;
  sha: string;
  shortSha: string;
  author: string;
  committedAt: string;
  subject: string;
  files: string[];
}

export interface FindCodeCommitsOptions {
  query?: string;
  file?: string;
  repoRoot?: string;
  limit?: number;
}

export interface CodeDepImport {
  targetSpec: string;
  resolvedPath: string | null;
}

export interface CodeDependenciesResult {
  file: string;
  /** Whether the requested file was present in the searched source set. */
  fileFound: boolean;
  repoRoot: string;
  imports: CodeDepImport[];
  importedBy: string[];
}

export interface GetCodeDependenciesOptions {
  file: string;
  repoRoot?: string;
}

export interface BlameFixOptions {
  query: string;
  repoRoot?: string;
  limit?: number;
}

export interface BlameFixResult {
  query: string;
  repoRoot: string | null;
  commits: CodeCommitRecord[];
  symbols: CodeSymbolRecord[];
  notes: Array<{
    id: string;
    title: string;
    type: string;
    tldr: string;
    updatedAt: string;
    path: string;
  }>;
}

export interface CodeRepoStats {
  repoRoot: string;
  fileCount: number;
  symbolCount: number;
  depCount: number;
  commitCount: number;
  lastIndexedAt: string | null;
  latestCommitAt: string | null;
}

export interface CodeIndexStats {
  repos: CodeRepoStats[];
  totalFiles: number;
  totalSymbols: number;
  totalDeps: number;
  totalCommits: number;
}

export interface RepoHeadStatus {
  changed: boolean;
  currentHead: string | null;
  indexedHead: string | null;
}

interface DiscoveredFile {
  absPath: string;
  relPath: string;
  language: string;
}

interface ParsedCommit {
  sha: string;
  shortSha: string;
  author: string;
  committedAt: string;
  subject: string;
  files: string[];
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function parseStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string");
  } catch {
    return [];
  }
}

function walkSourceFiles(repoRoot: string, maxFiles: number): DiscoveredFile[] {
  const results: DiscoveredFile[] = [];
  const stack: string[] = [repoRoot];

  while (stack.length > 0 && results.length < maxFiles) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    const subdirs: string[] = [];

    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          subdirs.push(path.join(dir, entry.name));
        }
        continue;
      }

      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      const language = EXT_TO_LANG[ext];
      if (!language) continue;

      const absPath = path.join(dir, entry.name);
      try {
        const st = fs.statSync(absPath);
        if (st.size > MAX_FILE_BYTES) continue;
      } catch {
        continue;
      }

      results.push({
        absPath,
        relPath: toPosixRelPath(repoRoot, absPath),
        language,
      });
    }

    // Push in reverse so lexicographically earlier directories are visited first.
    for (let i = subdirs.length - 1; i >= 0; i--) {
      const d = subdirs[i];
      if (d) stack.push(d);
    }
  }

  return results;
}

function readUtf8IfText(absPath: string): string | null {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(absPath);
  } catch {
    return null;
  }
  if (buf.length > MAX_FILE_BYTES) return null;
  // Null byte in the initial probe indicates a binary file.
  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) return null;
  }
  return buf.toString("utf8");
}

function formatSignature(line: string): string {
  const cleaned = line
    .trim()
    .replace(/\s*\{\s*$/, "")
    .replace(/\s+/g, " ");
  return cleaned.length > 180 ? `${cleaned.slice(0, 177)}...` : cleaned;
}

function findBraceBlockEnd(lines: string[], startIdx: number): number {
  let depth = 0;
  let sawOpen = false;
  let inBlockComment = false;
  const maxIdx = Math.min(lines.length, startIdx + 2000);

  for (let i = startIdx; i < maxIdx; i++) {
    const line = lines[i] ?? "";
    let quote: string | null = null;

    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!;
      const next = line[j + 1] ?? "";

      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          j++;
        }
        continue;
      }

      if (quote) {
        if (ch === "\\") {
          j++;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }

      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        j++;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
        continue;
      }

      if (ch === "{") {
        depth++;
        sawOpen = true;
      } else if (ch === "}") {
        if (depth > 0) depth--;
        if (sawOpen && depth === 0) return i + 1;
      } else if (ch === ";" && !sawOpen && depth === 0) {
        return i + 1;
      }
    }

    // If a declaration has no opening brace within 6 lines, fall back to single-line.
    if (!sawOpen && i - startIdx >= 6) {
      return startIdx + 1;
    }
  }

  return startIdx + 1;
}

function countLeadingIndent(line: string): number {
  let n = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") n += 1;
    else if (ch === "\t") n += 4;
    else break;
  }
  return n;
}

function findIndentBlockEnd(lines: string[], startIdx: number): number {
  const baseLine = lines[startIdx] ?? "";
  const baseIndent = countLeadingIndent(baseLine);
  let headerEnd = startIdx;
  const headerLimit = Math.min(lines.length - 1, startIdx + 12);

  while (headerEnd < headerLimit) {
    const stripped = (lines[headerEnd] ?? "").replace(/#.*$/, "").trimEnd();
    if (stripped.endsWith(":")) break;
    headerEnd++;
  }

  let lastBodyLine = headerEnd;
  for (let i = headerEnd + 1; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    if (countLeadingIndent(raw) <= baseIndent) {
      return lastBodyLine + 1;
    }
    lastBodyLine = i;
  }
  return lastBodyLine + 1;
}

/**
 * Deterministic regex/line-based symbol extractor for TS/JS, Python, Rust, Go,
 * Java/Kotlin, and C/C++.
 * shortcut: regex heuristics may miss exotic multiline or macro-generated declarations; upgrade to tree-sitter if full AST fidelity is needed.
 */
export function extractSymbols(content: string, language: string): ExtractedSymbol[] {
  const lines = content.split(/\r?\n/);
  const symbols: ExtractedSymbol[] = [];
  const seen = new Set<string>();

  const pushSym = (name: string, kind: string, startIdx: number, endLine: number): void => {
    if (!name || CONTROL_KEYWORDS.has(name)) return;
    const startLine = startIdx + 1;
    const clampedEnd = Math.max(startLine, Math.min(lines.length, endLine));
    const key = `${startLine}:${kind}:${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    symbols.push({
      name,
      kind,
      signature: formatSignature(lines[startIdx] ?? ""),
      startLine,
      endLine: clampedEnd,
    });
  };

  if (language === "python") {
    const classRanges: Array<{ start: number; end: number; indent: number }> = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;

      const cls = /^\s*class\s+([A-Za-z_]\w*)\b/.exec(line);
      if (cls?.[1]) {
        const endLine = findIndentBlockEnd(lines, i);
        classRanges.push({ start: i + 1, end: endLine, indent: countLeadingIndent(line) });
        pushSym(cls[1], "class", i, endLine);
        continue;
      }

      const fn = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line);
      if (fn?.[1]) {
        const indent = countLeadingIndent(line);
        const inClass = classRanges.some(
          (r) => i + 1 > r.start && i + 1 <= r.end && indent > r.indent,
        );
        pushSym(fn[1], inClass ? "method" : "function", i, findIndentBlockEnd(lines, i));
      }
    }
    return symbols;
  }

  let inBlockComment = false;
  const classRanges: Array<{ start: number; end: number }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (inBlockComment) {
      if (trimmed.includes("*/")) inBlockComment = false;
      continue;
    }
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) inBlockComment = true;
      continue;
    }

    if (language === "typescript" || language === "javascript") {
      let m =
        /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)/.exec(
          line,
        );
      if (m?.[1]) {
        pushSym(m[1], "function", i, findBraceBlockEnd(lines, i));
        continue;
      }

      m = /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(
        line,
      );
      if (m?.[1]) {
        const endLine = findBraceBlockEnd(lines, i);
        classRanges.push({ start: i + 1, end: endLine });
        pushSym(m[1], "class", i, endLine);
        continue;
      }

      m = /^\s*(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(line);
      if (m?.[1]) {
        pushSym(m[1], "interface", i, findBraceBlockEnd(lines, i));
        continue;
      }

      m = /^\s*(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/.exec(line);
      if (m?.[1]) {
        pushSym(m[1], "type", i, findBraceBlockEnd(lines, i));
        continue;
      }

      m = /^\s*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/.exec(line);
      if (m?.[1]) {
        pushSym(m[1], "enum", i, findBraceBlockEnd(lines, i));
        continue;
      }

      m = /^\s*export\s+(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/.exec(line);
      if (m?.[1]) {
        pushSym(m[1], "const", i, findBraceBlockEnd(lines, i));
        continue;
      }

      const insideClass = classRanges.some((r) => i + 1 > r.start && i + 1 < r.end);
      if (insideClass) {
        m =
          /^\s+(?:(?:public|private|protected|static|readonly|override|abstract|async)\s+)*(?:(?:get|set)\s+)?(?:\*\s*)?([A-Za-z_$][\w$]*)\s*(?:<[^>{}()]*>)?\s*\([^)]*\)\s*(?::\s*[^{=;]+)?\{/.exec(
            line,
          );
        if (m?.[1]) {
          pushSym(m[1], "method", i, findBraceBlockEnd(lines, i));
        }
      }
      continue;
    }

    if (language === "rust") {
      let m =
        /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+([A-Za-z_]\w*)/.exec(
          line,
        );
      if (m?.[1]) {
        pushSym(m[1], "function", i, findBraceBlockEnd(lines, i));
        continue;
      }

      m = /^\s*(?:pub(?:\([^)]*\))?\s+)?(struct|trait|enum)\s+([A-Za-z_]\w*)/.exec(line);
      if (m?.[1] && m[2]) {
        pushSym(m[2], m[1], i, findBraceBlockEnd(lines, i));
        continue;
      }

      m = /^\s*(?:unsafe\s+)?impl(?:<[^>]*>)?\s+(?:[A-Za-z_][\w:<>]*\s+for\s+)?([A-Za-z_][\w:]*)/.exec(
        line,
      );
      if (m?.[1]) {
        pushSym(m[1], "impl", i, findBraceBlockEnd(lines, i));
        continue;
      }

      m = /^\s*(?:pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)\b/.exec(line);
      if (m?.[1]) {
        pushSym(m[1], "type", i, findBraceBlockEnd(lines, i));
      }
      continue;
    }

    if (language === "go") {
      let m = /^func\s+(\([^)]*\)\s+)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/.exec(line);
      if (m?.[2]) {
        pushSym(m[2], m[1] ? "method" : "function", i, findBraceBlockEnd(lines, i));
        continue;
      }

      m = /^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/.exec(line);
      if (m?.[1] && m[2]) {
        pushSym(m[1], m[2], i, findBraceBlockEnd(lines, i));
        continue;
      }

      m = /^type\s+([A-Za-z_]\w*)\b/.exec(line);
      if (m?.[1]) {
        pushSym(m[1], "type", i, findBraceBlockEnd(lines, i));
      }
      continue;
    }

    if (language === "java" || language === "kotlin") {
      let m =
        /^\s*(?:(?:public|private|protected|internal|abstract|final|static|sealed|open|data|inner|value|annotation)\s+)*(class|interface|enum|record|object)\s+([A-Za-z_]\w*)/.exec(
          line,
        );
      if (m?.[1] && m[2]) {
        const kind = m[1] === "record" || m[1] === "object" ? "class" : m[1];
        pushSym(m[2], kind, i, findBraceBlockEnd(lines, i));
        continue;
      }

      if (language === "kotlin") {
        m =
          /^\s*(?:(?:public|private|protected|internal|override|suspend|inline|operator|infix|tailrec|open|abstract|final)\s+)*fun\s+(?:<[^>]*>\s*)?(?:[A-Za-z_][\w.<>?]*\.)?([A-Za-z_]\w*)\s*\(/.exec(
            line,
          );
        if (m?.[1]) {
          pushSym(m[1], "function", i, findBraceBlockEnd(lines, i));
        }
      } else {
        m =
          /^\s*(?:(?:public|private|protected|static|final|abstract|synchronized|native|default)\s+)+(?:<[^>]*>\s+)?[\w<>\[\],.?]+\s+([A-Za-z_]\w*)\s*\([^;]*$/.exec(
            line,
          );
        if (m?.[1] && (line.includes("{") || (lines[i + 1] ?? "").trim().startsWith("{"))) {
          pushSym(m[1], "method", i, findBraceBlockEnd(lines, i));
        }
      }
      continue;
    }

    if (language === "c" || language === "cpp") {
      if (trimmed.startsWith("#")) continue;

      let m =
        /^\s*(?:template\s*<[^>]*>\s*)?(?:typedef\s+)?(struct|class|enum)\s+(?:class\s+)?([A-Za-z_]\w*)(?:\s*[:{]|\s*$)/.exec(
          line,
        );
      if (m?.[1] && m[2]) {
        pushSym(m[2], m[1], i, findBraceBlockEnd(lines, i));
        continue;
      }

      m =
        /^(?:[\w:*&<>~]+\s+)+([A-Za-z_~][\w:~]*)\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?(?:\{|$)/.exec(
          line,
        );
      if (m?.[1] && (line.includes("{") || (lines[i + 1] ?? "").trim().startsWith("{"))) {
        pushSym(m[1], "function", i, findBraceBlockEnd(lines, i));
      }
    }
  }

  return symbols;
}

function stripCommentsForImports(content: string, hashComments: boolean): string {
  let out = "";
  let i = 0;
  let quote: string | null = null;

  while (i < content.length) {
    const ch = content[i]!;
    const next = content[i + 1] ?? "";

    if (quote) {
      out += ch;
      if (ch === "\\") {
        if (i + 1 < content.length) {
          out += content[i + 1]!;
          i += 2;
          continue;
        }
      } else if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }

    if (hashComments && ch === "#") {
      while (i < content.length && content[i] !== "\n") i++;
      continue;
    }
    if (!hashComments && ch === "/" && next === "/") {
      while (i < content.length && content[i] !== "\n") i++;
      continue;
    }
    if (!hashComments && ch === "/" && next === "*") {
      i += 2;
      while (i < content.length && !(content[i] === "*" && content[i + 1] === "/")) {
        if (content[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }

    if (ch === "'" || ch === '"' || (!hashComments && ch === "`")) {
      quote = ch;
    }
    out += ch;
    i++;
  }

  return out;
}

function extractImportSpecs(content: string, language: string): string[] {
  const specs = new Set<string>();
  const cleaned = stripCommentsForImports(content, language === "python");

  if (language === "typescript" || language === "javascript") {
    const patterns = [
      /^\s*import\s+["']([^"'\n]+)["']/gm,
      /^\s*(?:import|export)\s+(?:type\s+)?(?:[^;"'`=()]+?)\s+from\s+["']([^"'\n]+)["']/gm,
      /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
      /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
    ];
    for (const re of patterns) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(cleaned)) !== null) {
        const spec = m[1]?.trim();
        if (spec) specs.add(spec);
      }
    }
    return Array.from(specs);
  }

  if (language === "python") {
    for (const line of cleaned.split(/\r?\n/)) {
      let m = /^\s*from\s+(\.+[\w.]*|[A-Za-z_][\w.]*)\s+import\b/.exec(line);
      if (m?.[1]) {
        specs.add(m[1]);
        continue;
      }
      m = /^\s*import\s+(.+)$/.exec(line);
      if (m?.[1]) {
        for (const part of m[1].split(",")) {
          const mod = part.trim().split(/\s+as\s+/)[0]?.trim();
          if (mod && /^[A-Za-z_][\w.]*$/.test(mod)) specs.add(mod);
        }
      }
    }
    return Array.from(specs);
  }

  if (language === "rust") {
    const useRe = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+((?:crate|super|self|[A-Za-z_]\w*)::[\w:]+)(?:::\{[^}]*\}|::\*)?/gm;
    let m: RegExpExecArray | null;
    while ((m = useRe.exec(cleaned)) !== null) {
      if (m[1]) specs.add(m[1]);
    }
    const modRe = /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/gm;
    while ((m = modRe.exec(cleaned)) !== null) {
      if (m[1]) specs.add(`./${m[1]}`);
    }
    return Array.from(specs);
  }

  if (language === "go") {
    const singleRe = /^\s*import\s+(?:[A-Za-z_.]\w*\s+)?"([^"\n]+)"/gm;
    let m: RegExpExecArray | null;
    while ((m = singleRe.exec(cleaned)) !== null) {
      if (m[1]) specs.add(m[1]);
    }
    const blockRe = /\bimport\s*\(([\s\S]*?)\)/g;
    while ((m = blockRe.exec(cleaned)) !== null) {
      const body = m[1] ?? "";
      const itemRe = /"([^"\n]+)"/g;
      let im: RegExpExecArray | null;
      while ((im = itemRe.exec(body)) !== null) {
        if (im[1]) specs.add(im[1]);
      }
    }
    return Array.from(specs);
  }

  if (language === "c" || language === "cpp") {
    const incRe = /^\s*#include\s+"([^"\n]+)"/gm;
    let m: RegExpExecArray | null;
    while ((m = incRe.exec(cleaned)) !== null) {
      if (m[1]) specs.add(m[1]);
    }
  }

  return Array.from(specs);
}

function resolveImportPath(
  sourceRelPath: string,
  targetSpec: string,
  language: string,
  indexedFiles: Set<string>,
): string | null {
  const sourceDir = path.posix.dirname(sourceRelPath);
  const joinNorm = (baseDir: string, rel: string): string => {
    const joined = baseDir === "." ? rel : path.posix.join(baseDir, rel);
    return path.posix.normalize(joined).replace(/^\.\//, "");
  };

  if (language === "typescript" || language === "javascript") {
    if (!targetSpec.startsWith("./") && !targetSpec.startsWith("../")) return null;
    const base = joinNorm(sourceDir, targetSpec);
    if (indexedFiles.has(base)) return base;

    const candidates: string[] = [];
    // TypeScript ESM imports emit .js/.jsx/.mjs/.cjs extensions pointing to .ts/.tsx sources.
    const jsExtMatch = /\.(m|c)?jsx?$/.exec(base);
    if (jsExtMatch) {
      const stem = base.slice(0, -jsExtMatch[0].length);
      candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, `${stem}.js`, `${stem}.jsx`);
    } else {
      candidates.push(
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.js`,
        `${base}.jsx`,
        `${base}.mjs`,
        `${base}.cjs`,
        `${base}.json`,
        `${base}/index.ts`,
        `${base}/index.tsx`,
        `${base}/index.js`,
        `${base}/index.jsx`,
      );
    }

    for (const c of candidates) {
      if (indexedFiles.has(c)) return c;
    }
    return null;
  }

  if (language === "python") {
    const relMatch = /^(\.+)(.*)$/.exec(targetSpec);
    if (relMatch) {
      const dots = relMatch[1]!.length;
      const rest = (relMatch[2] ?? "").replace(/\./g, "/");
      let dir = sourceDir;
      for (let d = 1; d < dots; d++) {
        dir = path.posix.dirname(dir);
      }
      const base = rest ? joinNorm(dir, rest) : dir === "." ? "" : dir;
      if (base) {
        for (const c of [`${base}.py`, `${base}/__init__.py`]) {
          if (indexedFiles.has(c)) return c;
        }
      }
      return null;
    }

    const modPath = targetSpec.replace(/\./g, "/");
    for (const c of [
      `${modPath}.py`,
      `${modPath}/__init__.py`,
      `src/${modPath}.py`,
      `src/${modPath}/__init__.py`,
    ]) {
      if (indexedFiles.has(c)) return c;
    }
    return null;
  }

  if (language === "rust") {
    if (targetSpec.startsWith("./")) {
      const mod = targetSpec.slice(2);
      const base = joinNorm(sourceDir, mod);
      for (const c of [`${base}.rs`, `${base}/mod.rs`]) {
        if (indexedFiles.has(c)) return c;
      }
      return null;
    }

    if (targetSpec.startsWith("crate::")) {
      const parts = targetSpec.slice("crate::".length).split("::").filter(Boolean);
      for (let len = parts.length; len >= 1; len--) {
        const sub = parts.slice(0, len).join("/");
        for (const c of [`src/${sub}.rs`, `src/${sub}/mod.rs`, `${sub}.rs`, `${sub}/mod.rs`]) {
          if (indexedFiles.has(c)) return c;
        }
      }
      return null;
    }

    if (targetSpec.startsWith("super::") || targetSpec.startsWith("self::")) {
      const isSuper = targetSpec.startsWith("super::");
      const baseDir = isSuper ? path.posix.dirname(sourceDir) : sourceDir;
      const parts = targetSpec.replace(/^(?:super|self)::/, "").split("::").filter(Boolean);
      for (let len = parts.length; len >= 1; len--) {
        const sub = joinNorm(baseDir, parts.slice(0, len).join("/"));
        for (const c of [`${sub}.rs`, `${sub}/mod.rs`]) {
          if (indexedFiles.has(c)) return c;
        }
      }
      return null;
    }
    return null;
  }

  if (language === "c" || language === "cpp") {
    const candidate = joinNorm(sourceDir, targetSpec);
    if (indexedFiles.has(candidate)) return candidate;
    if (indexedFiles.has(targetSpec)) return targetSpec;
  }

  return null;
}

function readGitCommits(
  repoRoot: string,
  maxCommits: number,
  rev?: string,
): { gitAvailable: boolean; commits: ParsedCommit[] } {
  if (maxCommits <= 0) return { gitAvailable: true, commits: [] };
  let output: string;
  try {
    output = execFileSync(
      "git",
      [
        "log",
        ...(rev ? [rev] : []),
        "-n",
        String(maxCommits),
        "--date=iso-strict",
        "--name-only",
        "--pretty=format:COMMIT%x1f%H%x1f%h%x1f%an%x1f%aI%x1f%s",
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
  } catch {
    return { gitAvailable: false, commits: [] };
  }

  const commits: ParsedCommit[] = [];
  let current: ParsedCommit | null = null;

  for (const rawLine of output.split(/\r?\n/)) {
    if (rawLine.startsWith("COMMIT\x1f")) {
      if (current) commits.push(current);
      const parts = rawLine.split("\x1f");
      const sha = parts[1]?.trim() ?? "";
      if (!sha) {
        current = null;
        continue;
      }
      current = {
        sha,
        shortSha: parts[2]?.trim() || sha.slice(0, 7),
        author: parts[3]?.trim() || "unknown",
        committedAt: parts[4]?.trim() || "",
        subject: parts.slice(5).join("\x1f").trim(),
        files: [],
      };
    } else if (current) {
      const file = rawLine.trim().replace(/\\/g, "/");
      if (file) current.files.push(file);
    }
  }
  if (current) commits.push(current);

  return { gitAvailable: true, commits };
}

function readGitHeadSha(repoRoot: string): string | undefined {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }).trim();
    return /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

// Check the bytes we actually indexed against Git's tree. A clean status
// alone misses ignored files and may hide line-ending or filter conversions.
function readGitBlobIds(repoRoot: string, commit: string): Map<string, string> {
  const blobs = new Map<string, string>();
  try {
    const tree = execFileSync("git", ["ls-tree", "-r", "-z", commit, "--", "."], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    for (const entry of tree.split("\0")) {
      const match = /^100\d{3} blob ([0-9a-f]{40})\t/.exec(entry);
      if (match?.[1]) blobs.set(entry.slice(match[0].length), match[1]);
    }
  } catch {
    // Unknown files retain working-tree provenance.
  }
  return blobs;
}

interface PreparedFileUpdate {
  relPath: string;
  language: string;
  contentHash: string;
  lineCount: number;
  content: string;
  symbols: ExtractedSymbol[];
  deps: Array<{ targetSpec: string; resolvedPath: string | null }>;
}

function hasSkippedDirSegment(relPath: string): boolean {
  const parts = relPath.split("/");
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    if (seg && SKIP_DIRS.has(seg)) return true;
  }
  return false;
}

function bufferToUtf8IfText(buf: Buffer): string | null {
  if (buf.length > MAX_FILE_BYTES) return null;
  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) return null;
  }
  return buf.toString("utf8");
}

const SCOPED_REPO_ID_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const FILE_SHA256_RE = /^[0-9a-f]{64}$/i;
const FORBIDDEN_INGEST_BASENAMES = new Set([".env", "id_rsa", "id_ed25519", "id_ecdsa"]);

function getStoredCodeHead(db: DatabaseSync, repoKey: string): string | null {
  const row = db
    .prepare("SELECT value FROM meta WHERE key = ? LIMIT 1")
    .get(`code_head:${repoKey}`) as { value?: string } | undefined;
  return row?.value?.trim() || null;
}

function getStoredCodeOwner(db: DatabaseSync, repoKey: string): string | null {
  const row = db
    .prepare("SELECT value FROM meta WHERE key = ? LIMIT 1")
    .get(`code_owner:${repoKey}`) as { value?: string } | undefined;
  return row?.value?.trim() || null;
}

function normalizeRemoteRelPath(raw: string): string | null {
  const clean = raw.trim().replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "").replace(/\/+$/, "");
  if (!clean || clean.includes("\0") || clean.split("/").includes("..")) return null;
  return clean;
}

/**
 * Strict trust-boundary validator for remotely ingested file/deletion paths.
 * Throws SecurityError on path traversal, absolute paths, drive letters,
 * control characters, or sensitive dotfiles (.git, .env, private keys).
 */
export function assertSafeIngestPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) {
    throw new SecurityError("PATH_TRAVERSAL", `Rejected empty or control-character path "${raw}".`);
  }
  if (/^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    throw new SecurityError("PATH_TRAVERSAL", `Rejected absolute or drive-qualified path "${raw}".`);
  }
  const posix = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  const segments = posix.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new SecurityError("PATH_TRAVERSAL", `Rejected path traversal or empty segment in "${raw}".`);
    }
    if (seg === ".git" || seg === ".vault" || seg === ".obsidian") {
      throw new SecurityError("FORBIDDEN_PATH", `Rejected protected directory "${seg}" in "${raw}".`);
    }
  }
  const base = segments[segments.length - 1]!.toLowerCase();
  if (
    FORBIDDEN_INGEST_BASENAMES.has(base) ||
    base.startsWith(".env.") ||
    base.endsWith(".pem") ||
    base.endsWith(".key")
  ) {
    throw new SecurityError("FORBIDDEN_PATH", `Rejected sensitive credential file "${posix}".`);
  }
  return posix;
}

function validateScopedRepoIdentity(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\0\r\n\s]/.test(trimmed)) {
    throw new SecurityError(
      "INVALID_REPO_IDENTITY",
      `ingest_files requires a canonical repo identity (e.g. "https://github.com/owner/repo" or "owner/repo").`,
    );
  }
  const gh = parseGitHubRepo(trimmed);
  if (gh) return gh.canonicalUrl;

  if (!SCOPED_REPO_ID_RE.test(trimmed)) {
    throw new SecurityError(
      "INVALID_REPO_IDENTITY",
      `Invalid repo_root "${trimmed}". Use a GitHub URL (https://github.com/owner/repo) or scoped "owner/repo" identity.`,
    );
  }
  const [ns, name] = trimmed.split("/");
  if (!ns || !name || ns === "." || ns === ".." || name === "." || name === "..") {
    throw new SecurityError("INVALID_REPO_IDENTITY", `Invalid repo_root segments in "${trimmed}".`);
  }
  return `${ns}/${name}`;
}

/**
 * Resolves a caller-supplied `repo_root` to the canonical key stored in SQLite:
 * 1. GitHub URL / `github:owner/repo` -> canonical `https://github.com/owner/repo`
 * 2. Already-stored logical name (e.g. `"VerseFlow"` pushed via `ingest_files`) -> exact match
 * 3. Local filesystem path -> `path.resolve(raw)`
 */
export function resolveStoredRepoKey(db: DatabaseSync, raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;

  const gh = parseGitHubRepo(trimmed);
  if (gh) return gh.canonicalUrl;

  const exactFile = db
    .prepare("SELECT repo_root FROM code_files WHERE repo_root = ? LIMIT 1")
    .get(trimmed) as { repo_root: string } | undefined;
  if (exactFile) return exactFile.repo_root;

  const exactCommit = db
    .prepare("SELECT repo_root FROM code_commits WHERE repo_root = ? LIMIT 1")
    .get(trimmed) as { repo_root: string } | undefined;
  if (exactCommit) return exactCommit.repo_root;

  const ciMatch = db
    .prepare("SELECT repo_root FROM code_files WHERE LOWER(repo_root) = LOWER(?) LIMIT 1")
    .get(trimmed) as { repo_root: string } | undefined;
  if (ciMatch) return ciMatch.repo_root;

  return path.resolve(trimmed);
}

function commitCodeIndexUpdate(
  vdb: VaultDatabase,
  opts: {
    repoKey: string;
    updates: PreparedFileUpdate[];
    removedPaths: string[];
    knownFiles: Set<string>;
    commits: ParsedCommit[];
    includeCommits: boolean;
    verifiedHeadSha?: string;
    stampAllFilesHead?: boolean;
    workingTreePaths?: Set<string>;
    ownerIdentity?: string;
    indexPolicy?: string;
  },
): { symbolsIndexed: number; depsIndexed: number; commitsIndexed: number; totalFiles: number } {
  const nowIso = new Date().toISOString();
  const headSha = opts.verifiedHeadSha?.trim().toLowerCase() || null;
  let symbolsIndexed = 0;
  let depsIndexed = 0;
  let commitsIndexed = 0;
  let totalFiles = 0;

  vdb.withTransaction(() => {
    const { db } = vdb;
    const { repoKey, updates, removedPaths, knownFiles, commits, includeCommits } = opts;

    const delSymFts = db.prepare("DELETE FROM code_symbols_fts WHERE repo_root = ? AND rel_path = ?");
    const delSym = db.prepare("DELETE FROM code_symbols WHERE repo_root = ? AND rel_path = ?");
    const delDepSrc = db.prepare("DELETE FROM code_deps WHERE repo_root = ? AND source_path = ?");
    const clearDepTarget = db.prepare(
      "UPDATE code_deps SET resolved_path = NULL WHERE repo_root = ? AND resolved_path = ?",
    );
    const delFile = db.prepare("DELETE FROM code_files WHERE repo_root = ? AND rel_path = ?");

    for (const relPath of removedPaths) {
      delSymFts.run(repoKey, relPath);
      delSym.run(repoKey, relPath);
      delDepSrc.run(repoKey, relPath);
      clearDepTarget.run(repoKey, relPath);
      delFile.run(repoKey, relPath);
    }

    const upsertFile = db.prepare(
      `INSERT INTO code_files (repo_root, rel_path, language, content_hash, line_count, indexed_at, content, commit_sha)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo_root, rel_path) DO UPDATE SET
         language = excluded.language,
         content_hash = excluded.content_hash,
         line_count = excluded.line_count,
         indexed_at = excluded.indexed_at,
         content = excluded.content,
         commit_sha = excluded.commit_sha`,
    );
    const upsertFileRev = headSha
      ? db.prepare(
          `INSERT INTO code_file_revs (repo_root, commit_sha, rel_path, language, content_hash, line_count, fetched_at, content)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(repo_root, commit_sha, rel_path) DO UPDATE SET
             language = excluded.language,
             content_hash = excluded.content_hash,
             line_count = excluded.line_count,
             fetched_at = excluded.fetched_at,
             content = excluded.content`,
        )
      : null;
    const insertSym = db.prepare(
      `INSERT INTO code_symbols (repo_root, rel_path, name, kind, signature, start_line, end_line)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertSymFts = db.prepare(
      `INSERT INTO code_symbols_fts (symbol_id, repo_root, rel_path, name, kind, signature)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertDep = db.prepare(
      `INSERT OR REPLACE INTO code_deps (repo_root, source_path, target_spec, resolved_path)
       VALUES (?, ?, ?, ?)`,
    );

    for (const u of updates) {
      upsertFile.run(
        repoKey,
        u.relPath,
        u.language,
        u.contentHash,
        u.lineCount,
        nowIso,
        u.content,
        headSha,
      );
      if (upsertFileRev && headSha && !opts.workingTreePaths?.has(u.relPath)) {
        upsertFileRev.run(
          repoKey,
          headSha,
          u.relPath,
          u.language,
          u.contentHash,
          u.lineCount,
          nowIso,
          u.content,
        );
      }
      delSymFts.run(repoKey, u.relPath);
      delSym.run(repoKey, u.relPath);
      delDepSrc.run(repoKey, u.relPath);

      for (const s of u.symbols) {
        const res = insertSym.run(
          repoKey,
          u.relPath,
          s.name,
          s.kind,
          s.signature,
          s.startLine,
          s.endLine,
        );
        const symId = Number(res.lastInsertRowid);
        insertSymFts.run(symId, repoKey, u.relPath, s.name, s.kind, s.signature);
      }

      for (const d of u.deps) {
        insertDep.run(repoKey, u.relPath, d.targetSpec, d.resolvedPath);
      }
    }

    // Re-resolve previously unresolved imports in case newly added files satisfy them.
    if (updates.length > 0) {
      const unresolved = db
        .prepare(
          `SELECT d.source_path, d.target_spec, f.language
           FROM code_deps d
           JOIN code_files f ON f.repo_root = d.repo_root AND f.rel_path = d.source_path
           WHERE d.repo_root = ? AND d.resolved_path IS NULL`,
        )
        .all(repoKey) as Array<{ source_path: string; target_spec: string; language: string }>;
      const updateDep = db.prepare(
        "UPDATE code_deps SET resolved_path = ? WHERE repo_root = ? AND source_path = ? AND target_spec = ?",
      );
      for (const row of unresolved) {
        const resolved = resolveImportPath(row.source_path, row.target_spec, row.language, knownFiles);
        if (resolved) {
          updateDep.run(resolved, repoKey, row.source_path, row.target_spec);
        }
      }
    }

    if (includeCommits && commits.length > 0) {
      const existingShas = new Set<string>(
        (
          db
            .prepare("SELECT sha FROM code_commits WHERE repo_root = ?")
            .all(repoKey) as Array<{ sha: string }>
        ).map((r) => r.sha),
      );

      const upsertCommit = db.prepare(
        `INSERT INTO code_commits (repo_root, sha, short_sha, author, committed_at, subject, files_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(repo_root, sha) DO UPDATE SET
           short_sha = excluded.short_sha,
           author = excluded.author,
           committed_at = excluded.committed_at,
           subject = excluded.subject,
           files_json = excluded.files_json`,
      );
      const insertCommitFts = db.prepare(
        `INSERT INTO code_commits_fts (repo_root, sha, subject, files)
         VALUES (?, ?, ?, ?)`,
      );

      for (let i = commits.length - 1; i >= 0; i--) {
        const c = commits[i]!;
        if (existingShas.has(c.sha)) continue;
        upsertCommit.run(
          repoKey,
          c.sha,
          c.shortSha,
          c.author,
          c.committedAt,
          c.subject,
          JSON.stringify(c.files),
        );
        insertCommitFts.run(repoKey, c.sha, c.subject, c.files.join(" "));
      }
    }

    if (headSha) {
      if (opts.stampAllFilesHead) {
        db.prepare("UPDATE code_files SET commit_sha = ? WHERE repo_root = ?").run(headSha, repoKey);
      }
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
        `code_head:${repoKey}`,
        headSha,
      );
    }
    if (opts.workingTreePaths) {
      // Include unchanged cached rows, which may have changed provenance
      // without changing their bytes (e.g. after a reset).
      const clearSha = db.prepare("UPDATE code_files SET commit_sha = NULL WHERE repo_root = ? AND rel_path = ?");
      for (const relPath of opts.workingTreePaths) clearSha.run(repoKey, relPath);
      if (!headSha) db.prepare("DELETE FROM meta WHERE key = ?").run(`code_head:${repoKey}`);
    }
    if (opts.indexPolicy) {
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
        `code_policy:${repoKey}`, opts.indexPolicy,
      );
    }
    if (opts.ownerIdentity) {
      // Uploaded deltas are not GitHub-verified snapshots, even if the caller
      // uses a GitHub URL as a repo key. Require a new verified refresh.
      db.prepare("DELETE FROM meta WHERE key = ?").run(`code_policy:${repoKey}`);
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
        `code_owner:${repoKey}`,
        opts.ownerIdentity,
      );
    }

    totalFiles =
      (
        db
          .prepare("SELECT COUNT(*) AS cnt FROM code_files WHERE repo_root = ?")
          .get(repoKey) as { cnt: number } | undefined
      )?.cnt ?? 0;
    symbolsIndexed =
      (
        db
          .prepare("SELECT COUNT(*) AS cnt FROM code_symbols WHERE repo_root = ?")
          .get(repoKey) as { cnt: number } | undefined
      )?.cnt ?? 0;
    depsIndexed =
      (
        db
          .prepare("SELECT COUNT(*) AS cnt FROM code_deps WHERE repo_root = ?")
          .get(repoKey) as { cnt: number } | undefined
      )?.cnt ?? 0;
    commitsIndexed =
      (
        db
          .prepare("SELECT COUNT(*) AS cnt FROM code_commits WHERE repo_root = ?")
          .get(repoKey) as { cnt: number } | undefined
      )?.cnt ?? 0;
  });

  return { symbolsIndexed, depsIndexed, commitsIndexed, totalFiles };
}

export function indexRepository(
  vdb: VaultDatabase,
  repoRoot: string,
  opts?: IndexRepoOptions,
): IndexRepoResult {
  const start = performance.now();
  const normRoot = path.resolve(repoRoot);
  if (!fs.existsSync(normRoot) || !fs.statSync(normRoot).isDirectory()) {
    throw new Error(
      `Repository directory does not exist on MCP server: ${normRoot}. ` +
        `For GitHub repos pass https://github.com/owner/repo (set GITHUB_TOKEN in .env for private repos), ` +
        `or push files from your workspace with vault_code(action="ingest_files", repo_root="<name>", files=[...]).`,
    );
  }

  const maxFiles = Math.max(1, opts?.maxFiles ?? DEFAULT_MAX_FILES);
  const maxCommits = Math.max(0, opts?.maxCommits ?? DEFAULT_MAX_COMMITS);

  const discovered = walkSourceFiles(normRoot, maxFiles);
  const seenPaths = new Set<string>(discovered.map((f) => f.relPath));
  const { gitAvailable, commits } = readGitCommits(normRoot, maxCommits);
  const verifiedHeadSha = (commits[0]?.sha ?? readGitHeadSha(normRoot))?.toLowerCase();
  const blobs = verifiedHeadSha ? readGitBlobIds(normRoot, verifiedHeadSha) : undefined;
  const workingTreePaths = new Set<string>();

  const existingHashes = new Map<string, string>();
  const existingHasContent = new Set<string>();
  const existingRows = vdb.db
    .prepare("SELECT rel_path, content_hash, content IS NOT NULL AS has_content FROM code_files WHERE repo_root = ?")
    .all(normRoot) as Array<{ rel_path: string; content_hash: string; has_content: number }>;
  for (const r of existingRows) {
    existingHashes.set(r.rel_path, r.content_hash);
    if (r.has_content) existingHasContent.add(r.rel_path);
  }

  const updates: PreparedFileUpdate[] = [];
  for (const f of discovered) {
    const content = readUtf8IfText(f.absPath);
    if (content === null) {
      seenPaths.delete(f.relPath);
      continue;
    }

    const blobId = blobs?.get(f.relPath);
    const matchesTree = blobId && createHash("sha1")
      .update(`blob ${Buffer.byteLength(content)}\0`)
      .update(content)
      .digest("hex") === blobId;
    if (!matchesTree) {
      workingTreePaths.add(f.relPath);
    }
    const hash = sha256(content);
    if (existingHashes.get(f.relPath) === hash && existingHasContent.has(f.relPath)) {
      continue;
    }

    const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;
    const symbols = extractSymbols(content, f.language);
    const specs = extractImportSpecs(content, f.language);
    const deps = specs.map((spec) => ({
      targetSpec: spec,
      resolvedPath: resolveImportPath(f.relPath, spec, f.language, seenPaths),
    }));

    updates.push({
      relPath: f.relPath,
      language: f.language,
      contentHash: hash,
      lineCount,
      content,
      symbols,
      deps,
    });
  }

  const removedPaths: string[] = [];
  for (const relPath of existingHashes.keys()) {
    if (!seenPaths.has(relPath)) {
      removedPaths.push(relPath);
    }
  }

  const counts = commitCodeIndexUpdate(vdb, {
    repoKey: normRoot,
    updates,
    removedPaths,
    knownFiles: seenPaths,
    commits,
    includeCommits: gitAvailable,
    verifiedHeadSha,
    workingTreePaths,
    stampAllFilesHead: true,
  });

  return {
    repoRoot: normRoot,
    headSha: verifiedHeadSha,
    workingTreeFileCount: workingTreePaths.size,
    filesScanned: seenPaths.size,
    filesUpdated: updates.length,
    filesRemoved: removedPaths.length,
    symbolsIndexed: counts.symbolsIndexed,
    depsIndexed: counts.depsIndexed,
    commitsIndexed: counts.commitsIndexed,
    gitAvailable,
    durationMs: Math.round((performance.now() - start) * 100) / 100,
  };
}

/**
 * Directly indexes a GitHub repository (public or private via GITHUB_TOKEN / VAULT_GITHUB_TOKEN)
 * over the GitHub REST API without needing local filesystem access or a `git` CLI binary.
 */
export async function indexGitHubRepository(
  vdb: VaultDatabase,
  repoInput: string,
  opts?: IndexGitHubRepoOptions,
): Promise<IndexGitHubRepoResult> {
  const start = performance.now();
  const parsed = parseGitHubRepo(repoInput);
  if (!parsed) {
    throw new Error(`Invalid GitHub repository URL or slug: "${repoInput}". Expected https://github.com/owner/repo or github:owner/repo.`);
  }

  const repoKey = parsed.canonicalUrl;
  const maxFiles = Math.max(1, opts?.maxFiles ?? DEFAULT_MAX_FILES);
  const maxCommits = Math.max(0, opts?.maxCommits ?? DEFAULT_MAX_COMMITS);

  const existingHashes = new Map<string, string>();
  const existingHasContent = new Set<string>();
  const existingRows = vdb.db
    .prepare("SELECT rel_path, content_hash, content IS NOT NULL AS has_content FROM code_files WHERE repo_root = ?")
    .all(repoKey) as Array<{ rel_path: string; content_hash: string; has_content: number }>;
  for (const r of existingRows) {
    existingHashes.set(r.rel_path, r.content_hash);
    if (r.has_content) existingHasContent.add(r.rel_path);
  }

  const existingVerifiedHead = getStoredCodeHead(vdb.db, repoKey);
  const indexPolicy = `${CODE_INDEX_POLICY}:maxFiles=${maxFiles}`;
  const policyRow = vdb.db.prepare("SELECT value FROM meta WHERE key = ?")
    .get(`code_policy:${repoKey}`) as { value?: string } | undefined;
  const policyMatches = policyRow?.value === indexPolicy;
  const allHaveContent = policyMatches && Boolean(existingVerifiedHead) &&
    existingHashes.size > 0 && existingHasContent.size === existingHashes.size &&
    canUseGitHubHeadIndex(vdb.db, repoKey, existingVerifiedHead!);


  const snap = await fetchGitHubRepoSnapshot(parsed, {
    branch: opts?.branch,
    expectedHeadSha: opts?.expectedHeadSha,
    maxCommits,
    existingHeadSha: allHaveContent ? existingVerifiedHead : null,
    existingFileCount: allHaveContent ? existingHashes.size : 0,
    token: opts?.token,
    apiBase: opts?.apiBase,
  });

  if (snap.mode === "unchanged") {
    const nowIso = new Date().toISOString();
    const normHead = snap.headSha.toLowerCase();
    vdb.withTransaction(() => {
      vdb.db
        .prepare("UPDATE code_files SET indexed_at = ?, commit_sha = COALESCE(commit_sha, ?) WHERE repo_root = ?")
        .run(nowIso, normHead, repoKey);
    });
    const st = getCodeIndexStats(vdb.db, repoKey);
    return {
      repoRoot: repoKey,
      branch: snap.branch,
      headSha: snap.headSha,
      headVerified: snap.headVerified,
      isPrivate: snap.isPrivate,
      syncMode: "unchanged",
      apiCalls: snap.apiCalls,
      filesScanned: st.totalFiles,
      filesUpdated: 0,
      filesRemoved: 0,
      filesSkipped: 0,
      symbolsIndexed: st.totalSymbols,
      depsIndexed: st.totalDeps,
      commitsIndexed: st.totalCommits,
      gitAvailable: true,
      durationMs: Math.round((performance.now() - start) * 100) / 100,
    };
  }

  interface CandidateFile {
    relPath: string;
    language: string;
    content: string;
  }

  const accepted: CandidateFile[] = [];
  const skippedChangedPaths = new Set<string>();
  let filesSkipped = 0;

  for (const entry of snap.files) {
    const relPath = normalizeRemoteRelPath(entry.relPath);
    if (accepted.length >= maxFiles) {
      filesSkipped++;
      if (relPath) skippedChangedPaths.add(relPath);
      continue;
    }
    if (!relPath || hasSkippedDirSegment(relPath)) {
      filesSkipped++;
      if (relPath) skippedChangedPaths.add(relPath);
      continue;
    }
    const ext = path.extname(relPath).toLowerCase();
    const language = EXT_TO_LANG[ext];
    if (!language) {
      filesSkipped++;
      skippedChangedPaths.add(relPath);
      continue;
    }
    const text = bufferToUtf8IfText(entry.content);
    if (text === null) {
      filesSkipped++;
      skippedChangedPaths.add(relPath);
      continue;
    }
    accepted.push({ relPath, language, content: text });
  }

  const removedSet = new Set<string>();
  const knownFiles = new Set<string>();

  if (snap.mode === "tarball") {
    for (const f of accepted) knownFiles.add(f.relPath);
    for (const oldPath of existingHashes.keys()) {
      if (!knownFiles.has(oldPath)) removedSet.add(oldPath);
    }
  } else {
    for (const oldPath of existingHashes.keys()) knownFiles.add(oldPath);
    for (const r of snap.removedFiles) {
      const norm = normalizeRemoteRelPath(r);
      if (norm && existingHashes.has(norm)) {
        removedSet.add(norm);
        knownFiles.delete(norm);
      }
    }
    for (const skipped of skippedChangedPaths) {
      if (existingHashes.has(skipped)) {
        removedSet.add(skipped);
        knownFiles.delete(skipped);
      }
    }
    for (const f of accepted) knownFiles.add(f.relPath);
  }

  const updates: PreparedFileUpdate[] = [];
  for (const f of accepted) {
    const hash = sha256(f.content);
    if (policyMatches && existingHashes.get(f.relPath) === hash && existingHasContent.has(f.relPath)) continue;

    const lineCount = f.content.length === 0 ? 0 : f.content.split(/\r?\n/).length;
    const symbols = extractSymbols(f.content, f.language);
    const specs = extractImportSpecs(f.content, f.language);
    const deps = specs.map((spec) => ({
      targetSpec: spec,
      resolvedPath: resolveImportPath(f.relPath, spec, f.language, knownFiles),
    }));

    updates.push({
      relPath: f.relPath,
      language: f.language,
      contentHash: hash,
      lineCount,
      content: f.content,
      symbols,
      deps,
    });
  }

  const counts = commitCodeIndexUpdate(vdb, {
    repoKey,
    updates,
    removedPaths: Array.from(removedSet),
    knownFiles,
    commits: snap.commits,
    includeCommits: true,
    verifiedHeadSha: snap.headSha,
    stampAllFilesHead: true,
    indexPolicy,
  });

  return {
    repoRoot: repoKey,
    branch: snap.branch,
    headSha: snap.headSha,
    headVerified: snap.headVerified,
    isPrivate: snap.isPrivate,
    syncMode: snap.mode,
    fallbackReason: snap.fallbackReason,
    apiCalls: snap.apiCalls,
    filesScanned: counts.totalFiles,
    filesUpdated: updates.length,
    filesRemoved: removedSet.size,
    filesSkipped,
    symbolsIndexed: counts.symbolsIndexed,
    depsIndexed: counts.depsIndexed,
    commitsIndexed: counts.commitsIndexed,
    gitAvailable: true,
    durationMs: Math.round((performance.now() - start) * 100) / 100,
  };
}

/**
 * Push-mode ingestion for authenticated remote/cloud agents (e.g. ChatGPT Cloud sandboxes).
 * Non-negotiable trust-boundary guarantees:
 * 1. Requires authenticated caller identity + canonical scoped repo identity.
 * 2. Requires commit_sha (and verifies base_sha against stored code_head when supplied).
 * 3. Requires and verifies per-file sha256 BEFORE opening any write transaction.
 * 4. Rejects path traversal, forbidden dotfiles, and detected secrets atomically.
 * 5. Supports deletions (`removeFiles`), idempotent retries, and atomic `replaceIndex`.
 */
export function ingestRemoteFiles(
  vdb: VaultDatabase,
  opts: IngestRemoteFilesOptions,
): IngestRemoteFilesResult {
  const start = performance.now();
  const authIdentity = opts.authIdentity.trim();
  if (!authIdentity) {
    throw new SecurityError(
      "UNAUTHENTICATED_INGEST",
      "ingest_files requires an authenticated MCP caller identity.",
    );
  }

  const repoKey = validateScopedRepoIdentity(opts.repoRoot);
  const commitSha = opts.commitSha.trim().toLowerCase();
  if (!COMMIT_SHA_RE.test(commitSha)) {
    throw new Error(
      `ingest_files requires a valid commit_sha (7-40 hex characters), got "${opts.commitSha}".`,
    );
  }

  const baseSha = opts.baseSha?.trim() ? opts.baseSha.trim().toLowerCase() : null;
  if (baseSha && !COMMIT_SHA_RE.test(baseSha)) {
    throw new Error(`Invalid base_sha "${opts.baseSha}". Expected 7-40 hex characters.`);
  }

  const existingOwner = getStoredCodeOwner(vdb.db, repoKey);
  if (existingOwner && existingOwner !== authIdentity) {
    throw new SecurityError(
      "REPO_IDENTITY_MISMATCH",
      `Repo "${repoKey}" is owned by identity "${existingOwner}"; refused write from "${authIdentity}".`,
    );
  }

  const existingHead = getStoredCodeHead(vdb.db, repoKey);
  const idempotentReplay = Boolean(existingHead && existingHead === commitSha);
  if (
    baseSha &&
    existingHead &&
    existingHead !== baseSha &&
    !idempotentReplay &&
    !opts.replaceIndex
  ) {
    throw new Error(
      `BASE_SHA_MISMATCH on "${repoKey}": expected base_sha=${baseSha}, indexed head is ${existingHead}. Rebase your diff or pass replace_index=true for an atomic full snapshot.`,
    );
  }

  // Validate ALL paths, per-file SHA-256 hashes, and secret guards BEFORE touching SQLite.
  const validatedRemovals: string[] = [];
  for (const rm of opts.removeFiles ?? []) {
    validatedRemovals.push(assertSafeIngestPath(rm));
  }

  const validatedFiles: Array<{ relPath: string; language: string; content: string; hash: string }> = [];
  const batchPaths = new Set<string>();
  let filesSkipped = 0;

  for (const item of opts.files ?? []) {
    const relPath = assertSafeIngestPath(item.path);

    const declaredHash = (item.sha256 ?? "").trim().toLowerCase();
    if (!FILE_SHA256_RE.test(declaredHash)) {
      throw new Error(
        `HASH_REQUIRED for "${relPath}": each ingested file must include a 64-char hex sha256 digest.`,
      );
    }
    const actualHash = sha256(item.content);
    if (actualHash !== declaredHash) {
      throw new Error(
        `HASH_MISMATCH for "${relPath}": declared sha256=${declaredHash.slice(0, 12)}…, actual=${actualHash.slice(0, 12)}….`,
      );
    }

    const secretFindings = scanSecrets(item.content);
    if (secretFindings.length > 0) {
      const summary = secretFindings.map((f) => `${f.kind}(${f.masked})`).join(", ");
      throw new SecurityError(
        "SECRET_DETECTED",
        `Refused ingest_files for "${relPath}" containing secret(s): ${summary}.`,
      );
    }

    const buf = Buffer.from(item.content, "utf8");
    if (buf.length > MAX_FILE_BYTES) {
      throw new Error(`File "${relPath}" exceeds ${Math.round(MAX_FILE_BYTES / 1024)} KiB limit.`);
    }
    if (buf.includes(0)) {
      throw new Error(`Binary file rejected in ingest_files: "${relPath}".`);
    }

    if (hasSkippedDirSegment(relPath)) {
      filesSkipped++;
      continue;
    }
    const ext = path.extname(relPath).toLowerCase();
    const language = EXT_TO_LANG[ext];
    if (!language) {
      filesSkipped++;
      continue;
    }

    batchPaths.add(relPath);
    validatedFiles.push({ relPath, language, content: item.content, hash: actualHash });
  }

  const existingHashes = new Map<string, string>();
  const existingHasContent = new Set<string>();
  const existingPins = new Map<string, string | null>();
  const existingRows = vdb.db
    .prepare("SELECT rel_path, content_hash, content IS NOT NULL AS has_content, commit_sha FROM code_files WHERE repo_root = ?")
    .all(repoKey) as Array<{ rel_path: string; content_hash: string; has_content: number; commit_sha: string | null }>;
  for (const r of existingRows) {
    existingHashes.set(r.rel_path, r.content_hash);
    existingPins.set(r.rel_path, r.commit_sha);
    if (r.has_content) existingHasContent.add(r.rel_path);
  }
  // An unanchored push can leave cached files from several revisions. Only
  // carry forward untouched rows if the submitted base names a coherent
  // current snapshot. Never stamp other revisions as the new commit.
  const canCarryForward = Boolean(
    baseSha && existingHead && baseSha === existingHead &&
    canUseGitHubHeadIndex(vdb.db, repoKey, existingHead),
  );

  const knownFiles = new Set<string>(opts.replaceIndex ? [] : existingHashes.keys());
  const removedSet = new Set<string>();

  if (opts.replaceIndex) {
    for (const oldPath of existingHashes.keys()) {
      if (!batchPaths.has(oldPath)) {
        removedSet.add(oldPath);
      }
    }
  } else {
    for (const rm of validatedRemovals) {
      if (existingHashes.has(rm)) {
        removedSet.add(rm);
        knownFiles.delete(rm);
      }
    }
  }

  for (const f of validatedFiles) {
    knownFiles.add(f.relPath);
    removedSet.delete(f.relPath);
  }

  const updates: PreparedFileUpdate[] = [];
  for (const f of validatedFiles) {
    if (existingHashes.get(f.relPath) === f.hash && existingHasContent.has(f.relPath) &&
        existingPins.get(f.relPath)?.toLowerCase() === commitSha) continue;

    const lineCount = f.content.length === 0 ? 0 : f.content.split(/\r?\n/).length;
    const symbols = extractSymbols(f.content, f.language);
    const specs = extractImportSpecs(f.content, f.language);
    const deps = specs.map((spec) => ({
      targetSpec: spec,
      resolvedPath: resolveImportPath(f.relPath, spec, f.language, knownFiles),
    }));

    updates.push({
      relPath: f.relPath,
      language: f.language,
      contentHash: f.hash,
      lineCount,
      content: f.content,
      symbols,
      deps,
    });
  }

  const commits: ParsedCommit[] = (opts.commits ?? [])
    .filter((c) => COMMIT_SHA_RE.test(c.sha.trim()) && c.subject.trim())
    .map((c) => {
      const sha = c.sha.trim().toLowerCase();
      return {
        sha,
        shortSha: sha.slice(0, 7),
        author: c.author?.trim() || authIdentity,
        committedAt: c.committedAt?.trim() || new Date().toISOString(),
        subject: c.subject.trim(),
        files: (c.files ?? []).map((p) => assertSafeIngestPath(p)),
      };
    });

  const counts = commitCodeIndexUpdate(vdb, {
    repoKey,
    updates,
    removedPaths: Array.from(removedSet),
    knownFiles,
    commits,
    includeCommits: commits.length > 0,
    verifiedHeadSha: commitSha,
    stampAllFilesHead: Boolean(opts.replaceIndex || canCarryForward),
    ownerIdentity: authIdentity,
  });

  return {
    repoRoot: repoKey,
    commitSha,
    baseSha,
    replaced: Boolean(opts.replaceIndex),
    idempotentReplay,
    filesScanned: counts.totalFiles,
    filesUpdated: updates.length,
    filesRemoved: removedSet.size,
    filesSkipped,
    symbolsIndexed: counts.symbolsIndexed,
    depsIndexed: counts.depsIndexed,
    commitsIndexed: counts.commitsIndexed,
    gitAvailable: commits.length > 0,
    durationMs: Math.round((performance.now() - start) * 100) / 100,
  };
}

interface RawSymbolRow {
  id: number;
  repo_root: string;
  rel_path: string;
  name: string;
  kind: string;
  signature: string;
  start_line: number;
  end_line: number;
}

function mapSymbolRow(r: RawSymbolRow): CodeSymbolRecord {
  return {
    id: r.id,
    repoRoot: r.repo_root,
    relPath: r.rel_path,
    name: r.name,
    kind: r.kind,
    signature: r.signature,
    startLine: r.start_line,
    endLine: r.end_line,
  };
}

export function searchCodeSymbols(db: DatabaseSync, opts: SearchCodeSymbolsOptions): CodeSymbolRecord[] {
  const query = opts.query.trim();
  if (!query) return [];

  const limit = Math.max(1, Math.min(50, opts.limit ?? 15));
  const normRoot = resolveStoredRepoKey(db, opts.repoRoot);
  const kind = opts.kind?.trim().toLowerCase() || undefined;

  const filterClauses: string[] = [];
  const filterParams: Array<string | number> = [];
  if (normRoot) {
    filterClauses.push("s.repo_root = ?");
    filterParams.push(normRoot);
  }
  if (kind) {
    filterClauses.push("LOWER(s.kind) = ?");
    filterParams.push(kind);
  }
  const extraWhere = filterClauses.length > 0 ? ` AND ${filterClauses.join(" AND ")}` : "";

  const runFts = (ftsQuery: string): RawSymbolRow[] => {
    if (!ftsQuery) return [];
    try {
      return db
        .prepare(
          `SELECT s.id, s.repo_root, s.rel_path, s.name, s.kind, s.signature, s.start_line, s.end_line
           FROM code_symbols_fts f
           JOIN code_symbols s ON s.id = f.symbol_id
           WHERE code_symbols_fts MATCH ?${extraWhere}
           ORDER BY bm25(code_symbols_fts, 0.0, 0.0, 1.0, 6.0, 0.5, 2.0) ASC, s.name ASC
           LIMIT ?`,
        )
        .all(ftsQuery, ...filterParams, limit) as unknown as RawSymbolRow[];
    } catch {
      return [];
    }
  };

  let rows = runFts(buildFtsMatchQuery(query, "AND", true));
  if (rows.length === 0) {
    const orQuery = buildFtsMatchQuery(query, "OR", true);
    if (orQuery && orQuery !== buildFtsMatchQuery(query, "AND", true)) {
      rows = runFts(orQuery);
    }
  }

  if (rows.length === 0) {
    const lower = query.toLowerCase();
    const pattern = `%${escapeLike(lower)}%`;
    const prefixPattern = `${escapeLike(lower)}%`;
    const likeWhere = [
      `(LOWER(s.name) LIKE ? ESCAPE '\\' OR LOWER(s.signature) LIKE ? ESCAPE '\\')`,
      ...filterClauses,
    ].join(" AND ");
    rows = db
      .prepare(
        `SELECT s.id, s.repo_root, s.rel_path, s.name, s.kind, s.signature, s.start_line, s.end_line
         FROM code_symbols s
         WHERE ${likeWhere}
         ORDER BY
           CASE
             WHEN LOWER(s.name) = ? THEN 0
             WHEN LOWER(s.name) LIKE ? ESCAPE '\\' THEN 1
             WHEN LOWER(s.name) LIKE ? ESCAPE '\\' THEN 2
             ELSE 3
           END,
           s.name ASC
         LIMIT ?`,
      )
      .all(
        pattern,
        pattern,
        ...filterParams,
        lower,
        prefixPattern,
        pattern,
        limit,
      ) as unknown as RawSymbolRow[];
  }

  return rows.map(mapSymbolRow);
}

interface RawCommitRow {
  repo_root: string;
  sha: string;
  short_sha: string;
  author: string;
  committed_at: string;
  subject: string;
  files_json: string;
}

function mapCommitRow(r: RawCommitRow): CodeCommitRecord {
  return {
    repoRoot: r.repo_root,
    sha: r.sha,
    shortSha: r.short_sha,
    author: r.author,
    committedAt: r.committed_at,
    subject: r.subject,
    files: parseStringArray(r.files_json),
  };
}

function matchesFileFilter(files: string[], fileNormLower: string): boolean {
  return files.some((f) => {
    const fl = f.toLowerCase();
    return fl === fileNormLower || fl.endsWith(`/${fileNormLower}`) || fl.includes(fileNormLower);
  });
}

export function findCodeCommits(db: DatabaseSync, opts: FindCodeCommitsOptions): CodeCommitRecord[] {
  const limit = Math.max(1, Math.min(50, opts.limit ?? 15));
  const normRoot = resolveStoredRepoKey(db, opts.repoRoot);
  const query = opts.query?.trim() ?? "";
  const fileNorm = opts.file?.trim().replace(/\\/g, "/").replace(/^\.\//, "") ?? "";
  const fileLower = fileNorm.toLowerCase();

  const filterClauses: string[] = [];
  const filterParams: Array<string | number> = [];
  if (normRoot) {
    filterClauses.push("c.repo_root = ?");
    filterParams.push(normRoot);
  }
  if (fileLower) {
    filterClauses.push("LOWER(c.files_json) LIKE ? ESCAPE '\\'");
    filterParams.push(`%${escapeLike(fileLower)}%`);
  }

  const fetchLimit = fileLower ? Math.min(200, limit * 3) : limit;
  let rows: RawCommitRow[] = [];

  if (query) {
    const extraWhere = filterClauses.length > 0 ? ` AND ${filterClauses.join(" AND ")}` : "";
    const runFts = (ftsQuery: string): RawCommitRow[] => {
      if (!ftsQuery) return [];
      try {
        return db
          .prepare(
            `SELECT c.repo_root, c.sha, c.short_sha, c.author, c.committed_at, c.subject, c.files_json
             FROM code_commits_fts f
             JOIN code_commits c ON c.repo_root = f.repo_root AND c.sha = f.sha
             WHERE code_commits_fts MATCH ?${extraWhere}
             ORDER BY c.committed_at DESC
             LIMIT ?`,
          )
          .all(ftsQuery, ...filterParams, fetchLimit) as unknown as RawCommitRow[];
      } catch {
        return [];
      }
    };

    const andQuery = buildFtsMatchQuery(query, "AND", true);
    rows = runFts(andQuery);
    if (rows.length === 0) {
      const orQuery = buildFtsMatchQuery(query, "OR", true);
      if (orQuery && orQuery !== andQuery) {
        rows = runFts(orQuery);
      }
    }

    if (rows.length === 0) {
      const pattern = `%${escapeLike(query.toLowerCase())}%`;
      const where = [
        `(LOWER(c.subject) LIKE ? ESCAPE '\\' OR LOWER(c.files_json) LIKE ? ESCAPE '\\' OR LOWER(c.sha) LIKE ? ESCAPE '\\')`,
        ...filterClauses,
      ].join(" AND ");
      rows = db
        .prepare(
          `SELECT c.repo_root, c.sha, c.short_sha, c.author, c.committed_at, c.subject, c.files_json
           FROM code_commits c
           WHERE ${where}
           ORDER BY c.committed_at DESC
           LIMIT ?`,
        )
        .all(pattern, pattern, pattern, ...filterParams, fetchLimit) as unknown as RawCommitRow[];
    }
  } else {
    const where = filterClauses.length > 0 ? `WHERE ${filterClauses.join(" AND ")}` : "";
    rows = db
      .prepare(
        `SELECT c.repo_root, c.sha, c.short_sha, c.author, c.committed_at, c.subject, c.files_json
         FROM code_commits c
         ${where}
         ORDER BY c.committed_at DESC
         LIMIT ?`,
      )
      .all(...filterParams, fetchLimit) as unknown as RawCommitRow[];
  }

  const mapped = rows.map(mapCommitRow);
  const filtered = fileLower ? mapped.filter((c) => matchesFileFilter(c.files, fileLower)) : mapped;
  return filtered.slice(0, limit);
}

export function getCodeDependencies(
  db: DatabaseSync,
  opts: GetCodeDependenciesOptions,
): CodeDependenciesResult {
  const normFile = opts.file.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const normRoot = resolveStoredRepoKey(db, opts.repoRoot);

  if (!normFile) {
    return { file: "", fileFound: false, repoRoot: normRoot ?? "", imports: [], importedBy: [] };
  }

  const rootClause = normRoot ? " AND repo_root = ?" : "";
  const rootParams = normRoot ? [normRoot] : [];

  // Exact match first, then path suffix match, then case-insensitive fallback.
  let matched = db
    .prepare(
      `SELECT repo_root, rel_path FROM code_files
       WHERE rel_path = ?${rootClause}
       LIMIT 1`,
    )
    .get(normFile, ...rootParams) as { repo_root: string; rel_path: string } | undefined;

  if (!matched) {
    const suffixPattern = `%/${escapeLike(normFile)}`;
    matched = db
      .prepare(
        `SELECT repo_root, rel_path FROM code_files
         WHERE rel_path LIKE ? ESCAPE '\\'${rootClause}
         ORDER BY LENGTH(rel_path) ASC
         LIMIT 1`,
      )
      .get(suffixPattern, ...rootParams) as { repo_root: string; rel_path: string } | undefined;
  }

  if (!matched) {
    const lower = normFile.toLowerCase();
    const lowerSuffix = `%/${escapeLike(lower)}`;
    matched = db
      .prepare(
        `SELECT repo_root, rel_path FROM code_files
         WHERE (LOWER(rel_path) = ? OR LOWER(rel_path) LIKE ? ESCAPE '\\')${rootClause}
         ORDER BY LENGTH(rel_path) ASC
         LIMIT 1`,
      )
      .get(lower, lowerSuffix, ...rootParams) as { repo_root: string; rel_path: string } | undefined;
  }

  const resolvedFile = matched?.rel_path ?? normFile;
  const resolvedRoot = matched?.repo_root ?? normRoot ?? "";

  if (!resolvedRoot) {
    return { file: resolvedFile, fileFound: false, repoRoot: "", imports: [], importedBy: [] };
  }

  const importRows = db
    .prepare(
      `SELECT target_spec, resolved_path
       FROM code_deps
       WHERE repo_root = ? AND source_path = ?
       ORDER BY target_spec ASC`,
    )
    .all(resolvedRoot, resolvedFile) as Array<{ target_spec: string; resolved_path: string | null }>;

  const importerRows = db
    .prepare(
      `SELECT DISTINCT source_path
       FROM code_deps
       WHERE repo_root = ? AND resolved_path = ?
       ORDER BY source_path ASC`,
    )
    .all(resolvedRoot, resolvedFile) as Array<{ source_path: string }>;

  return {
    file: resolvedFile,
    fileFound: Boolean(matched),
    repoRoot: resolvedRoot,
    imports: importRows.map((r) => ({
      targetSpec: r.target_spec,
      resolvedPath: r.resolved_path,
    })),
    importedBy: importerRows.map((r) => r.source_path),
  };
}

export function blameFix(db: DatabaseSync, opts: BlameFixOptions): BlameFixResult {
  const query = opts.query.trim();
  const limit = Math.max(1, Math.min(30, opts.limit ?? 8));
  const normRoot = resolveStoredRepoKey(db, opts.repoRoot) ?? null;

  if (!query) {
    return { query: "", repoRoot: normRoot, commits: [], symbols: [], notes: [] };
  }

  const rawCommits = findCodeCommits(db, {
    query,
    repoRoot: normRoot ?? undefined,
    limit: Math.min(50, limit * 3),
  });

  // Prioritize commits that explicitly mention fix/bug/patch/resolve/error.
  const fixCommits: CodeCommitRecord[] = [];
  const otherCommits: CodeCommitRecord[] = [];
  for (const c of rawCommits) {
    if (FIX_COMMIT_RE.test(c.subject)) fixCommits.push(c);
    else otherCommits.push(c);
  }
  const commits = [...fixCommits, ...otherCommits].slice(0, limit);

  const symbols = searchCodeSymbols(db, {
    query,
    repoRoot: normRoot ?? undefined,
    limit,
  });

  const noteSearch = searchVaultNotes(db, { query, limit: 5 });
  const notes = noteSearch.hits.map((h) => ({
    id: h.note.id,
    title: h.note.title,
    type: h.note.type,
    tldr: h.note.tldr,
    updatedAt: h.note.updatedAt,
    path: h.note.path,
  }));

  return {
    query,
    repoRoot: normRoot,
    commits,
    symbols,
    notes,
  };
}

export function getCodeIndexStats(db: DatabaseSync, repoRoot?: string): CodeIndexStats {
  const normRoot = resolveStoredRepoKey(db, repoRoot);
  const where = normRoot ? "WHERE repo_root = ?" : "";
  const params = normRoot ? [normRoot] : [];

  const fileRows = db
    .prepare(
      `SELECT repo_root, COUNT(*) AS cnt, MAX(indexed_at) AS last_indexed
       FROM code_files ${where}
       GROUP BY repo_root`,
    )
    .all(...params) as Array<{ repo_root: string; cnt: number; last_indexed: string | null }>;

  const symRows = db
    .prepare(
      `SELECT repo_root, COUNT(*) AS cnt
       FROM code_symbols ${where}
       GROUP BY repo_root`,
    )
    .all(...params) as Array<{ repo_root: string; cnt: number }>;

  const depRows = db
    .prepare(
      `SELECT repo_root, COUNT(*) AS cnt
       FROM code_deps ${where}
       GROUP BY repo_root`,
    )
    .all(...params) as Array<{ repo_root: string; cnt: number }>;

  const commitRows = db
    .prepare(
      `SELECT repo_root, COUNT(*) AS cnt, MAX(committed_at) AS latest_commit
       FROM code_commits ${where}
       GROUP BY repo_root`,
    )
    .all(...params) as Array<{ repo_root: string; cnt: number; latest_commit: string | null }>;

  const byRepo = new Map<string, CodeRepoStats>();
  const ensureRepo = (root: string): CodeRepoStats => {
    let rec = byRepo.get(root);
    if (!rec) {
      rec = {
        repoRoot: root,
        fileCount: 0,
        symbolCount: 0,
        depCount: 0,
        commitCount: 0,
        lastIndexedAt: null,
        latestCommitAt: null,
      };
      byRepo.set(root, rec);
    }
    return rec;
  };

  for (const r of fileRows) {
    const rec = ensureRepo(r.repo_root);
    rec.fileCount = r.cnt;
    rec.lastIndexedAt = r.last_indexed;
  }
  for (const r of symRows) {
    ensureRepo(r.repo_root).symbolCount = r.cnt;
  }
  for (const r of depRows) {
    ensureRepo(r.repo_root).depCount = r.cnt;
  }
  for (const r of commitRows) {
    const rec = ensureRepo(r.repo_root);
    rec.commitCount = r.cnt;
    rec.latestCommitAt = r.latest_commit;
  }

  const repos = Array.from(byRepo.values()).sort((a, b) =>
    (b.lastIndexedAt ?? "").localeCompare(a.lastIndexedAt ?? ""),
  );

  let totalFiles = 0;
  let totalSymbols = 0;
  let totalDeps = 0;
  let totalCommits = 0;
  for (const r of repos) {
    totalFiles += r.fileCount;
    totalSymbols += r.symbolCount;
    totalDeps += r.depCount;
    totalCommits += r.commitCount;
  }

  return { repos, totalFiles, totalSymbols, totalDeps, totalCommits };
}

export function checkRepoHeadChanged(db: DatabaseSync, repoRoot: string): RepoHeadStatus {
  if (parseGitHubRepo(repoRoot)) {
    return { changed: false, currentHead: null, indexedHead: null };
  }
  let normRoot: string;
  try {
    normRoot = path.resolve(repoRoot);
  } catch {
    return { changed: false, currentHead: null, indexedHead: null };
  }
  if (!fs.existsSync(normRoot)) {
    return { changed: false, currentHead: null, indexedHead: null };
  }

  let indexedHead: string | null = null;
  try {
    const row = db
      .prepare(
        `SELECT sha FROM code_commits
         WHERE repo_root = ?
         ORDER BY committed_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(normRoot) as { sha: string } | undefined;
    indexedHead = row?.sha ?? null;
  } catch {
    indexedHead = null;
  }

  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: normRoot,
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }).trim();
    if (!head) {
      return { changed: false, currentHead: null, indexedHead };
    }
    return {
      changed: head !== indexedHead,
      currentHead: head,
      indexedHead,
    };
  } catch {
    return { changed: false, currentHead: null, indexedHead };
  }
}

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const MAX_HISTORICAL_SNAPSHOTS = 6;

export interface HistoricalFileEntry {
  relPath: string;
  language: string;
  content: string;
}

export interface HistoricalDepEntry {
  sourcePath: string;
  targetSpec: string;
  resolvedPath: string | null;
}

export type CodeSourceCoverage = "indexed_subset" | "bounded_snapshot" | "revision_cache";

export interface HistoricalRepoSnapshot {
  repoRoot: string;
  commitSha: string;
  ref?: string;
  source: "cache" | "git" | "github";
  useHeadIndex: boolean;
  coverage: CodeSourceCoverage;
  files: HistoricalFileEntry[];
  symbols: CodeSymbolRecord[];
  deps: HistoricalDepEntry[];
}

export interface ResolvedRepoRef {
  kind: "github" | "git" | "remote";
  repoKey: string;
  commitSha: string;
  ref: string;
  gh: ParsedGitHubRepo | null;
  matchesStoredHead: boolean;
}

interface CachedSnapshotPayload {
  repoRoot: string;
  commitSha: string;
  source: "git" | "github";
  files: HistoricalFileEntry[];
  symbols: CodeSymbolRecord[];
  deps: HistoricalDepEntry[];
}

const historicalSnapshotCache = new Map<string, CachedSnapshotPayload>();
const pendingHistoricalSnapshots = new Map<string, Promise<CachedSnapshotPayload>>();

function getCachedSnapshot(key: string): CachedSnapshotPayload | undefined {
  const hit = historicalSnapshotCache.get(key);
  if (!hit) return undefined;
  historicalSnapshotCache.delete(key);
  historicalSnapshotCache.set(key, hit);
  return hit;
}

function setCachedSnapshot(key: string, payload: CachedSnapshotPayload): void {
  if (historicalSnapshotCache.has(key)) {
    historicalSnapshotCache.delete(key);
  } else if (historicalSnapshotCache.size >= MAX_HISTORICAL_SNAPSHOTS) {
    const oldest = historicalSnapshotCache.keys().next().value;
    if (oldest !== undefined) historicalSnapshotCache.delete(oldest);
  }
  historicalSnapshotCache.set(key, payload);
}

function getDefaultIndexedRepo(db: DatabaseSync): string | undefined {
  const row = db
    .prepare("SELECT repo_root FROM code_files ORDER BY indexed_at DESC LIMIT 1")
    .get() as { repo_root?: string } | undefined;
  if (row?.repo_root) return row.repo_root;
  const cRow = db
    .prepare("SELECT repo_root FROM code_commits ORDER BY committed_at DESC LIMIT 1")
    .get() as { repo_root?: string } | undefined;
  return cRow?.repo_root;
}

export function extractRequestedRef(
  repoRoot?: string,
  branch?: string,
  commitSha?: string,
): string | undefined {
  const ghFromArg = repoRoot ? parseGitHubRepo(repoRoot) : null;
  const raw = commitSha?.trim() || branch?.trim() || ghFromArg?.branchFromUrl || "";
  return raw || undefined;
}

export function resolveLocalGitRefSha(repoDir: string, ref: string): string {
  const clean = ref.trim();
  if (!clean || clean.startsWith("-") || /[\0\r\n]/.test(clean)) {
    throw new Error(`Invalid Git ref "${ref}" for repository "${repoDir}".`);
  }
  try {
    const out = execFileSync("git", ["rev-parse", "--verify", `${clean}^{commit}`], {
      cwd: repoDir,
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
      .trim()
      .toLowerCase();
    if (!FULL_SHA_RE.test(out)) {
      throw new Error(`Git ref "${clean}" did not resolve to a commit SHA in "${repoDir}".`);
    }
    return out;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Git ref ")) throw err;
    throw new Error(`Git ref "${clean}" not found in "${repoDir}".`);
  }
}

function canUseLocalHeadIndex(db: DatabaseSync, repoKey: string, resolvedSha: string): boolean {
  const storedHead = getStoredCodeHead(db, repoKey)?.toLowerCase();
  if (!storedHead || storedHead !== resolvedSha) return false;
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN commit_sha IS NULL OR LOWER(commit_sha) != ? THEN 1 ELSE 0 END) AS mismatched
       FROM code_files
       WHERE repo_root = ?`,
    )
    .get(resolvedSha, repoKey) as { total: number; mismatched: number | null } | undefined;
  return Boolean(row && row.total > 0 && (row.mismatched ?? 0) === 0);
}

function canUseGitHubHeadIndex(db: DatabaseSync, repoKey: string, resolvedSha: string): boolean {
  const storedHead = getStoredCodeHead(db, repoKey)?.toLowerCase();
  if (!storedHead || storedHead !== resolvedSha) return false;
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN content IS NOT NULL AND LOWER(commit_sha) = ? THEN 1 ELSE 0 END) AS matched
       FROM code_files
       WHERE repo_root = ?`,
    )
    .get(resolvedSha, repoKey) as { total: number; matched: number | null } | undefined;
  return Boolean(row && row.total > 0 && (row.matched ?? 0) === row.total);
}

function getCleanHeadForRepo(db: DatabaseSync, repoKey: string | null): string | null {
  if (!repoKey) return null;
  const storedHead = getStoredCodeHead(db, repoKey)?.toLowerCase() ?? null;
  if (!storedHead) return null;
  return (path.isAbsolute(repoKey) ? canUseLocalHeadIndex(db, repoKey, storedHead) : canUseGitHubHeadIndex(db, repoKey, storedHead)) ? storedHead : null;
}

export function resolveRemoteIngestedRefSha(
  db: DatabaseSync,
  repoKey: string,
  requestedRef: string,
  includeCommitsTable = false,
): { commitSha: string; matchesStoredHead: boolean } {
  const normReq = requestedRef.trim().toLowerCase();
  const storedHead = getStoredCodeHead(db, repoKey)?.toLowerCase() ?? null;

  const candidates = new Set<string>();
  if (storedHead) candidates.add(storedHead);
  const revRows = db
    .prepare("SELECT DISTINCT LOWER(commit_sha) AS sha FROM code_file_revs WHERE repo_root = ?")
    .all(repoKey) as Array<{ sha: string }>;
  for (const r of revRows) {
    if (r.sha) candidates.add(r.sha);
  }
  if (includeCommitsTable) {
    const commitRows = db
      .prepare("SELECT DISTINCT LOWER(sha) AS sha FROM code_commits WHERE repo_root = ?")
      .all(repoKey) as Array<{ sha: string }>;
    for (const r of commitRows) {
      if (r.sha) candidates.add(r.sha);
    }
  }

  if (candidates.has(normReq)) {
    return { commitSha: normReq, matchesStoredHead: Boolean(storedHead && normReq === storedHead) };
  }

  if (COMMIT_SHA_RE.test(normReq)) {
    const matches = Array.from(candidates).filter((sha) => sha.startsWith(normReq));
    if (matches.length === 1) {
      const resolved = matches[0]!;
      return { commitSha: resolved, matchesStoredHead: Boolean(storedHead && resolved === storedHead) };
    }
    if (matches.length > 1) {
      throw new Error(
        `Ambiguous ref "${requestedRef}" for repository "${repoKey}" (matches ${matches.length} commits).`,
      );
    }
  }

  throw new Error(`Ref "${requestedRef}" not found for repository "${repoKey}".`);
}

export async function resolveRepoRef(
  db: DatabaseSync,
  opts: { repoRoot?: string; branch?: string; commitSha?: string; includeCommitsTable?: boolean },
): Promise<ResolvedRepoRef> {
  const ghFromArg = opts.repoRoot ? parseGitHubRepo(opts.repoRoot) : null;
  const requestedRef = extractRequestedRef(opts.repoRoot, opts.branch, opts.commitSha);
  if (!requestedRef) {
    throw new Error("resolveRepoRef requires an explicit branch, commitSha, or GitHub /tree/<branch> URL.");
  }

  const repoKey = ghFromArg
    ? ghFromArg.canonicalUrl
    : (resolveStoredRepoKey(db, opts.repoRoot) ?? getDefaultIndexedRepo(db));
  if (!repoKey) {
    throw new Error(
      `No indexed repository found to resolve ref "${requestedRef}". Pass repo_root or index a repository first.`,
    );
  }

  const gh = ghFromArg ?? parseGitHubRepo(repoKey);
  const storedHead = getStoredCodeHead(db, repoKey)?.toLowerCase() ?? null;

  if (gh) {
    let resolvedSha: string;
    if (FULL_SHA_RE.test(requestedRef) && storedHead && requestedRef.toLowerCase() === storedHead) {
      resolvedSha = storedHead;
    } else {
      const resolved = await resolveGitHubRefSha(gh, requestedRef);
      resolvedSha = resolved.commitSha;
    }
    return {
      kind: "github",
      repoKey: gh.canonicalUrl,
      commitSha: resolvedSha,
      ref: requestedRef,
      gh,
      matchesStoredHead: Boolean(storedHead && resolvedSha === storedHead),
    };
  }

  if (path.isAbsolute(repoKey) && fs.existsSync(repoKey) && fs.statSync(repoKey).isDirectory()) {
    const resolvedSha = resolveLocalGitRefSha(repoKey, requestedRef);
    return {
      kind: "git",
      repoKey,
      commitSha: resolvedSha,
      ref: requestedRef,
      gh: null,
      matchesStoredHead: Boolean(storedHead && resolvedSha === storedHead),
    };
  }

  const remote = resolveRemoteIngestedRefSha(db, repoKey, requestedRef, Boolean(opts.includeCommitsTable));
  return {
    kind: "remote",
    repoKey,
    commitSha: remote.commitSha,
    ref: requestedRef,
    gh: null,
    matchesStoredHead: remote.matchesStoredHead,
  };
}

function buildSnapshotArtifacts(
  repoKey: string,
  files: HistoricalFileEntry[],
): { files: HistoricalFileEntry[]; symbols: CodeSymbolRecord[]; deps: HistoricalDepEntry[] } {
  const sortedFiles = [...files].sort((a, b) => a.relPath.localeCompare(b.relPath));
  const knownFiles = new Set<string>(sortedFiles.map((f) => f.relPath));
  const symbols: CodeSymbolRecord[] = [];
  const deps: HistoricalDepEntry[] = [];
  let nextSymId = 1;

  for (const f of sortedFiles) {
    const ext = path.extname(f.relPath).toLowerCase();
    const codeLang = EXT_TO_LANG[ext];
    if (!codeLang) continue;

    for (const s of extractSymbols(f.content, codeLang)) {
      symbols.push({
        id: nextSymId++,
        repoRoot: repoKey,
        relPath: f.relPath,
        name: s.name,
        kind: s.kind,
        signature: s.signature,
        startLine: s.startLine,
        endLine: s.endLine,
      });
    }

    for (const spec of extractImportSpecs(f.content, codeLang)) {
      deps.push({
        sourcePath: f.relPath,
        targetSpec: spec,
        resolvedPath: resolveImportPath(f.relPath, spec, codeLang, knownFiles),
      });
    }
  }

  return { files: sortedFiles, symbols, deps };
}

function loadGitSnapshotAtSha(
  repoDir: string,
  resolvedSha: string,
): { files: HistoricalFileEntry[]; symbols: CodeSymbolRecord[]; deps: HistoricalDepEntry[] } {
  const treeOut = execFileSync("git", ["ls-tree", "-r", "-l", "-z", resolvedSha], {
    cwd: repoDir,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 15_000,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  const candidates: Array<{ relPath: string; language: string; blobSha: string; size: number }> = [];
  let totalEstimatedBytes = 0;

  for (const entry of treeOut.split("\0")) {
    if (!entry) continue;
    const tabIdx = entry.indexOf("\t");
    if (tabIdx < 0) continue;
    const meta = entry.slice(0, tabIdx);
    const relPath = entry.slice(tabIdx + 1).replace(/\\/g, "/");
    if (!relPath || hasSkippedDirSegment(relPath)) continue;

    const m = /^100\d{3} blob ([0-9a-f]{40})\s+(\d+)$/.exec(meta);
    if (!m?.[1] || !m[2]) continue;

    const size = Number.parseInt(m[2], 10);
    if (!Number.isFinite(size) || size > MAX_FILE_BYTES) continue;

    const ext = path.extname(relPath).toLowerCase();
    const language = EXT_TO_LANG[ext];
    if (!language) continue;

    candidates.push({ relPath, language, blobSha: m[1], size });
    totalEstimatedBytes += size + 64;
    if (candidates.length >= DEFAULT_MAX_FILES) break;
  }

  if (candidates.length === 0) {
    return { files: [], symbols: [], deps: [] };
  }

  const uniqueBlobShas = Array.from(new Set(candidates.map((c) => c.blobSha)));
  const maxBuf = Math.min(200 * 1024 * 1024, Math.max(32 * 1024 * 1024, totalEstimatedBytes + 4 * 1024 * 1024));
  const rawBatch = execFileSync("git", ["cat-file", "--batch"], {
    cwd: repoDir,
    input: `${uniqueBlobShas.join("\n")}\n`,
    maxBuffer: maxBuf,
    timeout: 30_000,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const blobContents = new Map<string, string>();
  let pos = 0;
  while (pos < rawBatch.length) {
    const nlIdx = rawBatch.indexOf(0x0a, pos);
    if (nlIdx < 0) break;
    const headerLine = rawBatch.subarray(pos, nlIdx).toString("utf8").trim();
    pos = nlIdx + 1;
    if (!headerLine) continue;

    const parts = headerLine.split(" ");
    const sha = parts[0] ?? "";
    if (parts[1] === "missing" || parts.length < 3) continue;
    const size = Number.parseInt(parts[2] ?? "", 10);
    if (!Number.isFinite(size) || size < 0 || pos + size > rawBatch.length) break;

    const blobBuf = rawBatch.subarray(pos, pos + size);
    pos += size;
    if (pos < rawBatch.length && rawBatch[pos] === 0x0d) pos++;
    if (pos < rawBatch.length && rawBatch[pos] === 0x0a) pos++;

    const text = bufferToUtf8IfText(blobBuf);
    if (text !== null) {
      blobContents.set(sha, text);
    }
  }

  const files: HistoricalFileEntry[] = [];
  for (const c of candidates) {
    const content = blobContents.get(c.blobSha);
    if (content === undefined) continue;
    files.push({ relPath: c.relPath, language: c.language, content });
  }

  return buildSnapshotArtifacts(repoDir, files);
}

export async function loadHistoricalRepoSnapshot(
  vdb: VaultDatabase,
  opts: { repoRoot?: string; branch?: string; commitSha?: string; resolved?: ResolvedRepoRef },
): Promise<HistoricalRepoSnapshot> {
  const resolved =
    opts.resolved ??
    (await resolveRepoRef(vdb.db, {
      repoRoot: opts.repoRoot,
      branch: opts.branch,
      commitSha: opts.commitSha,
    }));

  const cacheKey = `${resolved.repoKey}@${resolved.commitSha}`;

  if (resolved.kind === "git") {
    // A working-tree index may omit a tracked-but-deleted file or have a
    // lower file limit than the commit tree even when every surviving row is
    // tagged HEAD. An explicit ref must inspect the immutable tree instead.
    const cached = getCachedSnapshot(cacheKey);
    if (cached) {
      return { ...cached, ref: resolved.ref, useHeadIndex: false, coverage: "bounded_snapshot" };
    }

    const artifacts = loadGitSnapshotAtSha(resolved.repoKey, resolved.commitSha);
    const payload: CachedSnapshotPayload = {
      repoRoot: resolved.repoKey,
      commitSha: resolved.commitSha,
      source: "git",
      ...artifacts,
    };
    setCachedSnapshot(cacheKey, payload);
    return { ...payload, ref: resolved.ref, useHeadIndex: false, coverage: "bounded_snapshot" };
  }

  if (resolved.kind === "github" && resolved.gh) {
    // Explicit ref queries share the same immutable bounded snapshot, including
    // JSON and other text. A cached index can contain only a selected subset or
    // on-demand file rows without their symbols; a matching head SHA alone is
    // not proof of complete coverage.
    const cached = getCachedSnapshot(cacheKey);
    if (cached) {
      return { ...cached, ref: resolved.ref, useHeadIndex: false, coverage: "bounded_snapshot" };
    }

    let pending = pendingHistoricalSnapshots.get(cacheKey);
    if (!pending) {
      const gh = resolved.gh;
      pending = (async () => {
        const extracted = await fetchGitHubTarballAtSha(gh, resolved.commitSha);
        const codeFiles: HistoricalFileEntry[] = [];
        const otherTextFiles: HistoricalFileEntry[] = [];
        for (const entry of extracted) {
          const relPath = normalizeRemoteRelPath(entry.relPath);
          if (!relPath || hasSkippedDirSegment(relPath)) continue;
          const ext = path.extname(relPath).toLowerCase();
          const codeLang = EXT_TO_LANG[ext];
          if (codeLang && codeFiles.length >= DEFAULT_MAX_FILES) continue;
          if (!codeLang && otherTextFiles.length >= DEFAULT_MAX_FILES) continue;
          const text = bufferToUtf8IfText(entry.content);
          if (text === null) continue;
          if (codeLang) {
            codeFiles.push({ relPath, language: codeLang, content: text });
          } else {
            otherTextFiles.push({ relPath, language: "text", content: text });
          }
        }

        const artifacts = buildSnapshotArtifacts(resolved.repoKey, [...codeFiles, ...otherTextFiles]);
        const payload: CachedSnapshotPayload = {
          repoRoot: resolved.repoKey,
          commitSha: resolved.commitSha,
          source: "github",
          ...artifacts,
        };
        setCachedSnapshot(cacheKey, payload);
        return payload;
      })();
      pendingHistoricalSnapshots.set(cacheKey, pending);
    }
    let payload: CachedSnapshotPayload;
    try {
      payload = await pending;
    } finally {
      if (pendingHistoricalSnapshots.get(cacheKey) === pending) pendingHistoricalSnapshots.delete(cacheKey);
    }
    return { ...payload, ref: resolved.ref, useHeadIndex: false, coverage: "bounded_snapshot" };
  }

  // Remotely ingested (non-GitHub, non-local) repository
  if (resolved.matchesStoredHead && canUseGitHubHeadIndex(vdb.db, resolved.repoKey, resolved.commitSha)) {
    return {
      repoRoot: resolved.repoKey,
      commitSha: resolved.commitSha,
      ref: resolved.ref,
      source: "cache",
      useHeadIndex: true,
      coverage: "indexed_subset",
      files: [],
      symbols: [],
      deps: [],
    };
  }

  const revRows = vdb.db
    .prepare(
      `SELECT rel_path, language, content
       FROM code_file_revs
       WHERE repo_root = ? AND LOWER(commit_sha) = ?
       ORDER BY rel_path ASC`,
    )
    .all(resolved.repoKey, resolved.commitSha) as Array<{
    rel_path: string;
    language: string;
    content: string;
  }>;

  if (revRows.length === 0) {
    throw new Error(`Ref "${resolved.ref}" not found for repository "${resolved.repoKey}".`);
  }

  const files: HistoricalFileEntry[] = revRows.map((r) => ({
    relPath: r.rel_path,
    language: r.language,
    content: r.content,
  }));
  const artifacts = buildSnapshotArtifacts(resolved.repoKey, files);
  return {
    repoRoot: resolved.repoKey,
    commitSha: resolved.commitSha,
    ref: resolved.ref,
    source: "cache",
    useHeadIndex: false,
    coverage: "revision_cache",
    ...artifacts,
  };
}

function searchSnapshotSymbols(
  symbols: CodeSymbolRecord[],
  query: string,
  kind: string | undefined,
  limit: number,
): CodeSymbolRecord[] {
  const qLower = query.trim().toLowerCase();
  if (!qLower) return [];
  const kindLower = kind?.trim().toLowerCase() || undefined;
  const tokens = qLower.match(/[a-z0-9_]+/g) ?? [];

  const primary: Array<{ rank: number; sym: CodeSymbolRecord }> = [];
  const fallback: Array<{ hits: number; sym: CodeSymbolRecord }> = [];

  for (const s of symbols) {
    if (kindLower && s.kind.toLowerCase() !== kindLower) continue;
    const nameL = s.name.toLowerCase();
    const sigL = s.signature.toLowerCase();
    const pathL = s.relPath.toLowerCase();
    const hay = `${nameL} ${sigL} ${pathL} ${s.kind.toLowerCase()}`;

    if (nameL === qLower) primary.push({ rank: 0, sym: s });
    else if (nameL.startsWith(qLower)) primary.push({ rank: 1, sym: s });
    else if (nameL.includes(qLower)) primary.push({ rank: 2, sym: s });
    else if (sigL.includes(qLower)) primary.push({ rank: 3, sym: s });
    else if (tokens.length > 0 && tokens.every((t) => hay.includes(t))) primary.push({ rank: 4, sym: s });
    else if (pathL.includes(qLower)) primary.push({ rank: 5, sym: s });
    else if (tokens.length > 1) {
      const matchedTokens = tokens.filter((t) => hay.includes(t)).length;
      if (matchedTokens > 0) fallback.push({ hits: matchedTokens, sym: s });
    }
  }

  if (primary.length > 0) {
    primary.sort(
      (a, b) =>
        a.rank - b.rank ||
        a.sym.name.localeCompare(b.sym.name) ||
        a.sym.relPath.localeCompare(b.sym.relPath) ||
        a.sym.startLine - b.sym.startLine,
    );
    return primary.slice(0, limit).map((x) => x.sym);
  }

  fallback.sort(
    (a, b) =>
      b.hits - a.hits ||
      a.sym.name.localeCompare(b.sym.name) ||
      a.sym.relPath.localeCompare(b.sym.relPath) ||
      a.sym.startLine - b.sym.startLine,
  );
  return fallback.slice(0, limit).map((x) => x.sym);
}

function filterCommitsInMemory(
  commits: CodeCommitRecord[],
  query: string | undefined,
  file: string | undefined,
  limit: number,
): CodeCommitRecord[] {
  const fileNorm = file?.trim().replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase() ?? "";
  const byFile = fileNorm ? commits.filter((c) => matchesFileFilter(c.files, fileNorm)) : commits;
  const qLower = query?.trim().toLowerCase() ?? "";
  if (!qLower) return byFile.slice(0, limit);

  const tokens = qLower.match(/[a-z0-9_]+/g) ?? [];
  const primary: CodeCommitRecord[] = [];
  const fallback: CodeCommitRecord[] = [];

  for (const c of byFile) {
    const hay = `${c.subject}\n${c.files.join("\n")}\n${c.sha}`.toLowerCase();
    if (hay.includes(qLower) || (tokens.length > 0 && tokens.every((t) => hay.includes(t)))) {
      primary.push(c);
    } else if (tokens.length > 1 && tokens.some((t) => hay.includes(t))) {
      fallback.push(c);
    }
  }

  return (primary.length > 0 ? primary : fallback).slice(0, limit);
}

async function searchCodeSymbolsWithResolved(
  vdb: VaultDatabase,
  opts: SearchCodeSymbolsOptions,
  resolved: ResolvedRepoRef,
): Promise<{ repoRoot: string | null; commitSha: string | null; ref?: string; coverage: CodeSourceCoverage; items: CodeSymbolRecord[] }> {
  const limit = Math.max(1, Math.min(50, opts.limit ?? 15));
  const snap = await loadHistoricalRepoSnapshot(vdb, { resolved });
  if (snap.useHeadIndex) {
    const items = searchCodeSymbols(vdb.db, {
      query: opts.query,
      repoRoot: snap.repoRoot,
      kind: opts.kind,
      limit,
    });
    return { repoRoot: snap.repoRoot, commitSha: snap.commitSha, ref: snap.ref, coverage: snap.coverage, items };
  }
  const items = searchSnapshotSymbols(snap.symbols, opts.query, opts.kind, limit);
  return { repoRoot: snap.repoRoot, commitSha: snap.commitSha, ref: snap.ref, coverage: snap.coverage, items };
}

export async function searchCodeSymbolsAtRef(
  vdb: VaultDatabase,
  opts: SearchCodeSymbolsOptions & { branch?: string; commitSha?: string },
): Promise<{ repoRoot: string | null; commitSha: string | null; ref?: string; coverage: CodeSourceCoverage; items: CodeSymbolRecord[] }> {
  const requestedRef = extractRequestedRef(opts.repoRoot, opts.branch, opts.commitSha);
  if (!requestedRef) {
    const items = searchCodeSymbols(vdb.db, opts);
    const repoRoot =
      resolveStoredRepoKey(vdb.db, opts.repoRoot) ??
      (items.length > 0 && items.every((i) => i.repoRoot === items[0]!.repoRoot)
        ? items[0]!.repoRoot
        : null);
    return { repoRoot, commitSha: getCleanHeadForRepo(vdb.db, repoRoot), coverage: "indexed_subset", items };
  }

  const resolved = await resolveRepoRef(vdb.db, {
    repoRoot: opts.repoRoot,
    branch: opts.branch,
    commitSha: opts.commitSha,
  });
  return searchCodeSymbolsWithResolved(vdb, opts, resolved);
}

export async function getCodeDependenciesAtRef(
  vdb: VaultDatabase,
  opts: GetCodeDependenciesOptions & { branch?: string; commitSha?: string },
): Promise<CodeDependenciesResult & { commitSha: string | null; ref?: string; coverage: CodeSourceCoverage }> {
  const requestedRef = extractRequestedRef(opts.repoRoot, opts.branch, opts.commitSha);
  if (!requestedRef) {
    const res = getCodeDependencies(vdb.db, opts);
    return { ...res, commitSha: getCleanHeadForRepo(vdb.db, res.repoRoot || null), coverage: "indexed_subset" };
  }

  const snap = await loadHistoricalRepoSnapshot(vdb, {
    repoRoot: opts.repoRoot,
    branch: opts.branch,
    commitSha: opts.commitSha,
  });
  if (snap.useHeadIndex) {
    const res = getCodeDependencies(vdb.db, { file: opts.file, repoRoot: snap.repoRoot });
    return { ...res, commitSha: snap.commitSha, ref: snap.ref, coverage: snap.coverage };
  }

  const normFile = opts.file.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normFile) {
    return {
      file: "",
      fileFound: false,
      repoRoot: snap.repoRoot,
      imports: [],
      importedBy: [],
      commitSha: snap.commitSha,
      ref: snap.ref,
      coverage: snap.coverage,
    };
  }

  let matched = snap.files.find((f) => f.relPath === normFile);
  if (!matched) {
    const suffix = `/${normFile}`;
    matched = snap.files
      .filter((f) => f.relPath.endsWith(suffix))
      .sort((a, b) => a.relPath.length - b.relPath.length)[0];
  }
  if (!matched) {
    const lower = normFile.toLowerCase();
    const lowerSuffix = `/${lower}`;
    matched = snap.files
      .filter((f) => f.relPath.toLowerCase() === lower || f.relPath.toLowerCase().endsWith(lowerSuffix))
      .sort((a, b) => a.relPath.length - b.relPath.length)[0];
  }

  const resolvedFile = matched?.relPath ?? normFile;
  const imports = snap.deps
    .filter((d) => d.sourcePath === resolvedFile)
    .map((d) => ({ targetSpec: d.targetSpec, resolvedPath: d.resolvedPath }))
    .sort((a, b) => a.targetSpec.localeCompare(b.targetSpec));

  const importedBy = Array.from(
    new Set(snap.deps.filter((d) => d.resolvedPath === resolvedFile).map((d) => d.sourcePath)),
  ).sort((a, b) => a.localeCompare(b));

  return {
    file: resolvedFile,
    fileFound: Boolean(matched),
    repoRoot: snap.repoRoot,
    imports,
    importedBy,
    commitSha: snap.commitSha,
    ref: snap.ref,
    coverage: snap.coverage,
  };
}

async function findCodeCommitsWithResolved(
  vdb: VaultDatabase,
  opts: FindCodeCommitsOptions,
  resolved: ResolvedRepoRef,
): Promise<{ repoRoot: string | null; commitSha: string | null; ref?: string; historyScope: "pinned_ancestry" | "exact_cached_commit" | "indexed_history"; items: CodeCommitRecord[] }> {
  const limit = Math.max(1, Math.min(50, opts.limit ?? 15));

  if (resolved.kind === "git") {
    const fetchCount = Math.max(100, limit * 5);
    const { gitAvailable, commits } = readGitCommits(resolved.repoKey, fetchCount, resolved.commitSha);
    if (!gitAvailable) {
      throw new Error(`Unable to read git log at ${resolved.commitSha} in "${resolved.repoKey}".`);
    }
    const mapped: CodeCommitRecord[] = commits.map((c) => ({ repoRoot: resolved.repoKey, ...c }));
    const items = filterCommitsInMemory(mapped, opts.query, opts.file, limit);
    return { repoRoot: resolved.repoKey, commitSha: resolved.commitSha, ref: resolved.ref, historyScope: "pinned_ancestry", items };
  }

  if (resolved.kind === "github" && resolved.gh) {
    // code_commits is an accumulation of prior indexing runs, potentially
    // including commits on another branch. Timestamp ordering is not ancestry.
    const fetched = await fetchGitHubCommitsAtSha(resolved.gh, resolved.commitSha, {
      limit: Math.max(50, limit * 4),
    });
    const mapped: CodeCommitRecord[] = fetched.map((c) => ({ repoRoot: resolved.repoKey, ...c }));
    const items = filterCommitsInMemory(mapped, opts.query, opts.file, limit);
    return { repoRoot: resolved.repoKey, commitSha: resolved.commitSha, ref: resolved.ref, historyScope: "pinned_ancestry", items };
  }

  // Remote ingestion carries SHA and timestamp, but not a parent graph.
  // Never claim unrelated or unknown ancestors are part of the requested commit.
  const row = vdb.db
    .prepare(
      `SELECT repo_root, sha, short_sha, author, committed_at, subject, files_json
       FROM code_commits WHERE repo_root = ? AND LOWER(sha) = ? LIMIT 1`,
    )
    .get(resolved.repoKey, resolved.commitSha) as RawCommitRow | undefined;
  const items = filterCommitsInMemory(row ? [mapCommitRow(row)] : [], opts.query, opts.file, limit);
  return { repoRoot: resolved.repoKey, commitSha: resolved.commitSha, ref: resolved.ref, historyScope: "exact_cached_commit", items };

}

export async function findCodeCommitsAtRef(
  vdb: VaultDatabase,
  opts: FindCodeCommitsOptions & { branch?: string; commitSha?: string },
): Promise<{ repoRoot: string | null; commitSha: string | null; ref?: string; historyScope: "pinned_ancestry" | "exact_cached_commit" | "indexed_history"; items: CodeCommitRecord[] }> {
  const requestedRef = extractRequestedRef(opts.repoRoot, opts.branch, opts.commitSha);
  if (!requestedRef) {
    const items = findCodeCommits(vdb.db, opts);
    const repoRoot =
      resolveStoredRepoKey(vdb.db, opts.repoRoot) ??
      (items.length > 0 && items.every((i) => i.repoRoot === items[0]!.repoRoot)
        ? items[0]!.repoRoot
        : null);
    return { repoRoot, commitSha: getCleanHeadForRepo(vdb.db, repoRoot), historyScope: "indexed_history", items };
  }

  const resolved = await resolveRepoRef(vdb.db, {
    repoRoot: opts.repoRoot,
    branch: opts.branch,
    commitSha: opts.commitSha,
    includeCommitsTable: true,
  });
  return findCodeCommitsWithResolved(vdb, opts, resolved);
}

export async function blameFixAtRef(
  vdb: VaultDatabase,
  opts: BlameFixOptions & { branch?: string; commitSha?: string },
): Promise<BlameFixResult & { commitSha: string | null; ref?: string }> {
  const requestedRef = extractRequestedRef(opts.repoRoot, opts.branch, opts.commitSha);
  if (!requestedRef) {
    const res = blameFix(vdb.db, opts);
    return { ...res, commitSha: getCleanHeadForRepo(vdb.db, res.repoRoot) };
  }

  const resolved = await resolveRepoRef(vdb.db, {
    repoRoot: opts.repoRoot,
    branch: opts.branch,
    commitSha: opts.commitSha,
  });

  const query = opts.query.trim();
  const limit = Math.max(1, Math.min(30, opts.limit ?? 8));
  if (!query) {
    return {
      query: "",
      repoRoot: resolved.repoKey,
      commitSha: resolved.commitSha,
      ref: resolved.ref,
      commits: [],
      symbols: [],
      notes: [],
    };
  }

  const [commitRes, symRes] = await Promise.all([
    findCodeCommitsWithResolved(
      vdb,
      { query, repoRoot: resolved.repoKey, limit: Math.min(50, limit * 3) },
      resolved,
    ),
    searchCodeSymbolsWithResolved(vdb, { query, repoRoot: resolved.repoKey, limit }, resolved),
  ]);

  const fixCommits: CodeCommitRecord[] = [];
  const otherCommits: CodeCommitRecord[] = [];
  for (const c of commitRes.items) {
    if (FIX_COMMIT_RE.test(c.subject)) fixCommits.push(c);
    else otherCommits.push(c);
  }
  const commits = [...fixCommits, ...otherCommits].slice(0, limit);

  const noteSearch = searchVaultNotes(vdb.db, { query, limit: 5 });
  const notes = noteSearch.hits.map((h) => ({
    id: h.note.id,
    title: h.note.title,
    type: h.note.type,
    tldr: h.note.tldr,
    updatedAt: h.note.updatedAt,
    path: h.note.path,
  }));

  return {
    query,
    repoRoot: resolved.repoKey,
    commitSha: resolved.commitSha,
    ref: resolved.ref,
    commits,
    symbols: symRes.items,
    notes,
  };
}
