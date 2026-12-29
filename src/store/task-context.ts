import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { parseMarkdownNote } from "../core/parser.js";
import { assertInsideVault } from "../core/security.js";
import { estimateTokens, truncateToTokenBudget } from "../core/tokens.js";
import type { NoteRecord } from "../core/types.js";
import type { VaultEngine } from "./engine.js";
import { parseGitHubRepo } from "./github.js";
import { getNoteByIdOrPath, normalizeProjectSlug, searchVaultNotes } from "./search.js";
import { recordTelemetry } from "./telemetry.js";

const STOPWORDS = new Set("a an and are as at be by can could do for from get give how i in into is it its me my of on or our please should so that the their them this to up use we what when where which who with would you your".split(" "));
const MAX_SLICE_BYTES = 256 * 1024;
const EXACT_SHA = /^[a-f0-9]{40}$/i;
const FTS_SAFETY_CAP = 16;

type Json = Record<string, unknown>;

export interface TaskContextOptions {
  project: string;
  task: string;
  budgetTokens: number;
  maxNotes?: number;
  maxFacts?: number;
  includeDrafts?: boolean;
  includeSlices?: boolean;
  repoRoot?: string;
  symbols?: string[];
}

export interface IdentityOptions {
  kind: "project" | "note";
  ref: string;
  project?: string;
  includeInactive?: boolean;
  budgetTokens: number;
}

function termsFor(task: string): string[] {
  const terms = task.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(terms.filter(t => t.length >= 2 && !STOPWORDS.has(t)))].slice(0, FTS_SAFETY_CAP);
}

function matchCount(text: string, terms: string[]): number {
  const words = new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  return terms.filter(t => words.has(t)).length;
}

function compact(value: string, cap: number): string {
  return truncateToTokenBudget(value.replace(/\s+/g, " ").trim(), cap).text;
}

function projectOf(project: string): string {
  const canonical = normalizeProjectSlug(project);
  if (!canonical || !/[\p{L}\p{N}]/u.test(project) || (canonical === "untitled" && project.trim().toLowerCase() !== "untitled")) {
    throw new Error("Provide an exact canonical project slug.");
  }
  return canonical;
}

function projectExists(db: DatabaseSync, project: string): boolean {
  return !!db.prepare(`SELECT 1 FROM notes WHERE LOWER(project)=? LIMIT 1`).get(project) ||
    !!db.prepare(`SELECT 1 FROM facts WHERE LOWER(project)=? LIMIT 1`).get(project);
}

function activeNote(note: NoteRecord, project: string, includeDrafts: boolean): boolean {
  return normalizeProjectSlug(note.project) === project && !note.isArchived &&
    (note.status === "active" || note.status === "evergreen" || (includeDrafts && note.status === "draft")) &&
    (!note.expiresAt || note.expiresAt > new Date().toISOString());
}

/** The latest current checkpoint is an indexed claim, not a live GitHub lookup.
 * Only an unambiguous full SHA on an explicit head/delivery marker is accepted.
 * A seven-character ref is never silently expanded from unrelated cache state. */
function checkpointRef(db: DatabaseSync, note: NoteRecord): Json {
  if (note.charCount > MAX_SLICE_BYTES) return { id: note.id, rev: note.rev, commitEvidence: "checkpoint_too_large" };
  const row = db.prepare("SELECT body FROM notes_fts WHERE note_id = ? LIMIT 1").get(note.id) as { body?: string } | undefined;
  const body = row?.body ?? "";
  const fenced = /^\s*(`{3,}|~{3,})/;
  let fence: string | null = null;
  let historicalDepth = 0;
  const markers: { strength: number; sha: string; key: string }[] = [];
  // Recognize explicit current-head keys, not arbitrary 40-hex content hashes.
  const explicit = /^\s*(?:[-*]\s*)?`?(last_reviewed_main|current_commit|current_head|head_sha|commit_sha|git_commit|repo_commit|head|commit)`?\s*:\s*`?([a-f0-9]{40})`?(?![a-f0-9])\b/i;
  const prose = /\b(?:github\s+main|current\s+commit|current\s+head|main\s+at)\s+`?([a-f0-9]{40})\b/i;
  for (const line of body.split("\n")) {
    const fenceMatch = line.match(fenced);
    if (fenceMatch?.[1]) {
      if (!fence) fence = fenceMatch[1];
      else if (fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading?.[1] && heading[2]) {
      const level = heading[1].length;
      if (historicalDepth && level <= historicalDepth) historicalDepth = 0;
      if (/\b(?:historical|previous|old|prior|archived|superseded|history)\b/i.test(heading[2])) historicalDepth = level;
      continue;
    }
    if (historicalDepth || /^\s*>/.test(line) || /^\s*(?:[-*]\s*)?(?:historically|previously|formerly|prior|old|archived)\b/i.test(line)) continue;
    const match = explicit.exec(line);
    if (match?.[1] && match[2]) {
      const key = match[1].toLowerCase();
      const strength = /^(last_reviewed_main|current_commit|current_head|head_sha)$/.test(key) ? 2 : 1;
      markers.push({ strength, sha: match[2].toLowerCase(), key });
    } else {
      const m = prose.exec(line);
      if (m?.[1]) markers.push({ strength: 0, sha: m[1].toLowerCase(), key: "checkpoint_prose" });
    }
  }
  // Legacy checkpoints may store the SHA only in frontmatter TLDR.
  if (!markers.length) {
    const m = /\b(?:historical|previous|old|prior|archived|formerly)\b/i.test(note.tldr) ? null : prose.exec(note.tldr);
    if (m?.[1]) markers.push({ strength: 0, sha: m[1].toLowerCase(), key: "checkpoint_tldr" });
  }
  const maxStrength = Math.max(-1, ...markers.map(m => m.strength));
  const best = markers.filter(m => m.strength === maxStrength);
  const shas = [...new Set(best.map(m => m.sha))];
  return {
    id: note.id, rev: note.rev,
    ...(shas.length === 1 ? { commitSha: shas[0], commitEvidence: best[0]!.key } :
      { commitEvidence: shas.length > 1 ? "ambiguous" : "no_exact_sha" }),
  };
}

function getLatestCheckpoint(db: DatabaseSync, project: string, now: string): NoteRecord | null {
  const row = db.prepare(`SELECT id FROM notes WHERE LOWER(project)=? AND type='checkpoint'
    AND status IN ('active','evergreen') AND is_archived=0 AND (expires_at IS NULL OR expires_at>?)
    ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get(project, now) as { id?: string } | undefined;
  const note = row?.id ? getNoteByIdOrPath(db, row.id) : null;
  return note && note.id === row?.id && activeNote(note, project, false) ? note : null;
}

interface ContextFact {
  id: string;
  entity: string;
  fact: string;
  sourceNote: string | null;
  commitSha: string | null;
  stage: string;
  confidence: number;
  updatedAt: string;
}

function factSummary(f: ContextFact, terms: string[]): Json {
  return { id: f.id, entity: compact(f.entity, 20), fact: compact(f.fact, 70), stage: f.stage,
    ...(f.sourceNote ? { sourceNote: f.sourceNote } : {}),
    ...(f.commitSha && EXACT_SHA.test(f.commitSha) ? { commitSha: f.commitSha.toLowerCase() } :
      f.commitSha ? { recordedRef: compact(f.commitSha, 16), commitUnresolved: true } : {}),
    ...(f.confidence !== 1 ? { confidence: f.confidence } : {}),
    ...(matchCount(`${f.entity} ${f.fact}`, terms) ? { relevant: true } : {}),
  };
}

function scopedFacts(db: DatabaseSync, project: string, terms: string[], cap: number): { items: ContextFact[]; hasMore: boolean } {
  if (cap === 0) return { items: [], hasMore: false };
  // Project/status/provenance filtering comes before the cap. A swarm with
  // thousands of global or stale facts cannot bury the selected project.
  const base = `SELECT f.id,f.entity,f.fact,f.source_note AS sourceNote,f.commit_sha AS commitSha,
      f.stage,f.confidence,f.updated_at AS updatedAt
    FROM facts f WHERE f.project=? AND f.valid_until IS NULL AND
      (f.source_note IS NULL OR EXISTS (SELECT 1 FROM notes n WHERE n.id=f.source_note AND n.project=f.project
        AND n.status IN ('active','evergreen') AND n.is_archived=0 AND (n.expires_at IS NULL OR n.expires_at>?)))`;
  const now = new Date().toISOString();
  const recent = db.prepare(`${base} ORDER BY f.updated_at DESC, f.rowid DESC LIMIT 33`).all(project, now) as unknown as ContextFact[];
  const topical = terms.length ? db.prepare(`${base} AND (${terms.map(() => "LOWER(f.entity || ' ' || f.fact) LIKE ?").join(" OR ")})
    ORDER BY f.updated_at DESC, f.rowid DESC LIMIT 33`).all(project, now, ...terms.map(t => `%${t}%`)) as unknown as ContextFact[] : [];
  const merged = [...new Map([...topical, ...recent].map(f => [f.id, f])).values()];
  merged.sort((a, b) => matchCount(`${b.entity} ${b.fact}`, terms) - matchCount(`${a.entity} ${a.fact}`, terms) || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  return { items: merged.slice(0, cap), hasMore: merged.length > cap || recent.length === 33 || topical.length === 33 };
}

function noteIdentity(n: NoteRecord): Json {
  return { id: n.id, rev: n.rev, type: n.type, status: n.status };
}

/** A section slice is only emitted when the on-disk bytes parse to the same
 * note/revision/content hash as the selected index row. A stale watcher/index
 * can still return a revision-labelled FTS snippet, never mixed file evidence. */
function relevantSlice(engine: VaultEngine, n: NoteRecord, terms: string[]): Json | null {
  if (!terms.length || n.charCount > MAX_SLICE_BYTES) return null;
  try {
    const p = assertInsideVault(engine.config.vaultRoot, n.path);
    const fd = fs.openSync(p, "r");
    let raw: string;
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > MAX_SLICE_BYTES) return null;
      const bytes = Buffer.allocUnsafe(st.size + 1);
      let len = 0;
      while (len < bytes.length) {
        const count = fs.readSync(fd, bytes, len, bytes.length - len, len);
        if (!count) break;
        len += count;
      }
      if (len !== st.size) return null;
      raw = bytes.subarray(0, len).toString("utf8");
    } finally { fs.closeSync(fd); }
    const parsed = parseMarkdownNote(n.path, raw);
    if (parsed.frontmatter.id !== n.id || parsed.frontmatter.rev !== n.rev || parsed.contentHash !== n.contentHash) return null;
    const selected = parsed.sections.map(s => ({ s,
      score: matchCount(s.headingPath, terms) * 4 + matchCount(s.body, terms),
    })).filter(r => r.score > 0).sort((a, b) => b.score - a.score || a.s.ordinal - b.s.ordinal)[0]?.s;
    if (!selected) return null;
    // Bound a window around the best matching line rather than always sending the section prefix.
    const lines = selected.body.split("\n");
    let bestIndex = 0, bestScore = -1;
    for (let i = 0; i < lines.length; i++) {
      const score = matchCount(lines[i]!, terms);
      if (score > bestScore) { bestScore = score; bestIndex = i; }
    }
    const from = Math.max(0, bestIndex - 1);
    const to = Math.min(lines.length, from + 5);
    const text = lines.slice(from, to).join("\n");
    const bounded = truncateToTokenBudget(text, 100);
    return { heading: compact(selected.headingPath, 30), lines: [selected.startLine + from, selected.startLine + to - 1], text: bounded.text, ...(bounded.truncated || from > 0 || to < lines.length ? { truncated: true } : {}) };
  } catch { return null; }
}

/** Only exact cached symbols at the checkpoint SHA, via a provider-verified
 * direct GitHub index policy marker. Agent ingests invalidate this marker.
 * Unknown/partial symbol absence is never treated as proof of nonexistence. */
function cachedCodePointers(db: DatabaseSync, checkpoint: Json | null, root: string | undefined, names: string[] | undefined): Json | null {
  if (!root && !names?.length) return null;
  if (!root || !names?.length) return { status: "unavailable", reason: "repo_and_symbols_required" };
  const gh = parseGitHubRepo(root);
  if (!gh || gh.branchFromUrl) return { status: "unavailable", reason: "exact_github_repo_required" };
  const sha = typeof checkpoint?.commitSha === "string" && EXACT_SHA.test(checkpoint.commitSha) ? checkpoint.commitSha : null;
  if (!sha) return { status: "unavailable", reason: "no_exact_checkpoint_sha" };
  const meta = db.prepare("SELECT value FROM meta WHERE key = ?");
  const policy = (meta.get(`code_policy:${gh.canonicalUrl}`) as { value?: string } | undefined)?.value;
  const head = (meta.get(`code_head:${gh.canonicalUrl}`) as { value?: string } | undefined)?.value;
  if (!policy || !/^json-imports-v\d+:maxFiles=\d+$/.test(policy) || head?.toLowerCase() !== sha) {
    return { status: "unavailable", reason: "verified_index_not_at_checkpoint" };
  }
  const counts = db.prepare(`SELECT count(*) AS total,
    sum(CASE WHEN content IS NOT NULL AND LOWER(commit_sha)=? THEN 1 ELSE 0 END) AS matched
    FROM code_files WHERE repo_root = ?`).get(sha, gh.canonicalUrl) as { total: number; matched: number | null };
  if (!counts.total || counts.total !== counts.matched) return { status: "unavailable", reason: "mixed_or_empty_index" };
  const items = [];
  const unresolved: string[] = [];
  const statement = db.prepare(`SELECT s.name, s.rel_path AS path, s.start_line AS startLine, s.end_line AS endLine, f.content_hash AS contentHash
    FROM code_symbols s JOIN code_files f ON f.repo_root=s.repo_root AND f.rel_path=s.rel_path
    WHERE s.repo_root=? AND LOWER(f.commit_sha)=? AND s.name=? ORDER BY s.rel_path, s.start_line LIMIT 3`);
  for (const name of [...new Set(names)]) {
    const rows = statement.all(gh.canonicalUrl, sha, name) as Array<Json>;
    if (rows.length === 1) items.push(rows[0]);
    else unresolved.push(name); // ambiguous or not present in bounded index, never guess
  }
  return { status: "verified_cached_index", repo: gh.canonicalUrl, commitSha: sha, items,
    ...(unresolved.length ? { unresolved } : {}) };
}

/** Estimate a worst-case final runLogged envelope, including provenance and
 * budget counters. This lets us spend budget on whole evidence items (not
 * partial JSON or truncated IDs) and avoids the generic fitter stripping them. */
function fits(payload: Json, tool: string, budget: number): boolean {
  return estimateTokens(JSON.stringify({ status: "ok", provenance: { tool }, truncated: true, ...payload,
    stopReason: "token_budget_exhausted", tokensServed: budget,
    budget: { requestedTokens: budget, servedTokens: budget, remainingTokens: budget },
  })) <= budget;
}

export function buildTaskContext(engine: VaultEngine, opts: TaskContextOptions): Json {
  const started = performance.now();
  const project = projectOf(opts.project);
  const db = engine.vdb.db;
  const budget = opts.budgetTokens;
  if (!projectExists(db, project)) return { status: "not_found", stopReason: "no_match", project, reason: "project_not_found" };
  const terms = termsFor(opts.task);
  const now = new Date().toISOString();
  const noteCap = opts.maxNotes ?? 4;
  const factCap = opts.maxFacts ?? 6;
  const latest = getLatestCheckpoint(db, project, now);
  const checkpoint = latest ? checkpointRef(db, latest) : null;
  const excluded = (db.prepare(`SELECT id FROM notes WHERE LOWER(project)=? AND
    (is_archived!=0 OR status NOT IN (${opts.includeDrafts ? "'active','evergreen','draft'" : "'active','evergreen'"}) OR (expires_at IS NOT NULL AND expires_at<=?))`)
    .all(project, now) as Array<{ id: string }>).map(r => r.id);
  if (latest) excluded.push(latest.id);
  const ranked = terms.length ? searchVaultNotes(db, { project, query: terms.join(" "), mode: "fts", excludeIds: excluded, limit: noteCap + 1 }) : { hits: [], totalMatched: 0 };
  const matches = ranked.hits.filter(h => activeNote(h.note, project, opts.includeDrafts === true));
  const selected = matches.slice(0, noteCap);
  const facts = scopedFacts(db, project, terms, factCap);
  const payload: Json = { status: "ok", project, truncated: false, stopReason: "complete",
    checkpoint, notes: [], facts: [], taskMatches: ranked.totalMatched,
    omitted: { notes: selected.length, facts: facts.items.length, slices: 0, code: 0 },
  };
  let budgetHit = false;
  const limitHit = ranked.totalMatched > selected.length || facts.hasMore;
  const omissions = payload.omitted as { notes: number; facts: number; slices: number; code: number };
  const notes = payload.notes as Array<Json>;
  const factItems = payload.facts as Array<Json>;
  if (!fits(payload, "vault_context", budget)) {
    // Metadata pathological (e.g. user-created multi-KiB id). Still preserve
    // exact checkpoint if feasible; generic server fitter is a final guard.
    delete payload.omitted;
    delete payload.notes;
    delete payload.facts;
    payload.status = "partial";
    payload.truncated = true;
    payload.stopReason = "token_budget_exhausted";
    if (!fits(payload, "vault_context", budget)) {
      payload.checkpoint = null;
      payload.checkpointOmitted = latest !== null;
    }
    return payload;
  }
  // Prioritize one ranked note then one relevant fact, interleaving evidence.
  // Rejected records are counted explicitly; a later short one may still fit.
  for (let i = 0; i < Math.max(selected.length, facts.items.length); i++) {
    const hit = selected[i];
    if (hit) {
      const item: Json = { ...noteIdentity(hit.note), tldr: compact(hit.note.tldr, 45) };
      const add = (value: Json) => {
        notes.push(value); omissions.notes--;
        if (fits(payload, "vault_context", budget)) return true;
        notes.pop(); omissions.notes++; return false;
      };
      if (!add(item)) {
        if (!add(noteIdentity(hit.note))) budgetHit = true;
        else budgetHit = true;
      }
    }
    const fact = facts.items[i];
    if (fact) {
      factItems.push(factSummary(fact, terms)); omissions.facts--;
      if (!fits(payload, "vault_context", budget)) { factItems.pop(); omissions.facts++; budgetHit = true; }
    }
  }
  const pointers = cachedCodePointers(db, checkpoint, opts.repoRoot, opts.symbols);
  if (pointers) {
    payload.code = pointers;
    if (!fits(payload, "vault_context", budget)) {
      const refs = Array.isArray(pointers.items) ? pointers.items : [];
      while (refs.length && !fits(payload, "vault_context", budget)) { refs.pop(); omissions.code++; budgetHit = true; }
      if (!fits(payload, "vault_context", budget)) { delete payload.code; budgetHit = true; omissions.code += (opts.symbols?.length ?? 0) - omissions.code; }
    }
  }
  // Expand ranked evidence only after fitting checkpoint + note/fact identities.
  for (const item of notes) {
    const hit = selected.find(h => h.note.id === item.id)!;
    const more: Json = { title: compact(hit.note.title, 30), excerpt: compact(hit.snippet, 55) };
    if (more.excerpt === item.tldr) delete more.excerpt;
    for (const [key, val] of Object.entries(more)) {
      item[key] = val;
      if (!fits(payload, "vault_context", budget)) { delete item[key]; budgetHit = true; }
    }
  }
  if (opts.includeSlices !== false) {
    for (const item of notes.slice(0, 2)) {
      const hit = selected.find(h => h.note.id === item.id)!;
      const slice = relevantSlice(engine, hit.note, terms);
      if (!slice) continue;
      item.slice = slice;
      if (!fits(payload, "vault_context", budget)) { delete item.slice; omissions.slices++; budgetHit = true; }
    }
  }
  payload.truncated = budgetHit || limitHit;
  payload.stopReason = budgetHit ? "token_budget_exhausted" : limitHit ? "limit_reached" : "complete";
  if (!checkpoint && notes.length === 0 && factItems.length === 0) {
    payload.status = budgetHit ? "partial" : "no_match";
    if (!budgetHit) payload.stopReason = "no_match";
  }
  // Count omitted candidates, not uninspected/global records.
  if (ranked.totalMatched > selected.length) omissions.notes += ranked.totalMatched - selected.length;
  if (facts.hasMore) payload.moreFacts = true;
  // Worst-case counters reserved above. If the last compact count increases
  // serialization enough to overflow, drop optional indicators first.
  if (!fits(payload, "vault_context", budget)) {
    delete payload.moreFacts;
    while (notes.length && !fits(payload, "vault_context", budget)) { notes.pop(); omissions.notes++; }
    while (factItems.length && !fits(payload, "vault_context", budget)) { factItems.pop(); omissions.facts++; }
    if (!fits(payload, "vault_context", budget) && payload.code) { delete payload.code; omissions.code = opts.symbols?.length ?? 0; }
    payload.truncated = true;
    payload.stopReason = "token_budget_exhausted";
  }
  const estimated = estimateTokens(JSON.stringify({ ...payload, provenance: { tool: "vault_context" }, tokensServed: budget, budget: { requestedTokens: budget, servedTokens: budget, remainingTokens: budget } }));
  const baseline = (latest?.tokenCount ?? 0) + selected.reduce((n, hit) => n + hit.note.tokenCount, 0) + estimateTokens(JSON.stringify(facts.items));
  recordTelemetry(db, { tool: "vault_context", tokensServed: estimated, baselineTokens: Math.max(estimated, baseline), latencyMs: performance.now() - started });
  return payload;
}

interface RawIdentity { id: string; path: string; title: string; project: string | null; rev: number; type: string; status: string; total: number }

export function resolveVaultIdentity(db: DatabaseSync, opts: IdentityOptions): Json {
  const budget = opts.budgetTokens;
  const ref = opts.ref.trim().replace(/\\/g, "/");
  if (!ref) return { status: "not_found", stopReason: "no_match", kind: opts.kind };
  if (opts.kind === "project") {
    const project = projectOf(ref);
    if ((opts.project !== undefined && projectOf(opts.project) !== project) || !projectExists(db, project)) return { status: "not_found", stopReason: "no_match", kind: "project", project };
    return { status: "ok", stopReason: "complete", kind: "project", project };
  }
  const project = opts.project === undefined ? undefined : projectOf(opts.project);
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (project) { where.push("LOWER(project)=?"); params.push(project); }
  if (!opts.includeInactive) { where.push("is_archived=0 AND status IN ('active','evergreen','draft') AND (expires_at IS NULL OR expires_at>?)"); params.push(new Date().toISOString()); }
  // Exact ID > exact path > exact title (case-insensitive). Ambiguity is explicit.
  // Do not probe a different project if the caller's scope misses.
  const selectors: [string, string, string][] = [["id=?", ref, "id"], ["path=?", ref, "path"], ["LOWER(title)=LOWER(?)", ref, "title"]];
  for (const [condition, value, matchedBy] of selectors) {
    const suffix = where.length ? ` AND ${where.join(" AND ")}` : "";
    const rows = db.prepare(`SELECT id,path,title,project,rev,type,status,count(*) OVER() AS total
      FROM notes WHERE ${condition}${suffix} ORDER BY id LIMIT 12`).all(value, ...params) as unknown as RawIdentity[];
    if (!rows.length) continue;
    const total = rows[0]!.total;
    const result: Json = { status: total === 1 ? "ok" : "ambiguous", kind: "note", matchedBy,
      ...(project ? { project } : {}), total, matches: [],
      truncated: false, stopReason: "complete" };
    const items = result.matches as Json[];
    for (const row of rows) {
      const item = { id: row.id, project: row.project, rev: row.rev, type: row.type, status: row.status };
      items.push(item);
      if (!fits(result, "vault_resolve", budget)) { items.pop(); break; }
    }
    // Include title/path only when they fit after matching identities.
    for (const item of items) {
      const row = rows.find(r => r.id === item.id)!;
      for (const key of ["title", "path"] as const) {
        item[key] = row[key];
        if (!fits(result, "vault_resolve", budget)) { delete item[key]; result.truncated = true; }
      }
    }
    if (items.length < total) {
      result.truncated = true; result.stopReason = items.length === rows.length ? "limit_reached" : "token_budget_exhausted";
      if (items.length === 0 && total === 1) result.status = "partial";
    }
    else if (result.truncated) result.stopReason = "token_budget_truncated";
    return result;
  }
  return { status: "not_found", stopReason: "no_match", kind: "note", ...(project ? { project } : {}), total: 0, matches: [] };
}
