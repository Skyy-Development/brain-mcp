import { z } from "zod";
import { DELIVERY_STAGES, NOTE_STATUSES, NOTE_TYPES, type FactRecord, type NoteRecord, type NoteStatus } from "../../core/types.js";
import { estimateTokens, truncateToTokenBudget } from "../../core/tokens.js";
import type { VaultEngine } from "../../store/engine.js";
import { listFacts } from "../../store/facts.js";
import { getNoteByIdOrPath, getNoteSections, normalizeProjectSlug, searchVaultNotes } from "../../store/search.js";
import { listTasks, getNextTasks, TASK_STATUSES, type TaskStatus } from "../../store/workspace.js";
import { errorInfo, fitJsonToBudget } from "../results.js";
import type { ToolPackContext, ToolTextResult } from "./shared.js";

type RecordShape = Record<string, unknown>;
type Fits = (item: RecordShape) => boolean;
const idSchema = z.string().trim().min(1).max(512);
const projectSchema = z.string().trim().min(1).max(128).refine(project => {
  const normalized = normalizeProjectSlug(project);
  return normalized !== null && (normalized !== "untitled" || /[a-z0-9]/i.test(project.normalize("NFKD")));
}, "An explicit project slug is required.");
const textSchema = z.string().trim().min(1).max(512);
const limitSchema = z.number().int().min(1).max(20).optional();
const itemBudget = z.number().int().min(32).max(4000).optional();
const budgetSchema = z.number().int().min(180).max(8000).optional();
const format = z.enum(["json", "structured"]).optional();
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/i);
// Flat, strict object shape for MCP clients that reject anyOf/oneOf/tuples.
const opSchema = z.object({
  op: z.enum(["search", "read", "facts", "tasks"]),
  query: z.string().max(512).optional(), mode: z.enum(["fts", "tags"]).optional(),
  type: z.enum(NOTE_TYPES).optional(), status: z.enum([...NOTE_STATUSES, ...TASK_STATUSES]).optional(),
  tags: z.array(textSchema).max(8).optional(), depth: z.enum(["index", "snippets"]).optional(),
  limit: limitSchema, include_archived: z.boolean().optional(), max_tokens: itemBudget,
  id: idSchema.optional(), level: z.enum(["meta", "summary", "section", "full"]).optional(),
  sections: z.array(textSchema).min(1).max(8).optional(),
  line_range: z.array(z.number().int().min(1)).length(2).optional(),
  known_rev: z.number().int().min(1).optional(), known_hash: hashSchema.optional(),
  include_toc: z.boolean().optional(), entity: textSchema.optional(),
  stage: z.enum(DELIVERY_STAGES).optional(), next: z.boolean().optional(),
  include_notes: z.boolean().optional(),
}).strict();
type Operation = z.infer<typeof opSchema>;

function compactProject(project: string): string {
  const resolved = normalizeProjectSlug(project);
  if (!resolved || (resolved === "untitled" && !/[a-z0-9]/i.test(project.normalize("NFKD")))) {
    throw Object.assign(new Error("An explicit project slug is required."), { code: "PROJECT_REQUIRED" });
  }
  return resolved;
}

function tokens(value: unknown): number {
  return estimateTokens(JSON.stringify(value));
}

/** The wrapper later adds these counters; reserve their maximum width up front. */
function envelopeTokens(tool: string, value: RecordShape, budget: number): number {
  return tokens({
    provenance: { tool },
    ...value,
    budget: { requestedTokens: budget, servedTokens: budget, remainingTokens: budget },
    tokensServed: budget,
  });
}

function clipped(text: string, cap: number): string {
  return truncateToTokenBudget(text, cap).text;
}

function visibleNote(note: NoteRecord, project: string, includeArchived?: boolean): boolean {
  return normalizeProjectSlug(note.project) === project &&
    (Boolean(includeArchived) || (!note.isArchived && note.status !== "archived" && note.status !== "superseded"));
}

function identity(note: NoteRecord): RecordShape {
  return { id: note.id, rev: note.rev, hash: note.contentHash };
}

function compactRecord(note: NoteRecord): RecordShape {
  return { ...identity(note), title: note.title, type: note.type, note_status: note.status, tldr: note.tldr };
}

interface ListEntry {
  full: RecordShape;
  small: RecordShape;
}

/** Greedy ordered list: never imply a clipped/omitted row was a complete result. */
function fitList(
  base: RecordShape,
  entries: ListEntry[],
  matchedCount: number,
  fits: Fits,
  exactCount = true,
): RecordShape {
  const records: RecordShape[] = [];
  let shortened = false;
  const make = (values: RecordShape[], clippedAny: boolean) => ({
    ...base,
    status: matchedCount ? "ok" : "no_match",
    ...(exactCount ? { totalMatched: matchedCount } : { matchedAtLeast: matchedCount }),
    records: values,
    hasMore: values.length < matchedCount,
    ...(clippedAny || values.length < entries.length ? { truncated: true } : {}),
  });
  for (const entry of entries) {
    if (fits(make([...records, entry.full], shortened))) {
      records.push(entry.full);
    } else {
      const small = { ...entry.small, truncated: true };
      if (fits(make([...records, small], true))) {
        records.push(small);
        shortened = true;
      } else {
        shortened = true;
        break;
      }
    }
  }
  return make(records, shortened);
}

function boundedText(
  value: RecordShape, key: string, text: string, fits: Fits,
): RecordShape {
  const full = { ...value, [key]: text };
  if (fits(full)) return full;
  const minimal = { ...value, truncated: true, [key]: "" };
  if (!fits(minimal)) return minimal;
  let best: RecordShape = minimal;
  let lo = 1;
  let hi = Math.min(4000, estimateTokens(text));
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const attempt = { ...minimal, [key]: clipped(text, mid) };
    if (fits(attempt)) { best = attempt; lo = mid + 1; }
    else hi = mid - 1;
  }
  return best;
}

function readOperation(engine: VaultEngine, project: string, op: Operation, index: number, fits: Fits, allowance: number): RecordShape {
  const base = { index, op: "read" };
  if (!op.id) return { ...base, status: "error", reason: "NOTE_ID_REQUIRED" };
  const note = getNoteByIdOrPath(engine.vdb.db, op.id);
  if (!note || !visibleNote(note, project, op.include_archived)) {
    // Deliberately do not distinguish another project's ID from absent IDs.
    return { ...base, status: "not_found", id: op.id, reason: "NOTE_NOT_IN_SCOPE" };
  }
  if (op.known_hash && op.known_rev === undefined) {
    return { ...base, ...identity(note), status: "error", reason: "HASH_REQUIRES_REV" };
  }
  if (op.sections && op.line_range) return { ...base, status: "error", reason: "CONFLICTING_SELECTORS" };
  if (op.line_range && op.line_range[0]! > op.line_range[1]!) return { ...base, status: "error", reason: "INVALID_RANGE" };
  const level = op.level ?? (op.sections || op.line_range ? "section" : "summary");
  if (op.include_toc && level !== "meta" && level !== "summary") {
    return { ...base, status: "error", reason: "TOC_REQUIRES_META_OR_SUMMARY" };
  }
  if (level !== "section" && (op.sections || op.line_range)) {
    return { ...base, status: "error", reason: "SELECTOR_REQUIRES_SECTION_LEVEL" };
  }
  const id = identity(note);
  const mismatch = op.known_hash !== undefined && note.contentHash.toLowerCase() !== op.known_hash.toLowerCase();
  const same = op.known_rev === note.rev && !mismatch;
  const revisionMismatch = (op.known_rev !== undefined && op.known_rev > note.rev) || (op.known_rev === note.rev && mismatch);
  if (same && level !== "section") return { ...base, ...id, status: "not_modified" };

  if (level === "meta" || level === "summary") {
    const row = { ...base, status: "ok", ...compactRecord(note), ...(revisionMismatch ? { revisionMismatch: true } : {}) };
    // Structured note metadata needs no repeated formatted headers or link scans.
    let result: RecordShape = level === "meta" || !note.summary.trim() || note.summary.trim() === note.tldr.trim()
      ? row : boundedText(row, "summary", note.summary, fits);
    if (!fits(result)) {
      result = { ...row, title: clipped(note.title, 20), tldr: clipped(note.tldr, 36), truncated: true };
      if (level === "summary" && note.summary.trim() && note.summary.trim() !== note.tldr.trim()) {
        result = boundedText(result, "summary", note.summary, fits);
      }
    }
    if (op.include_toc) {
      const toc: string[] = [];
      const sections = getNoteSections(engine.vdb.db, note.id);
      for (const section of sections) {
        const candidate = { ...result, toc: [...toc, section.headingPath], ...(toc.length + 1 < sections.length ? { tocMore: true } : {}) };
        if (!fits(candidate)) break;
        toc.push(section.headingPath);
      }
      result = { ...result, toc, ...(toc.length < sections.length ? { tocMore: true, truncated: true } : {}) };
    }
    return result;
  }

  // Existing selector semantics (including same-revision missing-section checks)
  // and path confinement. No content/graph learning.
  const read = engine.read({
    id: note.id, level, sections: op.sections,
    lineRange: op.line_range ? [op.line_range[0]!, op.line_range[1]!] : undefined,
    maxTokens: Math.max(50, Math.min(3500, allowance)),
    ifChangedSinceRev: mismatch ? undefined : op.known_rev,
    includeLinks: false, learn: false,
  });
  if (read.status === "not_modified") return { ...base, ...id, status: "not_modified" };
  const row = {
    ...base, ...id, status: read.status,
    ...(read.notFoundReason ? { reason: read.notFoundReason } : {}),
    ...(read.missingSections ? { missingSectionCount: read.missingSections.length } : {}),
    ...(read.truncated ? { truncated: true } : {}),
    ...(revisionMismatch || read.revisionMismatch ? { revisionMismatch: true } : {}),
  };
  return boundedText(row, "content", read.content, fits);
}

function factEntry(f: FactRecord): ListEntry {
  const base = {
    id: f.id, entity: f.entity, ...(f.sourceNote ? { source: f.sourceNote } : {}),
    ...(f.commitSha ? { commitSha: f.commitSha } : {}),
    ...(f.stage !== "general" ? { stage: f.stage } : {}),
    confidence: f.confidence,
  };
  return {
    full: { ...base, fact: f.fact },
    small: { ...base, entity: clipped(f.entity, 16), fact: clipped(f.fact, 32) },
  };
}

function executeOperation(engine: VaultEngine, project: string, op: Operation, index: number, fits: Fits, allowance: number): RecordShape {
  const db = engine.vdb.db;
  const base = { index, op: op.op };
  const allowed: Record<Operation["op"], string[]> = {
    search: ["query","mode","type","status","tags","depth","limit","include_archived"],
    read: ["id","level","sections","line_range","known_rev","known_hash","include_toc","include_archived"],
    facts: ["query","entity","stage","limit"],
    tasks: ["status","next","include_notes","limit"],
  };
  if (Object.keys(op).some(key => key !== "op" && key !== "max_tokens" && !allowed[op.op].includes(key))) {
    return { ...base, status: "error", reason: "UNSUPPORTED_OP_FIELD" };
  }
  if (op.status && op.op === "search" && !NOTE_STATUSES.includes(op.status as NoteStatus)) {
    return { ...base, status: "error", reason: "INVALID_NOTE_STATUS" };
  }
  if (op.status && op.op === "tasks" && !TASK_STATUSES.includes(op.status as TaskStatus)) {
    return { ...base, status: "error", reason: "INVALID_TASK_STATUS" };
  }
  if (op.op === "read") return readOperation(engine, project, op, index, fits, allowance);

  const limit = op.limit ?? 5;
  if (op.op === "search") {
    if ((op.status === "archived" || op.status === "superseded") && !op.include_archived) {
      return { ...base, status: "error", reason: "ARCHIVED_REQUIRES_OPT_IN" };
    }
    // Local FTS/tag retrieval only. This avoids generating prose just to parse it,
    // embeddings/model initialization, network, cross-scope graph expansion.
    const found = searchVaultNotes(db, {
      project, query: op.query ?? "", mode: op.mode ?? "fts", type: op.type,
      status: op.status as NoteStatus | undefined, tags: op.tags, includeArchived: op.include_archived,
      includeSuperseded: op.include_archived, limit,
    });
    const entries = found.hits.filter(({ note }) => visibleNote(note, project, op.include_archived)).map(({ note, snippet }) => ({
      full: { ...compactRecord(note), ...(op.depth === "snippets" && snippet && snippet !== note.tldr ? { snippet } : {}) },
      small: { ...identity(note), type: note.type, note_status: note.status, title: clipped(note.title, 16), tldr: clipped(note.tldr, 24) },
    }));
    return fitList(base, entries, found.totalMatched, fits);
  }
  if (op.op === "facts") {
    const rows = listFacts(db, { project, strictProject: true, query: op.query, entity: op.entity, stage: op.stage, limit: limit + 1 });
    // listFacts only supplies a bounded result count. Do not invent a global count.
    return fitList(base, rows.slice(0, limit).map(factEntry), rows.length, fits, rows.length <= limit);
  }
  if (op.next && op.status !== undefined) return { ...base, status: "error", reason: "NEXT_AND_STATUS_CONFLICT" };
  const rows = op.next ? getNextTasks(db, { project, limit: limit + 1 }) : listTasks(db, { project, status: op.status as TaskStatus | undefined, limit: limit + 1 });
  return fitList(base, rows.slice(0, limit).map(t => {
    const r = { id: t.id, title: t.title, status: t.status, priority: t.priority, ...(t.linkedNote ? { note: t.linkedNote } : {}) };
    return {
      full: { ...r, ...(op.include_notes ? { notes: t.notes } : {}) },
      small: { ...r, title: clipped(t.title, 24), ...(op.include_notes ? { notes: clipped(t.notes, 32) } : {}) },
    };
  }), rows.length, fits, rows.length <= limit);
}

function batchPayload(engine: VaultEngine, project: string, operations: Operation[], budget: number): RecordShape {
  const items: RecordShape[] = [];
  const omittedIndices = operations.map((_, i) => i);

  function payload(current: RecordShape[], omitted: number[], conservative = false): RecordShape {
    const omittedAny = omitted.length > 0;
    const clippedAny = current.some(item => item.truncated === true);
    const errorCount = current.filter(item => item.status === "error").length;
    const noMatches = current.filter(item => item.status === "no_match" || item.status === "not_found").length;
    const partial = current.some(item => item.status === "partial");
    const allError = !omittedAny && errorCount === operations.length;
    const allUnchanged = !omittedAny && current.every(item => item.status === "not_modified");
    const allNoMatch = !omittedAny && noMatches === operations.length;
    return {
      status: conservative ? "partial" : allError ? "error" : omittedAny || clippedAny || partial || (errorCount && !allError) || (noMatches && !allNoMatch) ? "partial" : allUnchanged ? "not_modified" : allNoMatch ? "no_match" : "ok",
      project,
      stopReason: conservative || omittedAny ? "token_budget_exhausted" : clippedAny ? "token_budget_truncated" : allError ? "error" : errorCount ? "partial_error" : allNoMatch ? "no_match" : partial || noMatches ? "partial_no_match" : allUnchanged ? "not_modified" : "complete",
      requested: operations.length,
      items: current,
      omittedIndices: omitted,
      truncated: conservative || omittedAny || clippedAny,
    };
  }

  for (let index = 0; index < operations.length; index++) {
    const op = operations[index]!;
    const omitted = omittedIndices.filter(i => i !== index);
    const globalFits: Fits = item => envelopeTokens("vault_batch", payload([...items, item], omitted, true), budget) <= budget;
    const minimal = { index, op: op.op, status: "partial", truncated: true };
    if (!globalFits(minimal)) break;
    const remaining = budget - envelopeTokens("vault_batch", payload(items, omittedIndices, true), budget);
    const fair = Math.max(tokens(minimal) + 32, Math.floor(remaining / (operations.length - index)));
    const allowance = Math.min(op.max_tokens ?? 4000, fair);
    const fits: Fits = item => tokens(item) <= allowance && globalFits(item);
    // If metadata cannot fit the fair share, use whatever spare global budget
    // remains for a compact status. Do not execute a second retrieval.
    if (!fits(minimal)) continue;
    let item: RecordShape;
    try {
      item = executeOperation(engine, project, op, index, fits, allowance);
    } catch (e) {
      const error = errorInfo(e);
      item = { index, op: op.op, status: "error", error: { code: error.code } };
    }
    if (!fits(item)) {
      // Prefer honest omission over returning untyped/incomplete metadata.
      // Keep short errors where feasible; never hide an actual error as success.
      if (item.status === "error" || item.status === "not_found") {
        const compact = { index, op: op.op, status: item.status,
          reason: item.reason ?? (item.error as RecordShape | undefined)?.code ?? "TOOL_ERROR", truncated: true };
        if (fits(compact)) item = compact;
        else continue;
      } else if (item.status === "not_modified") {
        const compact = { index, op: op.op, status: "not_modified", truncated: true };
        if (fits(compact)) item = compact;
        else continue;
      } else continue;
    }
    items.push(item);
    omittedIndices.splice(omittedIndices.indexOf(index), 1);
  }
  return payload(items, omittedIndices);
}

const knownSchema = z.object({ id: idSchema, rev: z.number().int().min(1), hash: hashSchema.optional() }).strict();
type KnownNote = z.infer<typeof knownSchema>;
type DeltaEntry = { id: string; state: "changed" | "uncached" | "unavailable"; rev: number | null; hash: string | null; type: string | null; note_status: string | null; previous_rev: number | null; reason: string | null };

type CheckpointRef = { id: string; rev: number; hash?: string; recordedCommitSha?: string };

function checkpointRef(raw: RecordShape | null): CheckpointRef | undefined {
  if (!raw || typeof raw.id !== "string" || typeof raw.rev !== "number") return undefined;
  const combined = [raw.title, raw.tldr, raw.summary].filter(v => typeof v === "string").join("\n");
  const recordedSha = combined.match(/\blast_reviewed_main:\s*([a-f0-9]{40})\b/i)?.[1];
  return { id: raw.id, rev: raw.rev, ...(typeof raw.hash === "string" ? { hash: raw.hash } : {}), ...(recordedSha ? { recordedCommitSha: recordedSha } : {}) };
}

function deltaPayload(engine: VaultEngine, project: string, known: KnownNote[], limit: number, budget: number): RecordShape {
  // One SQLite statement: counts, classifications, ordered result prefix and
  // checkpoint are read from the same DB snapshot. No full note bodies loaded.
  const row = engine.vdb.db.prepare(`
WITH known(id, rev, hash) AS (
  SELECT json_extract(value, '$.id'), json_extract(value, '$.rev'), lower(json_extract(value, '$.hash'))
  FROM json_each(?)
), scoped AS (
  SELECT id, rev, content_hash, type, status, updated_at
  FROM notes WHERE lower(project) = ? AND is_archived = 0 AND status NOT IN ('archived','superseded')
), known_state AS (
  SELECT k.id, n.rev, n.content_hash AS hash, n.type, n.status AS note_status, n.updated_at,
    k.rev AS previous_rev,
    CASE WHEN n.id IS NULL THEN 'unavailable'
         WHEN n.rev != k.rev OR (k.hash IS NOT NULL AND lower(n.content_hash) != k.hash) THEN 'changed'
         ELSE 'unchanged' END AS state,
    CASE WHEN n.id IS NULL THEN 'NOTE_NOT_IN_SCOPE'
         WHEN n.rev < k.rev THEN 'revision_mismatch'
         WHEN n.rev != k.rev THEN 'revision_changed'
         WHEN k.hash IS NOT NULL AND lower(n.content_hash) != k.hash THEN 'hash_mismatch'
         ELSE NULL END AS reason
  FROM known k LEFT JOIN scoped n ON n.id = k.id
), pending AS (
  SELECT id, rev, hash, type, note_status, updated_at, previous_rev, state, reason FROM known_state WHERE state != 'unchanged'
  UNION ALL
  SELECT n.id,n.rev,n.content_hash,n.type,n.status,n.updated_at,NULL,'uncached',NULL
  FROM scoped n WHERE n.id NOT IN (SELECT id FROM known)
), picked AS (
  SELECT * FROM pending
  ORDER BY CASE state WHEN 'unavailable' THEN 0 WHEN 'changed' THEN 1 ELSE 2 END,
    updated_at DESC,id ASC LIMIT ?
)
SELECT
 (SELECT count(*) FROM scoped) AS active_count,
 (SELECT count(*) FROM known_state WHERE state='unchanged') AS unchanged_count,
 (SELECT count(*) FROM pending WHERE state='changed') AS changed_count,
 (SELECT count(*) FROM pending WHERE state='unavailable') AS unavailable_count,
 (SELECT count(*) FROM pending WHERE state='uncached') AS uncached_count,
 (SELECT json_group_array(json_object(
   'id', id, 'state', state, 'rev', rev, 'hash', hash, 'type', type,
   'note_status', note_status, 'previous_rev', previous_rev, 'reason', reason
 )) FROM picked) AS entries,
 (SELECT json_object('id',n.id,'rev',n.rev,'hash',n.content_hash,'title',n.title,'tldr',n.tldr,'summary',n.summary)
 FROM notes n WHERE n.id = (SELECT id FROM scoped WHERE type='checkpoint' AND status IN ('active','evergreen') ORDER BY updated_at DESC,id ASC LIMIT 1)) AS checkpoint
`).get(JSON.stringify(known), project, limit) as {
    active_count: number; unchanged_count: number; changed_count: number; unavailable_count: number;
    uncached_count: number; entries: string; checkpoint: string | null;
  };
  const cp = checkpointRef(row.checkpoint ? JSON.parse(row.checkpoint) as RecordShape : null);
  const total = row.changed_count + row.unavailable_count + row.uncached_count;
  const entries = (JSON.parse(row.entries) as DeltaEntry[]).map(e => Object.fromEntries(Object.entries(e).filter(([, value]) => value !== null)));
  const records: RecordShape[] = [];
  function make(checkpoint: CheckpointRef | undefined, current = records, conservative = false): RecordShape {
    const more = total - current.length;
    const checkpointClipped = Boolean(cp && (!checkpoint || (cp.hash && !checkpoint.hash)));
    const truncated = conservative || more > 0 || checkpointClipped;
    return {
      status: conservative || truncated ? "partial" : total === 0 && row.active_count === 0 ? "no_match" : total === 0 ? "not_modified" : "ok",
      project,
      ...(checkpoint ? { checkpoint } : cp ? { checkpointOmitted: true } : {}),
      counts: { active: row.active_count, known: known.length, unchanged: row.unchanged_count, changed: row.changed_count, unavailable: row.unavailable_count, uncached: row.uncached_count },
      records: current,
      remaining: more,
      hasMore: more > 0,
      truncated,
      stopReason: conservative || checkpointClipped || current.length < entries.length ? "token_budget_exhausted" : more > 0 ? "limit_reached" : total === 0 ? row.active_count === 0 ? "no_match" : "not_modified" : "complete",
    };
  }
  let checkpoint = cp;
  const fits = (value: RecordShape) => envelopeTokens("vault_delta", value, budget) <= budget;
  // Retain checkpoint identity and commit provenance ahead of any change list.
  if (!fits(make(checkpoint, [], true)) && checkpoint) {
    const { hash: _hash, ...small } = checkpoint;
    checkpoint = small;
  }
  if (!fits(make(checkpoint, [], true))) checkpoint = undefined;
  for (const entry of entries) {
    if (!fits(make(checkpoint, [...records, entry], true))) break;
    records.push(entry);
  }
  return make(checkpoint);
}

function response(tool: string, payload: RecordShape, budget: number, structuredOnly: boolean): ToolTextResult {
  const isError = payload.status === "error";
  if (!structuredOnly) return { ...(isError ? { isError: true } : {}), content: [], structuredContent: payload };
  // Explicit opt-in for clients consuming structuredContent: don't include a
  // redundant textual copy. Keep the same budget counters as JSON mode.
  const structured = { provenance: { tool }, ...payload };
  fitJsonToBudget(structured, budget);
  return { ...(isError ? { isError: true } : {}), content: [], structuredContent: structured };
}

export function registerBatchToolPack(ctx: ToolPackContext): void {
  const { server, engine, readOnly, runLogged } = ctx;
  server.registerTool("vault_batch", {
    description: "Budgeted project-scoped batch of local search/read/facts/tasks. Each op returns indexed status; no writes, models or network.",
    inputSchema: {
      project: projectSchema,
      operations: z.array(opSchema).min(1).max(12),
      budget_tokens: budgetSchema,
      format,
    },
    annotations: readOnly,
  }, async args => {
    const project = compactProject(args.project);
    const budget = args.budget_tokens ?? 1200;
    const structured = args.format === "structured";
    return runLogged("vault_batch", `proj=${project} ops=${args.operations.length}`, () => {
      try {
        return response("vault_batch", batchPayload(engine, project, args.operations, budget), budget, structured);
      } catch (e) {
        return response("vault_batch", { status: "error", stopReason: "error", project, error: { code: errorInfo(e).code }, truncated: false }, budget, structured);
      }
    }, structured ? { project } : { budget, jsonOnly: true, project });
  });

  server.registerTool("vault_delta", {
    description: "Refresh a project's known note revisions/hashes: changed, uncached and unavailable IDs plus latest checkpoint. Bounded and local.",
    inputSchema: {
      project: projectSchema,
      known_revs: z.array(knownSchema).max(256).refine(rows => new Set(rows.map(r => r.id)).size === rows.length, "Duplicate note IDs").optional(),
      limit: z.number().int().min(1).max(50).optional(),
      budget_tokens: budgetSchema,
      format,
    },
    annotations: readOnly,
  }, async args => {
    const project = compactProject(args.project);
    const budget = args.budget_tokens ?? 1000;
    const known = args.known_revs ?? [];
    const structured = args.format === "structured";
    return runLogged("vault_delta", `proj=${project} known=${known.length}`, () => {
      try {
        return response("vault_delta", deltaPayload(engine, project, known, args.limit ?? 20, budget), budget, structured);
      } catch (e) {
        return response("vault_delta", { status: "error", stopReason: "error", project, error: { code: errorInfo(e).code }, truncated: false }, budget, structured);
      }
    }, structured ? { project } : { budget, jsonOnly: true, project });
  });
}
