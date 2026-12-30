import crypto from "node:crypto";
import zlib from "node:zlib";

const MAX_TARBALL_BYTES = 50 * 1024 * 1024; // 50 MiB compressed limit
const MAX_DECOMPRESSED_BYTES = 150 * 1024 * 1024; // 150 MiB zip-bomb guard
const MAX_INCREMENTAL_FILES = 40;
const GITHUB_COMPARE_FILE_CAP = 300;
const DEFAULT_API_BASE = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 45_000;
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

export interface ParsedGitHubRepo {
  owner: string;
  repo: string;
  branchFromUrl?: string;
  canonicalUrl: string;
}

export interface GitHubConfig {
  token: string | null;
  apiBase: string;
}

export interface GitHubExtractedFile {
  relPath: string;
  content: Buffer;
}

export interface TarGzExtractionResult {
  rootPrefix: string | null;
  files: GitHubExtractedFile[];
}

export interface GitHubFetchedCommit {
  sha: string;
  shortSha: string;
  author: string;
  committedAt: string;
  subject: string;
  files: string[];
}

export interface GitHubSnapshotResult {
  repo: ParsedGitHubRepo;
  branch: string;
  isPrivate: boolean;
  mode: "unchanged" | "incremental" | "tarball";
  headSha: string;
  headVerified: boolean;
  fallbackReason?: string;
  files: GitHubExtractedFile[];
  removedFiles: string[];
  commits: GitHubFetchedCommit[];
  apiCalls: number;
}

export function getGitHubConfig(opts?: { token?: string; apiBase?: string }): GitHubConfig {
  const token =
    (opts?.token ?? (process.env.VAULT_GITHUB_TOKEN?.trim() || process.env.GITHUB_TOKEN || "")).trim() || null;
  const rawBase = (opts?.apiBase ?? process.env.GITHUB_API_URL ?? DEFAULT_API_BASE).trim();
  const apiBase = (rawBase || DEFAULT_API_BASE).replace(/\/+$/, "");
  return { token, apiBase };
}

export function redactSecret(text: string, token: string | null): string {
  let out = text;
  if (token && token.length >= 6) {
    out = out.split(token).join("[REDACTED_GITHUB_TOKEN]");
  }
  return out
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, "[REDACTED_GITHUB_TOKEN]");
}

/**
 * Parses GitHub URLs and shorthands into a canonical `https://github.com/owner/repo`.
 * Accepts:
 * - https://github.com/owner/repo(.git)
 * - https://github.com/owner/repo/tree/branch
 * - github.com/owner/repo
 * - git@github.com:owner/repo(.git)
 * - ssh://git@github.com/owner/repo(.git)
 * - github:owner/repo[@branch]
 * Returns null for local filesystem paths or non-GitHub inputs.
 */
export function parseGitHubRepo(rawInput: string): ParsedGitHubRepo | null {
  const trimmed = rawInput.trim();
  if (!trimmed || /[\r\n\0\s]/.test(trimmed) || trimmed.startsWith("-")) return null;

  let owner = "";
  let repo = "";
  let branchFromUrl: string | undefined;

  const ghPrefix = /^github:([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:@([^\s]+))?$/i.exec(trimmed);
  if (ghPrefix?.[1] && ghPrefix[2]) {
    owner = ghPrefix[1];
    repo = ghPrefix[2];
    branchFromUrl = ghPrefix[3]?.trim() || undefined;
  } else {
    const scpMatch = /^git@github\.com:([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i.exec(trimmed);
    if (scpMatch?.[1] && scpMatch[2]) {
      owner = scpMatch[1];
      repo = scpMatch[2];
    } else {
      let urlStr = trimmed;
      if (/^(?:www\.)?github\.com\//i.test(urlStr)) {
        urlStr = `https://${urlStr}`;
      }
      if (!/^(?:https?|ssh):\/\//i.test(urlStr)) return null;

      let parsed: URL;
      try {
        parsed = new URL(urlStr);
      } catch {
        return null;
      }
      const host = parsed.hostname.toLowerCase();
      if (host !== "github.com" && host !== "www.github.com") return null;

      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length < 2) return null;
      owner = parts[0]!;
      repo = parts[1]!.replace(/\.git$/i, "");
      if (parts[2] === "tree" && parts.length >= 4) {
        branchFromUrl = decodeURIComponent(parts.slice(3).join("/"));
      }
    }
  }

  if (
    !owner ||
    !repo ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".." ||
    !SEGMENT_RE.test(owner) ||
    !SEGMENT_RE.test(repo)
  ) {
    return null;
  }

  if (branchFromUrl && (branchFromUrl.includes("..") || /[\r\n\0]/.test(branchFromUrl))) {
    branchFromUrl = undefined;
  }

  return {
    owner,
    repo,
    branchFromUrl,
    canonicalUrl: `https://github.com/${owner}/${repo}`,
  };
}

function buildHeaders(token: string | null, accept = "application/vnd.github+json"): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    "User-Agent": "ai-brain-vault/1.0",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function githubJson<T>(
  url: string,
  token: string | null,
  repoLabel: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T> {
  const res = await fetchWithTimeout(
    url,
    { headers: buildHeaders(token), redirect: "follow" },
    timeoutMs,
  );
  if (!res.ok) {
    const body = redactSecret((await res.text().catch(() => "")).slice(0, 200), token);
    if (res.status === 401) {
      throw new Error(
        `GitHub API 401 Unauthorized for ${repoLabel}. Check GITHUB_TOKEN / VAULT_GITHUB_TOKEN in .env.`,
      );
    }
    if (res.status === 403) {
      const rem = res.headers.get("x-ratelimit-remaining");
      const hint =
        rem === "0"
          ? "GitHub API rate limit reached — set GITHUB_TOKEN / VAULT_GITHUB_TOKEN in .env for 5,000 req/hr."
          : "Missing repository access — set GITHUB_TOKEN / VAULT_GITHUB_TOKEN in .env with Contents: Read scope.";
      throw new Error(`GitHub API 403 Forbidden for ${repoLabel}. ${hint}`);
    }
    if (res.status === 404) {
      throw new Error(
        `GitHub repo ${repoLabel} not found or private. Set GITHUB_TOKEN / VAULT_GITHUB_TOKEN in .env for private repos.`,
      );
    }
    throw new Error(`GitHub API HTTP ${res.status} for ${repoLabel}: ${body || res.statusText}`);
  }
  return (await res.json()) as T;
}

function gitBlobSha1(buf: Buffer): string {
  const header = Buffer.from(`blob ${buf.length}\0`, "utf8");
  return crypto.createHash("sha1").update(header).update(buf).digest("hex");
}

function readTarString(buf: Buffer, offset: number, length: number): string {
  const end = buf.indexOf(0, offset);
  const limit = end >= 0 && end < offset + length ? end : offset + length;
  return buf.subarray(offset, limit).toString("utf8");
}

function readTarOctal(buf: Buffer, offset: number, length: number): number {
  const raw = readTarString(buf, offset, length).trim();
  if (!raw) return 0;
  if ((buf[offset]! & 0x80) !== 0) {
    let val = 0;
    for (let i = 1; i < length; i++) {
      val = val * 256 + buf[offset + i]!;
    }
    return val;
  }
  const parsed = Number.parseInt(raw, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function parsePaxPath(data: Buffer): string | null {
  const text = data.toString("utf8");
  let pos = 0;
  while (pos < text.length) {
    const sp = text.indexOf(" ", pos);
    if (sp < 0) break;
    const recLen = Number.parseInt(text.slice(pos, sp), 10);
    if (!Number.isFinite(recLen) || recLen <= 0) break;
    const record = text.slice(sp + 1, pos + recLen);
    if (record.startsWith("path=")) {
      return record.slice(5).replace(/\n$/, "");
    }
    pos += recLen;
  }
  return null;
}

/**
 * Zero-dependency USTAR + PAX `.tar.gz` extractor for GitHub repository tarballs.
 * Captures the top-level root prefix (`owner-repo-<sha>`) for commit-SHA verification
 * and enforces zip-bomb limits.
 */
export function extractTarGzEntries(
  gzBuffer: Buffer,
  opts?: { maxDecompressedBytes?: number },
): TarGzExtractionResult {
  const maxOut = opts?.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES;
  const tar = zlib.gunzipSync(gzBuffer, { maxOutputLength: maxOut });
  const files: GitHubExtractedFile[] = [];
  let rootPrefix: string | null = null;

  let offset = 0;
  let nextPaxPath: string | null = null;
  let nextGnuLongName: string | null = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const name = readTarString(header, 0, 100);
    const size = readTarOctal(header, 124, 12);
    const typeflag = String.fromCharCode(header[156] ?? 0);
    const prefix = readTarString(header, 345, 155);

    const dataStart = offset + 512;
    const dataEnd = Math.min(tar.length, dataStart + size);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;

    if (typeflag === "x") {
      nextPaxPath = parsePaxPath(tar.subarray(dataStart, dataEnd));
      continue;
    }
    if (typeflag === "g") {
      continue;
    }
    if (typeflag === "L") {
      nextGnuLongName = tar.subarray(dataStart, dataEnd).toString("utf8").replace(/\0+$/, "");
      continue;
    }

    const fullPath = (
      nextPaxPath ??
      nextGnuLongName ??
      (prefix ? `${prefix}/${name}` : name)
    ).replace(/\\/g, "/");
    nextPaxPath = null;
    nextGnuLongName = null;

    const slashIdx = fullPath.indexOf("/");
    if (slashIdx > 0 && !rootPrefix) {
      rootPrefix = fullPath.slice(0, slashIdx);
    }

    // Regular file only ('0' or '\0')
    if (typeflag !== "0" && typeflag !== "\0") continue;
    if (slashIdx < 0) continue;

    const relPath = fullPath.slice(slashIdx + 1).replace(/^\/+/, "");
    if (!relPath || relPath.split("/").includes("..")) continue;

    files.push({
      relPath,
      content: Buffer.from(tar.subarray(dataStart, dataEnd)),
    });
  }

  return { rootPrefix, files };
}

/**
 * Verifies that a GitHub tarball root prefix (`owner-repo-<sha>`) matches the pinned commit SHA.
 */
function verifyTarballMatchesSha(rootPrefix: string | null, expectedHeadSha: string): void {
  if (!rootPrefix) {
    throw new Error(
      `GitHub tarball missing top-level root prefix; cannot verify pinned commit ${expectedHeadSha.slice(0, 7)}.`,
    );
  }
  const suffixMatch = /-([0-9a-f]{7,40})$/i.exec(rootPrefix);
  if (!suffixMatch?.[1]) {
    throw new Error(
      `GitHub tarball prefix "${rootPrefix}" does not contain a commit SHA suffix matching ${expectedHeadSha.slice(0, 7)}.`,
    );
  }
  const tarSha = suffixMatch[1].toLowerCase();
  if (!expectedHeadSha.toLowerCase().startsWith(tarSha)) {
    throw new Error(
      `GitHub tarball SHA mismatch: expected commit ${expectedHeadSha.slice(0, 12)}, got tarball prefix "${rootPrefix}".`,
    );
  }
}

async function runPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let idx = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await worker(items[current]!);
    }
  });
  await Promise.all(runners);
  return results;
}

function encodeRepoPath(relPath: string): string {
  return relPath.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

/**
 * Fetches repository files and commit history directly via the GitHub REST API.
 * Non-negotiable guarantees:
 * 1. Resolves and verifies an exact 40-char head commit SHA before syncing.
 * 2. Pins every tarball request to `/tarball/<exact_sha>` (never a floating branch)
 *    and verifies the tarball root SHA prefix matches `headSha` before returning.
 * 3. Falls back to a full SHA-pinned tarball snapshot if incremental `/compare` is
 *    diverged, truncated, incomplete, or if any file fetch/blob-SHA check fails.
 */
export async function fetchGitHubRepoSnapshot(
  parsed: ParsedGitHubRepo,
  opts?: {
    branch?: string;
    expectedHeadSha?: string;
    maxCommits?: number;
    existingHeadSha?: string | null;
    existingFileCount?: number;
    token?: string;
    apiBase?: string;
  },
): Promise<GitHubSnapshotResult> {
  const { token, apiBase } = getGitHubConfig({ token: opts?.token, apiBase: opts?.apiBase });
  const repoLabel = `${parsed.owner}/${parsed.repo}`;
  const maxCommits = Math.max(0, Math.min(300, opts?.maxCommits ?? 100));
  let apiCalls = 0;

  // 1. Repository metadata (confirms access + resolves default branch)
  const meta = await githubJson<{ default_branch?: string; private?: boolean }>(
    `${apiBase}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
    token,
    repoLabel,
  );
  apiCalls++;

  const branch = opts?.branch?.trim() || parsed.branchFromUrl || meta.default_branch || "main";
  const isPrivate = Boolean(meta.private);

  // 2. Pin exact HEAD commit SHA for the requested ref/branch
  const headCommit = await githubJson<{ sha?: string }>(
    `${apiBase}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits/${encodeURIComponent(branch)}`,
    token,
    repoLabel,
  );
  apiCalls++;

  const headSha = headCommit.sha?.trim() ?? "";
  if (!FULL_SHA_RE.test(headSha)) {
    throw new Error(`Unable to resolve exact 40-char HEAD commit SHA for ${repoLabel}@${branch}.`);
  }

  if (opts?.expectedHeadSha?.trim()) {
    const exp = opts.expectedHeadSha.trim().toLowerCase();
    if (!headSha.toLowerCase().startsWith(exp) && exp !== headSha.toLowerCase()) {
      throw new Error(
        `GitHub HEAD mismatch for ${repoLabel}@${branch}: expected ${opts.expectedHeadSha.trim()}, actual HEAD is ${headSha}.`,
      );
    }
  }

  // Fast unchanged shortcut only when the verified indexed head matches exact resolved headSha
  if (opts?.existingHeadSha && opts.existingHeadSha.toLowerCase() === headSha.toLowerCase() && (opts.existingFileCount ?? 0) > 0) {
    return {
      repo: parsed,
      branch,
      isPrivate,
      mode: "unchanged",
      headSha,
      headVerified: true,
      files: [],
      removedFiles: [],
      commits: [],
      apiCalls,
    };
  }

  // 3. Fetch commit history anchored strictly to the pinned headSha
  const rawCommits: Array<{
    sha: string;
    commit?: {
      message?: string;
      author?: { name?: string; date?: string };
    };
    author?: { login?: string } | null;
  }> = [];

  if (maxCommits > 0) {
    const pages = Math.ceil(maxCommits / 100);
    for (let page = 1; page <= pages; page++) {
      const perPage = Math.min(100, maxCommits - rawCommits.length);
      const batch = await githubJson<typeof rawCommits>(
        `${apiBase}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits?sha=${encodeURIComponent(headSha)}&per_page=${perPage}&page=${page}`,
        token,
        repoLabel,
      );
      apiCalls++;
      rawCommits.push(...batch);
      if (batch.length < perPage) break;
    }
  }

  const commits: GitHubFetchedCommit[] = rawCommits.slice(0, maxCommits).map((c) => {
    const msg = c.commit?.message ?? "";
    const subject = (msg.split(/\r?\n/)[0] ?? "").trim();
    return {
      sha: c.sha,
      shortSha: c.sha.slice(0, 7),
      author: c.commit?.author?.name || c.author?.login || "unknown",
      committedAt: c.commit?.author?.date || "",
      subject,
      files: [],
    };
  });

  // Enrich top 20 recent commits with changed file lists (best-effort)
  const enrichTargets = commits.slice(0, 20);
  if (enrichTargets.length > 0) {
    await runPool(enrichTargets, 6, async (c) => {
      try {
        const detail = await githubJson<{ files?: Array<{ filename?: string }> }>(
          `${apiBase}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits/${encodeURIComponent(c.sha)}`,
          token,
          repoLabel,
          15_000,
        );
        apiCalls++;
        c.files = (detail.files ?? [])
          .map((f) => f.filename?.replace(/\\/g, "/"))
          .filter((f): f is string => Boolean(f));
      } catch {
        // Non-fatal: commit SHA/subject/date remain indexed
      }
    });
  }

  // 4. Incremental compare (strict completeness checks — fall back to full tarball on ANY gap)
  let fallbackReason: string | undefined;
  if (
    opts?.existingHeadSha &&
    FULL_SHA_RE.test(opts.existingHeadSha) &&
    opts.existingHeadSha.toLowerCase() !== headSha.toLowerCase() &&
    (opts.existingFileCount ?? 0) > 0
  ) {
    try {
      const cmp = await githubJson<{
        status?: string;
        total_commits?: number;
        commits?: Array<{ sha?: string }>;
        files?: Array<{
          sha?: string;
          filename?: string;
          previous_filename?: string;
          status?: string;
        }>;
      }>(
        `${apiBase}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/compare/${encodeURIComponent(opts.existingHeadSha)}...${encodeURIComponent(headSha)}`,
        token,
        repoLabel,
      );
      apiCalls++;

      const changed = Array.isArray(cmp.files) ? cmp.files : null;
      const compareCommitCount = cmp.commits?.length ?? 0;
      const totalCommits = cmp.total_commits ?? compareCommitCount;
      const compareComplete =
        cmp.status === "ahead" &&
        changed !== null &&
        changed.length > 0 &&
        changed.length <= MAX_INCREMENTAL_FILES &&
        changed.length < GITHUB_COMPARE_FILE_CAP &&
        totalCommits <= compareCommitCount &&
        compareCommitCount > 0 &&
        changed.every(
          (f) =>
            Boolean(f.filename) &&
            (f.status !== "renamed" || Boolean(f.previous_filename)),
        );

      if (!compareComplete) {
        fallbackReason = `compare incomplete (status=${cmp.status ?? "unknown"}, files=${changed?.length ?? 0}, commits=${compareCommitCount}/${totalCommits})`;
      } else {
        const removedFiles: string[] = [];
        const toFetch: Array<{ relPath: string; expectedBlobSha?: string }> = [];
        for (const f of changed) {
          if (f.status === "removed" && f.filename) {
            removedFiles.push(f.filename.replace(/\\/g, "/"));
          } else {
            if (f.status === "renamed" && f.previous_filename) {
              removedFiles.push(f.previous_filename.replace(/\\/g, "/"));
            }
            if (f.filename) {
              toFetch.push({
                relPath: f.filename.replace(/\\/g, "/"),
                expectedBlobSha: f.sha,
              });
            }
          }
        }

        let fetchIncomplete = false;
        const fetched = await runPool(toFetch, 8, async (item) => {
          try {
            const res = await fetchWithTimeout(
              `${apiBase}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/contents/${encodeRepoPath(item.relPath)}?ref=${encodeURIComponent(headSha)}`,
              {
                headers: buildHeaders(token, "application/vnd.github.raw+json"),
                redirect: "follow",
              },
              20_000,
            );
            apiCalls++;
            if (!res.ok) {
              fetchIncomplete = true;
              return null;
            }
            const buf = Buffer.from(await res.arrayBuffer());
            if (item.expectedBlobSha && /^[0-9a-f]{40}$/i.test(item.expectedBlobSha)) {
              if (gitBlobSha1(buf) !== item.expectedBlobSha.toLowerCase()) {
                fetchIncomplete = true;
                return null;
              }
            }
            return { relPath: item.relPath, content: buf } satisfies GitHubExtractedFile;
          } catch {
            fetchIncomplete = true;
            return null;
          }
        });

        if (!fetchIncomplete && fetched.every((x) => x !== null)) {
          return {
            repo: parsed,
            branch,
            isPrivate,
            mode: "incremental",
            headSha,
            headVerified: true,
            files: fetched as GitHubExtractedFile[],
            removedFiles,
            commits,
            apiCalls,
          };
        }
        fallbackReason = "incremental file fetch/blob-SHA verification incomplete";
      }
    } catch {
      fallbackReason = "compare API failed";
    }
  }

  // 5. Full SHA-pinned tarball download (pinned strictly to `headSha`, never floating branch!)
  const files = await fetchGitHubTarballAtSha(parsed, headSha, opts);
  apiCalls++;

  return {
    repo: parsed,
    branch,
    isPrivate,
    mode: "tarball",
    headSha,
    headVerified: true,
    fallbackReason,
    files,
    removedFiles: [],
    commits,
    apiCalls,
  };
}

/**
 * Downloads and verifies a GitHub repository tarball pinned strictly to a 40-char commit SHA.
 */
export async function fetchGitHubTarballAtSha(
  parsed: ParsedGitHubRepo,
  commitSha: string,
  opts?: { token?: string; apiBase?: string },
): Promise<GitHubExtractedFile[]> {
  const sha = commitSha.trim().toLowerCase();
  if (!FULL_SHA_RE.test(sha)) {
    throw new Error(`fetchGitHubTarballAtSha requires a 40-char commit SHA, got "${commitSha}".`);
  }
  const { token, apiBase } = getGitHubConfig(opts);
  const repoLabel = `${parsed.owner}/${parsed.repo}`;
  const tarUrl = `${apiBase}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/tarball/${encodeURIComponent(sha)}`;
  const tarRes = await fetchWithTimeout(
    tarUrl,
    { headers: buildHeaders(token), redirect: "follow" },
    60_000,
  );
  if (!tarRes.ok) {
    const body = redactSecret((await tarRes.text().catch(() => "")).slice(0, 200), token);
    if (tarRes.status === 401) {
      throw new Error(
        `GitHub API 401 Unauthorized for ${repoLabel}. Check GITHUB_TOKEN / VAULT_GITHUB_TOKEN in .env.`,
      );
    }
    if (tarRes.status === 403) {
      const rem = tarRes.headers.get("x-ratelimit-remaining");
      const hint =
        rem === "0"
          ? "GitHub API rate limit reached — set GITHUB_TOKEN / VAULT_GITHUB_TOKEN in .env for 5,000 req/hr."
          : "Missing repository access — set GITHUB_TOKEN / VAULT_GITHUB_TOKEN in .env with Contents: Read scope.";
      throw new Error(`GitHub API 403 Forbidden for ${repoLabel}. ${hint}`);
    }
    throw new Error(
      `GitHub tarball download failed (HTTP ${tarRes.status}) for ${repoLabel}@${sha.slice(0, 7)}: ${body}`,
    );
  }
  const contentLen = Number.parseInt(tarRes.headers.get("content-length") ?? "0", 10);
  if (Number.isFinite(contentLen) && contentLen > MAX_TARBALL_BYTES) {
    throw new Error(`GitHub tarball exceeds ${Math.round(MAX_TARBALL_BYTES / 1048576)} MiB safety limit.`);
  }
  const gzBuf = Buffer.from(await tarRes.arrayBuffer());
  if (gzBuf.length > MAX_TARBALL_BYTES) {
    throw new Error(`GitHub tarball exceeds ${Math.round(MAX_TARBALL_BYTES / 1048576)} MiB safety limit.`);
  }

  const extracted = extractTarGzEntries(gzBuf);
  verifyTarballMatchesSha(extracted.rootPrefix, sha);
  return extracted.files;
}

/**
 * Fetches commit history anchored strictly at a 40-char commit SHA (never newer commits on main),
 * enriching the top 10 commits with changed file paths best-effort.
 */
export async function fetchGitHubCommitsAtSha(
  parsed: ParsedGitHubRepo,
  commitSha: string,
  opts?: { limit?: number; token?: string; apiBase?: string },
): Promise<GitHubFetchedCommit[]> {
  const sha = commitSha.trim().toLowerCase();
  if (!FULL_SHA_RE.test(sha)) {
    throw new Error(`fetchGitHubCommitsAtSha requires a 40-char commit SHA, got "${commitSha}".`);
  }
  const { token, apiBase } = getGitHubConfig(opts);
  const repoLabel = `${parsed.owner}/${parsed.repo}`;
  const maxCommits = Math.max(1, Math.min(300, opts?.limit ?? 50));

  const rawCommits: Array<{
    sha: string;
    commit?: {
      message?: string;
      author?: { name?: string; date?: string };
    };
    author?: { login?: string } | null;
  }> = [];

  const pages = Math.ceil(maxCommits / 100);
  for (let page = 1; page <= pages; page++) {
    const perPage = Math.min(100, maxCommits - rawCommits.length);
    const batch = await githubJson<typeof rawCommits>(
      `${apiBase}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits?sha=${encodeURIComponent(sha)}&per_page=${perPage}&page=${page}`,
      token,
      repoLabel,
    );
    rawCommits.push(...batch);
    if (batch.length < perPage) break;
  }

  const commits: GitHubFetchedCommit[] = rawCommits.slice(0, maxCommits).map((c) => {
    const msg = c.commit?.message ?? "";
    const subject = (msg.split(/\r?\n/)[0] ?? "").trim();
    return {
      sha: c.sha,
      shortSha: c.sha.slice(0, 7),
      author: c.commit?.author?.name || c.author?.login || "unknown",
      committedAt: c.commit?.author?.date || "",
      subject,
      files: [],
    };
  });

  const enrichTargets = commits.slice(0, 10);
  if (enrichTargets.length > 0) {
    await runPool(enrichTargets, 6, async (c) => {
      try {
        const detail = await githubJson<{ files?: Array<{ filename?: string }> }>(
          `${apiBase}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits/${encodeURIComponent(c.sha)}`,
          token,
          repoLabel,
          15_000,
        );
        c.files = (detail.files ?? [])
          .map((f) => f.filename?.replace(/\\/g, "/"))
          .filter((f): f is string => Boolean(f));
      } catch {
        // Non-fatal: commit SHA/subject/date remain available
      }
    });
  }

  return commits;
}

/**
 * Lightweight non-throwing remote HEAD check for GitHub repos (1 API call, 4s timeout).
 */
export async function checkGitHubHeadChanged(
  canonicalUrl: string,
  indexedHead: string | null,
  opts?: { token?: string; apiBase?: string },
): Promise<{ changed: boolean; currentHead: string | null; indexedHead: string | null }> {
  const parsed = parseGitHubRepo(canonicalUrl);
  if (!parsed) return { changed: false, currentHead: null, indexedHead };
  const { token, apiBase } = getGitHubConfig(opts);
  try {
    const top = await githubJson<Array<{ sha?: string }>>(
      `${apiBase}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits?per_page=1`,
      token,
      `${parsed.owner}/${parsed.repo}`,
      4_000,
    );
    const head = top[0]?.sha ?? null;
    if (!head) return { changed: false, currentHead: null, indexedHead };
    return { changed: head !== indexedHead, currentHead: head, indexedHead };
  } catch {
    return { changed: false, currentHead: null, indexedHead };
  }
}

const MAX_GITHUB_FILE_BYTES = 512 * 1024;

/**
 * Resolves a GitHub ref (branch, tag, short SHA, full SHA, or omitted default branch)
 * to an exact 40-char lowercase commit SHA. Throws cleanly on 404/422 without falling back.
 */
export async function resolveGitHubRefSha(
  parsed: ParsedGitHubRepo,
  ref?: string,
  opts?: { token?: string; apiBase?: string },
): Promise<{ commitSha: string; ref: string }> {
  const { token, apiBase } = getGitHubConfig(opts);
  const repoLabel = `${parsed.owner}/${parsed.repo}`;
  let targetRef = ref?.trim() || parsed.branchFromUrl || "";
  if (!targetRef) {
    const meta = await githubJson<{ default_branch?: string }>(
      `${apiBase}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
      token,
      repoLabel,
      15_000,
    );
    targetRef = meta.default_branch?.trim() || "main";
  }

  const res = await fetchWithTimeout(
    `${apiBase}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits/${encodeURIComponent(targetRef)}`,
    { headers: buildHeaders(token), redirect: "follow" },
    15_000,
  );

  if (!res.ok) {
    if (res.status === 404 || res.status === 422) {
      throw new Error(`GitHub ref "${targetRef}" not found in ${repoLabel} (HTTP ${res.status}).`);
    }
    if (res.status === 401) {
      throw new Error(
        `GitHub API 401 Unauthorized for ${repoLabel}. Check GITHUB_TOKEN / VAULT_GITHUB_TOKEN in .env.`,
      );
    }
    if (res.status === 403) {
      const rem = res.headers.get("x-ratelimit-remaining");
      const hint =
        rem === "0"
          ? "GitHub API rate limit reached — set GITHUB_TOKEN / VAULT_GITHUB_TOKEN in .env for 5,000 req/hr."
          : "Missing repository access — set GITHUB_TOKEN / VAULT_GITHUB_TOKEN in .env with Contents: Read scope.";
      throw new Error(`GitHub API 403 Forbidden for ${repoLabel}. ${hint}`);
    }
    const body = redactSecret((await res.text().catch(() => "")).slice(0, 200), token);
    throw new Error(
      `GitHub API HTTP ${res.status} resolving ref "${targetRef}" in ${repoLabel}: ${body || res.statusText}`,
    );
  }

  const data = (await res.json()) as { sha?: string };
  const commitSha = (data.sha ?? "").trim().toLowerCase();
  if (!FULL_SHA_RE.test(commitSha)) {
    throw new Error(
      `GitHub ref "${targetRef}" in ${repoLabel} did not resolve to a valid 40-char commit SHA.`,
    );
  }

  if (FULL_SHA_RE.test(targetRef) && targetRef.toLowerCase() !== commitSha) {
    throw new Error(`GitHub resolved a different commit for exact SHA "${targetRef}" in ${repoLabel}: ${commitSha}.`);
  }
  return { commitSha, ref: targetRef };
}

/**
 * Fetches a single text file on-demand from GitHub using the server-side PAT
 * pinned to an exact 40-char commit SHA so agents inspect exact revisions safely.
 */
export async function fetchGitHubFileContent(
  parsed: ParsedGitHubRepo,
  relPath: string,
  opts?: { ref?: string; token?: string; apiBase?: string },
): Promise<{ content: string; ref: string; commitSha: string }> {
  const { token, apiBase } = getGitHubConfig(opts);
  const repoLabel = `${parsed.owner}/${parsed.repo}`;
  const rawRef = opts?.ref?.trim() || parsed.branchFromUrl || "";

  let ref: string;
  let commitSha: string;
  if (FULL_SHA_RE.test(rawRef)) {
    commitSha = rawRef.toLowerCase();
    ref = commitSha;
  } else {
    const resolved = await resolveGitHubRefSha(parsed, rawRef || undefined, opts);
    commitSha = resolved.commitSha;
    ref = resolved.ref;
  }

  const res = await fetchWithTimeout(
    `${apiBase}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/contents/${encodeRepoPath(relPath)}?ref=${encodeURIComponent(commitSha)}`,
    {
      headers: buildHeaders(token, "application/vnd.github.raw+json"),
      redirect: "follow",
    },
    20_000,
  );

  if (!res.ok) {
    const body = redactSecret((await res.text().catch(() => "")).slice(0, 180), token);
    if (res.status === 401) {
      throw new Error(
        `GitHub API 401 Unauthorized for ${repoLabel}. Check GITHUB_TOKEN / VAULT_GITHUB_TOKEN in .env.`,
      );
    }
    if (res.status === 403) {
      const rem = res.headers.get("x-ratelimit-remaining");
      const hint =
        rem === "0"
          ? "GitHub API rate limit reached — set GITHUB_TOKEN / VAULT_GITHUB_TOKEN in .env for 5,000 req/hr."
          : "Missing repository access — set GITHUB_TOKEN / VAULT_GITHUB_TOKEN in .env with Contents: Read scope.";
      throw new Error(`GitHub API 403 Forbidden for ${repoLabel}. ${hint}`);
    }
    if (res.status === 404 || res.status === 422) {
      throw new Error(
        `File "${relPath}" not found in ${repoLabel}@${ref} (sha:${commitSha}, HTTP ${res.status}).`,
      );
    }
    throw new Error(
      `GitHub file fetch failed (HTTP ${res.status}) for ${repoLabel}:${relPath}@${commitSha}: ${body}`,
    );
  }

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_GITHUB_FILE_BYTES) {
    throw new Error(`File "${relPath}" exceeds ${Math.round(MAX_GITHUB_FILE_BYTES / 1024)} KiB limit.`);
  }
  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) {
      throw new Error(`Binary file "${relPath}" cannot be returned as text.`);
    }
  }
  return { content: buf.toString("utf8"), ref, commitSha };
}

/**
 * Lists repository file paths via GitHub's recursive Git Trees API pinned to a resolved 40-char commit SHA.
 */
export async function fetchGitHubRepoTree(
  parsed: ParsedGitHubRepo,
  opts?: { ref?: string; prefix?: string; limit?: number; token?: string; apiBase?: string },
): Promise<{ ref: string; commitSha: string; paths: string[]; total: number; truncated: boolean }> {
  const { token, apiBase } = getGitHubConfig(opts);
  const repoLabel = `${parsed.owner}/${parsed.repo}`;
  const { ref, commitSha } = await resolveGitHubRefSha(parsed, opts?.ref, opts);

  const tree = await githubJson<{
    truncated?: boolean;
    tree?: Array<{ path?: string; type?: string }>;
  }>(
    `${apiBase}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/trees/${encodeURIComponent(commitSha)}?recursive=1`,
    token,
    repoLabel,
    25_000,
  );

  const prefix = (opts?.prefix ?? "").trim().replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
  const limit = Math.max(1, Math.min(500, opts?.limit ?? 200));
  const paths: string[] = [];
  let total = 0;
  for (const item of tree.tree ?? []) {
    if (item.type !== "blob" || !item.path) continue;
    if (prefix && !item.path.startsWith(prefix)) continue;
    total++;
    if (paths.length < limit) paths.push(item.path);
  }
  // With a truncated provider response, total is an observed lower bound.
  return { ref, commitSha, paths, total, truncated: Boolean(tree.truncated) || total > limit };
}
