import type { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { createHash } from "node:crypto";
import { applySecretPolicy, scanSecrets } from "../core/security.js";
import { estimateTokens, truncateToTokenBudget } from "../core/tokens.js";
import { assertSafeIngestPath } from "./code-memory.js";
import { checkConflicts, listHandoffs, type HandoffRecord } from "./collab.js";
import { parseGitHubRepo } from "./github.js";
import { normalizeProjectSlug } from "./search.js";

// Read-only workflow snapshots deliberately don't invoke a Git provider, read
// the working tree, hydrate note bodies, acquire leases, or learn associations.
const FULL_SHA = /^[a-f0-9]{40}$/i;
const CONTENT_HASH = /^[a-f0-9]{64}$/i;
const MAX_INDEXED_FILE_BYTES = 512 * 1024;
const INDEX_STALE_MS = 12 * 60 * 60 * 1000;
// Dates are the persisted ISO timestamps. A malformed expiry is not a
// license to trust the record (julianday returns NULL, which fails the filter).
const ACTIVE_NOTE = "is_archived = 0 AND status IN ('active', 'evergreen') AND superseded_by IS NULL AND (expires_at IS NULL OR julianday(expires_at)>julianday('now'))";
const SOURCE_NOTE_VALID = "n.id IS NOT NULL AND n.project=f.project AND n.is_archived=0 AND n.status IN ('active','evergreen') AND n.superseded_by IS NULL AND (n.expires_at IS NULL OR julianday(n.expires_at)>julianday('now'))";
const ACTIVE_FACT_SOURCE = `(f.source_note IS NULL OR COALESCE((${SOURCE_NOTE_VALID}),0))`;
const ACTIVE_FACT = `f.valid_until IS NULL AND f.superseded_by IS NULL AND ${ACTIVE_FACT_SOURCE}`;
const VALID_CONTENT_HASH_SQL = "typeof(content_hash)='text' AND length(content_hash)=64 AND content_hash NOT GLOB '*[^a-fA-F0-9]*'";
const SECTION_LIMIT = 12;
type JsonRecord = Record<string, unknown>;

function cleanIdentity(raw: string, label: string, cap: number): string {
  const value = raw.trim();
  if (!value || value.length > cap || /[\x00-\x1f\x7f]/.test(value) || scanSecrets(value).length) {
    throw new Error(`Invalid ${label}; provide a bounded, non-secret identity.`);
  }
  return value;
}
function projectOf(raw: string): string {
  const value = cleanIdentity(raw, "project", 100);
  const slug = normalizeProjectSlug(value);
  if (!slug || !/[\p{L}\p{N}]/u.test(value) || (slug === "untitled" && value.toLowerCase() !== "untitled")) {
    throw new Error("An explicit canonical project is required.");
  }
  return slug;
}
function exactSha(raw: string): string {
  const sha = raw.trim().toLowerCase();
  if (!FULL_SHA.test(sha)) throw new Error("An explicit 40-hex commit_sha is required; branch names and abbreviated SHAs are not enough.");
  return sha;
}
function filesOf(files: string[]): string[] {
  const result = new Set<string>();
  for (const raw of files) {
    const value = cleanIdentity(raw, "file path", 240);
    if (/[*?\[\]{}]/.test(value)) throw new Error("Use explicit repo-relative file paths, not glob patterns.");
    // Same path jail and sensitive-file policy as code ingestion, with no disk access.
    result.add(assertSafeIngestPath(value));
  }
  return [...result];
}
function excerpt(raw: string | null | undefined, maxTokens = 55): string {
  if (!raw) return "";
  // External Markdown edits may bypass the write-time secret guard.
  const clean = applySecretPolicy(raw, "redact").content
    .replace(/(https?:\/\/)[^\s/@]+@/gi,"$1[REDACTED]@")
    .replace(/([?&](?:access_token|token|key|password|secret|api_key)=)[^\s&#]+/gi,"$1[REDACTED]")
    .replace(/\s+/g, " ").trim();
  return truncateToTokenBudget(clean, maxTokens).text.replace(/\n/g, " ");
}
function safeRef(value: string | null | undefined): string | null {
  if (!value || scanSecrets(value).length || /[\x00-\x1f\x7f]/.test(value) || value.length > 240 ||
      /https?:\/\/[^\s/@]+@/i.test(value) || /[?&](?:access_token|token|key|password|secret|api_key)=/i.test(value)) return null;
  return value;
}

/** Resolve only the supplied stored identity. Never fall back to a default repo. */
function scopedRepoKey(db: DatabaseSync, raw: string): string {
  const request = cleanIdentity(raw, "repo_root", 240);
  if (/^(?:https?|ssh):\/\//i.test(request)) {
    let url: URL;
    try { url = new URL(request); } catch { throw new Error("Invalid repository root URL."); }
    if (url.password || (url.username && url.username !== "git") || url.search || url.hash) {
      throw new Error("Repository root URL must not contain credentials, query parameters, or a fragment.");
    }
    if (url.pathname.split("/").filter(Boolean).length !== 2) throw new Error("Provide the repository root, not a file or branch URL.");
  }
  const gh = parseGitHubRepo(request);
  if (gh?.branchFromUrl) throw new Error("Provide the repository root separately from commit_sha.");
  // GitHub identities are case insensitive. Refuse ambiguous legacy duplicate
  // keys rather than silently making a choice. Local paths remain case exact.
  const canonical = gh?.canonicalUrl;
  if (canonical) {
    const rows = db.prepare(`SELECT repo_root FROM code_files WHERE LOWER(repo_root) = LOWER(?)
      UNION SELECT repo_root FROM code_commits WHERE LOWER(repo_root) = LOWER(?)`).all(canonical, canonical) as Array<{repo_root: string}>;
    if (rows.length > 1) throw new Error("Ambiguous stored GitHub repository identity; reconcile duplicate code indices first.");
    return rows[0]?.repo_root ?? canonical;
  }
  // resolveStoredRepoKey's case-insensitive logical/path fallback is not used:
  // the caller named an exact stored logical key or an absolute local path.
  const registry = db.prepare(`SELECT repo_root FROM code_files WHERE repo_root = ?
    UNION SELECT repo_root FROM code_commits WHERE repo_root = ?`).get(request, request) as {repo_root:string} | undefined;
  if (registry) return registry.repo_root;
  if (path.isAbsolute(request)) return path.resolve(request);
  // Keep the unindexed logical identity unchanged, without resolving against cwd.
  if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(request) && !request.split("/").some(s => s === "." || s === "..")) return request;
  throw new Error("Use an exact stored repository identity, a GitHub root URL, or an absolute local repository path.");
}

export interface IndexedRepoProvenance {
  repoRoot: string;
  requestedCommit: string | null;
  indexedHead: string | null;
  source: "github_index_recorded" | "local_index_recorded" | "uploaded_index" | "unknown";
  coverage: "indexed_subset";
  files: number;
  matchingFiles: number;
  differentOrUnpinnedFiles: number;
  missingContentFiles: number;
  invalidContentHashFiles: number;
  lastIndexedAt: string | null;
  state: "matching_index" | "missing_index" | "different_head" | "mixed_index" | "unpinned_index" | "uploaded_index" | "unverified_index";
  stale: boolean;
  liveChecked: false;
}

/** Index-only provenance, never a live HEAD or full-tree verification claim. */
export function readIndexedRepoProvenance(db: DatabaseSync, explicitRepoRoot: string, commitSha: string): IndexedRepoProvenance {
  const sha = exactSha(commitSha);
  const repoRoot = scopedRepoKey(db, explicitRepoRoot);
  const meta = db.prepare("SELECT key, value FROM meta WHERE key IN (?, ?)")
    .all(`code_head:${repoRoot}`, `code_policy:${repoRoot}`) as Array<{key:string;value:string}>;
  const rawHead = meta.find(m => m.key === `code_head:${repoRoot}`)?.value?.toLowerCase() ?? null;
  const indexedHead = rawHead && FULL_SHA.test(rawHead) ? rawHead : null;
  const githubPolicy = meta.some(m => m.key === `code_policy:${repoRoot}` && !!m.value.trim());
  // Existence only: the owning principal is not disclosed.
  const hasOwner = !!db.prepare("SELECT 1 FROM meta WHERE key = ?").get(`code_owner:${repoRoot}`);
  const source = parseGitHubRepo(repoRoot) && githubPolicy ? "github_index_recorded"
    : hasOwner ? "uploaded_index" : path.isAbsolute(repoRoot) ? "local_index_recorded" : "unknown";
  const aggregate = db.prepare(`SELECT COUNT(*) AS files,
    COALESCE(SUM(CASE WHEN LOWER(commit_sha)=? THEN 1 ELSE 0 END),0) AS matching,
    COALESCE(SUM(CASE WHEN content IS NULL THEN 1 ELSE 0 END),0) AS missing,
    COALESCE(SUM(CASE WHEN ${VALID_CONTENT_HASH_SQL} THEN 0 ELSE 1 END),0) AS invalid_hash,
    MAX(indexed_at) AS last_indexed FROM code_files WHERE repo_root=?`).get(sha, repoRoot) as {
      files:number;matching:number;missing:number;invalid_hash:number;last_indexed:string|null;
    };
  const { files, matching, missing, invalid_hash, last_indexed } = aggregate;
  const state = files === 0 ? "missing_index" : !indexedHead ? "unpinned_index" : indexedHead !== sha ? "different_head"
    : matching !== files || missing > 0 || invalid_hash > 0 ? "mixed_index" : source === "uploaded_index" ? "uploaded_index"
      : source === "unknown" ? "unverified_index" : "matching_index";
  const time = last_indexed ? Date.parse(last_indexed) : NaN;
  return { repoRoot, requestedCommit: sha, indexedHead, source, coverage: "indexed_subset", files,
    matchingFiles: matching, differentOrUnpinnedFiles: files - matching, missingContentFiles: missing, invalidContentHashFiles:invalid_hash,
    lastIndexedAt: last_indexed, state, stale: !Number.isFinite(time) || Date.now() - time > INDEX_STALE_MS, liveChecked: false };
}

function projectExists(db: DatabaseSync, project: string): boolean {
  const now=new Date().toISOString();
  return !!db.prepare(`SELECT 1 FROM notes WHERE project=? AND ${ACTIVE_NOTE}
    UNION ALL SELECT 1 FROM facts WHERE project=? AND valid_until IS NULL
    UNION ALL SELECT 1 FROM tasks WHERE project=?
    UNION ALL SELECT 1 FROM handoffs WHERE project=?
    UNION ALL SELECT 1 FROM work_claims c WHERE c.project=? AND c.status='active' AND c.expires_at>?
      AND (c.lease_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM work_claims sibling WHERE sibling.lease_id=c.lease_id
        AND (sibling.status IN ('expired','preempted') OR (sibling.status='active' AND sibling.expires_at<=?))))
    LIMIT 1`).get(project, project, project, project, project, now, now);
}

type Checkpoint = { id: string; rev: number; sha: string | null; shaSource: string; summary: string; updatedAt: string };
function latestCheckpoint(db: DatabaseSync, project: string): Checkpoint | null {
  const row = db.prepare(`SELECT id, rev, tldr, summary, updated_at FROM notes WHERE project=? AND type='checkpoint'
    AND ${ACTIVE_NOTE} ORDER BY updated_at DESC,id ASC LIMIT 1`).get(project) as undefined | {
      id: string; rev: number; tldr: string; summary: string; updated_at: string;
    };
  if (!row) return null;
  const id = safeRef(row.id);
  if (!id) return null;
  // Read only exact labelled current-checkpoint evidence; never infer a SHA
  // from arbitrary hashes, old worker digests or unrelated linked notes.
  const bodyRow = db.prepare("SELECT substr(body,1,100000) AS body,length(body) AS body_length FROM notes_fts WHERE note_id=? LIMIT 1").get(row.id) as {body?:string;body_length?:number} | undefined;
  const text = `${row.tldr}\n${row.summary}\n${bodyRow?.body ?? ""}`;
  const labelled = [...text.matchAll(/(?:^|\n)\s*(?:[-*]\s*)?`?(last_reviewed_main|current_head|head_sha|commit_sha)`?\s*[:=]\s*`?([0-9a-f]{40})\b/gim)];
  const canonical = labelled.filter(m => m[1]!.toLowerCase() === "last_reviewed_main");
  const chosen = canonical.length ? canonical : labelled;
  const unique = [...new Set(chosen.map(m => m[2]!.toLowerCase()))];
  const bodyClipped = (bodyRow?.body_length ?? 0) > 100000;
  const sha = !bodyClipped && unique.length === 1 ? unique[0]! : null;
  return { id, rev: row.rev, sha, shaSource: sha ? `recorded:${chosen[0]![1]!.toLowerCase()}` : bodyClipped ? "body_limit" : unique.length > 1 ? "ambiguous" : "not_pinned",
    summary: excerpt(row.tldr, 70), updatedAt: row.updated_at };
}

function checkedFiles(db: DatabaseSync, repo: IndexedRepoProvenance, files: string[]): JsonRecord[] {
  // Read only explicitly requested, bounded cached bytes; never return content.
  // The aggregate above checks digest metadata, while here we also recompute
  // the SHA-256 for the work files to detect corrupt cached content.
  const get = db.prepare(`SELECT commit_sha, content_hash, line_count, content IS NOT NULL AS has_content,
      CASE WHEN typeof(content)='text' AND length(CAST(content AS BLOB))<=? THEN content ELSE NULL END AS bounded_content
      FROM code_files WHERE repo_root=? AND rel_path=?`);
  return files.map((file) => {
    const row = get.get(MAX_INDEXED_FILE_BYTES,repo.repoRoot,file) as {commit_sha:string|null;content_hash:unknown;line_count:number;has_content:number;bounded_content:string|null} | undefined;
    const matching = typeof row?.commit_sha==="string" && row.commit_sha.toLowerCase()===repo.requestedCommit;
    const hash = typeof row?.content_hash==="string" && CONTENT_HASH.test(row.content_hash) ? row.content_hash.toLowerCase() : null;
    const state = !row ? "not_indexed" : !matching ? "different_or_unpinned_commit" : !row.has_content ? "missing_content"
      : !hash ? "invalid_content_hash" : row.bounded_content===null ? "content_outside_validation_limit"
      : createHash("sha256").update(row.bounded_content).digest("hex")!==hash ? "content_hash_mismatch" : "indexed_at_commit";
    return { file,state,...(row && matching ? {contentHash:state==="indexed_at_commit"?hash:null,lines:row.line_count} : {}) };
  });
}

function scopedConflicts(db: DatabaseSync, opts: {project:string;repoRoot:string;agentId:string;authIdentity:string|null;files:string[]}) {
  // No authenticated principal means do not exempt the claimed agent label.
  const result = checkConflicts(db, { project: opts.project, repoRoot: opts.repoRoot,
    agentId: opts.authIdentity ? opts.agentId : "", authIdentity: opts.authIdentity ?? undefined,
    scopeKind: "file", resources: opts.files });
  const visible = result.conflicts.filter(c => normalizeProjectSlug(c.project) === opts.project);
  return { count: result.conflicts.length, outsideScopeCount: result.conflicts.length - visible.length,
    items: visible.map(c => ({file: c.requestedResource, claimId: safeRef(c.claimId), agentId: safeRef(c.agentId),
      overlappingResource: safeRef(c.resource), expiresAt: c.expiresAt, rev: c.rev})),
  };
}

// Facts have no structured policy kind yet. Treat conventional policy-like
// entity labels as important, rather than trying to interpret arbitrary prose.
const POLICY_ENTITY = `(LOWER(f.entity) IN ('policy','policies','constraint','constraints','safety','instruction','instructions','requirement','requirements','guardrail','guardrails','rule','rules','workflow','invariant','restriction','security')
  OR LOWER(f.entity) GLOB 'policy[-_ :]*' OR LOWER(f.entity) GLOB 'constraint[-_ :]*'
  OR LOWER(f.entity) GLOB 'guardrail[-_ :]*' OR LOWER(f.entity) GLOB 'security[-_ :]*')`;
const FACT_SCOPE = `FROM facts f LEFT JOIN notes n ON n.id=f.source_note WHERE f.project=? AND ${ACTIVE_FACT}
  AND (f.commit_sha IS NULL OR LOWER(f.commit_sha)=?)`;
function projectFacts(db: DatabaseSync, project: string, sha: string | null) {
  // A handoff without a valid full SHA must not match malformed empty-string
  // commit metadata. SQL NULL compares only through the explicit unpinned test.
  const commit = sha;
  const exact="f.commit_sha IS NOT NULL",policy=`f.commit_sha IS NULL AND ${POLICY_ENTITY}`,general=`f.commit_sha IS NULL AND NOT ${POLICY_ENTITY}`;
  const counts=db.prepare(`SELECT COUNT(*) AS total,
    COALESCE(SUM(CASE WHEN ${exact} THEN 1 ELSE 0 END),0) AS exact_count,
    COALESCE(SUM(CASE WHEN ${policy} THEN 1 ELSE 0 END),0) AS policy_count ${FACT_SCOPE}`)
    .get(project,commit) as {total:number;exact_count:number;policy_count:number};
  const stale = db.prepare(`SELECT COUNT(*) AS n FROM facts f LEFT JOIN notes n ON n.id=f.source_note
    WHERE f.project=? AND f.valid_until IS NULL AND (f.commit_sha IS NULL OR LOWER(f.commit_sha)=?)
    AND (f.superseded_by IS NOT NULL OR NOT ${ACTIVE_FACT_SOURCE})`).get(project,commit) as {n:number};
  const other = db.prepare(`SELECT COUNT(*) AS n FROM facts f LEFT JOIN notes n ON n.id=f.source_note WHERE f.project=? AND ${ACTIVE_FACT}
    AND f.commit_sha IS NOT NULL AND LOWER(f.commit_sha) IS NOT ?`).get(project,commit) as {n:number};
  // Exact-commit facts precede unpinned facts. A separate bounded policy
  // tranche prevents a flood of release facts from burying constraints.
  const rowOf = (where:string,offset=0,limit=SECTION_LIMIT) => (db.prepare(`SELECT f.id,f.entity,f.fact,f.stage,f.commit_sha,f.confidence,f.source_note
    ${FACT_SCOPE} AND (${where}) ORDER BY f.commit_sha IS NULL ASC,${POLICY_ENTITY} DESC,f.updated_at DESC,f.id LIMIT ? OFFSET ?`)
    .all(project,commit,limit,offset) as Array<{id:string;entity:string;fact:string;stage:string;commit_sha:string|null;confidence:number;source_note:string|null}>)
    .map(f => ({id:safeRef(f.id),entity:excerpt(f.entity,14),fact:excerpt(f.fact,55),stage:excerpt(f.stage,8),
      commitSha:safeRef(f.commit_sha),confidence:f.confidence,sourceNote:safeRef(f.source_note)}));
  return {count:counts.total,otherCommitCount:other.n,staleSourceCount:stale.n,
    exact:{count:counts.exact_count,items:counts.exact_count?rowOf(exact):[]},
    policy:{count:counts.policy_count,items:counts.policy_count?rowOf(policy):[]},
    general:{count:counts.total-counts.exact_count-counts.policy_count,items:counts.total>counts.exact_count+counts.policy_count?rowOf(general):[]},
    page:(offset:number)=>rowOf("1=1",offset)};
}

function projectPolicies(db: DatabaseSync, project:string, offset=0) {
  const where=`FROM notes WHERE project=? AND ${ACTIVE_NOTE} AND type IN ('decision','project')`;
  const count=(db.prepare(`SELECT COUNT(*) AS n ${where}`).get(project) as {n:number}).n;
  const rows=db.prepare(`SELECT id,rev,type,title,tldr,summary ${where} ORDER BY status='evergreen' DESC,updated_at DESC,id LIMIT ? OFFSET ?`)
    .all(project,SECTION_LIMIT,offset) as Array<{id:string;rev:number;type:string;title:string;tldr:string;summary:string}>;
  return {count,items:rows.map(r=>({id:safeRef(r.id),rev:r.rev,type:r.type,title:excerpt(r.title,20),summary:excerpt(r.tldr||r.summary,50)}))};
}

function projectTasks(db: DatabaseSync, project: string, offset=0) {
  const count = (db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE project=? AND status!='done'").get(project) as {n:number}).n;
  // A blocked task is important evidence, not low-value background prose.
  const tasks=db.prepare(`SELECT id,status,priority,title,notes FROM tasks WHERE project=? AND status!='done'
    ORDER BY CASE status WHEN 'blocked' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END,priority ASC,updated_at DESC,id LIMIT 5 OFFSET ?`)
    .all(project,offset) as Array<{id:string;status:string;priority:number;title:string;notes:string}>;
  return { count, items: tasks.map(t => ({id:safeRef(t.id), status:t.status, priority:t.priority,
    title:excerpt(t.title,45), next:excerpt(t.notes,50)})) };
}

function projectWarnings(db: DatabaseSync, project: string, repoRoot: string | null, offset=0) {
  // Only latest recorded issues for this exact project or explicitly requested
  // repo. Avoid the broader heuristic project-to-repo association matcher.
  const rows = db.prepare(`WITH scoped AS (
    SELECT v.target_type,v.target_id,v.status,v.issue_kind,v.checked_at,v.id,
      ROW_NUMBER() OVER (PARTITION BY v.target_type,v.target_id ORDER BY v.checked_at DESC,v.id DESC) rn
    FROM unresolved_verifications v LEFT JOIN notes n ON v.target_type='note' AND n.id=v.target_id
      LEFT JOIN facts f ON v.target_type='fact' AND f.id=v.target_id
    WHERE (v.target_type='note' AND n.project=? AND n.is_archived=0 AND n.status IN ('active','evergreen') AND n.superseded_by IS NULL)
      OR (v.target_type='fact' AND f.project=? AND f.valid_until IS NULL)
      OR (v.target_type='repo' AND v.target_id=?)
    ) SELECT target_type,target_id,status,issue_kind,checked_at,COUNT(*) OVER() total FROM scoped
      WHERE rn=1 AND status IN ('stale','drifted','contradicted','disputed','refresh_requested')
      ORDER BY checked_at DESC,id DESC LIMIT 8 OFFSET ?`).all(project,project,repoRoot ?? "",offset) as Array<{
        target_type:string;target_id:string;status:string;issue_kind:string;checked_at:string;total:number;
      }>;
  return { count:rows[0]?.total ?? 0, items: rows.map(r => ({targetType:r.target_type, targetId:safeRef(r.target_id),
    status:r.status, issueKind:excerpt(r.issue_kind,24), checkedAt:r.checked_at})) };
}

/** A bounded JSON envelope built in priority order, with explicit counts for
 * dropped sections. The shared runLogged budgeter reconciles actual counters. */
class CompactBundle {
  private omitted = 0;
  private budgetExceeded = false;
  private coreOmitted = false;
  private requiredOmitted = false;
  get allRequiredShown():boolean { return !this.requiredOmitted && !this.coreOmitted; }
  constructor(private readonly data: JsonRecord, private readonly budget: number, private readonly tool: string) {
    if (!this.fits()) {
      // Pathological identities or tiny requested budgets must not cause the
      // generic envelope fallback to erase known conflicts/readiness silently.
      const { project, commitSha, readiness, handoffId, rev } = data;
      const minimal:JsonRecord = {status:"partial", project, commitSha, handoffId, rev,
        readiness:readiness === "conflict" || readiness === "blocked" ? readiness : "review_required",
        reason:"scope_metadata_exceeds_budget",advisoryOnly:true,liveChecked:false};
      for (const key of Object.keys(data)) delete data[key];
      Object.assign(data,minimal);
      this.coreOmitted = true;
      this.budgetExceeded = true;
    }
  }
  private fits(): boolean {
    const payload = {status:"ok",provenance:{tool:this.tool},truncated:true,stopReason:"token_budget_exhausted",scopeMetadataOmitted:true,
      ...this.data, omittedCount:this.omitted + 100000,
      // Reserve room for an incomplete-evidence notice before serving any
      // optional entries. This keeps small budgets fail-closed.
      evidenceIncomplete:true,tokensServed:this.budget,
      budget:{requestedTokens:this.budget,servedTokens:this.budget,remainingTokens:this.budget}};
    return estimateTokens(JSON.stringify(payload)) <= this.budget;
  }
  add(name: string, value: unknown, omittedCount = 1, required=false): boolean {
    if (this.coreOmitted) { this.omitted += omittedCount;this.requiredOmitted ||= required; return false; }
    this.data[name] = value;
    if (this.fits()) return true;
    delete this.data[name];
    this.omitted += omittedCount;
    this.requiredOmitted ||= required;
    this.budgetExceeded = true;
    return false;
  }
  array(name: string, items: readonly unknown[], total = items.length, required=false): number {
    if (this.coreOmitted) { this.omitted += total; this.requiredOmitted ||= required && total>0; return 0; }
    // Append separately ranked tranches (e.g. unresolved files before positive
    // evidence, policy facts before delivery prose) without losing one section.
    const out = (this.data[name] as unknown[] | undefined) ?? [];
    const before = out.length;
    this.data[name] = out;
    for (const item of items) {
      out.push(item);
      if (!this.fits()) { out.pop(); this.budgetExceeded=true; break; }
    }
    if (!out.length) delete this.data[name];
    const served=out.length-before;
    this.omitted += Math.max(0,total-served);
    this.requiredOmitted ||= required && served<total;
    return served;
  }
  finish(): JsonRecord {
    if (this.requiredOmitted && (this.data.readiness==="clear_at_index_snapshot" || this.data.readiness==="ready_at_index_snapshot")) {
      this.data.readiness="review_required";
    }
    // Exact-commit facts precede general facts in the final display even though
    // constraints were reserved ahead of ordinary prose in the budget.
    if(Array.isArray(this.data.facts)) this.data.facts.sort((a,b)=>Number(!!b.commitSha)-Number(!!a.commitSha));
    return {status:this.data.status ?? "ok", ...this.data,
      ...(!this.allRequiredShown?{evidenceIncomplete:true}:{}),
      ...(this.coreOmitted?{scopeMetadataOmitted:true}:{}),
      ...(this.omitted||this.coreOmitted ? {truncated:true, stopReason:this.budgetExceeded?"token_budget_exhausted":"limit_reached", omittedCount:this.omitted} : {truncated:false})};
  }
}

function repoReasons(repo: IndexedRepoProvenance): string[] {
  const out: string[] = [];
  if (repo.state !== "matching_index") out.push(repo.state);
  if (repo.stale) out.push("index_age_unverified");
  return out;
}

type DetailSection = "files"|"conflicts"|"facts"|"policies"|"refreshIssues"|"tasks"|"blockers"|"nextActions";
interface DetailOptions { detailSection?:DetailSection; offset?:number; }
function detailPage(tool:string,budget:number,scope:JsonRecord,section:DetailSection,offset:number,items:readonly unknown[],total:number):JsonRecord {
  // Paging is advisory and may observe a newer database snapshot. It never
  // grants acceptance readiness from an isolated section.
  const data:JsonRecord={...scope,detailSection:section,offset,total,agentIdentity:"caller_supplied",advisoryOnly:true,liveChecked:false,
    readiness:scope.readiness==="conflict"||scope.readiness==="blocked"?scope.readiness:"review_required",nextOffset:1000000};
  const b=new CompactBundle(data,budget,tool);
  const shown=b.array(section,items,Math.max(0,total-offset),true);
  if(Object.hasOwn(data,"nextOffset")) data.nextOffset=shown>0&&offset+shown<total?offset+shown:null;
  return b.finish();
}
function filePriority(rows:JsonRecord[]):JsonRecord[] {
  return [...rows].sort((a,b)=>Number(a.state==="indexed_at_commit")-Number(b.state==="indexed_at_commit"));
}
export interface PreflightOptions extends DetailOptions { project:string; repoRoot:string; commitSha:string; files:string[]; agentId:string; authIdentity:string|null; budget:number; }
export function buildPreflight(db: DatabaseSync, opts: PreflightOptions): JsonRecord {
  const project = projectOf(opts.project), agentId = cleanIdentity(opts.agentId,"agent_id",80), sha = exactSha(opts.commitSha);
  const files = filesOf(opts.files);
  if (!files.length) throw new Error("Provide at least one explicit file to check for conflicts.");
  if (!projectExists(db,project)) return {status:"no_match",stopReason:"no_match",project,readiness:"review_required",reason:"unknown_project"};
  const repo = readIndexedRepoProvenance(db,opts.repoRoot,sha);
  const checkpoint = latestCheckpoint(db,project);
  const fileRows = checkedFiles(db,repo,files);
  const conflicts = scopedConflicts(db,{project,repoRoot:repo.repoRoot,agentId,authIdentity:opts.authIdentity,files});
  const facts = projectFacts(db,project,sha);
  const policies=projectPolicies(db,project);
  const tasks = projectTasks(db,project);
  const issues = projectWarnings(db,project,repo.repoRoot);
  const reasons = repoReasons(repo);
  const unresolvedFiles = fileRows.filter(f => f.state !== "indexed_at_commit").length;
  if (unresolvedFiles) reasons.push("files_not_verified_in_index");
  if (!checkpoint?.sha) reasons.push("checkpoint_not_pinned");
  else if (checkpoint.sha !== sha) reasons.push("checkpoint_commit_differs");
  if (issues.count) reasons.push("recorded_refresh_issues");
  if (facts.staleSourceCount) reasons.push("stale_fact_sources_omitted");
  if (!opts.authIdentity) reasons.push("agent_principal_unverified");
  const readiness = conflicts.count ? "conflict" : reasons.length ? "review_required" : "clear_at_index_snapshot";
  const offset=opts.offset??0;
  if(offset&&!opts.detailSection) throw new Error("offset requires detail_section.");
  if(opts.detailSection) {
    const section=opts.detailSection;
    let rows:{items:readonly unknown[];count:number};
    switch(section) {
      case "files": rows={items:filePriority(fileRows).slice(offset),count:fileRows.length};break;
      case "conflicts":rows={items:conflicts.items.slice(offset),count:conflicts.items.length};break;
      case "facts":rows={items:facts.page(offset),count:facts.count};break;
      case "policies":rows=projectPolicies(db,project,offset);break;
      case "refreshIssues":rows={...projectWarnings(db,project,repo.repoRoot,offset),count:issues.count};break;
      case "tasks":rows=projectTasks(db,project,offset);break;
      default:throw new Error("Unsupported preflight detail_section.");
    }
    return detailPage("vault_preflight",opts.budget,{project,repoRoot:repo.repoRoot,commitSha:sha,readiness},section,offset,rows.items,rows.count);
  }
  const data:JsonRecord = {project, repoRoot:repo.repoRoot, commitSha:sha, readiness, advisoryOnly:true,
    // A shared API key proves the principal, not the caller's claimed agent
    // label. This is an advisory snapshot, not an authorization decision.
    agentIdentity:"caller_supplied",indexedHead:repo.indexedHead,indexState:repo.state,coverage:"indexed_subset",liveChecked:false,
    reasons, counts:{files:files.length,unresolvedFiles,conflicts:conflicts.count,otherScopeConflicts:conflicts.outsideScopeCount,
      activeFacts:facts.count,otherCommitFacts:facts.otherCommitCount,staleSourceFacts:facts.staleSourceCount,policies:policies.count,openTasks:tasks.count,refreshIssues:issues.count}};
  const b = new CompactBundle(data,opts.budget,"vault_preflight");
  // Priority: blockers/warnings, bad file evidence, policy, remaining required
  // files and current facts, then informational checkpoint/prose. A missing
  // required item downgrades an otherwise clear snapshot, not just truncation.
  b.array("conflicts",conflicts.items,conflicts.items.length,true);
  b.array("refreshIssues",issues.items,issues.count,true);
  const unresolved=fileRows.filter(f=>f.state!=="indexed_at_commit");
  b.array("files",unresolved,unresolved.length,true);
  b.array("facts",facts.policy.items,facts.policy.count,true);
  b.array("policies",policies.items,policies.count,true);
  const verified=fileRows.filter(f=>f.state==="indexed_at_commit");
  b.array("files",verified,verified.length,true);
  if (checkpoint) b.add("checkpoint",{id:checkpoint.id,rev:checkpoint.rev,sha:checkpoint.sha,shaSource:checkpoint.shaSource},1,true);
  b.array("facts",facts.exact.items,facts.exact.count,true);
  b.array("tasks",tasks.items,tasks.count);
  b.add("index",{source:repo.source,files:repo.files,matchingFiles:repo.matchingFiles,missingContentFiles:repo.missingContentFiles,
    invalidContentHashFiles:repo.invalidContentHashFiles,lastIndexedAt:repo.lastIndexedAt});
  if (checkpoint) b.add("checkpointSummary",checkpoint.summary);
  b.array("facts",facts.general.items,facts.general.count);
  return b.finish();
}

interface RawHandoff {
  id:string;project:string|null;repo_root:string|null;commit_sha:string|null;from_agent:string;to_agent:string;status:"open"|"accepted";
  summary:string;files_json:string;next_actions_json:string;blockers_json:string;created_at:string;accepted_at:string|null;rev:number;
}
function parseList(raw: string): string[] | null {
  try { const list:unknown = JSON.parse(raw); return Array.isArray(list) && list.every(x=>typeof x==="string") ? list as string[] : null; }
  catch { return null; }
}
function exactHandoff(db: DatabaseSync, project: string, agentId: string, id: string): HandoffRecord | null {
  const row = db.prepare(`SELECT * FROM handoffs WHERE project=? AND id=? AND (to_agent=? OR (status='open' AND to_agent='any'))`)
    .get(project,id,agentId) as unknown as RawHandoff|undefined;
  if (!row) return null;
  const files=parseList(row.files_json),nextActions=parseList(row.next_actions_json),blockers=parseList(row.blockers_json);
  if (!files||!nextActions||!blockers) throw new Error("Handoff contains invalid stored metadata; inspect it before accepting.");
  return {id:row.id,project:row.project,repoRoot:row.repo_root,commitSha:row.commit_sha,fromAgent:row.from_agent,toAgent:row.to_agent,
    status:row.status,summary:row.summary,files,nextActions,blockers,createdAt:row.created_at,acceptedAt:row.accepted_at,rev:row.rev};
}

export interface HandoffBriefOptions extends DetailOptions {project:string;agentId:string;handoffId?:string;authIdentity:string|null;budget:number;limit?:number;}
export function buildHandoffBrief(db: DatabaseSync, opts: HandoffBriefOptions): JsonRecord {
  const project=projectOf(opts.project), agentId=cleanIdentity(opts.agentId,"agent_id",80);
  if (!projectExists(db,project)) return {status:"no_match",stopReason:"no_match",project,readiness:"review_required",reason:"unknown_project"};
  if (!opts.handoffId) {
    if(opts.detailSection || opts.offset) throw new Error("Provide handoff_id to page its detail sections.");
    const count=(db.prepare("SELECT COUNT(*) AS n FROM handoffs WHERE project=? AND status='open' AND (to_agent=? OR to_agent='any')").get(project,agentId) as {n:number}).n;
    const data:JsonRecord={project,agentId,agentIdentity:"caller_supplied",readiness:count?"select_handoff":"no_open_handoffs",advisoryOnly:true,openCount:count};
    if (!count) return {status:"no_match",stopReason:"no_match",...data};
    const rows=listHandoffs(db,{project,toAgent:agentId,status:"open",limit:Math.min(10,opts.limit??4)});
    const b=new CompactBundle(data,opts.budget,"vault_handoff_brief");
    b.array("handoffs",rows.map(h=>({id:safeRef(h.id),rev:h.rev,fromAgent:safeRef(h.fromAgent),repoRoot:safeRef(h.repoRoot),
      commitSha:safeRef(h.commitSha),fileCount:h.files.length,blockerCount:h.blockers.length,summary:excerpt(h.summary,40)})),count);
    return b.finish();
  }
  const id=cleanIdentity(opts.handoffId,"handoff_id",100), h=exactHandoff(db,project,agentId,id);
  if (!h) return {status:"not_found",stopReason:"no_match",project,handoffId:id,readiness:"review_required",reason:"not_found_in_project_agent_scope"};
  let files:string[]=[], repo:IndexedRepoProvenance|null=null, fileRows:JsonRecord[]=[];
  const reasons:string[]=[];
  const sha=h.commitSha && FULL_SHA.test(h.commitSha) ? h.commitSha.toLowerCase() : null;
  try { if (h.files.length>30) throw new Error(); files=filesOf(h.files); } catch { reasons.push("invalid_or_oversized_handoff_file_metadata"); }
  if (!sha) reasons.push("handoff_commit_not_exact");
  if (!h.repoRoot) reasons.push("handoff_repo_missing");
  if (h.repoRoot && sha) {
    try { repo=readIndexedRepoProvenance(db,h.repoRoot,sha); fileRows=checkedFiles(db,repo,files); reasons.push(...repoReasons(repo)); }
    catch { reasons.push("handoff_repo_identity_unresolved"); }
  }
  if (!files.length) reasons.push("no_explicit_work_files");
  if (fileRows.some(f=>f.state!=="indexed_at_commit")) reasons.push("files_not_verified_in_index");
  if (!opts.authIdentity) reasons.push("agent_principal_unverified");
  const conflicts = repo && files.length ? scopedConflicts(db,{project,repoRoot:repo.repoRoot,agentId,authIdentity:opts.authIdentity,files}) : {count:0,outsideScopeCount:0,items:[]};
  const tasks=projectTasks(db,project), checkpoint=latestCheckpoint(db,project), issues=projectWarnings(db,project,repo?.repoRoot??null);
  const policies=projectPolicies(db,project),facts=projectFacts(db,project,sha);
  if (!checkpoint?.sha) reasons.push("checkpoint_not_pinned");
  else if (checkpoint.sha!==sha) reasons.push("checkpoint_commit_differs");
  if (issues.count) reasons.push("recorded_refresh_issues");
  if(facts.staleSourceCount) reasons.push("stale_fact_sources_omitted");
  const readiness=h.status!=="open"?"already_accepted":h.blockers.length?"blocked":conflicts.count?"conflict":reasons.length?"review_required":"ready_at_index_snapshot";
  const resolvedFiles=fileRows.length?fileRows:files.map(file=>({file,state:"unchecked"}));
  const offset=opts.offset??0;
  if(offset&&!opts.detailSection) throw new Error("offset requires detail_section.");
  if(opts.detailSection) {
    const section=opts.detailSection;
    let rows:{items:readonly unknown[];count:number};
    switch(section) {
      case "files":rows={items:filePriority(resolvedFiles).slice(offset),count:h.files.length};break;
      case "conflicts":rows={items:conflicts.items.slice(offset),count:conflicts.items.length};break;
      case "facts":rows={items:facts.page(offset),count:facts.count};break;
      case "policies":rows=projectPolicies(db,project,offset);break;
      case "refreshIssues":rows={...projectWarnings(db,project,repo?.repoRoot??null,offset),count:issues.count};break;
      case "tasks":rows=projectTasks(db,project,offset);break;
      case "blockers":rows={items:h.blockers.slice(offset,offset+SECTION_LIMIT).map(i=>excerpt(i,40)),count:h.blockers.length};break;
      case "nextActions":rows={items:h.nextActions.slice(offset,offset+SECTION_LIMIT).map(i=>excerpt(i,50)),count:h.nextActions.length};break;
    }
    return detailPage("vault_handoff_brief",opts.budget,{project,handoffId:id,rev:h.rev,commitSha:sha,readiness},section,offset,rows.items,rows.count);
  }
  const data:JsonRecord={project,handoffId:id,rev:h.rev,handoffStatus:h.status,agentId,agentIdentity:"caller_supplied",readiness,advisoryOnly:true,
    commitSha:sha,indexedHead:repo?.indexedHead??null,indexState:repo?.state??"unchecked",liveChecked:false,reasons,
    counts:{files:h.files.length,blockers:h.blockers.length,conflicts:conflicts.count,otherScopeConflicts:conflicts.outsideScopeCount,
      nextActions:h.nextActions.length,openTasks:tasks.count,refreshIssues:issues.count,policies:policies.count,activeFacts:facts.count,staleSourceFacts:facts.staleSourceCount}};
  const b=new CompactBundle(data,opts.budget,"vault_handoff_brief");
  b.array("blockers",h.blockers.slice(0,SECTION_LIMIT).map(i=>excerpt(i,40)),h.blockers.length,true);
  b.array("conflicts",conflicts.items,conflicts.items.length,true);
  b.array("refreshIssues",issues.items,issues.count,true);
  const unresolved=resolvedFiles.filter(f=>f.state!=="indexed_at_commit");
  b.array("files",unresolved,unresolved.length,true);
  b.array("facts",facts.policy.items,facts.policy.count,true);
  b.array("policies",policies.items,policies.count,true);
  const verified=resolvedFiles.filter(f=>f.state==="indexed_at_commit");
  b.array("files",verified,h.files.length-unresolved.length,true);
  if (checkpoint) b.add("checkpoint",{id:checkpoint.id,rev:checkpoint.rev,sha:checkpoint.sha,shaSource:checkpoint.shaSource},1,true);
  b.array("nextActions",h.nextActions.slice(0,SECTION_LIMIT).map(i=>excerpt(i,50)),h.nextActions.length,true);
  b.array("facts",facts.exact.items,facts.exact.count,true);
  const handoffShown=b.add("handoff",{fromAgent:safeRef(h.fromAgent),toAgent:safeRef(h.toAgent),repoRoot:repo?.repoRoot??safeRef(h.repoRoot),
    recordedCommit:safeRef(h.commitSha),summary:excerpt(h.summary,65)});
  b.array("tasks",tasks.items,tasks.count);
  // Acceptance remains an explicit separate mutation. Do not return a template
  // if any mandatory evidence was omitted or any readiness check failed.
  if (readiness==="ready_at_index_snapshot" && handoffShown && b.allRequiredShown) b.add("acceptanceTemplate",
    {tool:"vault_collab",action:"accept_handoff",id,agent_id:agentId,expected_rev:h.rev,commit_sha:sha,claim_files:true});
  b.array("facts",facts.general.items,facts.general.count);
  return b.finish();
}
