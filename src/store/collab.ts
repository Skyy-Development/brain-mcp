import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { atomicWriteFileSync } from "../core/fs-atomic.js";
import { slugify } from "../core/parser.js";
import { applySecretPolicy } from "../core/security.js";
import type { SecretPolicy } from "../core/types.js";
import type { VaultDatabase } from "./db.js";
import { parseGitHubRepo } from "./github.js";

export const SCOPE_KINDS = ["file", "symbol", "task", "module"] as const;
export type ScopeKind = (typeof SCOPE_KINDS)[number];

export const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

export type ClaimStatus = "active" | "released" | "expired" | "preempted";
export type HandoffStatus = "open" | "accepted";
export interface ClaimRevision { id: string; rev: number }

export interface WorkClaimRecord {
  id: string;
  leaseId: string | null;
  agentId: string;
  project: string | null;
  repoRoot: string | null;
  commitSha: string | null;
  scopeKind: ScopeKind;
  resource: string;
  intent: string;
  status: ClaimStatus;
  claimedAt: string;
  expiresAt: string;
  rev: number;
}

export interface ClaimConflict {
  claimId: string;
  leaseId: string | null;
  agentId: string;
  project: string | null;
  repoRoot: string | null;
  scopeKind: ScopeKind;
  resource: string;
  intent: string;
  expiresAt: string;
  requestedResource: string;
  rev: number;
}

export interface ClaimWorkResult {
  ok: boolean;
  leaseId: string | null;
  claims: WorkClaimRecord[];
  conflicts: ClaimConflict[];
  warnings: string[];
}

export interface ConflictCheckResult {
  hasConflict: boolean;
  conflicts: ClaimConflict[];
}

export interface RenewClaimResult extends WorkClaimRecord {
  claims: WorkClaimRecord[];
}

export interface ReleaseClaimResult {
  releasedCount: number;
  ids: string[];
  leaseIds: string[];
  rev: number | null;
}

export interface HandoffRecord {
  id: string;
  project: string | null;
  repoRoot: string | null;
  commitSha: string | null;
  fromAgent: string;
  toAgent: string;
  status: HandoffStatus;
  summary: string;
  files: string[];
  nextActions: string[];
  blockers: string[];
  createdAt: string;
  acceptedAt: string | null;
  rev: number;
}

export interface CreateHandoffResult {
  handoff: HandoffRecord;
  releasedClaimIds: string[];
  warnings: string[];
}

export interface AcceptHandoffResult {
  ok: boolean;
  leaseId: string | null;
  handoff: HandoffRecord;
  claims: WorkClaimRecord[];
  conflicts: ClaimConflict[];
}

export interface CollabSummary {
  activeClaimCount: number;
  openHandoffCount: number;
  claims: WorkClaimRecord[];
  handoffs: HandoffRecord[];
}

interface RawWorkClaimRow {
  id: string;
  lease_id: string | null;
  agent_id: string;
  project: string | null;
  repo_root: string | null;
  commit_sha: string | null;
  scope_kind: string;
  resource: string;
  intent: string;
  status: string;
  claimed_at: string;
  expires_at: string;
  rev: number | null;
}

interface RawHandoffRow {
  id: string;
  project: string | null;
  repo_root: string | null;
  commit_sha: string | null;
  from_agent: string;
  to_agent: string;
  status: string;
  summary: string;
  files_json: string;
  next_actions_json: string;
  blockers_json: string;
  created_at: string;
  accepted_at: string | null;
  rev: number | null;
}

function isPathScope(kind: ScopeKind): boolean {
  return kind === "file" || kind === "module";
}

function normalizeProject(project?: string | null): string | null {
  const cleaned = project?.trim();
  return cleaned ? slugify(cleaned, 48) : null;
}

function normalizeRepoRoot(repoRoot?: string | null): string | null {
  const cleaned = repoRoot?.trim();
  if (!cleaned) return null;
  const github = parseGitHubRepo(cleaned);
  if (github) return github.canonicalUrl;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)) {
    return cleaned.replace(/\/+$/, "");
  }
  const normalized = path.posix.normalize(cleaned.replace(/\\/g, "/"));
  if (normalized.length > 1 && !/^[a-z]:\/$/i.test(normalized)) {
    return normalized.replace(/\/+$/, "");
  }
  return normalized;
}

function foldRepoRoot(repoRoot: string): string {
  return (normalizeRepoRoot(repoRoot) ?? repoRoot.trim()).toLowerCase();
}

function normalizeCommitSha(
  commitSha?: string | null,
  fieldName = "commitSha",
): string | null {
  if (commitSha === undefined || commitSha === null) return null;
  const trimmed = commitSha.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (!COMMIT_SHA_RE.test(lower)) {
    throw new Error(
      `Invalid ${fieldName} "${commitSha}": expected 7-40 hexadecimal characters.`,
    );
  }
  return lower;
}

function validateExpectedRev(expectedRev?: number): number | undefined {
  if (expectedRev === undefined) return undefined;
  if (!Number.isInteger(expectedRev) || expectedRev < 1) {
    throw new Error(
      `Invalid expectedRev "${expectedRev}": expected a positive integer.`,
    );
  }
  return expectedRev;
}

function clampTtlMinutes(ttlMinutes?: number): number {
  if (ttlMinutes === undefined || Number.isNaN(ttlMinutes)) return 30;
  return Math.max(1, Math.min(480, Math.trunc(ttlMinutes)));
}

function canonicalResource(scopeKind: ScopeKind, resource: string, repoRoot?: string | null): string {
  const value = normalizeResource(scopeKind, resource);
  if (!value || !isPathScope(scopeKind) || !repoRoot) return value;
  const root = normalizeRepoRoot(repoRoot)!;
  const isAbsolute = (p: string) => path.posix.isAbsolute(p) || /^[a-z]:\//i.test(p);
  if (isAbsolute(value) && isAbsolute(root)) {
    const prefix = root.endsWith("/") ? root : root + "/";
    if (value.toLowerCase() === root.toLowerCase()) return ".";
    if (value.toLowerCase().startsWith(prefix.toLowerCase())) return value.slice(prefix.length);
  }
  return value;
}

function foldResource(scopeKind: ScopeKind, resource: string, repoRoot?: string | null): string {
  return canonicalResource(scopeKind, resource, repoRoot).toLowerCase();
}

function dedupeResources(scopeKind: ScopeKind, resources: string[], repoRoot?: string | null): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of resources) {
    const norm = canonicalResource(scopeKind, raw, repoRoot);
    if (!norm) continue;
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
  }
  return out;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function mapWorkClaimRow(r: RawWorkClaimRow): WorkClaimRecord {
  return {
    id: r.id,
    leaseId: r.lease_id ?? null,
    agentId: r.agent_id,
    project: r.project,
    repoRoot: r.repo_root ?? null,
    commitSha: r.commit_sha ?? null,
    scopeKind: r.scope_kind as ScopeKind,
    resource: r.resource,
    intent: r.intent,
    status: r.status as ClaimStatus,
    claimedAt: r.claimed_at,
    expiresAt: r.expires_at,
    rev: Number(r.rev ?? 1),
  };
}

function mapHandoffRow(r: RawHandoffRow): HandoffRecord {
  return {
    id: r.id,
    project: r.project,
    repoRoot: r.repo_root ?? null,
    commitSha: r.commit_sha ?? null,
    fromAgent: r.from_agent,
    toAgent: r.to_agent,
    status: r.status as HandoffStatus,
    summary: r.summary,
    files: parseJsonStringArray(r.files_json),
    nextActions: parseJsonStringArray(r.next_actions_json),
    blockers: parseJsonStringArray(r.blockers_json),
    createdAt: r.created_at,
    acceptedAt: r.accepted_at,
    rev: Number(r.rev ?? 1),
  };
}

function escapeTableCell(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function scopesCanCollide(
  aProject: string | null,
  aRepoRoot: string | null,
  bProject: string | null,
  bRepoRoot: string | null,
): boolean {
  const normAProj = normalizeProject(aProject);
  const normBProj = normalizeProject(bProject);
  if (normAProj !== null && normBProj !== null && normAProj !== normBProj) {
    return false;
  }
  const aRepo = aRepoRoot ? foldRepoRoot(aRepoRoot) : null;
  const bRepo = bRepoRoot ? foldRepoRoot(bRepoRoot) : null;
  if (aRepo !== null && bRepo !== null && aRepo !== bRepo) {
    return false;
  }
  return true;
}

function findOverlaps(
  scopeKind: ScopeKind,
  requestedResources: string[],
  otherClaims: RawWorkClaimRow[],
  project: string | null,
  repoRoot: string | null,
): ClaimConflict[] {
  const conflicts: ClaimConflict[] = [];
  for (const reqRes of requestedResources) {
    for (const row of otherClaims) {
      if (!scopesCanCollide(project, repoRoot, row.project, row.repo_root)) {
        continue;
      }
      const otherKind = row.scope_kind as ScopeKind;
      const compareRepo = repoRoot ?? row.repo_root;
      if (resourcesOverlap(scopeKind, canonicalResource(scopeKind, reqRes, compareRepo),
        otherKind, canonicalResource(otherKind, row.resource, compareRepo))) {
        conflicts.push({
          claimId: row.id,
          leaseId: row.lease_id ?? null,
          agentId: row.agent_id,
          project: row.project,
          repoRoot: row.repo_root ?? null,
          scopeKind: otherKind,
          resource: row.resource,
          intent: row.intent,
          expiresAt: row.expires_at,
          requestedResource: reqRes,
          rev: Number(row.rev ?? 1),
        });
      }
    }
  }
  return conflicts;
}

function sameScope(
  row: RawWorkClaimRow, project: string | null, repoRoot: string | null,
): boolean {
  return normalizeProject(row.project) === project &&
    (row.repo_root ? foldRepoRoot(row.repo_root) : null) === (repoRoot ? foldRepoRoot(repoRoot) : null);
}

function compatibleCommit(a: string | null, b: string | null): boolean {
  return a === b || (a !== null && b !== null && (a.startsWith(b) || b.startsWith(a)));
}

// Persist the authenticated principal for newly created leases without changing
// the SQLite schema. Agent IDs remain logical labels (shared API-key clients
// are deliberately one principal). Legacy leases without a binding are usable
// by existing callers; direct in-process store calls are trusted.
const LEASE_OWNER_PREFIX = "collab:lease-owner:";

function readLeaseOwners(db: DatabaseSync): Map<string, string> {
  const rows = db.prepare("SELECT key, value FROM meta WHERE key LIKE ?")
    .all(LEASE_OWNER_PREFIX + "%") as Array<{ key: string; value: string }>;
  return new Map(rows.map((row) => [row.key.slice(LEASE_OWNER_PREFIX.length), row.value]));
}

function principalCanMutate(row: RawWorkClaimRow | WorkClaimRecord, owners: Map<string, string>, identity?: string): boolean {
  if (identity === undefined) return true;
  const leaseId = "lease_id" in row ? row.lease_id : row.leaseId;
  const bound = leaseId && owners.get(leaseId);
  return !bound || bound === identity;
}

function bindLeasePrincipal(db: DatabaseSync, leaseId: string, identity?: string): void {
  if (identity === undefined) return;
  db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES (?,?)")
    .run(LEASE_OWNER_PREFIX + leaseId, identity);
}

function validateClaimRevisions(
  rows: RawWorkClaimRow[], expectedRev?: number, expectedRevs?: ClaimRevision[],
): void {
  if (expectedRev !== undefined && expectedRevs !== undefined) {
    throw new Error("Specify expectedRev or expectedRevs, not both.");
  }
  if (expectedRev === undefined && expectedRevs === undefined) return;
  if (rows.length === 0) throw new Error("REV_CONFLICT: No active matching claims.");
  const byId = expectedRevs === undefined ? undefined : new Map<string, number>();
  for (const entry of expectedRevs ?? []) {
    const id = entry.id.trim();
    if (!id || byId!.has(id)) throw new Error("Invalid duplicate or empty expectedRevs claim ID.");
    byId!.set(id, validateExpectedRev(entry.rev)!);
  }
  if (byId && byId.size !== rows.length) {
    throw new Error("REV_CONFLICT: expectedRevs must cover exactly the claims being changed.");
  }
  for (const row of rows) {
    const expected = byId ? byId.get(row.id) : expectedRev;
    const actualRev = Number(row.rev ?? 1);
    if (expected !== actualRev) {
      throw new Error(`REV_CONFLICT: Expected rev ${expected ?? "missing"}, actual rev ${actualRev} (claim "${row.id}").`);
    }
  }
}

function activeRowsAt(db: DatabaseSync, nowIso: string): RawWorkClaimRow[] {
  // A read must not advertise a surviving member of an expired/preempted
  // atomic lease before the next write has pruned its other members.
  return db.prepare(`SELECT c.* FROM work_claims c
    WHERE c.status = 'active' AND c.expires_at > ?
    AND (c.lease_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM work_claims sibling WHERE sibling.lease_id = c.lease_id
      AND (sibling.status IN ('expired','preempted') OR (sibling.status = 'active' AND sibling.expires_at <= ?))
    )) ORDER BY c.claimed_at DESC, c.rowid DESC`).all(nowIso, nowIso) as unknown as RawWorkClaimRow[];
}

interface ClaimInTxOptions {
  agentId: string;
  project: string | null;
  hasProjectArg: boolean;
  repoRoot: string | null;
  hasRepoRootArg: boolean;
  commitSha: string | null;
  hasCommitShaArg: boolean;
  requestedLeaseId: string | null;
  expectedRev?: number;
  expectedRevs?: ClaimRevision[];
  authIdentity?: string;
  scopeKind: ScopeKind;
  normalizedResources: string[];
  guardedIntent: string;
  hasIntentArg: boolean;
  nowIso: string;
  expiresAt: string;
  force: boolean;
}

interface ClaimInTxResult {
  ok: boolean;
  leaseId: string | null;
  claims: WorkClaimRecord[];
  conflicts: ClaimConflict[];
  warnings: string[];
}

/**
 * Core atomic claim executor — MUST be called inside an active BEGIN IMMEDIATE transaction.
 */
function claimWorkInTx(db: DatabaseSync, opts: ClaimInTxOptions): ClaimInTxResult {
  const warnings: string[] = [];
  pruneExpiredClaims(db, opts.nowIso);
  const owners = readLeaseOwners(db);
  const active = activeRowsAt(db, opts.nowIso);
  const owns = (row: RawWorkClaimRow) => row.agent_id === opts.agentId && principalCanMutate(row, owners, opts.authIdentity);
  const ownActive = active.filter(owns);
  const otherActive = active.filter((row) => !owns(row));

  let project = opts.project;
  let repoRoot = opts.repoRoot;
  let commitSha = opts.commitSha;
  let leaseId = opts.requestedLeaseId;
  let members: RawWorkClaimRow[] = [];
  if (leaseId) {
    const history = db.prepare("SELECT * FROM work_claims WHERE lease_id = ?")
      .all(leaseId) as unknown as RawWorkClaimRow[];
    if (history.length === 0) throw new Error(`Work lease "${leaseId}" not found; omit leaseId for a new claim.`);
    if (history.some((row) => !owns(row))) throw new Error(`Work lease "${leaseId}" is owned by another agent or authenticated principal.`);
    members = ownActive.filter((row) => row.lease_id === leaseId);
    if (members.length === 0) throw new Error(`Work lease "${leaseId}" is no longer active; omit leaseId for a new claim.`);
    const first = members[0]!;
    if (!opts.hasProjectArg) project = normalizeProject(first.project);
    if (!opts.hasRepoRootArg) repoRoot = normalizeRepoRoot(first.repo_root);
    if (!opts.hasCommitShaArg) commitSha = first.commit_sha;
    if (members.some((row) => !sameScope(row, project, repoRoot) || !compatibleCommit(row.commit_sha, commitSha))) {
      throw new Error("LEASE_SCOPE_MISMATCH: An active lease cannot change its project, repository or commit.");
    }
    commitSha = first.commit_sha;
  }

  // Repeated same-owner claims can extend a single existing lease, but they
  // must never move a claim away from another lease or change its identity.
  const normalizedResources = dedupeResources(opts.scopeKind, opts.normalizedResources, repoRoot);
  const plan = normalizedResources.map((resource) => {
    const candidates = ownActive.filter((row) =>
      row.scope_kind === opts.scopeKind &&
      foldResource(opts.scopeKind, row.resource, row.repo_root) === foldResource(opts.scopeKind, resource, repoRoot) &&
      scopesCanCollide(project, repoRoot, row.project, row.repo_root));
    if (candidates.some((row) => !sameScope(row, project, repoRoot))) {
      throw new Error("LEASE_SCOPE_MISMATCH: Release the differently scoped claim before reclaiming it.");
    }
    if (candidates.length > 1 || candidates.some((row) => opts.hasCommitShaArg && !compatibleCommit(row.commit_sha, commitSha))) {
      throw new Error("LEASE_SCOPE_MISMATCH: Release the previous claim before changing its commit.");
    }
    return { resource, existing: candidates[0] };
  });
  const matched = plan.flatMap((item) => item.existing ? [item.existing] : []);
  const existingLeases = new Set(matched.map((row) => row.lease_id));
  if (existingLeases.size > 1 || (leaseId && matched.some((row) => row.lease_id !== leaseId))) {
    throw new Error("LEASE_CONFLICT: Cannot combine or transfer active claims between leases.");
  }
  if (!leaseId && matched.length) {
    leaseId = matched[0]!.lease_id;
    members = leaseId ? ownActive.filter((row) => row.lease_id === leaseId) : matched;
    if (!opts.hasCommitShaArg) commitSha = matched[0]!.commit_sha;
    if (members.some((row) => !sameScope(row, project, repoRoot) || !compatibleCommit(row.commit_sha, commitSha))) {
      throw new Error("LEASE_SCOPE_MISMATCH: An active lease cannot change its project, repository or commit.");
    }
    commitSha = matched[0]!.commit_sha;
  }
  validateClaimRevisions(members, opts.expectedRev, opts.expectedRevs);

  const conflicts = findOverlaps(opts.scopeKind, normalizedResources, otherActive, project, repoRoot);
  if (conflicts.length > 0 && !opts.force) {
    return { ok: false, leaseId: null, claims: [], conflicts, warnings };
  }

  // A forced preemption invalidates the entire conflicting lease; a worker
  // must not renew only its surviving members and assume its original set held.
  if (conflicts.length > 0 && opts.force) {
    const conflictingIds = new Set(conflicts.map((c) => c.claimId));
    const conflictingLeases = new Set(conflicts.flatMap((c) => c.leaseId ? [c.leaseId] : []));
    const preempt = active.filter((row) => conflictingIds.has(row.id) ||
      (row.lease_id !== null && conflictingLeases.has(row.lease_id)));
    const stmt = db.prepare("UPDATE work_claims SET status = 'preempted', rev = rev + 1 WHERE id = ? AND status = 'active'");
    for (const row of preempt) stmt.run(row.id);
    warnings.push(`Preempted ${preempt.length} claim(s) in conflicting atomic lease(s): ${preempt.map((row) => row.id).join(", ")}.`);
  }

  // IDs are never caller-minted or resurrected; use ample random entropy to
  // avoid accidental reuse between independently running agent processes.
  leaseId ??= `lse-${crypto.randomBytes(16).toString("hex")}`;
  bindLeasePrincipal(db, leaseId, opts.authIdentity);
  const update = db.prepare(`UPDATE work_claims SET expires_at = ?, intent = ?, lease_id = ?, rev = rev + 1
    WHERE id = ? AND status = 'active' AND rev = ?`);
  const claimed = new Set(matched.map((row) => row.id));
  for (const row of members) {
    // All active members share a deadline. Update requested intents only.
    const rev = Number(row.rev ?? 1);
    const intent = claimed.has(row.id) && opts.hasIntentArg ? opts.guardedIntent : row.intent;
    if (Number(update.run(opts.expiresAt, intent, leaseId, row.id, rev).changes) !== 1) {
      throw new Error(`REV_CONFLICT: Concurrent modification on claim "${row.id}".`);
    }
  }
  const insert = db.prepare(`INSERT INTO work_claims (
    id, agent_id, project, scope_kind, resource, intent, status, claimed_at, expires_at,
    lease_id, repo_root, commit_sha, rev
  ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, 1)`);
  for (const item of plan) {
    if (item.existing) continue;
    insert.run(`clm-${crypto.randomBytes(16).toString("hex")}`, opts.agentId, project, opts.scopeKind,
      item.resource, opts.guardedIntent, opts.nowIso, opts.expiresAt, leaseId, repoRoot, commitSha);
  }
  const rows = db.prepare("SELECT * FROM work_claims WHERE lease_id = ? AND status = 'active' ORDER BY claimed_at, rowid")
    .all(leaseId) as unknown as RawWorkClaimRow[];
  return { ok: true, leaseId, claims: rows.map(mapWorkClaimRow), conflicts: [], warnings };
}

// ── Resource Normalization & Overlap Detection ───────────────────────────────

export function normalizeResource(scopeKind: ScopeKind, resource: string): string {
  let s = resource.trim();
  if (!s) return "";
  if (/[\x00-\x1f\x7f]/.test(s)) throw new Error("Resource names must not contain control characters.");
  if (isPathScope(scopeKind)) {
    s = path.posix.normalize(s.replace(/\\/g, "/"));
    if (s.length > 1) {
      s = s.replace(/\/+$/, "");
    }
  }
  return s;
}

export function resourcesOverlap(
  aKind: ScopeKind,
  aRes: string,
  bKind: ScopeKind,
  bRes: string,
): boolean {
  const a = foldResource(aKind, aRes);
  const b = foldResource(bKind, bRes);
  if (!a || !b) return false;
  if (a === b) return true;
  if (isPathScope(aKind) && isPathScope(bKind)) {
    if (a === "." || b === ".") {
      const child = a === "." ? b : a;
      return child !== ".." && !child.startsWith("../") && !path.posix.isAbsolute(child);
    }
    const aPrefix = a.endsWith("/") ? a : `${a}/`;
    const bPrefix = b.endsWith("/") ? b : `${b}/`;
    return a.startsWith(bPrefix) || b.startsWith(aPrefix);
  }
  return false;
}

// ── Work Claims ──────────────────────────────────────────────────────────────

export function pruneExpiredClaims(
  db: DatabaseSync,
  nowIso = new Date().toISOString(),
): number {
  const res = db.prepare(`UPDATE work_claims SET status = 'expired', rev = rev + 1
    WHERE status = 'active' AND (expires_at <= ? OR (lease_id IS NOT NULL AND lease_id IN (
      SELECT lease_id FROM work_claims WHERE lease_id IS NOT NULL
      AND (status IN ('expired','preempted') OR (status = 'active' AND expires_at <= ?))
    )))`).run(nowIso, nowIso);
  return Number(res.changes ?? 0);
}

export function claimWork(
  vdb: VaultDatabase,
  vaultRoot: string,
  opts: {
    agentId: string;
    project?: string;
    repoRoot?: string;
    commitSha?: string;
    leaseId?: string;
    expectedRev?: number;
    expectedRevs?: ClaimRevision[];
    authIdentity?: string;
    scopeKind?: ScopeKind;
    resources: string[];
    intent?: string;
    ttlMinutes?: number;
    force?: boolean;
    secretPolicy?: SecretPolicy;
  },
): ClaimWorkResult {
  const agentId = opts.agentId.trim();
  if (!agentId) {
    throw new Error("agentId is required.");
  }

  const scopeKind: ScopeKind = opts.scopeKind ?? "file";
  const normalizedResources = dedupeResources(scopeKind, opts.resources);
  if (normalizedResources.length === 0) {
    throw new Error("At least one non-empty resource is required.");
  }

  const project = normalizeProject(opts.project);
  const repoRoot = normalizeRepoRoot(opts.repoRoot);
  const commitSha = normalizeCommitSha(opts.commitSha);
  const requestedLeaseId = opts.leaseId?.trim() || null;
  const expectedRev = validateExpectedRev(opts.expectedRev);

  const policy: SecretPolicy = opts.secretPolicy ?? "redact";
  const warnings: string[] = [];
  let guardedIntent = "";
  if (opts.intent !== undefined) {
    const guarded = applySecretPolicy(opts.intent.trim(), policy);
    if (guarded.findings.length > 0) {
      warnings.push(
        `Secret guard (${policy}): ${guarded.findings.length} finding(s) handled.`,
      );
    }
    guardedIntent = guarded.content;
  }

  const ttlMinutes = clampTtlMinutes(opts.ttlMinutes);
  const txResult = vdb.withTransaction(() => {
    // Sample time after acquiring the write lock (and on every lock retry).
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMinutes * 60_000).toISOString();
    return claimWorkInTx(vdb.db, {
      agentId,
      project,
      hasProjectArg: opts.project !== undefined,
      repoRoot,
      hasRepoRootArg: opts.repoRoot !== undefined,
      commitSha,
      hasCommitShaArg: opts.commitSha !== undefined,
      requestedLeaseId,
      expectedRev,
      expectedRevs: opts.expectedRevs,
      authIdentity: opts.authIdentity,
      scopeKind,
      normalizedResources,
      guardedIntent,
      hasIntentArg: opts.intent !== undefined,
      nowIso,
      expiresAt,
      force: Boolean(opts.force),
    });
  });

  const allWarnings = [...warnings, ...txResult.warnings];
  if (!txResult.ok) {
    return {
      ok: false,
      leaseId: null,
      claims: [],
      conflicts: txResult.conflicts,
      warnings: allWarnings,
    };
  }

  syncCollabMarkdown(vdb.db, vaultRoot);
  return {
    ok: true,
    leaseId: txResult.leaseId,
    claims: txResult.claims,
    conflicts: [],
    warnings: allWarnings,
  };
}

export function checkConflicts(
  db: DatabaseSync,
  opts: {
    agentId: string;
    authIdentity?: string;
    project?: string;
    repoRoot?: string;
    scopeKind?: ScopeKind;
    resources: string[];
  },
): ConflictCheckResult {
  const scopeKind: ScopeKind = opts.scopeKind ?? "file";
  const normalizedResources = dedupeResources(scopeKind, opts.resources);
  if (normalizedResources.length === 0) {
    return { hasConflict: false, conflicts: [] };
  }

  const project = normalizeProject(opts.project);
  const repoRoot = normalizeRepoRoot(opts.repoRoot);
  const nowIso = new Date().toISOString();
  const agentId = opts.agentId.trim();
  const owners = readLeaseOwners(db);
  const otherActive = activeRowsAt(db, nowIso).filter((row) =>
    row.agent_id !== agentId || !principalCanMutate(row, owners, opts.authIdentity));

  const conflicts = findOverlaps(
    scopeKind,
    normalizedResources,
    otherActive,
    project,
    repoRoot,
  );
  return { hasConflict: conflicts.length > 0, conflicts };
}

export function renewClaim(
  vdb: VaultDatabase,
  opts: {
    id?: string;
    leaseId?: string;
    agentId?: string;
    expectedRev?: number;
    expectedRevs?: ClaimRevision[];
    authIdentity?: string;
    ttlMinutes?: number;
  },
): RenewClaimResult {
  const id = opts.id?.trim();
  const leaseId = opts.leaseId?.trim();
  if (!id && !leaseId) {
    throw new Error("renewClaim requires id or leaseId.");
  }

  const expectedAgent = opts.agentId?.trim();
  const expectedRev = validateExpectedRev(opts.expectedRev);
  const ttlMinutes = clampTtlMinutes(opts.ttlMinutes);
  return vdb.withTransaction(() => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const nextExpiresAt = new Date(nowMs + ttlMinutes * 60_000).toISOString();
    pruneExpiredClaims(vdb.db, nowIso);
    const owners = readLeaseOwners(vdb.db);

    let targets: RawWorkClaimRow[];
    if (id) {
      const row = vdb.db
        .prepare("SELECT * FROM work_claims WHERE id = ? LIMIT 1")
        .get(id) as RawWorkClaimRow | undefined;
      if (!row) {
        throw new Error(`Work claim not found: "${id}"`);
      }
      if (leaseId && row.lease_id !== leaseId) {
        throw new Error(
          `Work claim "${id}" does not belong to lease "${leaseId}".`,
        );
      }
      if (row.status !== "active") {
        throw new Error(`Work claim "${id}" is not active (status: ${row.status}).`);
      }
      targets = [row];
    } else {
      const allLeaseRows = vdb.db
        .prepare(
          "SELECT * FROM work_claims WHERE lease_id = ? ORDER BY claimed_at ASC, rowid ASC",
        )
        .all(leaseId!) as unknown as RawWorkClaimRow[];
      if (allLeaseRows.length === 0) {
        throw new Error(`Work lease not found: "${leaseId}"`);
      }
      targets = allLeaseRows.filter((r) => r.status === "active");
      if (targets.length === 0) {
        throw new Error(`Work lease "${leaseId}" has no active claims.`);
      }
    }

    for (const row of targets) {
      if ((expectedAgent && row.agent_id !== expectedAgent) ||
          !principalCanMutate(row, owners, opts.authIdentity)) {
        throw new Error(`Work claim "${row.id}" is owned by another agent or authenticated principal.`);
      }
    }
    validateClaimRevisions(targets, expectedRev, opts.expectedRevs);

    const updateStmt = vdb.db.prepare(
      "UPDATE work_claims SET expires_at = ?, rev = rev + 1 WHERE id = ? AND status = 'active' AND rev = ?",
    );
    const fetchStmt = vdb.db.prepare("SELECT * FROM work_claims WHERE id = ? LIMIT 1");

    const updated: WorkClaimRecord[] = [];
    for (const row of targets) {
      const actualRev = Number(row.rev ?? 1);
      const info = updateStmt.run(nextExpiresAt, row.id, actualRev);
      if (Number(info.changes ?? 0) !== 1) {
        throw new Error(
          `REV_CONFLICT: Concurrent modification on claim "${row.id}" (expected rev ${actualRev}).`,
        );
      }
      const fresh = fetchStmt.get(row.id) as unknown as RawWorkClaimRow;
      updated.push(mapWorkClaimRow(fresh));
    }

    const first = updated[0];
    if (!first) {
      throw new Error("No work claims renewed.");
    }
    return { ...first, claims: updated };
  });
}

export function releaseClaim(
  vdb: VaultDatabase,
  vaultRoot: string,
  opts: {
    id?: string;
    leaseId?: string;
    agentId?: string;
    resource?: string;
    resources?: string[];
    project?: string;
    repoRoot?: string;
    expectedRev?: number;
    expectedRevs?: ClaimRevision[];
    authIdentity?: string;
  },
): ReleaseClaimResult {
  const id = opts.id?.trim();
  const leaseId = opts.leaseId?.trim();
  const agentId = opts.agentId?.trim();
  const resources = [opts.resource, ...(opts.resources ?? [])].filter(
    (resource): resource is string => Boolean(resource?.trim()),
  );
  const project = normalizeProject(opts.project);
  const repoRoot = normalizeRepoRoot(opts.repoRoot);
  const expectedRev = validateExpectedRev(opts.expectedRev);

  // An explicitly empty resource selector must never expand to a whole lease.
  if (resources.length === 0 && (opts.resource !== undefined || opts.resources !== undefined)) {
    throw new Error("releaseClaim requires a non-empty resource filter.");
  }
  if (!id && !leaseId && !agentId && resources.length === 0) {
    throw new Error(
      "releaseClaim requires at least one of id, leaseId, agentId, resource, or resources.",
    );
  }

  const txRes = vdb.withTransaction(() => {
    const nowIso = new Date().toISOString();
    pruneExpiredClaims(vdb.db, nowIso);
    const owners = readLeaseOwners(vdb.db);

    const clauses: string[] = ["status = 'active'"];
    const params: string[] = [];
    if (id) {
      clauses.push("id = ?");
      params.push(id);
    }
    if (leaseId) {
      clauses.push("lease_id = ?");
      params.push(leaseId);
    }
    if (agentId) {
      clauses.push("agent_id = ?");
      params.push(agentId);
    }
    if (project) {
      clauses.push("project = ?");
      params.push(project);
    }

    let candidates = vdb.db
      .prepare(`SELECT * FROM work_claims WHERE ${clauses.join(" AND ")}`)
      .all(...params) as unknown as RawWorkClaimRow[];

    if (repoRoot) {
      const targetRepo = foldRepoRoot(repoRoot);
      candidates = candidates.filter(
        (row) => row.repo_root !== null && foldRepoRoot(row.repo_root) === targetRepo,
      );
    }

    const matched = resources.length > 0
      ? candidates.filter((row) => {
          const kind = row.scope_kind as ScopeKind;
          const target = foldResource(kind, row.resource, row.repo_root);
          return resources.some((resource) => target === foldResource(kind, resource, row.repo_root));
        })
      : candidates;

    for (const row of matched) {
      if (!principalCanMutate(row, owners, opts.authIdentity)) {
        throw new Error(`Work claim "${row.id}" is owned by another authenticated principal.`);
      }
    }
    validateClaimRevisions(matched, expectedRev, opts.expectedRevs);

    const releaseStmt = vdb.db.prepare(
      "UPDATE work_claims SET status = 'released', rev = rev + 1 WHERE id = ? AND status = 'active' AND rev = ?",
    );
    const releasedIds: string[] = [];
    const leaseSet = new Set<string>();
    const releasedRevs = new Set<number>();
    for (const row of matched) {
      const actualRev = Number(row.rev ?? 1);
      const res = releaseStmt.run(row.id, actualRev);
      if (Number(res.changes ?? 0) > 0) {
        releasedIds.push(row.id);
        if (row.lease_id) leaseSet.add(row.lease_id);
        releasedRevs.add(actualRev + 1);
      }
    }
    return {
      ids: releasedIds,
      leaseIds: Array.from(leaseSet),
      rev: releasedRevs.size === 1 ? releasedRevs.values().next().value ?? null : null,
    };
  });

  if (txRes.ids.length > 0) {
    syncCollabMarkdown(vdb.db, vaultRoot);
  }
  return {
    releasedCount: txRes.ids.length,
    ids: txRes.ids,
    leaseIds: txRes.leaseIds,
    rev: txRes.rev,
  };
}

export function listActiveClaims(
  db: DatabaseSync,
  opts?: { project?: string; agentId?: string; leaseId?: string; repoRoot?: string },
): WorkClaimRecord[] {
  const project = normalizeProject(opts?.project);
  const repoRoot = normalizeRepoRoot(opts?.repoRoot);
  const targetRepo = repoRoot ? foldRepoRoot(repoRoot) : null;
  const agentId = opts?.agentId?.trim();
  const leaseId = opts?.leaseId?.trim();
  return activeRowsAt(db, new Date().toISOString())
    .filter((row) => (!project || normalizeProject(row.project) === project) &&
      (!agentId || row.agent_id === agentId) && (!leaseId || row.lease_id === leaseId) &&
      (!targetRepo || (row.repo_root !== null && foldRepoRoot(row.repo_root) === targetRepo)))
    .map(mapWorkClaimRow);
}

// ── Agent Handoffs ───────────────────────────────────────────────────────────

export function createHandoff(
  vdb: VaultDatabase,
  vaultRoot: string,
  opts: {
    fromAgent: string;
    toAgent?: string;
    project?: string;
    repoRoot?: string;
    commitSha?: string;
    summary: string;
    files?: string[];
    nextActions?: string[];
    blockers?: string[];
    releaseClaims?: boolean;
    leaseId?: string;
    authIdentity?: string;
    expectedRev?: number;
    expectedRevs?: ClaimRevision[];
    secretPolicy?: SecretPolicy;
  },
): CreateHandoffResult {
  const fromAgent = opts.fromAgent.trim();
  if (!fromAgent) {
    throw new Error("fromAgent is required.");
  }
  const rawSummary = opts.summary.trim();
  if (!rawSummary) {
    throw new Error("Handoff summary is required.");
  }

  const project = normalizeProject(opts.project);
  const repoRoot = normalizeRepoRoot(opts.repoRoot);
  const commitSha = normalizeCommitSha(opts.commitSha);
  const releaseLeaseId = opts.leaseId?.trim() || null;

  const policy: SecretPolicy = opts.secretPolicy ?? "redact";
  let findingCount = 0;

  const guardedSummary = applySecretPolicy(rawSummary, policy);
  findingCount += guardedSummary.findings.length;

  const guardList = (items?: string[]): string[] => {
    if (!items || items.length === 0) return [];
    const out: string[] = [];
    for (const item of items) {
      const cleaned = item.trim();
      if (!cleaned) continue;
      const g = applySecretPolicy(cleaned, policy);
      findingCount += g.findings.length;
      out.push(g.content);
    }
    return out;
  };

  const nextActions = guardList(opts.nextActions);
  const blockers = guardList(opts.blockers);
  const warnings: string[] = [];
  if (findingCount > 0) {
    warnings.push(`Secret guard (${policy}): ${findingCount} finding(s) handled.`);
  }

  const toAgent = opts.toAgent?.trim() || "any";
  const files = dedupeResources("file", opts.files ?? [], repoRoot);
  const id = `ho-${crypto.randomBytes(16).toString("hex")}`;
  const expectedRev = validateExpectedRev(opts.expectedRev);
  if (!opts.releaseClaims && (expectedRev !== undefined || opts.expectedRevs !== undefined)) {
    throw new Error("Handoff revision checks require releaseClaims=true.");
  }
  const { handoff, releasedClaimIds } = vdb.withTransaction(() => {
    const nowIso = new Date().toISOString();
    let handoffProject = project;
    let handoffRepo = repoRoot;
    let handoffCommit = commitSha;
    let handoffFiles = files;
    const released: string[] = [];
    if (opts.releaseClaims) {
      pruneExpiredClaims(vdb.db, nowIso);
      const activeRows = activeRowsAt(vdb.db, nowIso).filter((row) =>
        row.agent_id === fromAgent && (!releaseLeaseId || row.lease_id === releaseLeaseId) &&
        (!project || normalizeProject(row.project) === project) &&
        (!repoRoot || (row.repo_root !== null && foldRepoRoot(row.repo_root) === foldRepoRoot(repoRoot))));
      if (releaseLeaseId && activeRows.length === 0) {
        throw new Error(`Work lease "${releaseLeaseId}" not found, inactive, outside handoff scope, or owned by another agent.`);
      }
      // A lease-bound handoff must not silently lose scope when callers omit
      // optional fields. An explicitly supplied commit can name the result
      // commit rather than the original leased base.
      if (releaseLeaseId && activeRows.length > 0) {
        const first = activeRows[0]!;
        handoffProject = project ?? normalizeProject(first.project);
        handoffRepo = repoRoot ?? normalizeRepoRoot(first.repo_root);
        handoffCommit = commitSha ?? first.commit_sha;
        if (activeRows.some((row) => !sameScope(row, handoffProject, handoffRepo))) {
          throw new Error("LEASE_SCOPE_MISMATCH: Ambiguous handoff lease scope.");
        }
        handoffFiles = dedupeResources("file", opts.files ?? activeRows
          .filter((row) => row.scope_kind === "file")
          .map((row) => row.resource).sort(), handoffRepo);
      }
      // An explicit lease transfers the whole scoped lease. Otherwise a file
      // handoff must leave the sender's other files and tasks alone.
      const fileFilter = !releaseLeaseId && files.length > 0 ? files : null;
      const matched = activeRows.filter((row) => !fileFilter ||
        (row.scope_kind === "file" && fileFilter.some((file) =>
          foldResource("file", file, row.repo_root) === foldResource("file", row.resource, row.repo_root))));
      const owners = readLeaseOwners(vdb.db);
      for (const row of matched) {
        if (!principalCanMutate(row, owners, opts.authIdentity)) {
          throw new Error(`Work claim "${row.id}" is owned by another authenticated principal.`);
        }
      }
      validateClaimRevisions(matched, expectedRev, opts.expectedRevs);
      const releaseStmt = vdb.db.prepare(
        "UPDATE work_claims SET status = 'released', rev = rev + 1 WHERE id = ? AND status = 'active'",
      );
      for (const row of matched) {
        if (Number(releaseStmt.run(row.id).changes) !== 1) {
          throw new Error(`REV_CONFLICT: Concurrent modification on claim "${row.id}".`);
        }
        released.push(row.id);
      }
    }

    vdb.db.prepare(`INSERT INTO handoffs (
      id, project, from_agent, to_agent, status, summary,
      files_json, next_actions_json, blockers_json, created_at, accepted_at,
      repo_root, commit_sha, rev
    ) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, NULL, ?, ?, 1)`)
      .run(id, handoffProject, fromAgent, toAgent, guardedSummary.content,
        JSON.stringify(handoffFiles), JSON.stringify(nextActions), JSON.stringify(blockers),
        nowIso, handoffRepo, handoffCommit);

    const inserted = vdb.db
      .prepare("SELECT * FROM handoffs WHERE id = ? LIMIT 1")
      .get(id) as unknown as RawHandoffRow;

    return { handoff: mapHandoffRow(inserted), releasedClaimIds: released };
  });

  syncCollabMarkdown(vdb.db, vaultRoot);
  return { handoff, releasedClaimIds, warnings };
}

export function acceptHandoff(
  vdb: VaultDatabase,
  vaultRoot: string,
  opts: {
    id: string;
    agentId: string;
    authIdentity?: string;
    expectedRev?: number;
    expectedCommitSha?: string;
    claimFiles?: boolean;
    ttlMinutes?: number;
  },
): AcceptHandoffResult {
  const id = opts.id.trim();
  const agentId = opts.agentId.trim();
  if (!id) {
    throw new Error("Handoff id is required.");
  }
  if (!agentId) {
    throw new Error("agentId is required.");
  }

  const expectedRev = validateExpectedRev(opts.expectedRev);
  const expectedCommitSha = normalizeCommitSha(
    opts.expectedCommitSha,
    "expectedCommitSha",
  );
  const ttlMinutes = clampTtlMinutes(opts.ttlMinutes);
  const txResult = vdb.withTransaction<AcceptHandoffResult>(() => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMinutes * 60_000).toISOString();
    const existing = vdb.db
      .prepare("SELECT * FROM handoffs WHERE id = ? LIMIT 1")
      .get(id) as RawHandoffRow | undefined;

    if (!existing) {
      throw new Error(`Handoff not found: "${id}"`);
    }
    if (existing.status !== "open") {
      throw new Error(
        `HANDOFF_ALREADY_ACCEPTED: Handoff "${id}" is already ${existing.status} (by "${existing.to_agent}").`,
      );
    }
    if (existing.to_agent !== "any" && existing.to_agent !== agentId) {
      throw new Error(`Handoff "${id}" is assigned to "${existing.to_agent}".`);
    }

    const currentRev = Number(existing.rev ?? 1);
    if (expectedRev !== undefined && currentRev !== expectedRev) {
      throw new Error(
        `REV_CONFLICT: Expected rev ${expectedRev}, actual rev ${currentRev} (handoff "${id}").`,
      );
    }

    if (expectedCommitSha !== null) {
      const actualSha = existing.commit_sha
        ? existing.commit_sha.trim().toLowerCase()
        : null;
      const matches =
        actualSha !== null &&
        (actualSha.startsWith(expectedCommitSha) ||
          expectedCommitSha.startsWith(actualSha));
      if (!matches) {
        throw new Error(
          `COMMIT_SHA_MISMATCH: Handoff "${id}" commit_sha is "${actualSha ?? "none"}", expected "${expectedCommitSha}".`,
        );
      }
    }

    const handoffFiles = dedupeResources(
      "file",
      parseJsonStringArray(existing.files_json),
    );
    let leaseId: string | null = null;
    let claims: WorkClaimRecord[] = [];

    if (opts.claimFiles && handoffFiles.length > 0) {
      const claimRes = claimWorkInTx(vdb.db, {
        agentId,
        authIdentity: opts.authIdentity,
        project: normalizeProject(existing.project),
        hasProjectArg: existing.project !== null,
        repoRoot: normalizeRepoRoot(existing.repo_root),
        hasRepoRootArg: existing.repo_root !== null,
        commitSha: existing.commit_sha ? existing.commit_sha.trim().toLowerCase() : null,
        hasCommitShaArg: existing.commit_sha !== null,
        requestedLeaseId: null,
        scopeKind: "file",
        normalizedResources: handoffFiles,
        guardedIntent: `Handoff ${existing.id}: ${existing.summary.slice(0, 120)}`,
        hasIntentArg: true,
        nowIso,
        expiresAt,
        force: false,
      });

      if (!claimRes.ok) {
        // Leave handoff untouched (open) when any file conflicts
        return {
          ok: false,
          leaseId: null,
          handoff: mapHandoffRow(existing),
          claims: [],
          conflicts: claimRes.conflicts,
        };
      }
      leaseId = claimRes.leaseId;
      claims = claimRes.claims;
    }

    const upd = vdb.db
      .prepare(
        `UPDATE handoffs
         SET status = 'accepted', to_agent = ?, accepted_at = ?, rev = rev + 1
         WHERE id = ? AND status = 'open' AND rev = ?`,
      )
      .run(agentId, nowIso, id, currentRev);

    if (Number(upd.changes ?? 0) !== 1) {
      throw new Error(
        `HANDOFF_ALREADY_ACCEPTED: Handoff "${id}" could not be accepted (concurrent state or revision change).`,
      );
    }

    const updated = vdb.db
      .prepare("SELECT * FROM handoffs WHERE id = ? LIMIT 1")
      .get(id) as unknown as RawHandoffRow;

    return {
      ok: true,
      leaseId,
      handoff: mapHandoffRow(updated),
      claims,
      conflicts: [],
    };
  });

  if (txResult.ok) {
    syncCollabMarkdown(vdb.db, vaultRoot);
  }
  return txResult;
}

export function listHandoffs(
  db: DatabaseSync,
  opts?: {
    project?: string;
    repoRoot?: string;
    status?: "open" | "accepted" | "all";
    toAgent?: string;
    limit?: number;
  },
): HandoffRecord[] {
  const status = opts?.status ?? "open";
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (status !== "all") {
    clauses.push("status = ?");
    params.push(status);
  }
  const project = normalizeProject(opts?.project);
  if (project) {
    clauses.push("project = ?");
    params.push(project);
  }
  if (opts?.toAgent?.trim()) {
    clauses.push("(to_agent = ? OR (status = 'open' AND to_agent = 'any'))");
    params.push(opts.toAgent.trim());
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.max(1, Math.min(100, opts?.limit ?? 20));

  const repoRoot = normalizeRepoRoot(opts?.repoRoot);
  const targetRepo = repoRoot ? foldRepoRoot(repoRoot) : null;
  const rows = db
    .prepare(`SELECT * FROM handoffs ${where} ORDER BY created_at DESC, rowid DESC`)
    .iterate(...params) as unknown as Iterable<RawHandoffRow>;
  const results: HandoffRecord[] = [];
  for (const row of rows) {
    if (targetRepo && (!row.repo_root || foldRepoRoot(row.repo_root) !== targetRepo)) continue;
    results.push(mapHandoffRow(row));
    if (results.length >= limit) break;
  }
  return results;
}

export function getCollabSummary(db: DatabaseSync): CollabSummary {
  const claims = listActiveClaims(db);
  const handoffs = listHandoffs(db, { status: "open", limit: 50 });
  const openCountRow = db
    .prepare("SELECT COUNT(*) AS c FROM handoffs WHERE status = 'open'")
    .get() as { c: number } | undefined;

  return {
    activeClaimCount: claims.length,
    openHandoffCount: Number(openCountRow?.c ?? handoffs.length),
    claims,
    handoffs,
  };
}

// ── 00_INDEX/COLLAB.md Mirror ────────────────────────────────────────────────

/**
 * Mirrors active work claims and open handoffs to vault/00_INDEX/COLLAB.md.
 * Best-effort and non-fatal when vaultRoot is missing or read-only.
 */
export function syncCollabMarkdown(db: DatabaseSync, vaultRoot: string): void {
  if (!vaultRoot || !fs.existsSync(vaultRoot)) return;

  let locked = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    locked = true;
    const claims = listActiveClaims(db);
    const openHandoffs = listHandoffs(db, { status: "open", limit: 50 });
    const nowIso = new Date().toISOString();

    const claimsSection =
      claims.length === 0
        ? "_No active work claims._"
        : [
            "| ID | Lease | Rev | Agent | Scope | Resource | Project | Commit | Intent | Expires |",
            "| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
            ...claims.map(
              (c) =>
                `| \`${c.id}\` | \`${c.leaseId ?? "-"}\` | ${c.rev} | \`${escapeTableCell(c.agentId)}\` | ${c.scopeKind} | \`${escapeTableCell(c.resource)}\` | \`${c.project ?? "-"}\` | \`${c.commitSha ?? "-"}\` | ${escapeTableCell(c.intent || "-")} | ${c.expiresAt.slice(0, 16)}Z |`,
            ),
          ].join("\n");

    const handoffsSection =
      openHandoffs.length === 0
        ? "_No open handoffs._"
        : openHandoffs
            .map((h) => {
              const header = `### \`${h.id}\` ${escapeTableCell(h.fromAgent)} → ${escapeTableCell(h.toAgent)}${h.project ? ` (\`${h.project}\`)` : ""} [rev:${h.rev}]`;
              const lines = [header, `- **Summary**: ${escapeTableCell(h.summary)}`];
              if (h.repoRoot) {
                lines.push(`- **Repo**: \`${escapeTableCell(h.repoRoot)}\``);
              }
              if (h.commitSha) {
                lines.push(`- **Commit**: \`${h.commitSha}\``);
              }
              if (h.files.length > 0) {
                lines.push(
                  `- **Files**: ${h.files.map((f) => `\`${escapeTableCell(f)}\``).join(", ")}`,
                );
              }
              if (h.nextActions.length > 0) {
                lines.push(
                  `- **Next Actions**: ${h.nextActions.map(escapeTableCell).join(" | ")}`,
                );
              }
              if (h.blockers.length > 0) {
                lines.push(
                  `- **Blockers**: ${h.blockers.map(escapeTableCell).join(" | ")}`,
                );
              }
              lines.push(`- **Created**: ${h.createdAt}`);
              return lines.join("\n");
            })
            .join("\n\n");

    const md = [
      "---",
      "id: idx-collab",
      'title: "Agent Collaboration & Handoff Board"',
      "type: summary",
      "status: evergreen",
      "project: null",
      "tags: [collab, agents, handoffs]",
      'tldr: "Active multi-agent work claims and open handoffs mirrored from SQLite."',
      `created: ${nowIso}`,
      `updated: ${nowIso}`,
      "author: system:vault-engine",
      "rev: 1",
      "---",
      "",
      "## Executive Summary",
      `- Active Claims: ${claims.length} | Open Handoffs: ${openHandoffs.length}.`,
      "- Managed via `vault_collab` and mirrored atomically from SQLite.",
      "",
      "## Active Work Claims",
      claimsSection,
      "",
      "## Open Handoffs",
      handoffsSection,
      "",
    ].join("\n");

    atomicWriteFileSync(path.join(vaultRoot, "00_INDEX", "COLLAB.md"), md);
    db.exec("COMMIT");
    locked = false;
  } catch {
    if (locked) try { db.exec("ROLLBACK"); } catch { /* best effort */ }
    // Non-fatal: the authoritative SQLite state is already committed.
  }
}
