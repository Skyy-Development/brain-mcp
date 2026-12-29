import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { atomicWriteFileSync, sha256 } from "../core/fs-atomic.js";
import { slugify } from "../core/parser.js";
import { applySecretPolicy, assertInsideVault, SecurityError } from "../core/security.js";
import { estimateTokens, truncateToTokenBudget } from "../core/tokens.js";
import type { SecretPolicy } from "../core/types.js";
import {
  assertSafeIngestPath,
  extractRequestedRef,
  loadHistoricalRepoSnapshot,
  resolveLocalGitRefSha,
  resolveRepoRef,
  resolveStoredRepoKey,
} from "./code-memory.js";
import type { VaultDatabase } from "./db.js";
import {
  fetchGitHubFileContent,
  fetchGitHubRepoTree,
  parseGitHubRepo,
  resolveGitHubRefSha,
} from "./github.js";

export const WORKBENCH_KINDS = ["tool", "script", "patch", "prompt", "spec", "snippet"] as const;
export type WorkbenchKind = (typeof WORKBENCH_KINDS)[number];

const MAX_READ_BYTES = 512 * 1024;
const MAX_PUBLISH_BYTES = 256 * 1024;
const DEFAULT_LINE_WINDOW = 200;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

export interface RepoFileListing {
  repoRoot: string;
  source: "cache" | "github" | "git";
  commitSha: string | null;
  ref?: string;
  files: Array<{
    path: string;
    language: string;
    lineCount: number;
    hasContent: boolean;
  }>;
  total: number;
  truncated: boolean;
}

export interface RepoFileReadResult {
  repoRoot: string;
  file: string;
  source: "cache" | "github" | "git" | "disk";
  commitSha: string;
  ref?: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  redactedSecrets: number;
  truncated: boolean;
  content: string;
  tokensServed: number;
}

export interface RepoGrepMatch {
  repoRoot: string;
  file: string;
  commitSha: string | null;
  line: number;
  snippet: string;
}

export interface WorkbenchItemRecord {
  id: string;
  name: string;
  kind: WorkbenchKind;
  language: string;
  targetRepo: string | null;
  targetPath: string | null;
  forAgent: string;
  author: string;
  summary: string;
  content: string;
  contentHash: string;
  rev: number;
  tags: string[];
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublishWorkbenchResult {
  record: WorkbenchItemRecord;
  created: boolean;
  mirrorPath: string | null;
  warnings: string[];
}

export interface WorkbenchSummary {
  activeCount: number;
  items: Array<{
    id: string;
    name: string;
    kind: WorkbenchKind;
    language: string;
    targetRepo: string | null;
    forAgent: string;
    author: string;
    summary: string;
    rev: number;
    updatedAt: string;
  }>;
}

function getDefaultIndexedRepo(db: DatabaseSync): string | undefined {
  const row = db
    .prepare("SELECT repo_root FROM code_files ORDER BY indexed_at DESC LIMIT 1")
    .get() as { repo_root?: string } | undefined;
  return row?.repo_root;
}

function getStoredCodeHead(db: DatabaseSync, repoKey: string): string | undefined {
  const row = db
    .prepare("SELECT value FROM meta WHERE key = ? LIMIT 1")
    .get(`code_head:${repoKey}`) as { value?: string } | undefined;
  return row?.value?.trim() || undefined;
}

function readLocalGitFileAtSha(
  repoDir: string,
  sha: string,
  relPath: string,
  refLabel: string,
): string {
  let buf: Buffer;
  try {
    buf = execFileSync("git", ["show", `${sha}:./${relPath}`], {
      cwd: repoDir,
      maxBuffer: MAX_READ_BYTES + 65_536,
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch {
    throw new Error(`File "${relPath}" not found at commit ${sha} (ref "${refLabel}") in "${repoDir}".`);
  }
  if (buf.length > MAX_READ_BYTES) {
    throw new Error(`File "${relPath}" exceeds ${Math.round(MAX_READ_BYTES / 1024)} KiB limit.`);
  }
  if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) {
    throw new Error(`Binary file "${relPath}" cannot be read as text.`);
  }
  return buf.toString("utf8");
}

function listLocalGitFilesAtSha(
  repoDir: string,
  sha: string,
  prefix: string,
  limit: number,
): { paths: string[]; total: number; truncated: boolean } {
  const out = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", sha], {
    cwd: repoDir,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 10_000,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const all = out
    .split("\0")
    .filter((p) => Boolean(p) && (!prefix || p.startsWith(prefix)));
  return {
    paths: all.slice(0, limit),
    total: all.length,
    truncated: all.length > limit,
  };
}

function cacheFileRev(
  vdb: VaultDatabase,
  repoKey: string,
  commitSha: string,
  relPath: string,
  content: string,
): void {
  const normSha = commitSha.trim().toLowerCase();
  if (!normSha) return;
  const nowIso = new Date().toISOString();
  const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;
  const hash = sha256(content);
  const lang = detectLangFromPath(relPath);
  try {
    vdb.withTransaction(() => {
      vdb.db
        .prepare(
          `INSERT INTO code_file_revs (repo_root, commit_sha, rel_path, language, content_hash, line_count, fetched_at, content)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(repo_root, commit_sha, rel_path) DO UPDATE SET
             language = excluded.language,
             content_hash = excluded.content_hash,
             line_count = excluded.line_count,
             fetched_at = excluded.fetched_at,
             content = excluded.content`,
        )
        .run(repoKey, normSha, relPath, lang, hash, lineCount, nowIso, content);
    });
  } catch {
    // non-fatal cache write
  }
}

function cacheHeadFile(
  vdb: VaultDatabase,
  repoKey: string,
  commitSha: string | null,
  relPath: string,
  content: string,
): void {
  const normSha = commitSha?.trim().toLowerCase() || null;
  const nowIso = new Date().toISOString();
  const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;
  const hash = sha256(content);
  const lang = detectLangFromPath(relPath);
  try {
    vdb.withTransaction(() => {
      vdb.db
        .prepare(
          `INSERT INTO code_files (repo_root, rel_path, language, content_hash, line_count, indexed_at, content, commit_sha)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(repo_root, rel_path) DO UPDATE SET
             content_hash = excluded.content_hash,
             line_count = excluded.line_count,
             indexed_at = excluded.indexed_at,
             content = excluded.content,
             commit_sha = excluded.commit_sha`,
        )
        .run(repoKey, relPath, lang, hash, lineCount, nowIso, content, normSha);
    });
  } catch {
    // non-fatal cache write
  }
}

function detectLangFromPath(relPath: string): string {
  const ext = path.extname(relPath).toLowerCase();
  const map: Record<string, string> = {
    ".ts": "typescript",
    ".tsx": "typescript",
    ".js": "javascript",
    ".jsx": "javascript",
    ".mjs": "javascript",
    ".py": "python",
    ".rs": "rust",
    ".go": "go",
    ".java": "java",
    ".kt": "kotlin",
    ".c": "c",
    ".h": "c",
    ".cpp": "cpp",
    ".json": "json",
    ".md": "markdown",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".toml": "toml",
    ".sql": "sql",
    ".sh": "bash",
    ".glsl": "glsl",
    ".wgsl": "wgsl",
  };
  return map[ext] ?? "text";
}

function formatLineSlice(
  rawText: string,
  opts?: { startLine?: number; endLine?: number; maxTokens?: number },
): {
  totalLines: number;
  startLine: number;
  endLine: number;
  text: string;
  truncated: boolean;
  tokensServed: number;
} {
  const lines = rawText.split(/\r?\n/);
  const totalLines = lines.length;
  const startLine = Math.max(1, Math.min(totalLines, opts?.startLine ?? 1));
  const requestedEnd =
    opts?.endLine !== undefined
      ? opts.endLine
      : Math.min(totalLines, startLine + DEFAULT_LINE_WINDOW - 1);
  const endLine = Math.max(startLine, Math.min(totalLines, requestedEnd));

  const numbered: string[] = [];
  for (let i = startLine; i <= endLine; i++) {
    numbered.push(`${String(i).padStart(4, " ")} | ${lines[i - 1] ?? ""}`);
  }
  const budget = Math.max(150, Math.min(6000, opts?.maxTokens ?? 1400));
  const TRUNC_PLACEHOLDER = "pass start_line=999999 to read more";
  const bounded = truncateToTokenBudget(numbered.join("\n"), budget, TRUNC_PLACEHOLDER);

  let actualEndLine = endLine;
  let finalText = bounded.text;
  let tokensServed = bounded.keptTokens;

  if (bounded.truncated) {
    const noticeIdx = bounded.text.lastIndexOf("\n...[truncated:");
    const bodyPart = noticeIdx >= 0 ? bounded.text.slice(0, noticeIdx) : bounded.text;
    const noticePart = noticeIdx >= 0 ? bounded.text.slice(noticeIdx) : "";
    const bodyLines = bodyPart.split("\n");
    let lastKept = startLine;
    for (let k = bodyLines.length - 1; k >= 0; k--) {
      const m = /^\s*(\d+)\s*\|/.exec(bodyLines[k] ?? "");
      if (m?.[1]) {
        lastKept = Number.parseInt(m[1], 10);
        break;
      }
    }
    actualEndLine = Math.max(startLine, Math.min(endLine, lastKept));
    const nextHint =
      actualEndLine < totalLines
        ? `pass start_line=${actualEndLine + 1} to read more`
        : "increase max_tokens to read more";
    if (noticePart) {
      finalText = bodyPart + noticePart.replace(TRUNC_PLACEHOLDER, nextHint);
      tokensServed = estimateTokens(finalText);
    }
  }

  return {
    totalLines,
    startLine,
    endLine: actualEndLine,
    text: finalText,
    truncated: bounded.truncated || actualEndLine < totalLines,
    tokensServed,
  };
}

/**
 * Lists files in an indexed repository or at a specific branch/commit SHA.
 * Never returns cached HEAD files when an explicit ref does not match the indexed commit.
 */
export async function listRepoFiles(
  vdb: VaultDatabase,
  opts?: { repoRoot?: string; branch?: string; commitSha?: string; prefix?: string; limit?: number },
): Promise<RepoFileListing> {
  const db = vdb.db;
  const limit = Math.max(1, Math.min(500, opts?.limit ?? 150));
  const prefix = (opts?.prefix ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "");

  const ghFromArg = opts?.repoRoot ? parseGitHubRepo(opts.repoRoot) : null;
  const requestedRef =
    (opts?.commitSha?.trim() || opts?.branch?.trim() || ghFromArg?.branchFromUrl || "") || undefined;

  const resolvedKey = resolveStoredRepoKey(db, opts?.repoRoot) ?? getDefaultIndexedRepo(db);
  const gh = ghFromArg ?? (resolvedKey ? parseGitHubRepo(resolvedKey) : null);
  const storedHead = resolvedKey ? getStoredCodeHead(db, resolvedKey)?.toLowerCase() : undefined;

  const isLocal = Boolean(resolvedKey && path.isAbsolute(resolvedKey));
  const canUseHeadCache =
    !requestedRef ||
    Boolean(
      !isLocal &&
        storedHead &&
        FULL_SHA_RE.test(requestedRef) &&
        requestedRef.toLowerCase() === storedHead,
    );

  if (resolvedKey && canUseHeadCache) {
    const likePrefix = prefix ? `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
    const rows = (
      likePrefix
        ? db
            .prepare(
              `SELECT rel_path, language, line_count, content IS NOT NULL AS has_content, commit_sha
               FROM code_files
               WHERE repo_root = ? AND rel_path LIKE ? ESCAPE '\\'
               ORDER BY rel_path ASC
               LIMIT ?`,
            )
            .all(resolvedKey, likePrefix, limit + 1)
        : db
            .prepare(
              `SELECT rel_path, language, line_count, content IS NOT NULL AS has_content, commit_sha
               FROM code_files
               WHERE repo_root = ?
               ORDER BY rel_path ASC
               LIMIT ?`,
            )
            .all(resolvedKey, limit + 1)
    ) as Array<{
      rel_path: string;
      language: string;
      line_count: number;
      has_content: number;
      commit_sha: string | null;
    }>;

    if (rows.length > 0) {
      const truncated = rows.length > limit;
      const slice = rows.slice(0, limit);
      const countRow = (
        likePrefix
          ? db
              .prepare("SELECT COUNT(*) AS cnt, COUNT(commit_sha) AS pinned FROM code_files WHERE repo_root = ? AND rel_path LIKE ? ESCAPE '\\'")
              .get(resolvedKey, likePrefix)
          : db.prepare("SELECT COUNT(*) AS cnt, COUNT(commit_sha) AS pinned FROM code_files WHERE repo_root = ?").get(resolvedKey)
      ) as { cnt: number; pinned: number };

      const rowSha = slice.find((r) => r.commit_sha)?.commit_sha?.trim().toLowerCase() ?? null;
      return {
        repoRoot: resolvedKey,
        source: "cache",
        commitSha: isLocal && countRow.pinned < countRow.cnt ? "working-tree" : storedHead ?? rowSha,
        ref: requestedRef,
        files: slice.map((r) => ({
          path: r.rel_path,
          language: r.language,
          lineCount: r.line_count,
          hasContent: Boolean(r.has_content),
        })),
        total: countRow.cnt,
        truncated,
      };
    }
  }

  // GitHub repo tree pinned to exact resolved commit SHA
  if (gh) {
    const tree = await fetchGitHubRepoTree(gh, { ref: requestedRef, prefix, limit });
    return {
      repoRoot: gh.canonicalUrl,
      source: "github",
      commitSha: tree.commitSha,
      ref: tree.ref,
      files: tree.paths.map((p) => ({
        path: p,
        language: detectLangFromPath(p),
        lineCount: 0,
        hasContent: false,
      })),
      total: tree.paths.length,
      truncated: tree.truncated,
    };
  }

  // Local Git repo tree at explicit ref
  if (resolvedKey && isLocal && fs.existsSync(resolvedKey) && fs.statSync(resolvedKey).isDirectory()) {
    const targetRef = requestedRef ?? "HEAD";
    const resolvedSha = resolveLocalGitRefSha(resolvedKey, targetRef);
    const listed = listLocalGitFilesAtSha(resolvedKey, resolvedSha, prefix, limit);
    return {
      repoRoot: resolvedKey,
      source: "git",
      commitSha: resolvedSha,
      ref: requestedRef,
      files: listed.paths.map((p) => ({
        path: p,
        language: detectLangFromPath(p),
        lineCount: 0,
        hasContent: false,
      })),
      total: listed.total,
      truncated: listed.truncated,
    };
  }

  // Remote-ingested repo with explicit ref: check code_file_revs (never fall back to different commit)
  if (resolvedKey && requestedRef) {
    const normReq = requestedRef.toLowerCase();
    const likePrefix = prefix ? `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
    const revRows = (
      likePrefix
        ? db
            .prepare(
              `SELECT rel_path, language, line_count, commit_sha
               FROM code_file_revs
               WHERE repo_root = ? AND LOWER(commit_sha) = ? AND rel_path LIKE ? ESCAPE '\\'
               ORDER BY rel_path ASC
               LIMIT ?`,
            )
            .all(resolvedKey, normReq, likePrefix, limit + 1)
        : db
            .prepare(
              `SELECT rel_path, language, line_count, commit_sha
               FROM code_file_revs
               WHERE repo_root = ? AND LOWER(commit_sha) = ?
               ORDER BY rel_path ASC
               LIMIT ?`,
            )
            .all(resolvedKey, normReq, limit + 1)
    ) as Array<{ rel_path: string; language: string; line_count: number; commit_sha: string }>;

    if (revRows.length > 0) {
      const truncated = revRows.length > limit;
      const slice = revRows.slice(0, limit);
      const countRow = (
        likePrefix
          ? db
              .prepare(
                "SELECT COUNT(*) AS cnt FROM code_file_revs WHERE repo_root = ? AND LOWER(commit_sha) = ? AND rel_path LIKE ? ESCAPE '\\'",
              )
              .get(resolvedKey, normReq, likePrefix)
          : db
              .prepare("SELECT COUNT(*) AS cnt FROM code_file_revs WHERE repo_root = ? AND LOWER(commit_sha) = ?")
              .get(resolvedKey, normReq)
      ) as { cnt: number };

      return {
        repoRoot: resolvedKey,
        source: "cache",
        commitSha: slice[0]?.commit_sha.toLowerCase() ?? normReq,
        ref: requestedRef,
        files: slice.map((r) => ({
          path: r.rel_path,
          language: r.language,
          lineCount: r.line_count,
          hasContent: true,
        })),
        total: countRow.cnt,
        truncated,
      };
    }

    throw new Error(
      `Ref "${requestedRef}" not found in cached repository "${resolvedKey}". Pass a GitHub URL or index/ingest that commit first.`,
    );
  }

  throw new Error(
    `No indexed repository found${opts?.repoRoot ? ` for "${opts.repoRoot}"` : ""}. Pass a GitHub URL (https://github.com/owner/repo) or run vault_code(action="index_repo") first.`,
  );
}

/**
 * Commit-aware repository file reader for agents without direct GitHub/filesystem access.
 * Keys caches by (repo_root, resolved commit_sha, rel_path), never silently falls back to HEAD
 * when an explicit branch/commit_sha is requested, and always redacts detected secrets.
 */
export async function readRepoFile(
  vdb: VaultDatabase,
  opts: {
    repoRoot?: string;
    file: string;
    branch?: string;
    commitSha?: string;
    startLine?: number;
    endLine?: number;
    maxTokens?: number;
  },
): Promise<RepoFileReadResult> {
  const relPath = assertSafeIngestPath(opts.file);
  const db = vdb.db;

  const ghFromArg = opts.repoRoot ? parseGitHubRepo(opts.repoRoot) : null;
  const requestedRef =
    (opts.commitSha?.trim() || opts.branch?.trim() || ghFromArg?.branchFromUrl || "") || undefined;

  let repoKey = resolveStoredRepoKey(db, opts.repoRoot);
  if (!repoKey) {
    const ownerRow = db
      .prepare("SELECT repo_root FROM code_files WHERE rel_path = ? ORDER BY indexed_at DESC LIMIT 1")
      .get(relPath) as { repo_root?: string } | undefined;
    repoKey = ownerRow?.repo_root ?? getDefaultIndexedRepo(db);
  }

  const gh = ghFromArg ?? (repoKey ? parseGitHubRepo(repoKey) : null);

  let rawContent: string | null = null;
  let source: "cache" | "github" | "git" | "disk" = "cache";
  let commitSha = "";
  let resolvedRef: string | undefined;

  if (gh) {
    // Case A — GitHub repository
    repoKey = gh.canonicalUrl;
    if (requestedRef) {
      let resolvedSha: string;
      if (FULL_SHA_RE.test(requestedRef)) {
        resolvedSha = requestedRef.toLowerCase();
      } else {
        const resolved = await resolveGitHubRefSha(gh, requestedRef);
        resolvedSha = resolved.commitSha;
      }

      const revRow = db
        .prepare(
          "SELECT content FROM code_file_revs WHERE repo_root = ? AND LOWER(commit_sha) = ? AND rel_path = ? LIMIT 1",
        )
        .get(repoKey, resolvedSha, relPath) as { content: string } | undefined;

      if (revRow) {
        rawContent = revRow.content;
        source = "cache";
        commitSha = resolvedSha;
        resolvedRef = requestedRef;
      } else {
        const headRow = db
          .prepare(
            "SELECT content FROM code_files WHERE repo_root = ? AND rel_path = ? AND LOWER(commit_sha) = ? AND content IS NOT NULL LIMIT 1",
          )
          .get(repoKey, relPath, resolvedSha) as { content: string } | undefined;

        if (headRow) {
          rawContent = headRow.content;
          source = "cache";
          commitSha = resolvedSha;
          resolvedRef = requestedRef;
        } else {
          const fetched = await fetchGitHubFileContent(gh, relPath, { ref: resolvedSha });
          rawContent = fetched.content;
          source = "github";
          commitSha = fetched.commitSha;
          resolvedRef = requestedRef;
          // Store ONLY in code_file_revs — never overwrite code_files (HEAD) with an older/different revision
          cacheFileRev(vdb, repoKey, commitSha, relPath, rawContent);
        }
      }
    } else {
      const storedHead = getStoredCodeHead(db, repoKey)?.toLowerCase();
      const headRow = db
        .prepare("SELECT content, commit_sha FROM code_files WHERE repo_root = ? AND rel_path = ? LIMIT 1")
        .get(repoKey, relPath) as { content: string | null; commit_sha: string | null } | undefined;
      const rowSha = headRow?.commit_sha?.trim().toLowerCase() || storedHead;

      if (headRow?.content !== null && headRow?.content !== undefined && rowSha) {
        rawContent = headRow.content;
        source = "cache";
        commitSha = rowSha;
      } else {
        let targetSha: string;
        let targetRef: string | undefined;
        if (storedHead && FULL_SHA_RE.test(storedHead)) {
          targetSha = storedHead;
        } else {
          const resolved = await resolveGitHubRefSha(gh, storedHead);
          targetSha = resolved.commitSha;
          targetRef = resolved.ref;
        }

        const revRow = db
          .prepare(
            "SELECT content FROM code_file_revs WHERE repo_root = ? AND LOWER(commit_sha) = ? AND rel_path = ? LIMIT 1",
          )
          .get(repoKey, targetSha, relPath) as { content: string } | undefined;

        if (revRow) {
          rawContent = revRow.content;
          source = "cache";
          commitSha = targetSha;
          resolvedRef = targetRef;
        } else {
          const fetched = await fetchGitHubFileContent(gh, relPath, { ref: targetSha });
          rawContent = fetched.content;
          source = "github";
          commitSha = fetched.commitSha;
          resolvedRef = targetRef ?? fetched.ref;
          cacheFileRev(vdb, repoKey, commitSha, relPath, rawContent);
          if (!storedHead || storedHead === commitSha) {
            cacheHeadFile(vdb, repoKey, commitSha, relPath, rawContent);
          }
        }
      }
    }
  } else if (repoKey && path.isAbsolute(repoKey) && fs.existsSync(repoKey) && fs.statSync(repoKey).isDirectory()) {
    // Case B — Local Git / Disk repository
    if (requestedRef) {
      const resolvedSha = resolveLocalGitRefSha(repoKey, requestedRef);
      // Older local indexes sometimes cached uncommitted changes under
      // HEAD. For an explicit local ref always consult the Git object.
      rawContent = readLocalGitFileAtSha(repoKey, resolvedSha, relPath, requestedRef);
      source = "git";
      commitSha = resolvedSha;
      resolvedRef = requestedRef;
      cacheFileRev(vdb, repoKey, resolvedSha, relPath, rawContent);
    } else {
      const headRow = db
        .prepare("SELECT content, commit_sha FROM code_files WHERE repo_root = ? AND rel_path = ? LIMIT 1")
        .get(repoKey, relPath) as { content: string | null; commit_sha: string | null } | undefined;

      if (headRow?.content !== null && headRow?.content !== undefined) {
        rawContent = headRow.content;
        source = "cache";
        commitSha = headRow.commit_sha?.trim().toLowerCase() || "working-tree";
      } else {
        const resolvedRoot = fs.realpathSync(repoKey);
        const candidate = path.resolve(resolvedRoot, relPath);
        const rel = path.relative(resolvedRoot, candidate);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
          throw new SecurityError("PATH_TRAVERSAL", `Refused file path outside repository root: "${relPath}".`);
        }
        if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
          throw new Error(`File "${relPath}" not found in repository "${repoKey}".`);
        }
        const realCandidate = fs.realpathSync(candidate);
        const realRel = path.relative(resolvedRoot, realCandidate);
        if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
          throw new SecurityError("SYMLINK_ESCAPE", `Refused symlink escaping repository root: "${relPath}".`);
        }
        const buf = fs.readFileSync(realCandidate);
        if (buf.length > MAX_READ_BYTES) {
          throw new Error(`File "${relPath}" exceeds ${Math.round(MAX_READ_BYTES / 1024)} KiB limit.`);
        }
        if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) {
          throw new Error(`Binary file "${relPath}" cannot be read as text.`);
        }
        rawContent = buf.toString("utf8");
        source = "disk";
        commitSha = "working-tree";
        // Only the indexer writes local code_files. A read has not
        // extracted symbols or dependencies and cannot mark the hash indexed.
      }
    }
  } else if (repoKey) {
    // Case C — Remotely ingested (non-GitHub, non-local-disk) repository
    if (requestedRef) {
      const normReq = requestedRef.toLowerCase();
      const revRow = db
        .prepare(
          "SELECT content, commit_sha FROM code_file_revs WHERE repo_root = ? AND LOWER(commit_sha) = ? AND rel_path = ? LIMIT 1",
        )
        .get(repoKey, normReq, relPath) as { content: string; commit_sha: string } | undefined;

      if (revRow) {
        rawContent = revRow.content;
        source = "cache";
        commitSha = revRow.commit_sha.toLowerCase();
        resolvedRef = requestedRef;
      } else {
        const headRow = db
          .prepare(
            "SELECT content, commit_sha FROM code_files WHERE repo_root = ? AND rel_path = ? AND LOWER(commit_sha) = ? AND content IS NOT NULL LIMIT 1",
          )
          .get(repoKey, relPath, normReq) as { content: string; commit_sha: string } | undefined;

        if (headRow) {
          rawContent = headRow.content;
          source = "cache";
          commitSha = headRow.commit_sha.toLowerCase();
          resolvedRef = requestedRef;
        } else {
          throw new Error(
            `File "${relPath}" at ref "${requestedRef}" is not cached in the Brain for "${repoKey}".`,
          );
        }
      }
    } else {
      const headRow = db
        .prepare("SELECT content, commit_sha FROM code_files WHERE repo_root = ? AND rel_path = ? LIMIT 1")
        .get(repoKey, relPath) as { content: string | null; commit_sha: string | null } | undefined;

      if (headRow?.content !== null && headRow?.content !== undefined) {
        rawContent = headRow.content;
        source = "cache";
        commitSha =
          headRow.commit_sha?.trim().toLowerCase() ||
          getStoredCodeHead(db, repoKey)?.toLowerCase() ||
          "unknown";
      } else {
        throw new Error(
          `File "${relPath}" is not cached in the Brain. Pass repo_root="https://github.com/owner/repo" or re-index the repo via vault_code.`,
        );
      }
    }
  } else {
    throw new Error(
      `File "${relPath}" is not cached in the Brain. Pass repo_root="https://github.com/owner/repo" or re-index the repo via vault_code.`,
    );
  }

  // Always redact secrets before returning source code to remote/unprivileged agents
  const guarded = applySecretPolicy(rawContent, "redact");
  const slice = formatLineSlice(guarded.content, {
    startLine: opts.startLine,
    endLine: opts.endLine,
    maxTokens: opts.maxTokens,
  });

  return {
    repoRoot: repoKey ?? "",
    file: relPath,
    source,
    commitSha,
    ref: resolvedRef,
    totalLines: slice.totalLines,
    startLine: slice.startLine,
    endLine: slice.endLine,
    redactedSecrets: guarded.findings.length,
    truncated: slice.truncated,
    content: slice.text,
    tokensServed: slice.tokensServed,
  };
}

/**
 * Fast literal search across cached repository file contents (safe against ReDoS).
 */
export function grepRepoFiles(
  db: DatabaseSync,
  opts: { query: string; repoRoot?: string; prefix?: string; limit?: number },
): RepoGrepMatch[] {
  const needle = opts.query.trim().toLowerCase();
  if (!needle) return [];

  const limit = Math.max(1, Math.min(60, opts.limit ?? 25));
  const repoKey = resolveStoredRepoKey(db, opts.repoRoot);
  const prefix = (opts.prefix ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "");

  const clauses = ["content IS NOT NULL", "LOWER(content) LIKE ? ESCAPE '\\'"];
  const params: Array<string | number> = [`%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`];
  if (repoKey) {
    clauses.push("repo_root = ?");
    params.push(repoKey);
  }
  if (prefix) {
    clauses.push("rel_path LIKE ? ESCAPE '\\'");
    params.push(`${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  }

  const rows = db
    .prepare(
      `SELECT repo_root, rel_path, content, commit_sha
       FROM code_files
       WHERE ${clauses.join(" AND ")}
       ORDER BY rel_path ASC
       LIMIT 100`,
    )
    .all(...params) as Array<{
    repo_root: string;
    rel_path: string;
    content: string;
    commit_sha: string | null;
  }>;

  const headCache = new Map<string, string | null>();
  const resolveRowSha = (r: { repo_root: string; commit_sha: string | null }): string | null => {
    const own = r.commit_sha?.trim().toLowerCase();
    if (own) return own;
    if (path.isAbsolute(r.repo_root)) return null;
    if (!headCache.has(r.repo_root)) {
      headCache.set(r.repo_root, getStoredCodeHead(db, r.repo_root)?.toLowerCase() ?? null);
    }
    return headCache.get(r.repo_root) ?? null;
  };

  const matches: RepoGrepMatch[] = [];
  for (const r of rows) {
    const rowSha = resolveRowSha(r);
    const lines = r.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i] ?? "";
      if (lineText.toLowerCase().includes(needle)) {
        const safeLine = applySecretPolicy(lineText.trim(), "redact").content;
        matches.push({
          repoRoot: r.repo_root,
          file: r.rel_path,
          commitSha: rowSha,
          line: i + 1,
          snippet: safeLine.length > 180 ? `${safeLine.slice(0, 177)}…` : safeLine,
        });
        if (matches.length >= limit) return matches;
      }
    }
  }
  return matches;
}

function formatGrepSnippet(rawLine: string): string {
  const safeLine = applySecretPolicy(rawLine.trim(), "redact").content;
  return safeLine.length > 180 ? `${safeLine.slice(0, 177)}…` : safeLine;
}

function grepTextRows(
  rows: Array<{ relPath: string; content: string }>,
  repoRoot: string,
  commitSha: string,
  needleLower: string,
  limit: number,
): RepoGrepMatch[] {
  const matches: RepoGrepMatch[] = [];
  for (const r of rows) {
    const lines = r.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i] ?? "";
      if (lineText.toLowerCase().includes(needleLower)) {
        matches.push({
          repoRoot,
          file: r.relPath,
          commitSha,
          line: i + 1,
          snippet: formatGrepSnippet(lineText),
        });
        if (matches.length >= limit) return matches;
      }
    }
  }
  return matches;
}

function grepLocalGitAtSha(
  repoDir: string,
  resolvedSha: string,
  needle: string,
  prefix: string,
  limit: number,
): RepoGrepMatch[] {
  if (/[\0\r\n]/.test(needle)) return [];
  if (prefix && (/[\0\r\n]/.test(prefix) || prefix.startsWith(":") || prefix.split("/").includes(".."))) {
    throw new SecurityError("PATH_TRAVERSAL", `Rejected unsafe grep prefix "${prefix}".`);
  }

  const args = [
    "grep",
    "-n",
    "-I",
    "-F",
    "-i",
    "-z",
    `--max-count=${limit}`,
    "-e",
    needle,
    resolvedSha,
    ...(prefix ? ["--", prefix] : []),
  ];

  let out = "";
  try {
    out = execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 1) return [];
    throw err;
  }

  const shaPrefix = `${resolvedSha}:`;
  const matches: RepoGrepMatch[] = [];
  for (const rawLine of out.split(/\r?\n/)) {
    if (!rawLine) continue;
    const nulIdx = rawLine.indexOf("\0");
    if (nulIdx < 0) continue;
    let relPath = rawLine.slice(0, nulIdx);
    if (relPath.startsWith(shaPrefix)) {
      relPath = relPath.slice(shaPrefix.length);
    }
    if (prefix && !relPath.startsWith(prefix)) continue;

    const rest = rawLine.slice(nulIdx + 1);
    const m = /^(\d+)[:\0]([\s\S]*)$/.exec(rest);
    if (!m?.[1]) continue;
    const lineNum = Number.parseInt(m[1], 10);
    if (!Number.isFinite(lineNum)) continue;

    matches.push({
      repoRoot: repoDir,
      file: relPath,
      commitSha: resolvedSha,
      line: lineNum,
      snippet: formatGrepSnippet(m[2] ?? ""),
    });
    if (matches.length >= limit) break;
  }
  return matches;
}

/**
 * Commit-aware literal search across repository files.
 * Fast-paths cached HEAD when no explicit ref is requested; strictly resolves and validates
 * explicit branch/commit_sha/URL refs without ever falling back to main/HEAD.
 */
export async function grepRepoFilesAtRef(
  vdb: VaultDatabase,
  opts: {
    query: string;
    repoRoot?: string;
    branch?: string;
    commitSha?: string;
    prefix?: string;
    limit?: number;
  },
): Promise<{
  repoRoot: string | null;
  commitSha: string | null;
  ref?: string;
  source: "cache" | "git" | "github";
  matches: RepoGrepMatch[];
}> {
  const needle = opts.query.trim();
  const limit = Math.max(1, Math.min(60, opts.limit ?? 25));
  const prefix = (opts.prefix ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "");

  const requestedRef = extractRequestedRef(opts.repoRoot, opts.branch, opts.commitSha);
  if (!requestedRef) {
    const matches = grepRepoFiles(vdb.db, {
      query: needle,
      repoRoot: opts.repoRoot,
      prefix,
      limit,
    });
    const repoRoot =
      resolveStoredRepoKey(vdb.db, opts.repoRoot) ??
      (matches.length > 0 && matches.every((m) => m.repoRoot === matches[0]!.repoRoot)
        ? matches[0]!.repoRoot
        : null);
    const uniqueShas = Array.from(new Set(matches.map((m) => m.commitSha).filter(Boolean))) as string[];
    const commitSha =
      uniqueShas.length === 1 && matches.every((m) => Boolean(m.commitSha))
        ? uniqueShas[0]!
        : repoRoot && !path.isAbsolute(repoRoot)
          ? (getStoredCodeHead(vdb.db, repoRoot)?.toLowerCase() ?? null)
          : null;
    return { repoRoot, commitSha, source: "cache", matches };
  }

  const resolved = await resolveRepoRef(vdb.db, {
    repoRoot: opts.repoRoot,
    branch: opts.branch,
    commitSha: opts.commitSha,
  });

  if (!needle) {
    return {
      repoRoot: resolved.repoKey,
      commitSha: resolved.commitSha,
      ref: resolved.ref,
      source: resolved.kind === "remote" ? "cache" : resolved.kind,
      matches: [],
    };
  }

  const needleLower = needle.toLowerCase();

  // Case A: Local Git repository — search exact commit tree directly, ignoring dirty working tree
  if (resolved.kind === "git") {
    const matches = grepLocalGitAtSha(resolved.repoKey, resolved.commitSha, needle, prefix, limit);
    return {
      repoRoot: resolved.repoKey,
      commitSha: resolved.commitSha,
      ref: resolved.ref,
      source: "git",
      matches,
    };
  }

  // Case B: GitHub repository
  if (resolved.kind === "github") {
    const snap = await loadHistoricalRepoSnapshot(vdb, { resolved });
    if (snap.useHeadIndex) {
      const clauses = [
        "repo_root = ?",
        "LOWER(commit_sha) = ?",
        "content IS NOT NULL",
        "LOWER(content) LIKE ? ESCAPE '\\'",
      ];
      const params: Array<string | number> = [
        resolved.repoKey,
        resolved.commitSha,
        `%${needleLower.replace(/[\\%_]/g, (c) => `\\${c}`)}%`,
      ];
      if (prefix) {
        clauses.push("rel_path LIKE ? ESCAPE '\\'");
        params.push(`${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      }
      const rows = vdb.db
        .prepare(
          `SELECT rel_path, content
           FROM code_files
           WHERE ${clauses.join(" AND ")}
           ORDER BY rel_path ASC
           LIMIT 100`,
        )
        .all(...params) as Array<{ rel_path: string; content: string }>;
      const matches = grepTextRows(
        rows.map((r) => ({ relPath: r.rel_path, content: r.content })),
        resolved.repoKey,
        resolved.commitSha,
        needleLower,
        limit,
      );
      return {
        repoRoot: resolved.repoKey,
        commitSha: resolved.commitSha,
        ref: resolved.ref,
        source: "cache",
        matches,
      };
    }

    const filtered = prefix ? snap.files.filter((f) => f.relPath.startsWith(prefix)) : snap.files;
    const matches = grepTextRows(filtered, snap.repoRoot, snap.commitSha, needleLower, limit);
    return {
      repoRoot: snap.repoRoot,
      commitSha: snap.commitSha,
      ref: resolved.ref,
      source: snap.source,
      matches,
    };
  }

  // Case C: Remotely ingested (non-GitHub, non-local) repository
  const likeNeedle = `%${needleLower.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const likePrefix = prefix ? `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;

  if (resolved.matchesStoredHead) {
    const headCount =
      (
        vdb.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM code_files WHERE repo_root = ? AND LOWER(commit_sha) = ? AND content IS NOT NULL",
          )
          .get(resolved.repoKey, resolved.commitSha) as { cnt: number } | undefined
      )?.cnt ?? 0;
    if (headCount > 0) {
      const clauses = [
        "repo_root = ?",
        "LOWER(commit_sha) = ?",
        "content IS NOT NULL",
        "LOWER(content) LIKE ? ESCAPE '\\'",
      ];
      const params: Array<string | number> = [resolved.repoKey, resolved.commitSha, likeNeedle];
      if (likePrefix) {
        clauses.push("rel_path LIKE ? ESCAPE '\\'");
        params.push(likePrefix);
      }
      const rows = vdb.db
        .prepare(
          `SELECT rel_path, content
           FROM code_files
           WHERE ${clauses.join(" AND ")}
           ORDER BY rel_path ASC
           LIMIT 100`,
        )
        .all(...params) as Array<{ rel_path: string; content: string }>;
      const matches = grepTextRows(
        rows.map((r) => ({ relPath: r.rel_path, content: r.content })),
        resolved.repoKey,
        resolved.commitSha,
        needleLower,
        limit,
      );
      return {
        repoRoot: resolved.repoKey,
        commitSha: resolved.commitSha,
        ref: resolved.ref,
        source: "cache",
        matches,
      };
    }
  }

  const revCount =
    (
      vdb.db
        .prepare("SELECT COUNT(*) AS cnt FROM code_file_revs WHERE repo_root = ? AND LOWER(commit_sha) = ?")
        .get(resolved.repoKey, resolved.commitSha) as { cnt: number } | undefined
    )?.cnt ?? 0;
  if (revCount === 0) {
    throw new Error(`Ref "${resolved.ref}" not found for repository "${resolved.repoKey}".`);
  }

  const clauses = ["repo_root = ?", "LOWER(commit_sha) = ?", "LOWER(content) LIKE ? ESCAPE '\\'"];
  const params: Array<string | number> = [resolved.repoKey, resolved.commitSha, likeNeedle];
  if (likePrefix) {
    clauses.push("rel_path LIKE ? ESCAPE '\\'");
    params.push(likePrefix);
  }
  const revRows = vdb.db
    .prepare(
      `SELECT rel_path, content
       FROM code_file_revs
       WHERE ${clauses.join(" AND ")}
       ORDER BY rel_path ASC
       LIMIT 100`,
    )
    .all(...params) as Array<{ rel_path: string; content: string }>;

  const matches = grepTextRows(
    revRows.map((r) => ({ relPath: r.rel_path, content: r.content })),
    resolved.repoKey,
    resolved.commitSha,
    needleLower,
    limit,
  );
  return {
    repoRoot: resolved.repoKey,
    commitSha: resolved.commitSha,
    ref: resolved.ref,
    source: "cache",
    matches,
  };
}

interface RawWorkbenchRow {
  id: string;
  name: string;
  kind: string;
  language: string;
  target_repo: string | null;
  target_path: string | null;
  for_agent: string;
  author: string;
  summary: string;
  content: string;
  content_hash: string;
  rev: number;
  tags_json: string;
  status: string;
  created_at: string;
  updated_at: string;
}

function mapWorkbenchRow(r: RawWorkbenchRow): WorkbenchItemRecord {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(r.tags_json) as unknown;
    if (Array.isArray(parsed)) tags = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    tags = [];
  }
  const kind = WORKBENCH_KINDS.includes(r.kind as WorkbenchKind)
    ? (r.kind as WorkbenchKind)
    : "tool";
  return {
    id: r.id,
    name: r.name,
    kind,
    language: r.language,
    targetRepo: r.target_repo,
    targetPath: r.target_path,
    forAgent: r.for_agent,
    author: r.author,
    summary: r.summary,
    content: r.content,
    contentHash: r.content_hash,
    rev: r.rev,
    tags,
    status: r.status,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function renderWorkbenchMirror(rec: WorkbenchItemRecord): string {
  const fence = "```";
  const lang = rec.language.replace(/[^a-z0-9_+-]/gi, "") || "text";
  return [
    "---",
    `id: ${rec.id}`,
    `title: "Workbench: ${rec.name}"`,
    `type: artifact`,
    `status: ${rec.status}`,
    `tags: [${Array.from(new Set(["workbench", rec.kind, ...rec.tags])).join(", ")}]`,
    `tldr: ${JSON.stringify(rec.summary || `${rec.kind} built by ${rec.author} for ${rec.forAgent}`)}`,
    `created: ${rec.createdAt}`,
    `updated: ${rec.updatedAt}`,
    `author: ${rec.author}`,
    `rev: ${rec.rev}`,
    "---",
    "",
    `# ${rec.name} (${rec.kind})`,
    "",
    `- **For Agent:** \`${rec.forAgent}\``,
    `- **Author:** \`${rec.author}\``,
    `- **Language:** \`${rec.language}\``,
    rec.targetRepo ? `- **Target Repo:** \`${rec.targetRepo}\`` : "",
    rec.targetPath ? `- **Target Path:** \`${rec.targetPath}\`` : "",
    rec.summary ? `- **Summary:** ${rec.summary}` : "",
    "",
    `${fence}${lang}`,
    rec.content,
    `${fence}`,
    "",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

/**
 * Publishes or updates a versioned tool, script, patch, prompt, or spec built by
 * one agent so other agents can retrieve and apply/run it.
 */
export function publishWorkbenchItem(
  vdb: VaultDatabase,
  vaultRoot: string,
  opts: {
    name: string;
    kind?: WorkbenchKind;
    language?: string;
    targetRepo?: string;
    targetPath?: string;
    forAgent?: string;
    author?: string;
    summary?: string;
    content: string;
    tags?: string[];
    secretPolicy?: SecretPolicy;
  },
): PublishWorkbenchResult {
  const cleanName = slugify(opts.name, 64);
  if (!cleanName || cleanName === "untitled") {
    throw new Error(`publish requires a valid name (e.g. "seek-parity-harness").`);
  }
  if (!opts.content.trim()) {
    throw new Error(`publish requires non-empty content.`);
  }
  if (Buffer.byteLength(opts.content, "utf8") > MAX_PUBLISH_BYTES) {
    throw new Error(`Published content exceeds ${Math.round(MAX_PUBLISH_BYTES / 1024)} KiB limit.`);
  }

  const targetPath = opts.targetPath?.trim() ? assertSafeIngestPath(opts.targetPath) : null;
  const rawRepo = opts.targetRepo?.trim() || null;
  const ghRepo = rawRepo ? parseGitHubRepo(rawRepo) : null;
  const targetRepo = ghRepo ? ghRepo.canonicalUrl : rawRepo;

  const policy = opts.secretPolicy ?? "redact";
  const warnings: string[] = [];
  const guardContent = applySecretPolicy(opts.content, policy);
  const guardSummary = applySecretPolicy((opts.summary ?? "").trim().slice(0, 300), policy);
  if (guardContent.findings.length > 0 || guardSummary.findings.length > 0) {
    warnings.push(
      `Secret guard (${policy}): handled ${guardContent.findings.length + guardSummary.findings.length} finding(s).`,
    );
  }

  const kind: WorkbenchKind = opts.kind ?? "tool";
  const language =
    opts.language?.trim() || (targetPath ? detectLangFromPath(targetPath) : "text");
  const forAgent = opts.forAgent?.trim() || "any";
  const author = opts.author?.trim() || "agent";
  const tags = Array.from(
    new Set((opts.tags ?? []).map((t) => t.trim().toLowerCase().replace(/^#/, "")).filter(Boolean)),
  ).slice(0, 12);
  const contentHash = sha256(guardContent.content);
  const nowIso = new Date().toISOString();

  let created = true;
  let saved!: WorkbenchItemRecord;

  vdb.withTransaction(() => {
    const existing = vdb.db
      .prepare("SELECT * FROM agent_workbench WHERE name = ? LIMIT 1")
      .get(cleanName) as RawWorkbenchRow | undefined;

    if (existing) {
      created = false;
      const nextRev = existing.rev + 1;
      vdb.db
        .prepare(
          `UPDATE agent_workbench
           SET kind = ?, language = ?, target_repo = ?, target_path = ?, for_agent = ?,
               author = ?, summary = ?, content = ?, content_hash = ?, rev = ?,
               tags_json = ?, status = 'active', updated_at = ?
           WHERE id = ?`,
        )
        .run(
          kind,
          language,
          targetRepo,
          targetPath,
          forAgent,
          author,
          guardSummary.content,
          guardContent.content,
          contentHash,
          nextRev,
          JSON.stringify(tags),
          nowIso,
          existing.id,
        );
      saved = mapWorkbenchRow(
        vdb.db
          .prepare("SELECT * FROM agent_workbench WHERE id = ?")
          .get(existing.id) as unknown as RawWorkbenchRow,
      );
    } else {
      const id = `wb-${cleanName}`;
      vdb.db
        .prepare(
          `INSERT INTO agent_workbench (
             id, name, kind, language, target_repo, target_path, for_agent,
             author, summary, content, content_hash, rev, tags_json, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'active', ?, ?)`,
        )
        .run(
          id,
          cleanName,
          kind,
          language,
          targetRepo,
          targetPath,
          forAgent,
          author,
          guardSummary.content,
          guardContent.content,
          contentHash,
          JSON.stringify(tags),
          nowIso,
          nowIso,
        );
      saved = mapWorkbenchRow(
        vdb.db
          .prepare("SELECT * FROM agent_workbench WHERE id = ?")
          .get(id) as unknown as RawWorkbenchRow,
      );
    }
  });

  // Dual-plane Markdown mirror under 04_ARTIFACTS/workbench/ (non-fatal)
  let mirrorPath: string | null = null;
  try {
    const relMirror = path.posix.join("04_ARTIFACTS", "workbench", `${cleanName}.md`);
    const absMirror = assertInsideVault(vaultRoot, relMirror);
    atomicWriteFileSync(absMirror, renderWorkbenchMirror(saved));
    mirrorPath = relMirror;
  } catch {
    mirrorPath = null;
  }

  return { record: saved, created, mirrorPath, warnings };
}

export function listWorkbenchItems(
  db: DatabaseSync,
  opts?: {
    kind?: WorkbenchKind;
    forAgent?: string;
    targetRepo?: string;
    query?: string;
    limit?: number;
  },
): WorkbenchItemRecord[] {
  const limit = Math.max(1, Math.min(50, opts?.limit ?? 20));
  const clauses = ["status = 'active'"];
  const params: Array<string | number> = [];

  if (opts?.kind) {
    clauses.push("kind = ?");
    params.push(opts.kind);
  }
  if (opts?.forAgent?.trim()) {
    clauses.push("(LOWER(for_agent) = LOWER(?) OR for_agent = 'any')");
    params.push(opts.forAgent.trim());
  }
  if (opts?.targetRepo?.trim()) {
    const gh = parseGitHubRepo(opts.targetRepo);
    clauses.push("LOWER(target_repo) = LOWER(?)");
    params.push(gh ? gh.canonicalUrl : opts.targetRepo.trim());
  }
  if (opts?.query?.trim()) {
    const pat = `%${opts.query.trim().toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    clauses.push(
      "(LOWER(name) LIKE ? ESCAPE '\\' OR LOWER(summary) LIKE ? ESCAPE '\\' OR LOWER(tags_json) LIKE ? ESCAPE '\\')",
    );
    params.push(pat, pat, pat);
  }

  const rows = db
    .prepare(
      `SELECT * FROM agent_workbench
       WHERE ${clauses.join(" AND ")}
       ORDER BY updated_at DESC
       LIMIT ?`,
    )
    .all(...params, limit) as unknown as RawWorkbenchRow[];

  return rows.map(mapWorkbenchRow);
}

// A valid item name can also be another item's generated ID (e.g. "wb-demo").
function findActiveWorkbenchItem(
  db: DatabaseSync,
  opts: { id?: string; name?: string },
): RawWorkbenchRow | undefined {
  const id = opts.id?.trim();
  const name = opts.name?.trim();
  if (!id && !name) throw new Error("Workbench item requires id or name.");
  return db
    .prepare(`SELECT * FROM agent_workbench WHERE status = 'active' AND ${id ? "id" : "name"} = ?`)
    .get(id || slugify(name!, 64)) as RawWorkbenchRow | undefined;
}

export function getWorkbenchItem(
  db: DatabaseSync,
  opts: { id?: string; name?: string; startLine?: number; endLine?: number; maxTokens?: number },
): {
  record: WorkbenchItemRecord;
  slice: ReturnType<typeof formatLineSlice>;
} {
  const row = findActiveWorkbenchItem(db, opts);
  if (!row) {
    throw new Error(`Published workbench item not found: "${opts.id || opts.name}".`);
  }
  const record = mapWorkbenchRow(row);
  const slice = formatLineSlice(record.content, {
    startLine: opts.startLine,
    endLine: opts.endLine,
    maxTokens: opts.maxTokens ?? 2000,
  });
  return { record, slice };
}

export function deleteWorkbenchItem(
  vdb: VaultDatabase,
  vaultRoot: string,
  opts: { id?: string; name?: string },
): { archived: boolean; id: string | null; name: string | null } {
  let found: { id: string; name: string } | undefined;
  vdb.withTransaction(() => {
    found = findActiveWorkbenchItem(vdb.db, opts);
    if (found) {
      vdb.db
        .prepare("UPDATE agent_workbench SET status = 'archived', updated_at = ? WHERE id = ?")
        .run(new Date().toISOString(), found.id);
    }
  });

  if (!found) return { archived: false, id: null, name: null };

  try {
    const absMirror = assertInsideVault(
      vaultRoot,
      path.posix.join("04_ARTIFACTS", "workbench", `${found.name}.md`),
    );
    if (fs.existsSync(absMirror)) fs.unlinkSync(absMirror);
  } catch {
    // non-fatal cleanup
  }

  return { archived: true, id: found.id, name: found.name };
}

export function getWorkbenchSummary(db: DatabaseSync, limit = 15): WorkbenchSummary {
  const cnt =
    (
      db
        .prepare("SELECT COUNT(*) AS c FROM agent_workbench WHERE status = 'active'")
        .get() as { c: number } | undefined
    )?.c ?? 0;
  const items = listWorkbenchItems(db, { limit }).map((r) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    language: r.language,
    targetRepo: r.targetRepo,
    forAgent: r.forAgent,
    author: r.author,
    summary: r.summary,
    rev: r.rev,
    updatedAt: r.updatedAt,
  }));
  return { activeCount: cnt, items };
}

export function estimateWorkbenchTokens(text: string): number {
  return estimateTokens(text);
}
