import type { DatabaseSync } from "node:sqlite";
import { slugify } from "../core/parser.js";
import type {
  NoteRecord,
  NoteStatus,
  NoteType,
  SearchHit,
  SearchMode,
  SectionRecord,
} from "../core/types.js";

const SYSTEM_NOTE_IDS = new Set(["idx-master", "idx-facts"]);

export function normalizeProjectSlug(project?: string | null): string | null {
  const trimmed = project?.trim();
  return trimmed ? slugify(trimmed, 48) : null;
}

export interface NoteFilterOptions {
  project?: string;
  type?: NoteType;
  status?: NoteStatus;
  tags?: string[];
  includeArchived?: boolean;
  includeSuperseded?: boolean;
  includeSystem?: boolean;
  excludeIds?: Set<string> | string[];
}

/**
 * Single authoritative post-expansion note filter predicate.
 */
export function matchesNoteFilters(note: NoteRecord, opts: NoteFilterOptions): boolean {
  if (!opts.includeSystem && SYSTEM_NOTE_IDS.has(note.id)) return false;
  if (!opts.includeArchived && note.isArchived) return false;
  if (!opts.includeSuperseded && opts.status !== "superseded" && note.status === "superseded") {
    return false;
  }
  if (opts.excludeIds) {
    if (opts.excludeIds instanceof Set) {
      if (opts.excludeIds.has(note.id)) return false;
    } else if (opts.excludeIds.includes(note.id)) {
      return false;
    }
  }
  const normProject = normalizeProjectSlug(opts.project);
  if (normProject && normalizeProjectSlug(note.project) !== normProject) return false;
  if (opts.type && note.type !== opts.type) return false;
  if (opts.status && note.status !== opts.status) return false;
  if (opts.tags && opts.tags.length > 0) {
    const wantedTags = opts.tags
      .map((t) => t.trim().toLowerCase().replace(/^#/, ""))
      .filter(Boolean);
    if (wantedTags.length > 0) {
      const noteTagSet = new Set(note.tags.map((t) => t.toLowerCase()));
      if (!wantedTags.some((t) => noteTagSet.has(t))) return false;
    }
  }
  return true;
}

interface RawNoteRow {
  id: string;
  path: string;
  title: string;
  type: string;
  status: string;
  project: string | null;
  tldr: string;
  summary: string;
  token_count: number;
  char_count: number;
  content_hash: string;
  rev: number;
  author: string;
  created_at: string;
  updated_at: string;
  superseded_by: string | null;
  expires_at: string | null;
  is_archived: number;
}

function mapNoteRow(row: RawNoteRow, tags: string[]): NoteRecord {
  return {
    id: row.id,
    path: row.path,
    title: row.title,
    type: row.type as NoteType,
    status: row.status as NoteStatus,
    project: row.project,
    tldr: row.tldr,
    summary: row.summary,
    tokenCount: row.token_count,
    charCount: row.char_count,
    contentHash: row.content_hash,
    rev: row.rev,
    author: row.author,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    supersededBy: row.superseded_by,
    expiresAt: row.expires_at,
    isArchived: row.is_archived === 1,
    tags,
  };
}

export function getTagsMap(db: DatabaseSync, noteIds?: string[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  let rows: Array<{ note_id: string; tag: string }>;

  if (noteIds) {
    if (noteIds.length === 0) return map;
    rows = db
      .prepare("SELECT note_id, tag FROM note_tags WHERE note_id IN (SELECT value FROM json_each(?)) ORDER BY tag")
      .all(JSON.stringify(noteIds)) as Array<{ note_id: string; tag: string }>;
  } else {
    rows = db
      .prepare("SELECT note_id, tag FROM note_tags ORDER BY tag")
      .all() as Array<{ note_id: string; tag: string }>;
  }

  for (const r of rows) {
    const list = map.get(r.note_id) ?? [];
    list.push(r.tag);
    map.set(r.note_id, list);
  }
  return map;
}

export function getNoteByIdOrPath(db: DatabaseSync, idOrPath: string): NoteRecord | null {
  const normalized = idOrPath.replace(/\\/g, "/").trim();
  const row = db
    .prepare("SELECT * FROM notes WHERE id = ? OR path = ? LIMIT 1")
    .get(normalized, normalized) as RawNoteRow | undefined;
  if (!row) return null;
  const tags = getTagsMap(db, [row.id]).get(row.id) ?? [];
  return mapNoteRow(row, tags);
}

/** Batch hydrate known note IDs, including tags, without path alias lookups or
 * a per-note SQLite statement. Always reads current rows; no cross-call cache. */
export function getNotesByIds(db: DatabaseSync, noteIds: Iterable<string>): Map<string, NoteRecord> {
  const ids = [...new Set(noteIds)];
  if (ids.length === 0) return new Map();
  const rows = db.prepare(
    "SELECT * FROM notes WHERE id IN (SELECT value FROM json_each(?))",
  ).all(JSON.stringify(ids)) as unknown as RawNoteRow[];
  const tags = getTagsMap(db, rows.map((row) => row.id));
  return new Map(rows.map((row) => [row.id, mapNoteRow(row, tags.get(row.id) ?? [])]));
}

/** Only the fields used for ranking a brief; avoid loading large note summaries
 * and tags for every note in the vault before choosing the handful to serve. */
export interface BriefCandidate {
  id: string;
  type: NoteType;
  status: NoteStatus;
  updated_at: string;
  memory_tier: string | null;
}

export function listBriefCandidates(db: DatabaseSync, project?: string): BriefCandidate[] {
  const normProject = normalizeProjectSlug(project);
  const projectClause = normProject ? "AND (LOWER(n.project) = ? OR LOWER(n.project) = LOWER(?))" : "";
  return db.prepare(
    `SELECT n.id, n.type, n.status, n.updated_at, m.memory_tier
     FROM notes n LEFT JOIN memory_state m ON m.note_id = n.id
     WHERE n.is_archived = 0 AND n.status != 'superseded' ${projectClause}
     ORDER BY n.updated_at DESC, n.rowid DESC`,
  ).all(...(normProject ? [normProject, project!.trim()] : [])) as unknown as BriefCandidate[];
}

export function listAllNotes(
  db: DatabaseSync,
  filter?: {
    project?: string;
    type?: NoteType;
    status?: NoteStatus;
    includeArchived?: boolean;
  },
): NoteRecord[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (!filter?.includeArchived) {
    clauses.push("is_archived = 0");
  }
  const normProject = normalizeProjectSlug(filter?.project);
  if (normProject) {
    clauses.push("(LOWER(project) = ? OR LOWER(project) = LOWER(?))");
    params.push(normProject, filter!.project!.trim());
  }
  if (filter?.type) {
    clauses.push("type = ?");
    params.push(filter.type);
  }
  if (filter?.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT * FROM notes ${where} ORDER BY updated_at DESC, rowid DESC`)
    .all(...params) as unknown as RawNoteRow[];

  const tagsMap = getTagsMap(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((r) => mapNoteRow(r, tagsMap.get(r.id) ?? []));
}

export function getNoteSections(db: DatabaseSync, noteId: string): SectionRecord[] {
  const rows = db
    .prepare(
      `SELECT note_id, heading_path, heading, depth, ordinal, start_line, end_line, token_count, content_hash
       FROM sections WHERE note_id = ? ORDER BY ordinal ASC`,
    )
    .all(noteId) as Array<{
    note_id: string;
    heading_path: string;
    heading: string;
    depth: number;
    ordinal: number;
    start_line: number;
    end_line: number;
    token_count: number;
    content_hash: string;
  }>;

  return rows.map((r) => ({
    noteId: r.note_id,
    headingPath: r.heading_path,
    heading: r.heading,
    depth: r.depth,
    ordinal: r.ordinal,
    startLine: r.start_line,
    endLine: r.end_line,
    tokenCount: r.token_count,
    contentHash: r.content_hash,
  }));
}

/**
 * Sanitizes arbitrary user search input into safe FTS5 match tokens so special
 * characters (C++, foo-bar, quotes, slashes) never throw SQLite syntax errors.
 */
export function buildFtsMatchQuery(rawQuery: string, operator: "AND" | "OR" = "AND", prefix = false): string {
  const tokens = rawQuery.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

  if (tokens.length === 0) return "";
  return tokens
    .map((t) => (prefix ? `"${t}"*` : `"${t}"`))
    .join(` ${operator} `);
}

export interface SearchOptions {
  query: string;
  mode?: SearchMode;
  project?: string;
  type?: NoteType;
  status?: NoteStatus;
  tags?: string[];
  includeArchived?: boolean;
  includeSuperseded?: boolean;
  includeSystem?: boolean;
  excludeIds?: string[];
  limit?: number;
}

export interface SearchResultSet {
  hits: SearchHit[];
  totalMatched: number;
}

export function searchVaultNotes(db: DatabaseSync, opts: SearchOptions): SearchResultSet {
  const mode = opts.mode ?? "fts";
  if (mode === "semantic") {
    throw new Error('Semantic queries require the asynchronous VaultEngine.searchHybrid() method.');
  }
  const limit = Math.max(1, Math.min(50, opts.limit ?? 10));
  const excludeSet = new Set(opts.excludeIds ?? []);
  const rawQueryTrim = opts.query.trim();
  const rawQueryLower = rawQueryTrim.toLowerCase();
  const explicitSystemQuery = Boolean(opts.includeSystem) || SYSTEM_NOTE_IDS.has(rawQueryLower);
  const normProject = normalizeProjectSlug(opts.project);

  const buildFilterClauses = (alias: string) => {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (!explicitSystemQuery) {
      clauses.push(`${alias}.id NOT IN ('idx-master', 'idx-facts')`);
    }
    if (!opts.includeArchived) {
      clauses.push(`${alias}.is_archived = 0`);
    }
    if (!opts.includeSuperseded && opts.status !== "superseded") {
      clauses.push(`${alias}.status != 'superseded'`);
    }
    if (normProject) {
      clauses.push(`(${alias}.project IS NOT NULL AND (LOWER(${alias}.project) = ? OR LOWER(${alias}.project) = LOWER(?)))`);
      params.push(normProject, opts.project!.trim());
    }
    if (opts.type) {
      clauses.push(`${alias}.type = ?`);
      params.push(opts.type);
    }
    if (opts.status) {
      clauses.push(`${alias}.status = ?`);
      params.push(opts.status);
    }
    const tags = opts.tags?.map((t) => t.trim().toLowerCase().replace(/^#/, "")).filter(Boolean);
    if (tags?.length) {
      clauses.push(
        `${alias}.id IN (SELECT note_id FROM note_tags WHERE tag IN (SELECT value FROM json_each(?)))`,
      );
      params.push(JSON.stringify(tags));
    }
    if (excludeSet.size) {
      clauses.push(`${alias}.id NOT IN (SELECT value FROM json_each(?))`);
      params.push(JSON.stringify([...excludeSet]));
    }
    return { clauses, params };
  };

  // Tag-only or empty-query listing mode
  if (mode === "tags" || !rawQueryTrim) {
    const { clauses, params } = buildFilterClauses("n");
    if (mode === "tags" && rawQueryTrim) {
      const qTags = rawQueryTrim
        .toLowerCase()
        .split(/[,\s]+/)
        .map((t) => t.replace(/^#/, "").trim())
        .filter(Boolean);
      if (qTags.length > 0) {
        const ph = qTags.map(() => "?").join(", ");
        clauses.push(`n.id IN (SELECT note_id FROM note_tags WHERE tag IN (${ph}))`);
        params.push(...qTags);
      }
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db
      .prepare(`SELECT n.*, count(*) OVER () AS total FROM notes n ${where} ORDER BY n.updated_at DESC LIMIT ?`)
      .all(...params, limit) as unknown as Array<RawNoteRow & { total: number }>;
    const tagsMap = getTagsMap(
      db,
      rows.map((r) => r.id),
    );
    return {
      totalMatched: rows[0]?.total ?? 0,
      hits: rows.map((r) => ({
        note: mapNoteRow(r, tagsMap.get(r.id) ?? []),
        score: 1.0,
        snippet: r.tldr,
      })),
    };
  }

  // Direct ID lookup when explicitly querying a system index note (since note_id is UNINDEXED in FTS5)
  if (SYSTEM_NOTE_IDS.has(rawQueryLower)) {
    const sysNote = getNoteByIdOrPath(db, rawQueryLower);
    if (
      sysNote &&
      matchesNoteFilters(sysNote, {
        ...opts,
        includeSystem: true,
        excludeIds: excludeSet,
      })
    ) {
      return {
        totalMatched: 1,
        hits: [{ note: sysNote, score: 10.0, snippet: sysNote.tldr }],
      };
    }
  }

  let totalMatched = 0;
  const runFts = (matchExpr: string): Array<RawNoteRow & { bm25_score: number; snippet_text: string }> => {
    if (!matchExpr) return [];
    const { clauses, params } = buildFilterClauses("n");
    const extraWhere = clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : "";
    const fetchCap = limit + 6;

    // Let FTS5 sort by its auxiliary rank column. `ORDER BY bm25(...)` uses a
    // temporary SQL B-tree and the earlier top-hits CTE ran MATCH twice.
    // The rank constraint preserves the exact BM25 weights but enables the
    // virtual table's ORDER BY optimization (pushing LIMIT into the ranked
    // iteration). Metadata filters still run before LIMIT and snippets are
    // hydrated only for returned rows. The separate count remains exact.
    const sql = `
      SELECT
        n.*,
        rank AS bm25_score,
        snippet(notes_fts, -1, '[', ']', '...', 18) AS snippet_text
      FROM notes_fts
      JOIN notes n ON n.id = notes_fts.note_id
      WHERE notes_fts MATCH ?
      AND rank MATCH 'bm25(0.0, 6.0, 4.0, 4.0, 3.0, 2.0, 1.0)'
      ${extraWhere}
      ORDER BY rank ASC
      LIMIT ?
    `;
    const matches = db.prepare(sql).all(matchExpr, ...params, fetchCap) as unknown as Array<
      RawNoteRow & { bm25_score: number; snippet_text: string }
    >;
    // Keep expensive snippet extraction bounded while reporting the true count.
    totalMatched = matches.length;
    if (matches.length === fetchCap) {
      const row = db.prepare(
        `SELECT count(*) AS total FROM notes_fts JOIN notes n ON n.id = notes_fts.note_id
         WHERE notes_fts MATCH ? ${extraWhere}`,
      ).get(matchExpr, ...params) as { total: number };
      totalMatched = row.total;
    }
    return matches;
  };

  // Try strict AND match first; fall back to prefix AND, then relaxed OR for high recall
  let rows = runFts(buildFtsMatchQuery(opts.query, "AND", false));
  if (rows.length === 0) {
    rows = runFts(buildFtsMatchQuery(opts.query, "AND", true));
  }
  if (rows.length === 0) {
    rows = runFts(buildFtsMatchQuery(opts.query, "OR", true));
  }

  const tagsMap = getTagsMap(
    db,
    rows.map((r) => r.id),
  );

  // Convert SQLite BM25 (more negative = better) into positive score with lifecycle boosts
  const queryTerms = new Set(
    opts.query
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 2),
  );

  const scored: SearchHit[] = rows.map((r) => {
    const tags = tagsMap.get(r.id) ?? [];
    const baseBm25 = Math.abs(r.bm25_score);
    let boost = 1.0;

    if (r.status === "evergreen") boost *= 1.15;
    if (r.type === "decision" || r.type === "project") boost *= 1.1;
    if (r.status === "superseded") boost *= 0.4;
    if (mode === "hybrid") {
      const tagMatches = tags.filter((t) => queryTerms.has(t)).length;
      boost *= 1 + tagMatches * 0.2;
    }

    const cleanSnippet = (r.snippet_text || r.tldr).replace(/\s+/g, " ").trim();
    return {
      note: mapNoteRow(r, tags),
      score: Math.round((baseBm25 + 0.1) * boost * 100) / 100,
      snippet: cleanSnippet,
    };
  });

  scored.sort((a, b) => b.score - a.score);

  return {
    totalMatched,
    hits: scored.slice(0, limit),
  };
}

function tokenizeSet(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter((w) => w.length >= 3),
  );
}

/**
 * Checks whether an active note already covers essentially the same topic
 * using token Jaccard similarity on title + tldr.
 */
export function findNearDuplicateNote(
  db: DatabaseSync,
  title: string,
  tldr: string,
  threshold: number,
  excludeId?: string,
): { note: NoteRecord; similarity: number } | null {
  const targetTokens = tokenizeSet(`${title} ${tldr}`);
  if (targetTokens.size < 2) return null;

  // Compare small title/TLDR projections first. The uniqueness check is on
  // every regular write; the caller only needs full metadata for the winning
  // duplicate, not every note's sections summary and tag list.
  const candidates = db.prepare(
    `SELECT id, title, tldr FROM notes WHERE is_archived = 0 AND status != 'superseded'
     ORDER BY updated_at DESC, rowid DESC`,
  ).iterate() as Iterable<{ id: string; title: string; tldr: string }>;
  let best: { id: string; similarity: number } | null = null;

  for (const cand of candidates) {
    if (cand.id === excludeId) continue;
    const candTokens = tokenizeSet(`${cand.title} ${cand.tldr}`);
    if (candTokens.size === 0) continue;

    let intersection = 0;
    for (const tok of targetTokens) {
      if (candTokens.has(tok)) intersection++;
    }
    const union = targetTokens.size + candTokens.size - intersection;
    const jaccard = union > 0 ? intersection / union : 0;

    if (jaccard >= threshold && (!best || jaccard > best.similarity)) {
      best = { id: cand.id, similarity: Math.round(jaccard * 100) / 100 };
    }
  }

  if (!best) return null;
  const note = getNotesByIds(db, [best.id]).get(best.id);
  return note ? { note, similarity: best.similarity } : null;
}
