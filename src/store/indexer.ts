import fs from "node:fs";
import path from "node:path";
import { toPosixRelPath } from "../core/fs-atomic.js";
import { parseMarkdownNote } from "../core/parser.js";
import type { ParsedNote } from "../core/types.js";
import type { VaultDatabase } from "./db.js";

const IGNORED_DIRS = new Set([".vault", ".git", ".obsidian", "node_modules"]);

export function walkVaultMarkdownFiles(vaultRoot: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(vaultRoot)) return results;

  const stack: string[] = [path.resolve(vaultRoot)];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          stack.push(path.join(dir, entry.name));
        }
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        results.push(path.join(dir, entry.name));
      }
    }
  }

  return results.sort();
}

export function upsertParsedNoteInTx(vdb: VaultDatabase, parsed: ParsedNote): void {
  const { db } = vdb;
  const fm = parsed.frontmatter;

  // Ensure no stale row exists at this same path under a different ID
  const existingAtPath = db
    .prepare("SELECT id FROM notes WHERE path = ?")
    .get(parsed.relativePath) as { id: string } | undefined;
  if (existingAtPath && existingAtPath.id !== fm.id) {
    db.prepare("DELETE FROM notes_fts WHERE note_id = ?").run(existingAtPath.id);
    db.prepare("DELETE FROM notes WHERE id = ?").run(existingAtPath.id);
  }

  db.prepare(
    `INSERT INTO notes (
      id, path, title, type, status, project, tldr, summary,
      token_count, char_count, content_hash, rev, author,
      created_at, updated_at, superseded_by, expires_at, is_archived
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      path = excluded.path,
      title = excluded.title,
      type = excluded.type,
      status = excluded.status,
      project = excluded.project,
      tldr = excluded.tldr,
      summary = excluded.summary,
      token_count = excluded.token_count,
      char_count = excluded.char_count,
      content_hash = excluded.content_hash,
      rev = excluded.rev,
      author = excluded.author,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at,
      superseded_by = excluded.superseded_by,
      expires_at = excluded.expires_at,
      is_archived = excluded.is_archived`,
  ).run(
    fm.id,
    parsed.relativePath,
    fm.title,
    fm.type,
    fm.status,
    fm.project,
    fm.tldr,
    parsed.summary,
    parsed.tokenCount,
    parsed.charCount,
    parsed.contentHash,
    fm.rev,
    fm.author,
    fm.created,
    fm.updated,
    fm.superseded_by,
    fm.expires_at,
    parsed.isArchived ? 1 : 0,
  );

  // Replace sections
  db.prepare("DELETE FROM sections WHERE note_id = ?").run(fm.id);
  const insertSec = db.prepare(
    `INSERT INTO sections (
      note_id, heading_path, heading, depth, ordinal,
      start_line, end_line, token_count, content_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const s of parsed.sections) {
    insertSec.run(
      fm.id,
      s.headingPath,
      s.heading,
      s.depth,
      s.ordinal,
      s.startLine,
      s.endLine,
      s.tokenCount,
      s.contentHash,
    );
  }

  // Replace tags
  db.prepare("DELETE FROM note_tags WHERE note_id = ?").run(fm.id);
  const insertTag = db.prepare(
    "INSERT OR IGNORE INTO note_tags (note_id, tag) VALUES (?, ?)",
  );
  for (const tag of fm.tags) {
    insertTag.run(fm.id, tag);
  }

  // Replace outgoing links
  db.prepare("DELETE FROM links WHERE source_id = ?").run(fm.id);
  const insertLink = db.prepare(
    `INSERT OR IGNORE INTO links (source_id, target_ref, target_id, relation, context)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (const link of parsed.links) {
    insertLink.run(fm.id, link.targetRef, null, link.relation, link.context);
  }

  // Replace FTS entry
  db.prepare("DELETE FROM notes_fts WHERE note_id = ?").run(fm.id);
  const headingsText = parsed.sections.map((s) => s.heading).join(" | ");
  db.prepare(
    `INSERT INTO notes_fts (note_id, title, tags, tldr, summary, headings, body)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    fm.id,
    fm.title,
    fm.tags.join(" "),
    fm.tldr,
    parsed.summary,
    headingsText,
    parsed.body,
  );
}

/**
 * Resolves all links.target_id values against current notes by exact ID,
 * case-insensitive title, or markdown basename.
 */
export function resolveAllLinksInTx(vdb: VaultDatabase): number {
  const { db } = vdb;
  const noteRows = db
    .prepare("SELECT id, title, path FROM notes")
    .all() as Array<{ id: string; title: string; path: string }>;

  const byId = new Map<string, string>();
  const byTitle = new Map<string, string>();
  const byBase = new Map<string, string>();

  for (const row of noteRows) {
    byId.set(row.id.toLowerCase(), row.id);
    byTitle.set(row.title.toLowerCase(), row.id);
    const base = path.posix.basename(row.path, ".md").toLowerCase();
    byBase.set(base, row.id);
  }

  const allLinks = db
    .prepare("SELECT rowid, target_ref, target_id FROM links")
    .all() as Array<{ rowid: number; target_ref: string; target_id: string | null }>;

  const updateStmt = db.prepare("UPDATE links SET target_id = ? WHERE rowid = ?");
  let resolvedCount = 0;

  for (const l of allLinks) {
    const key = l.target_ref.trim().toLowerCase().replace(/\.md$/, "");
    const found = byId.get(key) ?? byTitle.get(key) ?? byBase.get(key) ?? null;
    if (found) resolvedCount++;
    if (found !== l.target_id) {
      updateStmt.run(found, l.rowid);
    }
  }

  return resolvedCount;
}

export function indexSingleFile(
  vdb: VaultDatabase,
  vaultRoot: string,
  absFilePath: string,
): ParsedNote | null {
  if (!fs.existsSync(absFilePath)) {
    removeFileFromIndex(vdb, vaultRoot, absFilePath);
    return null;
  }

  const raw = fs.readFileSync(absFilePath, "utf8");
  const stat = fs.statSync(absFilePath);
  const relPath = toPosixRelPath(vaultRoot, absFilePath);
  const parsed = parseMarkdownNote(relPath, raw, stat.mtime.toISOString());

  vdb.withTransaction(() => {
    upsertParsedNoteInTx(vdb, parsed);
    resolveAllLinksInTx(vdb);
  });

  return parsed;
}

export function removeFileFromIndex(
  vdb: VaultDatabase,
  vaultRoot: string,
  absFilePath: string,
): boolean {
  const relPath = toPosixRelPath(vaultRoot, absFilePath);
  return vdb.withTransaction(() => {
    const existing = vdb.db
      .prepare("SELECT id FROM notes WHERE path = ?")
      .get(relPath) as { id: string } | undefined;
    if (!existing) return false;
    vdb.db.prepare("DELETE FROM notes_fts WHERE note_id = ?").run(existing.id);
    vdb.db.prepare("DELETE FROM notes WHERE id = ?").run(existing.id);
    resolveAllLinksInTx(vdb);
    return true;
  });
}

export interface ReindexStats {
  scanned: number;
  indexed: number;
  skipped: number;
  removed: number;
  resolvedLinks: number;
  durationMs: number;
}

export function reindexVault(
  vdb: VaultDatabase,
  vaultRoot: string,
  fullRebuild = false,
): ReindexStats {
  const start = performance.now();
  const files = walkVaultMarkdownFiles(vaultRoot);

  const existingHashes = new Map<string, string>();
  if (!fullRebuild) {
    const rows = vdb.db
      .prepare("SELECT path, content_hash FROM notes")
      .all() as Array<{ path: string; content_hash: string }>;
    for (const r of rows) {
      existingHashes.set(r.path, r.content_hash);
    }
  }

  const seenPaths = new Set<string>();
  const toUpsert: ParsedNote[] = [];
  let skipped = 0;

  for (const absPath of files) {
    const relPath = toPosixRelPath(vaultRoot, absPath);
    seenPaths.add(relPath);
    let raw: string;
    let mtimeIso: string;
    try {
      raw = fs.readFileSync(absPath, "utf8");
      mtimeIso = fs.statSync(absPath).mtime.toISOString();
    } catch {
      continue;
    }

    const parsed = parseMarkdownNote(relPath, raw, mtimeIso);
    if (!fullRebuild && existingHashes.get(relPath) === parsed.contentHash) {
      skipped++;
      continue;
    }
    toUpsert.push(parsed);
  }

  let removed = 0;
  let resolvedLinks = 0;

  vdb.withTransaction(() => {
    if (fullRebuild) {
      vdb.db.exec("DELETE FROM notes_fts; DELETE FROM links; DELETE FROM note_tags; DELETE FROM sections; DELETE FROM notes;");
    } else {
      const dbPaths = vdb.db
        .prepare("SELECT id, path FROM notes")
        .all() as Array<{ id: string; path: string }>;
      for (const row of dbPaths) {
        if (!seenPaths.has(row.path)) {
          vdb.db.prepare("DELETE FROM notes_fts WHERE note_id = ?").run(row.id);
          vdb.db.prepare("DELETE FROM notes WHERE id = ?").run(row.id);
          removed++;
        }
      }
    }

    for (const parsed of toUpsert) {
      upsertParsedNoteInTx(vdb, parsed);
    }
    resolvedLinks = resolveAllLinksInTx(vdb);
  });

  return {
    scanned: files.length,
    indexed: toUpsert.length,
    skipped,
    removed,
    resolvedLinks,
    durationMs: Math.round((performance.now() - start) * 100) / 100,
  };
}
