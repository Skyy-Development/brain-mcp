import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { atomicWriteFileSync } from "../core/fs-atomic.js";
import { slugify } from "../core/parser.js";
import { applySecretPolicy, assertInsideVault, SecurityError } from "../core/security.js";
import type { SecretPolicy } from "../core/types.js";
import { assertSafeIngestPath } from "./code-memory.js";
import type { VaultDatabase } from "./db.js";
import { getGitHubConfig, parseGitHubRepo, redactSecret, resolveGitHubRefSha } from "./github.js";
import { normalizeProjectSlug } from "./search.js";

export const ALLOWED_MEDIA_MIMES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
] as const;

export type AllowedMediaMime = (typeof ALLOWED_MEDIA_MIMES)[number];

const MAX_MEDIA_BYTES = 8 * 1024 * 1024; // 8 MiB
const MAX_INLINE_MCP_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MiB for MCP image content blocks
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

const MIME_TO_EXT: Record<AllowedMediaMime, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
};

export interface MediaAssetRecord {
  id: string;
  relPath: string;
  mimeType: AllowedMediaMime;
  byteSize: number;
  sha256: string;
  project: string | null;
  noteId: string | null;
  title: string;
  caption: string;
  tags: string[];
  commitSha: string | null;
  author: string;
  createdAt: string;
  apiUrl: string;
  obsidianEmbed: string;
}

interface RawMediaRow {
  id: string;
  rel_path: string;
  mime_type: string;
  byte_size: number;
  sha256: string;
  project: string | null;
  note_id: string | null;
  title: string;
  caption: string;
  tags_json: string;
  commit_sha: string | null;
  author: string;
  created_at: string;
}

/**
 * Verifies image/GIF magic bytes directly from raw binary content.
 * Rejects SVG/HTML/executables/arbitrary files regardless of declared extension or MIME.
 */
export function detectImageMimeFromBytes(buf: Buffer): AllowedMediaMime | null {
  if (buf.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }

  // GIF: GIF87a or GIF89a
  const hdr6 = buf.subarray(0, 6).toString("ascii");
  if (hdr6 === "GIF87a" || hdr6 === "GIF89a") {
    return "image/gif";
  }

  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }

  // AVIF: ....ftypavif / ftypavis / ftypmif1
  if (buf.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buf.subarray(8, 12).toString("ascii");
    if (brand === "avif" || brand === "avis" || brand === "mif1") {
      return "image/avif";
    }
  }

  return null;
}

function mapMediaRow(r: RawMediaRow): MediaAssetRecord {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(r.tags_json) as unknown;
    if (Array.isArray(parsed)) tags = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    tags = [];
  }
  const label = (r.caption || r.title).replace(/[\]|]/g, "").trim();
  return {
    id: r.id,
    relPath: r.rel_path,
    mimeType: r.mime_type as AllowedMediaMime,
    byteSize: r.byte_size,
    sha256: r.sha256,
    project: r.project,
    noteId: r.note_id,
    title: r.title,
    caption: r.caption,
    tags,
    commitSha: r.commit_sha,
    author: r.author,
    createdAt: r.created_at,
    apiUrl: `/api/media/${encodeURIComponent(r.id)}`,
    obsidianEmbed: label ? `![[${r.rel_path}|${label}]]` : `![[${r.rel_path}]]`,
  };
}

function decodeBase64Input(raw: string): Buffer {
  let cleaned = raw.trim();
  const dataUrlMatch = /^data:([^;]+);base64,([\s\S]+)$/i.exec(cleaned);
  if (dataUrlMatch?.[2]) {
    cleaned = dataUrlMatch[2];
  }
  cleaned = cleaned.replace(/\s+/g, "");
  if (!cleaned || !/^[A-Za-z0-9+/=_-]+$/.test(cleaned)) {
    throw new Error("Invalid base64 image data.");
  }
  // Normalize base64url if provided
  cleaned = cleaned.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(cleaned, "base64");
}

async function fetchGitHubBinaryFile(
  repoUrl: string,
  relPath: string,
  ref?: string,
): Promise<{ buf: Buffer; commitSha: string }> {
  const parsed = parseGitHubRepo(repoUrl);
  if (!parsed) {
    throw new Error(`Invalid GitHub repo_root "${repoUrl}" for media fetch.`);
  }
  const safeRel = assertSafeIngestPath(relPath);
  const { commitSha } = await resolveGitHubRefSha(parsed, ref);
  const { token, apiBase } = getGitHubConfig();
  const encodedPath = safeRel.split("/").map((s) => encodeURIComponent(s)).join("/");
  const headers: Record<string, string> = {
    Accept: "application/vnd.github.raw+json",
    "User-Agent": "ai-brain-vault/1.0",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30_000);
  try {
    const res = await fetch(
      `${apiBase}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(commitSha)}`,
      { headers, redirect: "follow", signal: ctrl.signal },
    );
    if (!res.ok) {
      const msg = redactSecret((await res.text().catch(() => "")).slice(0, 160), token);
      throw new Error(`GitHub media fetch failed (HTTP ${res.status}) for ${safeRel}@${commitSha.slice(0, 7)}: ${msg}`);
    }
    const len = Number.parseInt(res.headers.get("content-length") ?? "0", 10);
    if (Number.isFinite(len) && len > MAX_MEDIA_BYTES) {
      throw new Error(`Media exceeds ${Math.round(MAX_MEDIA_BYTES / 1048576)} MiB limit.`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return { buf, commitSha };
  } finally {
    clearTimeout(timer);
  }
}

export interface AttachMediaOptions {
  title: string;
  base64?: string;
  repoRoot?: string;
  file?: string;
  branch?: string;
  commitSha?: string;
  mimeType?: string;
  project?: string;
  noteId?: string;
  caption?: string;
  tags?: string[];
  author?: string;
  secretPolicy?: SecretPolicy;
}

/**
 * Validates and persists a PNG/JPEG/GIF/WebP/AVIF visual reference into
 * `vault/04_ARTIFACTS/media/` + SQLite `media_assets`.
 */
export async function attachMediaAsset(
  vdb: VaultDatabase,
  vaultRoot: string,
  opts: AttachMediaOptions,
): Promise<{ asset: MediaAssetRecord; deduplicated: boolean }> {
  let buf: Buffer;
  let resolvedSha = opts.commitSha?.trim() || null;

  if (opts.base64?.trim()) {
    buf = decodeBase64Input(opts.base64);
  } else if (opts.repoRoot?.trim() && opts.file?.trim()) {
    const gh = parseGitHubRepo(opts.repoRoot);
    if (gh) {
      const fetched = await fetchGitHubBinaryFile(
        opts.repoRoot,
        opts.file,
        opts.commitSha ?? opts.branch,
      );
      buf = fetched.buf;
      resolvedSha = fetched.commitSha;
    } else if (fs.existsSync(opts.repoRoot) && fs.statSync(opts.repoRoot).isDirectory()) {
      const safeRel = assertSafeIngestPath(opts.file);
      const realRoot = fs.realpathSync(opts.repoRoot);
      const candidate = path.resolve(realRoot, safeRel);
      const rel = path.relative(realRoot, candidate);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new SecurityError("PATH_TRAVERSAL", `Refused media path outside repo: "${opts.file}".`);
      }
      const realTarget = fs.realpathSync(candidate);
      const realRel = path.relative(realRoot, realTarget);
      if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
        throw new SecurityError("SYMLINK_ESCAPE", `Refused symlink escaping repo: "${opts.file}".`);
      }
      buf = fs.readFileSync(realTarget);
    } else {
      throw new Error(`Cannot fetch media from repo_root "${opts.repoRoot}". Pass base64 or a valid GitHub URL.`);
    }
  } else {
    throw new Error(`attach_media requires base64 (or data URL), or repo_root + file.`);
  }

  if (buf.length === 0) {
    throw new Error("Media payload is empty.");
  }
  if (buf.length > MAX_MEDIA_BYTES) {
    throw new Error(`Media exceeds ${Math.round(MAX_MEDIA_BYTES / 1048576)} MiB safety limit (${buf.length} bytes).`);
  }

  const detectedMime = detectImageMimeFromBytes(buf);
  if (!detectedMime) {
    throw new SecurityError(
      "UNSUPPORTED_MEDIA",
      "Rejected unsupported or unrecognized media binary. Allowed formats: PNG, JPEG, GIF, WebP, AVIF (verified via magic bytes).",
    );
  }
  if (opts.mimeType?.trim() && opts.mimeType.trim().toLowerCase() !== detectedMime) {
    const declared = opts.mimeType.trim().toLowerCase();
    // Allow image/jpg alias for image/jpeg
    if (!(declared === "image/jpg" && detectedMime === "image/jpeg")) {
      throw new SecurityError(
        "MIME_MISMATCH",
        `Declared mime_type "${opts.mimeType}" does not match actual binary format "${detectedMime}".`,
      );
    }
  }

  if (resolvedSha && !COMMIT_SHA_RE.test(resolvedSha)) {
    throw new Error(`Invalid commit_sha "${resolvedSha}". Expected 7-40 hex characters.`);
  }

  const hash = crypto.createHash("sha256").update(buf).digest("hex");
  const project = normalizeProjectSlug(opts.project);
  const noteId = opts.noteId?.trim() || null;
  const policy = opts.secretPolicy ?? "redact";
  const title = applySecretPolicy(opts.title.trim().slice(0, 120) || "Visual Reference", policy).content;
  const caption = applySecretPolicy((opts.caption ?? "").trim().slice(0, 300), policy).content;
  const author = opts.author?.trim() || "agent";
  const tags = Array.from(
    new Set((opts.tags ?? []).map((t) => t.trim().toLowerCase().replace(/^#/, "")).filter(Boolean)),
  ).slice(0, 12);

  // Deduplicate exact same image attached to same note/project
  const existing = vdb.db
    .prepare(
      `SELECT * FROM media_assets
       WHERE sha256 = ? AND COALESCE(note_id, '') = COALESCE(?, '') AND COALESCE(project, '') = COALESCE(?, '')
       LIMIT 1`,
    )
    .get(hash, noteId, project) as RawMediaRow | undefined;

  if (existing) {
    return { asset: mapMediaRow(existing), deduplicated: true };
  }

  const slug = slugify(title, 32);
  // Match the deduplication scope. Reusing an image in a second project
  // or note must not replace the first row or share its deletable path.
  const suffix = crypto.createHash("sha256")
    .update(JSON.stringify([hash, project, noteId]))
    .digest("hex")
    .slice(0, 20);
  const id = `med-${slug}-${suffix}`;
  const ext = MIME_TO_EXT[detectedMime];
  const relPath = path.posix.join("04_ARTIFACTS", "media", `${id}${ext}`);
  const absPath = assertInsideVault(vaultRoot, relPath);
  const nowIso = new Date().toISOString();

  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, buf);
  fs.renameSync(tmpPath, absPath);

  vdb.withTransaction(() => {
    vdb.db
      .prepare(
        `INSERT OR REPLACE INTO media_assets (
           id, rel_path, mime_type, byte_size, sha256, project, note_id,
           title, caption, tags_json, commit_sha, author, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        relPath,
        detectedMime,
        buf.length,
        hash,
        project,
        noteId,
        title,
        caption,
        JSON.stringify(tags),
        resolvedSha,
        author,
        nowIso,
      );
  });

  const saved = vdb.db
    .prepare("SELECT * FROM media_assets WHERE id = ?")
    .get(id) as unknown as RawMediaRow;
  return { asset: mapMediaRow(saved), deduplicated: false };
}

export function listMediaAssets(
  db: DatabaseSync,
  opts?: { project?: string; noteId?: string; query?: string; limit?: number },
): MediaAssetRecord[] {
  const limit = Math.max(1, Math.min(60, opts?.limit ?? 20));
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  const normProj = normalizeProjectSlug(opts?.project);
  if (normProj) {
    clauses.push("LOWER(project) = LOWER(?)");
    params.push(normProj);
  }
  if (opts?.noteId?.trim()) {
    clauses.push("note_id = ?");
    params.push(opts.noteId.trim());
  }
  if (opts?.query?.trim()) {
    const pat = `%${opts.query.trim().toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    clauses.push(
      "(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(caption) LIKE ? ESCAPE '\\' OR LOWER(tags_json) LIKE ? ESCAPE '\\')",
    );
    params.push(pat, pat, pat);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT * FROM media_assets ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...params, limit) as unknown as RawMediaRow[];
  return rows.map(mapMediaRow);
}

export function getMediaAsset(
  db: DatabaseSync,
  vaultRoot: string,
  opts: { id: string; includeBytes?: boolean },
): { asset: MediaAssetRecord; bytes: Buffer | null; inlineBase64: string | null } {
  const row = db
    .prepare("SELECT * FROM media_assets WHERE id = ? LIMIT 1")
    .get(opts.id.trim()) as RawMediaRow | undefined;
  if (!row) {
    throw new Error(`Media asset not found: "${opts.id}".`);
  }
  const asset = mapMediaRow(row);
  if (!opts.includeBytes) {
    return { asset, bytes: null, inlineBase64: null };
  }
  const absPath = assertInsideVault(vaultRoot, asset.relPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Media file missing on disk: "${asset.relPath}".`);
  }
  const bytes = fs.readFileSync(absPath);
  const inlineBase64 =
    bytes.length <= MAX_INLINE_MCP_IMAGE_BYTES ? bytes.toString("base64") : null;
  return { asset, bytes, inlineBase64 };
}

export function deleteMediaAsset(
  vdb: VaultDatabase,
  vaultRoot: string,
  id: string,
): { deleted: boolean; id: string } {
  const cleanId = id.trim();
  const row = vdb.db
    .prepare("SELECT id, rel_path FROM media_assets WHERE id = ? LIMIT 1")
    .get(cleanId) as { id: string; rel_path: string } | undefined;
  if (!row) return { deleted: false, id: cleanId };

  vdb.withTransaction(() => {
    vdb.db.prepare("DELETE FROM media_assets WHERE id = ?").run(row.id);
  });

  try {
    const absPath = assertInsideVault(vaultRoot, row.rel_path);
    if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
  } catch {
    // non-fatal file cleanup
  }
  return { deleted: true, id: row.id };
}
