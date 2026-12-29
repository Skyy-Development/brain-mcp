import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { atomicWriteFileSync } from "../core/fs-atomic.js";
import { slugify } from "../core/parser.js";
import { applySecretPolicy } from "../core/security.js";
import type { SecretPolicy } from "../core/types.js";
import type { VaultDatabase } from "./db.js";

export const SCOPE_KINDS = ["file", "symbol", "task", "module"] as const;
export type ScopeKind = (typeof SCOPE_KINDS)[number];

export const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

export type ClaimStatus = "active" | "released" | "expired" | "preempted";
export type HandoffStatus = "open" | "accepted";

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

function foldResource(scopeKind: ScopeKind, resource: string): string {
  return normalizeResource(scopeKind, resource).toLowerCase();
}

function dedupeResources(scopeKind: ScopeKind, resources: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of resources) {
    const norm = normalizeResource(scopeKind, raw);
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
      if (resourcesOverlap(scopeKind, reqRes, otherKind, row.resource)) {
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

function findOwnMatchingClaim(
  ownActive: RawWorkClaimRow[],
  scopeKind: ScopeKind,
  foldedRes: string,
  project: string | null,
  repoRoot: string | null,
): RawWorkClaimRow | undefined {
  const foldedRepo = repoRoot ? foldRepoRoot(repoRoot) : null;
  const candidates = ownActive.filter(
    (r) =>
      r.scope_kind === scopeKind &&
      foldResource(r.scope_kind as ScopeKind, r.resource) === foldedRes &&
      scopesCanCollide(project, repoRoot, r.project, r.repo_root),
  );
  if (candidates.length <= 1) return candidates[0];
  return (
    candidates.find(
      (r) =>
        normalizeProject(r.project) === project &&
        (r.repo_root ? foldRepoRoot(r.repo_root) : null) === foldedRepo,
    ) ?? candidates[0]
  );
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

  const otherActive = db
    .prepare(
      `SELECT * FROM work_claims
       WHERE status = 'active' AND expires_at > ? AND agent_id != ?
       ORDER BY claimed_at DESC`,
    )
    .all(opts.nowIso, opts.agentId) as unknown as RawWorkClaimRow[];

  // Renew and release address the whole lease by ID, even across scopes.
  if (opts.requestedLeaseId && otherActive.some((row) => row.lease_id === opts.requestedLeaseId)) {
    throw new Error(`Work lease "${opts.requestedLeaseId}" is owned by another agent.`);
  }

  const conflicts = findOverlaps(
    opts.scopeKind,
    opts.normalizedResources,
    otherActive,
    opts.project,
    opts.repoRoot,
  );
  if (conflicts.length > 0 && !opts.force) {
    return { ok: false, leaseId: null, claims: [], conflicts, warnings };
  }

  const ownActive = db
    .prepare(
      `SELECT * FROM work_claims
       WHERE status = 'active' AND expires_at > ? AND agent_id = ?`,
    )
    .all(opts.nowIso, opts.agentId) as unknown as RawWorkClaimRow[];

  const plan = opts.normalizedResources.map((resource) => ({
    resource,
    existing: findOwnMatchingClaim(
      ownActive,
      opts.scopeKind,
      resource.toLowerCase(),
      opts.project,
      opts.repoRoot,
    ),
  }));

  // Verify expectedRev across all matched existing claims BEFORE mutating any row
  if (opts.expectedRev !== undefined) {
    for (const item of plan) {
      if (item.existing) {
        const actualRev = Number(item.existing.rev ?? 1);
        if (actualRev !== opts.expectedRev) {
          throw new Error(
            `REV_CONFLICT: Expected rev ${opts.expectedRev}, actual rev ${actualRev} (claim "${item.existing.id}").`,
          );
        }
      }
    }
  }

  if (conflicts.length > 0 && opts.force) {
    const preemptIds = Array.from(new Set(conflicts.map((c) => c.claimId)));
    const preemptStmt = db.prepare(
      "UPDATE work_claims SET status = 'preempted', rev = rev + 1 WHERE id = ? AND status = 'active'",
    );
    for (const cid of preemptIds) {
      preemptStmt.run(cid);
    }
    warnings.push(
      `Preempted ${preemptIds.length} conflicting claim(s): ${preemptIds.join(", ")}.`,
    );
  }

  // Assign a single shared leaseId across all resources in this atomic call
  let leaseId = opts.requestedLeaseId;
  if (!leaseId) {
    const existingLeases = new Set<string>();
    let allMatchedWithLease = plan.length > 0;
    for (const item of plan) {
      if (item.existing?.lease_id) {
        existingLeases.add(item.existing.lease_id);
      } else {
        allMatchedWithLease = false;
      }
    }
    if (allMatchedWithLease && existingLeases.size === 1) {
      const only = existingLeases.values().next().value;
      leaseId = only ?? `lse-${crypto.randomBytes(4).toString("hex")}`;
    } else {
      leaseId = `lse-${crypto.randomBytes(4).toString("hex")}`;
    }
  }

  const renewStmt = db.prepare(
    `UPDATE work_claims
     SET expires_at = ?, intent = ?, project = ?, repo_root = ?, commit_sha = ?, lease_id = ?, rev = rev + 1
     WHERE id = ? AND status = 'active' AND rev = ?`,
  );
  const insertStmt = db.prepare(
    `INSERT INTO work_claims (
      id, agent_id, project, scope_kind, resource, intent, status, claimed_at, expires_at,
      lease_id, repo_root, commit_sha, rev
    ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, 1)`,
  );
  const fetchById = db.prepare("SELECT * FROM work_claims WHERE id = ? LIMIT 1");

  const resultingClaims: WorkClaimRecord[] = [];
  for (const { resource, existing } of plan) {
    let claimId: string;
    if (existing) {
      const actualRev = Number(existing.rev ?? 1);
      const nextIntent = opts.hasIntentArg ? opts.guardedIntent : existing.intent;
      const nextProject = opts.hasProjectArg ? opts.project : existing.project;
      const nextRepoRoot = opts.hasRepoRootArg ? opts.repoRoot : existing.repo_root;
      const nextCommitSha = opts.hasCommitShaArg ? opts.commitSha : existing.commit_sha;
      const info = renewStmt.run(
        opts.expiresAt,
        nextIntent,
        nextProject,
        nextRepoRoot,
        nextCommitSha,
        leaseId,
        existing.id,
        actualRev,
      );
      if (Number(info.changes ?? 0) !== 1) {
        throw new Error(
          `REV_CONFLICT: Concurrent modification on claim "${existing.id}" (expected rev ${actualRev}).`,
        );
      }
      claimId = existing.id;
    } else {
      claimId = `clm-${crypto.randomBytes(4).toString("hex")}`;
      insertStmt.run(
        claimId,
        opts.agentId,
        opts.project,
        opts.scopeKind,
        resource,
        opts.guardedIntent,
        opts.nowIso,
        opts.expiresAt,
        leaseId,
        opts.repoRoot,
        opts.commitSha,
      );
    }

    const row = fetchById.get(claimId) as unknown as RawWorkClaimRow;
    resultingClaims.push(mapWorkClaimRow(row));
  }

  return { ok: true, leaseId, claims: resultingClaims, conflicts: [], warnings };
}

// ── Resource Normalization & Overlap Detection ───────────────────────────────

export function normalizeResource(scopeKind: ScopeKind, resource: string): string {
  let s = resource.trim();
  if (!s) return "";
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
  const res = db
    .prepare(
      "UPDATE work_claims SET status = 'expired' WHERE status = 'active' AND expires_at <= ?",
    )
    .run(nowIso);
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
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + ttlMinutes * 60_000).toISOString();

  const txResult = vdb.withTransaction(() =>
    claimWorkInTx(vdb.db, {
      agentId,
      project,
      hasProjectArg: opts.project !== undefined,
      repoRoot,
      hasRepoRootArg: opts.repoRoot !== undefined,
      commitSha,
      hasCommitShaArg: opts.commitSha !== undefined,
      requestedLeaseId,
      expectedRev,
      scopeKind,
      normalizedResources,
      guardedIntent,
      hasIntentArg: opts.intent !== undefined,
      nowIso,
      expiresAt,
      force: Boolean(opts.force),
    }),
  );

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
  const otherActive = db
    .prepare(
      `SELECT * FROM work_claims
       WHERE status = 'active' AND expires_at > ? AND agent_id != ?
       ORDER BY claimed_at DESC`,
    )
    .all(nowIso, agentId) as unknown as RawWorkClaimRow[];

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
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nextExpiresAt = new Date(nowMs + ttlMinutes * 60_000).toISOString();

  return vdb.withTransaction(() => {
    pruneExpiredClaims(vdb.db, nowIso);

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
      if (expectedAgent && row.agent_id !== expectedAgent) {
        throw new Error(
          `Work claim "${row.id}" is owned by "${row.agent_id}", not "${expectedAgent}".`,
        );
      }
      const actualRev = Number(row.rev ?? 1);
      if (expectedRev !== undefined && actualRev !== expectedRev) {
        throw new Error(
          `REV_CONFLICT: Expected rev ${expectedRev}, actual rev ${actualRev} (claim "${row.id}").`,
        );
      }
    }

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

  const nowIso = new Date().toISOString();
  const txRes = vdb.withTransaction(() => {
    pruneExpiredClaims(vdb.db, nowIso);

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
          const target = foldResource(kind, row.resource);
          return resources.some((resource) => target === foldResource(kind, resource));
        })
      : candidates;

    if (expectedRev !== undefined) {
      for (const row of matched) {
        const actualRev = Number(row.rev ?? 1);
        if (actualRev !== expectedRev) {
          throw new Error(
            `REV_CONFLICT: Expected rev ${expectedRev}, actual rev ${actualRev} (claim "${row.id}").`,
          );
        }
      }
    }

    const releaseStmt = vdb.db.prepare(
      "UPDATE work_claims SET status = 'released', rev = rev + 1 WHERE id = ? AND status = 'active' AND rev = ?",
    );
    const releasedIds: string[] = [];
    const leaseSet = new Set<string>();
    let rev: number | null = null;
    for (const row of matched) {
      const actualRev = Number(row.rev ?? 1);
      const res = releaseStmt.run(row.id, actualRev);
      if (Number(res.changes ?? 0) > 0) {
        releasedIds.push(row.id);
        if (row.lease_id) leaseSet.add(row.lease_id);
        rev = actualRev + 1;
      }
    }
    return {
      ids: releasedIds,
      leaseIds: Array.from(leaseSet),
      rev,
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
  const nowIso = new Date().toISOString();
  const clauses: string[] = ["status = 'active'", "expires_at > ?"];
  const params: string[] = [nowIso];

  const project = normalizeProject(opts?.project);
  if (project) {
    clauses.push("project = ?");
    params.push(project);
  }
  if (opts?.agentId?.trim()) {
    clauses.push("agent_id = ?");
    params.push(opts.agentId.trim());
  }
  if (opts?.leaseId?.trim()) {
    clauses.push("lease_id = ?");
    params.push(opts.leaseId.trim());
  }

  let rows = db
    .prepare(
      `SELECT * FROM work_claims
       WHERE ${clauses.join(" AND ")}
       ORDER BY claimed_at DESC, rowid DESC`,
    )
    .all(...params) as unknown as RawWorkClaimRow[];

  const repoRoot = normalizeRepoRoot(opts?.repoRoot);
  if (repoRoot) {
    const targetRepo = foldRepoRoot(repoRoot);
    rows = rows.filter(
      (r) => r.repo_root !== null && foldRepoRoot(r.repo_root) === targetRepo,
    );
  }

  return rows.map(mapWorkClaimRow);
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
  const files = dedupeResources("file", opts.files ?? []);
  const id = `ho-${crypto.randomBytes(4).toString("hex")}`;
  const nowIso = new Date().toISOString();

  const { handoff, releasedClaimIds } = vdb.withTransaction(() => {
    vdb.db
      .prepare(
        `INSERT INTO handoffs (
          id, project, from_agent, to_agent, status, summary,
          files_json, next_actions_json, blockers_json, created_at, accepted_at,
          repo_root, commit_sha, rev
        ) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, NULL, ?, ?, 1)`,
      )
      .run(
        id,
        project,
        fromAgent,
        toAgent,
        guardedSummary.content,
        JSON.stringify(files),
        JSON.stringify(nextActions),
        JSON.stringify(blockers),
        nowIso,
        repoRoot,
        commitSha,
      );

    const released: string[] = [];
    if (opts.releaseClaims) {
      pruneExpiredClaims(vdb.db, nowIso);
      const activeRows = listActiveClaims(vdb.db, {
        agentId: fromAgent,
        leaseId: releaseLeaseId ?? undefined,
        project: opts.project,
        repoRoot: opts.repoRoot,
      });
      // An explicit lease transfers the whole scoped lease. Otherwise a file
      // handoff must leave the sender's other files and tasks alone.
      const fileFilter = !releaseLeaseId && files.length > 0
        ? new Set(files.map((file) => foldResource("file", file)))
        : null;
      const releaseStmt = vdb.db.prepare(
        "UPDATE work_claims SET status = 'released', rev = rev + 1 WHERE id = ? AND status = 'active'",
      );
      for (const row of activeRows) {
        if (fileFilter && (row.scopeKind !== "file" || !fileFilter.has(foldResource("file", row.resource)))) {
          continue;
        }
        const res = releaseStmt.run(row.id);
        if (Number(res.changes ?? 0) > 0) {
          released.push(row.id);
        }
      }
    }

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
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + ttlMinutes * 60_000).toISOString();

  const txResult = vdb.withTransaction<AcceptHandoffResult>(() => {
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

  try {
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
  } catch {
    // Non-fatal: SQLite state is already committed
  }
}
