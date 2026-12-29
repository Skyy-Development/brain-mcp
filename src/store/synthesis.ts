import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { parseMarkdownNote } from "../core/parser.js";
import { assertInsideVault } from "../core/security.js";
import { estimateTokens } from "../core/tokens.js";
import type { LinkRelation, NoteRecord } from "../core/types.js";
import type { VaultEngine } from "./engine.js";
import { buildFtsMatchQuery, getNoteByIdOrPath, listAllNotes } from "./search.js";

const SYSTEM_INDEX_IDS = new Set(["idx-master", "idx-facts"]);

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "onto",
  "over",
  "under",
  "about",
  "after",
  "before",
  "between",
  "through",
  "using",
  "used",
  "are",
  "was",
  "were",
  "been",
  "being",
  "have",
  "has",
  "had",
  "not",
  "but",
  "can",
  "will",
  "just",
  "more",
  "also",
  "than",
  "then",
  "when",
  "what",
  "which",
  "where",
  "who",
  "how",
  "why",
  "all",
  "any",
  "each",
  "some",
  "such",
  "only",
  "other",
  "very",
  "should",
  "would",
  "could",
  "their",
  "there",
  "these",
  "those",
  "they",
  "them",
  "its",
  "our",
  "your",
  "you",
]);

const SUMMARY_HEADINGS = new Set([
  "executive summary",
  "summary",
  "tl;dr",
  "tldr",
  "key takeaways",
  "overview",
  "superseded notice",
]);

const RELATION_PRIORITY: Record<LinkRelation, number> = {
  supersedes: 0,
  depends_on: 1,
  part_of: 2,
  references: 3,
};

const CLOSED_TASK_STATUSES_SQL = "('done', 'cancelled', 'canceled', 'closed', 'completed')";

// ── 1. Shortest Knowledge Path (BFS) ─────────────────────────────────────────

export interface PathEdgeStep {
  fromId: string;
  toId: string;
  direction: "out" | "in";
  relation: LinkRelation;
  context: string;
}

export interface KnowledgePathResult {
  found: boolean;
  from: NoteRecord;
  to: NoteRecord;
  maxHops: number;
  hops: number;
  nodes: NoteRecord[];
  steps: PathEdgeStep[];
}

export function findKnowledgePath(
  db: DatabaseSync,
  opts: { fromId: string; toId: string; maxHops?: number },
): KnowledgePathResult {
  const from = getNoteByIdOrPath(db, opts.fromId);
  if (!from) {
    throw new Error(`Source note not found: "${opts.fromId}"`);
  }
  const to = getNoteByIdOrPath(db, opts.toId);
  if (!to) {
    throw new Error(`Target note not found: "${opts.toId}"`);
  }

  const maxHops = Math.max(1, Math.min(6, opts.maxHops ?? 6));

  if (from.id === to.id) {
    return {
      found: true,
      from,
      to,
      maxHops,
      hops: 0,
      nodes: [from],
      steps: [],
    };
  }

  const rawLinks = db
    .prepare(
      `SELECT source_id, target_id, relation, context
       FROM links
       WHERE target_id IS NOT NULL
       ORDER BY source_id ASC, target_id ASC, relation ASC`,
    )
    .all() as Array<{
    source_id: string;
    target_id: string;
    relation: string;
    context: string;
  }>;

  type AdjEdge = {
    nextId: string;
    direction: "out" | "in";
    relation: LinkRelation;
    context: string;
  };

  const adj = new Map<string, AdjEdge[]>();
  const addEdge = (nodeId: string, edge: AdjEdge) => {
    let list = adj.get(nodeId);
    if (!list) {
      list = [];
      adj.set(nodeId, list);
    }
    list.push(edge);
  };

  for (const row of rawLinks) {
    if (row.source_id === row.target_id) continue;
    const rel = row.relation as LinkRelation;
    addEdge(row.source_id, {
      nextId: row.target_id,
      direction: "out",
      relation: rel,
      context: row.context,
    });
    addEdge(row.target_id, {
      nextId: row.source_id,
      direction: "in",
      relation: rel,
      context: row.context,
    });
  }

  // Prefer higher-signal semantic relations (supersedes/depends_on/part_of) before generic references
  for (const list of adj.values()) {
    list.sort((a, b) => {
      const pa = RELATION_PRIORITY[a.relation] ?? 9;
      const pb = RELATION_PRIORITY[b.relation] ?? 9;
      if (pa !== pb) return pa - pb;
      return a.nextId.localeCompare(b.nextId);
    });
  }

  const visited = new Set<string>([from.id]);
  const parent = new Map<string, { prevId: string; step: PathEdgeStep }>();
  const queue: Array<{ id: string; depth: number }> = [{ id: from.id, depth: 0 }];
  let head = 0;
  let reached = false;

  while (head < queue.length && !reached) {
    const cur = queue[head++];
    if (!cur || cur.depth >= maxHops) continue;

    const neighbors = adj.get(cur.id);
    if (!neighbors) continue;

    for (const edge of neighbors) {
      if (visited.has(edge.nextId)) continue;
      // Avoid routing through auto-generated master dashboards as artificial hubs
      if (edge.nextId !== to.id && SYSTEM_INDEX_IDS.has(edge.nextId)) continue;

      visited.add(edge.nextId);
      parent.set(edge.nextId, {
        prevId: cur.id,
        step: {
          fromId: cur.id,
          toId: edge.nextId,
          direction: edge.direction,
          relation: edge.relation,
          context: edge.context,
        },
      });

      if (edge.nextId === to.id) {
        reached = true;
        break;
      }

      if (cur.depth + 1 < maxHops) {
        queue.push({ id: edge.nextId, depth: cur.depth + 1 });
      }
    }
  }

  if (!reached) {
    return {
      found: false,
      from,
      to,
      maxHops,
      hops: 0,
      nodes: [],
      steps: [],
    };
  }

  const steps: PathEdgeStep[] = [];
  const nodeIds: string[] = [to.id];
  let cursor = to.id;
  while (cursor !== from.id) {
    const link = parent.get(cursor);
    if (!link) break;
    steps.push(link.step);
    nodeIds.push(link.prevId);
    cursor = link.prevId;
  }
  steps.reverse();
  nodeIds.reverse();

  const nodes: NoteRecord[] = [];
  for (const id of nodeIds) {
    const rec = id === from.id ? from : id === to.id ? to : getNoteByIdOrPath(db, id);
    if (rec) nodes.push(rec);
  }

  return {
    found: true,
    from,
    to,
    maxHops,
    hops: steps.length,
    nodes,
    steps,
  };
}

// ── 2. Associative Note Recommender ──────────────────────────────────────────

export interface RelatedNoteRecommendation {
  note: NoteRecord;
  score: number;
  sharedTags: string[];
  ftsScore: number;
  commonNeighbors: string[];
}

export interface RelatedNotesResult {
  anchor: NoteRecord | null;
  queryText: string;
  excludedDirectLinks: number;
  recommendations: RelatedNoteRecommendation[];
}

function extractDistinctiveFtsOrQuery(rawText: string): string {
  const tokens = rawText
    .toLowerCase()
    .replace(/[^a-z0-9_\u00c0-\u024f]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  const distinctive = Array.from(
    new Set(tokens.filter((t) => t.length >= 3 && !STOP_WORDS.has(t))),
  ).slice(0, 24);

  if (distinctive.length > 0) {
    return distinctive.map((t) => `"${t}"`).join(" OR ");
  }

  return buildFtsMatchQuery(tokens.slice(0, 12).join(" "), "OR", false);
}

function extractTextTagCandidates(text: string): string[] {
  const out = new Set<string>();
  const hashRe = /#([a-z0-9][a-z0-9_-]*)/gi;
  let m: RegExpExecArray | null;
  while ((m = hashRe.exec(text)) !== null) {
    if (m[1]) out.add(m[1].toLowerCase());
  }
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
  for (const w of words) out.add(w);
  return Array.from(out);
}

export function findRelatedNotes(
  db: DatabaseSync,
  opts: { id?: string; text?: string; limit?: number },
): RelatedNotesResult {
  const hasId = Boolean(opts.id?.trim());
  const hasText = Boolean(opts.text?.trim());
  if (!hasId && !hasText) {
    throw new Error("Provide id and/or text to find related notes.");
  }

  const limit = Math.max(1, Math.min(15, opts.limit ?? 8));
  let anchor: NoteRecord | null = null;
  if (hasId) {
    anchor = getNoteByIdOrPath(db, opts.id!);
    if (!anchor) {
      throw new Error(`Note not found: "${opts.id}"`);
    }
  }

  const directNeighbors = new Set<string>();
  const twoHopBridges = new Map<string, Set<string>>();

  if (anchor) {
    const rawLinks = db
      .prepare(
        `SELECT source_id, target_id
         FROM links
         WHERE target_id IS NOT NULL`,
      )
      .all() as Array<{ source_id: string; target_id: string }>;

    for (const row of rawLinks) {
      if (row.source_id === row.target_id) continue;
      if (row.source_id === anchor.id) {
        directNeighbors.add(row.target_id);
      } else if (row.target_id === anchor.id) {
        directNeighbors.add(row.source_id);
      }
    }

    // 2-hop common graph neighbors (excluding system dashboards as bridges)
    const activeBridgeNeighbors = new Set<string>(
      Array.from(directNeighbors).filter((nid) => !SYSTEM_INDEX_IDS.has(nid)),
    );

    if (activeBridgeNeighbors.size > 0) {
      for (const row of rawLinks) {
        if (row.source_id === row.target_id) continue;
        if (SYSTEM_INDEX_IDS.has(row.source_id) || SYSTEM_INDEX_IDS.has(row.target_id)) continue;

        if (
          activeBridgeNeighbors.has(row.source_id) &&
          row.target_id !== anchor.id &&
          !directNeighbors.has(row.target_id)
        ) {
          let set = twoHopBridges.get(row.target_id);
          if (!set) {
            set = new Set<string>();
            twoHopBridges.set(row.target_id, set);
          }
          set.add(row.source_id);
        }

        if (
          activeBridgeNeighbors.has(row.target_id) &&
          row.source_id !== anchor.id &&
          !directNeighbors.has(row.source_id)
        ) {
          let set = twoHopBridges.get(row.source_id);
          if (!set) {
            set = new Set<string>();
            twoHopBridges.set(row.source_id, set);
          }
          set.add(row.target_id);
        }
      }
    }
  }

  // FTS5 overlap from anchor title/tldr and/or provided text
  const queryParts: string[] = [];
  if (anchor) {
    queryParts.push(anchor.title, anchor.tldr);
  }
  if (opts.text?.trim()) {
    queryParts.push(opts.text.trim());
  }
  const combinedQuery = queryParts.join(" ").trim();
  const ftsScoreMap = new Map<string, number>();

  const matchExpr = extractDistinctiveFtsOrQuery(combinedQuery);
  if (matchExpr) {
    try {
      const ftsRows = db
        .prepare(
          `SELECT
             n.id AS note_id,
             bm25(notes_fts, 0.0, 6.0, 4.0, 4.0, 3.0, 2.0, 1.0) AS bm25_score
           FROM notes_fts
           JOIN notes n ON n.id = notes_fts.note_id
           WHERE notes_fts MATCH ?
             AND n.is_archived = 0
             AND n.status != 'superseded'
           ORDER BY bm25_score ASC
           LIMIT 60`,
        )
        .all(matchExpr) as Array<{ note_id: string; bm25_score: number }>;

      for (const r of ftsRows) {
        // Add +0.25 floor so tiny-corpus SQLite FTS5 matches (where IDF clamps near 0) still score > 0
        const normalized = Math.round((Math.log1p(Math.abs(r.bm25_score)) * 1.5 + 0.25) * 100) / 100;
        ftsScoreMap.set(r.note_id, normalized);
      }
    } catch {
      // Non-fatal: fall back to tag + 2-hop graph signals
    }
  }

  // Source tag set
  const sourceTags = new Set<string>();
  if (anchor) {
    for (const tag of anchor.tags) sourceTags.add(tag.toLowerCase());
  }
  if (opts.text?.trim()) {
    for (const tok of extractTextTagCandidates(opts.text)) {
      sourceTags.add(tok);
    }
  }

  const candidates = listAllNotes(db, { includeArchived: false }).filter(
    (n) =>
      n.status !== "superseded" &&
      !SYSTEM_INDEX_IDS.has(n.id) &&
      (!anchor || (n.id !== anchor.id && !directNeighbors.has(n.id))),
  );

  const scored: RelatedNoteRecommendation[] = [];

  for (const cand of candidates) {
    const sharedTags = cand.tags.filter((t) => sourceTags.has(t.toLowerCase()));
    const ftsScore = ftsScoreMap.get(cand.id) ?? 0;
    const commonNeighbors = Array.from(twoHopBridges.get(cand.id) ?? []).sort();

    if (sharedTags.length === 0 && ftsScore === 0 && commonNeighbors.length === 0) {
      continue;
    }

    const unionTagCount = anchor
      ? new Set([...anchor.tags, ...cand.tags]).size
      : Math.max(1, cand.tags.length);
    const tagJaccard = unionTagCount > 0 ? sharedTags.length / unionTagCount : 0;
    const tagScore = sharedTags.length * 1.5 + tagJaccard * 2.0;
    const graphScore = commonNeighbors.length * 2.5;
    const totalScore = Math.round((tagScore + ftsScore + graphScore) * 100) / 100;

    scored.push({
      note: cand,
      score: totalScore,
      sharedTags,
      ftsScore,
      commonNeighbors,
    });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.note.updatedAt.localeCompare(a.note.updatedAt) ||
      a.note.id.localeCompare(b.note.id),
  );

  return {
    anchor,
    queryText: combinedQuery,
    excludedDirectLinks: directNeighbors.size,
    recommendations: scored.slice(0, limit),
  };
}

// ── 3. Portfolio, Tag Taxonomy, Recent & Stale Views ─────────────────────────

export interface ProjectSummaryRow {
  project: string;
  noteCount: number;
  openTasks: number;
  activeFacts: number;
  latestCheckpointId: string | null;
  latestCheckpointUpdated: string | null;
  lastUpdated: string;
}

export interface ProjectsPortfolioResult {
  projects: ProjectSummaryRow[];
  totalProjects: number;
  globalNotes: number;
  globalOpenTasks: number;
  globalActiveFacts: number;
}

export function getProjectsPortfolio(
  db: DatabaseSync,
  opts?: { limit?: number },
): ProjectsPortfolioResult {
  const limit = Math.max(1, Math.min(40, opts?.limit ?? 20));

  const activeNotes = listAllNotes(db, { includeArchived: false }).filter(
    (n) => n.status !== "superseded" && !SYSTEM_INDEX_IDS.has(n.id),
  );

  const map = new Map<string, ProjectSummaryRow>();
  const ensureProject = (proj: string): ProjectSummaryRow => {
    let row = map.get(proj);
    if (!row) {
      row = {
        project: proj,
        noteCount: 0,
        openTasks: 0,
        activeFacts: 0,
        latestCheckpointId: null,
        latestCheckpointUpdated: null,
        lastUpdated: "",
      };
      map.set(proj, row);
    }
    return row;
  };

  let globalNotes = 0;
  for (const n of activeNotes) {
    if (!n.project) {
      globalNotes++;
      continue;
    }
    const row = ensureProject(n.project);
    row.noteCount++;
    if (n.updatedAt > row.lastUpdated) {
      row.lastUpdated = n.updatedAt;
    }
    if (
      n.type === "checkpoint" &&
      (!row.latestCheckpointUpdated || n.updatedAt > row.latestCheckpointUpdated)
    ) {
      row.latestCheckpointId = n.id;
      row.latestCheckpointUpdated = n.updatedAt;
    }
  }

  const taskRows = db
    .prepare(
      `SELECT project, COUNT(*) AS cnt, MAX(updated_at) AS latest
       FROM tasks
       WHERE status NOT IN ${CLOSED_TASK_STATUSES_SQL}
       GROUP BY project`,
    )
    .all() as Array<{ project: string | null; cnt: number; latest: string | null }>;

  let globalOpenTasks = 0;
  for (const tr of taskRows) {
    const cnt = Number(tr.cnt ?? 0);
    if (!tr.project) {
      globalOpenTasks += cnt;
      continue;
    }
    const row = ensureProject(tr.project);
    row.openTasks += cnt;
    if (tr.latest && tr.latest > row.lastUpdated) {
      row.lastUpdated = tr.latest;
    }
  }

  const factRows = db
    .prepare(
      `SELECT project, COUNT(*) AS cnt, MAX(updated_at) AS latest
       FROM facts
       WHERE valid_until IS NULL
       GROUP BY project`,
    )
    .all() as Array<{ project: string | null; cnt: number; latest: string | null }>;

  let globalActiveFacts = 0;
  for (const fr of factRows) {
    const cnt = Number(fr.cnt ?? 0);
    if (!fr.project) {
      globalActiveFacts += cnt;
      continue;
    }
    const row = ensureProject(fr.project);
    row.activeFacts += cnt;
    if (fr.latest && fr.latest > row.lastUpdated) {
      row.lastUpdated = fr.latest;
    }
  }

  const sorted = Array.from(map.values()).sort(
    (a, b) => b.lastUpdated.localeCompare(a.lastUpdated) || a.project.localeCompare(b.project),
  );

  return {
    projects: sorted.slice(0, limit),
    totalProjects: sorted.length,
    globalNotes,
    globalOpenTasks,
    globalActiveFacts,
  };
}

export interface TagCountRow {
  tag: string;
  count: number;
}

export interface TagTaxonomyResult {
  tags: TagCountRow[];
  totalUniqueTags: number;
}

export function getTagTaxonomy(
  db: DatabaseSync,
  opts?: { limit?: number },
): TagTaxonomyResult {
  const limit = Math.max(1, Math.min(40, opts?.limit ?? 30));

  const rows = db
    .prepare(
      `SELECT nt.tag AS tag, COUNT(DISTINCT nt.note_id) AS cnt
       FROM note_tags nt
       JOIN notes n ON n.id = nt.note_id
       WHERE n.is_archived = 0
         AND n.status != 'superseded'
         AND n.id NOT IN ('idx-master', 'idx-facts')
       GROUP BY nt.tag
       ORDER BY cnt DESC, nt.tag ASC`,
    )
    .all() as Array<{ tag: string; cnt: number }>;

  const allTags: TagCountRow[] = rows.map((r) => ({
    tag: r.tag,
    count: Number(r.cnt ?? 0),
  }));

  return {
    tags: allTags.slice(0, limit),
    totalUniqueTags: allTags.length,
  };
}

export interface RecentNotesResult {
  notes: NoteRecord[];
  totalActive: number;
}

export function getRecentActiveNotes(
  db: DatabaseSync,
  opts?: { limit?: number },
): RecentNotesResult {
  const limit = Math.max(1, Math.min(40, opts?.limit ?? 15));
  const active = listAllNotes(db, { includeArchived: false }).filter(
    (n) => n.status !== "superseded" && !SYSTEM_INDEX_IDS.has(n.id),
  );

  return {
    notes: active.slice(0, limit),
    totalActive: active.length,
  };
}

export interface StaleNoteItem {
  note: NoteRecord;
  ageDays: number;
}

export interface StaleNotesResult {
  staleDays: number;
  items: StaleNoteItem[];
  totalStale: number;
}

export function getStaleActiveNotes(
  db: DatabaseSync,
  opts?: { staleDays?: number; limit?: number; nowMs?: number },
): StaleNotesResult {
  const staleDays = Math.max(1, Math.min(365, opts?.staleDays ?? 14));
  const limit = Math.max(1, Math.min(40, opts?.limit ?? 20));
  const nowMs = opts?.nowMs ?? Date.now();
  const cutoffMs = nowMs - staleDays * 86_400_000;

  const active = listAllNotes(db, { includeArchived: false }).filter(
    (n) => n.status !== "superseded" && !SYSTEM_INDEX_IDS.has(n.id),
  );

  const stale: StaleNoteItem[] = [];
  for (const note of active) {
    const updatedMs = Date.parse(note.updatedAt);
    if (Number.isNaN(updatedMs) || updatedMs >= cutoffMs) continue;
    const ageDays = Math.max(staleDays, Math.floor((nowMs - updatedMs) / 86_400_000));
    stale.push({ note, ageDays });
  }

  stale.sort(
    (a, b) =>
      b.ageDays - a.ageDays ||
      a.note.updatedAt.localeCompare(b.note.updatedAt) ||
      a.note.id.localeCompare(b.note.id),
  );

  return {
    staleDays,
    items: stale.slice(0, limit),
    totalStale: stale.length,
  };
}

// ── 4. Safe Duplicate Consolidator (vault_merge) ─────────────────────────────

export interface MergeSectionPreview {
  heading: string;
  content: string;
  tokenCount: number;
}

export interface MergeBacklinkInfo {
  sourceId: string;
  relation: LinkRelation;
}

export interface MergeNotesResult {
  dryRun: boolean;
  source: NoteRecord;
  target: NoteRecord;
  addedTags: string[];
  mergedTags: string[];
  uniqueSections: MergeSectionPreview[];
  skippedHeadings: string[];
  backlinks: MergeBacklinkInfo[];
  archiveSource: boolean;
  targetRevAfter: number;
  sourceRevAfter: number;
  archivedPath: string | null;
}

function stripHeadingLine(sectionBody: string): string {
  const lines = sectionBody.split("\n");
  return lines.slice(1).join("\n").trim();
}

export function mergeVaultNotes(
  engine: VaultEngine,
  opts: {
    sourceId: string;
    targetId: string;
    archiveSource?: boolean;
    dryRun?: boolean;
    author?: string;
  },
): MergeNotesResult {
  const source = getNoteByIdOrPath(engine.vdb.db, opts.sourceId);
  if (!source) {
    throw new Error(`Source note not found: "${opts.sourceId}"`);
  }
  const target = getNoteByIdOrPath(engine.vdb.db, opts.targetId);
  if (!target) {
    throw new Error(`Target note not found: "${opts.targetId}"`);
  }
  if (source.id === target.id) {
    throw new Error(`Cannot merge note "${source.id}" into itself.`);
  }
  if (target.isArchived) {
    throw new Error(`Target note "${target.id}" is archived. Choose an active target note.`);
  }

  const archiveSource = opts.archiveSource ?? true;
  const dryRun = opts.dryRun ?? false;
  const author = opts.author ?? "agent:mcp";

  const sourceAbs = assertInsideVault(engine.config.vaultRoot, source.path);
  const targetAbs = assertInsideVault(engine.config.vaultRoot, target.path);
  const parsedSource = parseMarkdownNote(source.path, fs.readFileSync(sourceAbs, "utf8"));
  const parsedTarget = parseMarkdownNote(target.path, fs.readFileSync(targetAbs, "utf8"));

  // Compute merged tags
  const targetTagSet = new Set(target.tags.map((t) => t.toLowerCase()));
  const addedTags = source.tags.filter((t) => !targetTagSet.has(t.toLowerCase()));
  const mergedTags = Array.from(
    new Set([...target.tags, ...source.tags].map((t) => t.trim().toLowerCase()).filter(Boolean)),
  );

  // Collect unique non-summary sections from source that are absent from target
  const existingTargetHeadings = new Set(
    parsedTarget.sections.map((s) => s.heading.trim().toLowerCase()),
  );
  const uniqueSections: MergeSectionPreview[] = [];
  const skippedHeadings: string[] = [];

  const srcSections = parsedSource.sections;
  for (let i = 0; i < srcSections.length; i++) {
    const sec = srcSections[i];
    if (!sec) continue;
    const normHeading = sec.heading.trim().toLowerCase();

    if (SUMMARY_HEADINGS.has(normHeading)) {
      skippedHeadings.push(sec.heading);
      // Skip child subsections nested directly under a summary heading
      while (i + 1 < srcSections.length && (srcSections[i + 1]?.depth ?? 0) > sec.depth) {
        i++;
      }
      continue;
    }

    if (existingTargetHeadings.has(normHeading)) {
      skippedHeadings.push(sec.heading);
      continue;
    }

    const parts: string[] = [];
    const ownContent = stripHeadingLine(sec.body);
    if (ownContent) parts.push(ownContent);

    while (i + 1 < srcSections.length) {
      const next = srcSections[i + 1];
      if (!next || next.depth <= sec.depth) break;
      const nextNorm = next.heading.trim().toLowerCase();
      if (!SUMMARY_HEADINGS.has(nextNorm) && !existingTargetHeadings.has(nextNorm)) {
        parts.push(next.body.trim());
        existingTargetHeadings.add(nextNorm);
      }
      i++;
    }

    const combinedContent = parts.join("\n\n").trim();
    if (!combinedContent) continue;

    existingTargetHeadings.add(normHeading);
    uniqueSections.push({
      heading: sec.heading,
      content: combinedContent,
      tokenCount: estimateTokens(combinedContent),
    });
  }

  // Fallback when source has no markdown headings at all
  if (srcSections.length === 0) {
    const rawBody = parsedSource.body.trim();
    if (rawBody && !parsedTarget.body.includes(rawBody)) {
      uniqueSections.push({
        heading: `Merged from ${source.id}`,
        content: rawBody,
        tokenCount: estimateTokens(rawBody),
      });
    }
  }

  // Inspect backlinks pointing to source
  const backlinkRows = engine.vdb.db
    .prepare(
      `SELECT source_id, relation
       FROM links
       WHERE target_id = ? AND source_id != ?
       ORDER BY source_id ASC, relation ASC`,
    )
    .all(source.id, source.id) as Array<{ source_id: string; relation: string }>;

  const backlinks: MergeBacklinkInfo[] = backlinkRows.map((r) => ({
    sourceId: r.source_id,
    relation: r.relation as LinkRelation,
  }));

  if (dryRun) {
    return {
      dryRun: true,
      source,
      target,
      addedTags,
      mergedTags,
      uniqueSections,
      skippedHeadings,
      backlinks,
      archiveSource,
      targetRevAfter: target.rev,
      sourceRevAfter: source.rev,
      archivedPath: null,
    };
  }

  let targetRevAfter = target.rev;
  if (addedTags.length > 0) {
    const metaRes = engine.patch({
      id: target.id,
      op: "update_meta",
      meta: { tags: mergedTags },
      author,
    });
    targetRevAfter = metaRes.rev;
  }

  for (const sec of uniqueSections) {
    const secRes = engine.patch({
      id: target.id,
      op: "upsert_section",
      target: sec.heading,
      content: sec.content,
      author,
    });
    targetRevAfter = secRes.rev;
  }

  const supersedeRes = engine.patch({
    id: source.id,
    op: "supersede",
    supersededBy: target.id,
    author,
  });
  let sourceRevAfter = supersedeRes.rev;

  let archivedPath: string | null = null;
  if (archiveSource) {
    const archRes = engine.archiveNote(source.id);
    archivedPath = archRes.newPath;
    const archivedNote = getNoteByIdOrPath(engine.vdb.db, source.id);
    if (archivedNote) {
      sourceRevAfter = archivedNote.rev;
    }
    if (engine.config.autoRegenIndex) {
      try {
        engine.regenerateMasterIndex();
      } catch {
        // Non-fatal: canonical files and SQLite are already updated
      }
    }
  }

  return {
    dryRun: false,
    source,
    target,
    addedTags,
    mergedTags,
    uniqueSections,
    skippedHeadings,
    backlinks,
    archiveSource,
    targetRevAfter,
    sourceRevAfter,
    archivedPath,
  };
}
