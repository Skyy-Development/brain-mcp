import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync, toPosixRelPath } from "../core/fs-atomic.js";
import { parseMarkdownNote, serializeNote, slugify } from "../core/parser.js";
import { applySecretPolicy, assertInsideVault } from "../core/security.js";
import { estimateTokens, truncateToTokenBudget } from "../core/tokens.js";
import type { NoteFrontmatter, NoteRecord, NoteStatus, NoteType } from "../core/types.js";
import type { VaultEngine } from "./engine.js";
import { indexSingleFile } from "./indexer.js";
import { getNoteByIdOrPath } from "./search.js";
import { recordTelemetry } from "./telemetry.js";

export const ARTIFACT_KINDS = ["log", "trace", "json", "research", "code"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export interface PinRecord {
  noteId: string;
  title: string;
  type: NoteType;
  status: NoteStatus;
  project: string | null;
  tokenCount: number;
  rev: number;
  reason: string;
  pinnedAt: string;
}

export interface PinNoteResult {
  noteId: string;
  title: string;
  project: string | null;
  tokenCount: number;
  reason: string;
  pinnedAt: string;
}

export interface StashArtifactResult {
  id: string;
  path: string;
  kind: ArtifactKind;
  lineCount: number;
  tokenCount: number;
  preview: string[];
  warnings: string[];
  receipt: string;
}

export interface TimelineEntry {
  ts: string;
  id: string;
  kind: "note" | "fact_added" | "fact_invalidated";
  badge: string;
  title: string;
  summary: string;
  project: string | null;
  tokenCount: number;
}

export interface TimelineResult {
  sinceHours: number;
  totalMatched: number;
  entries: TimelineEntry[];
  text: string;
}

export interface RevisionSummary {
  noteId: string;
  rev: number;
  author: string;
  createdAt: string;
  tokenCount: number;
  isCurrent: boolean;
}

export interface RevisionHistoryResult {
  note: NoteRecord;
  revisions: RevisionSummary[];
  truncated: boolean;
  text: string;
}

export interface DiffResult {
  noteId: string;
  fromLabel: string;
  toLabel: string;
  added: number;
  removed: number;
  hasChanges: boolean;
  truncated: boolean;
  text: string;
}

export interface RestoreRevisionResult {
  noteId: string;
  restoredFromRev: number;
  newRev: number;
  path: string;
  tokenCount: number;
  warnings: string[];
}

// ── Core Memory Pins (Letta/MemGPT-style always-on notes) ────────────────────

interface RawPinRow {
  note_id: string;
  project: string | null;
  reason: string;
  pinned_at: string;
  title: string;
  type: string;
  status: string;
  token_count: number;
  rev: number;
}

export function pinNote(
  engine: VaultEngine,
  opts: { id: string; project?: string; reason?: string },
): PinNoteResult {
  const idInput = opts.id.trim();
  if (!idInput) {
    throw new Error(`vault_pin(action="pin") requires a non-empty id.`);
  }
  const note = getNoteByIdOrPath(engine.vdb.db, idInput);
  if (!note) {
    throw new Error(`Note not found: "${idInput}". Use vault_search() to find valid note IDs.`);
  }

  const project = opts.project?.trim() ? slugify(opts.project.trim(), 48) : note.project;
  const reason = (opts.reason ?? "").trim().replace(/\s+/g, " ").slice(0, 200);
  const pinnedAt = new Date().toISOString();

  engine.vdb.withTransaction(() => {
    engine.vdb.db
      .prepare(
        `INSERT OR REPLACE INTO pins (note_id, project, reason, pinned_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(note.id, project, reason, pinnedAt);
  });

  return {
    noteId: note.id,
    title: note.title,
    project,
    tokenCount: note.tokenCount,
    reason,
    pinnedAt,
  };
}

export function unpinNote(
  engine: VaultEngine,
  id: string,
): { noteId: string; removed: boolean } {
  const idInput = id.trim();
  if (!idInput) {
    throw new Error(`vault_pin(action="unpin") requires a non-empty id.`);
  }
  const note = getNoteByIdOrPath(engine.vdb.db, idInput);
  const resolvedId = note?.id ?? idInput;

  const changes = engine.vdb.withTransaction(() => {
    const res = engine.vdb.db.prepare("DELETE FROM pins WHERE note_id = ?").run(resolvedId);
    return Number(res.changes ?? 0);
  });

  return { noteId: resolvedId, removed: changes > 0 };
}

export function listPins(engine: VaultEngine, project?: string): PinRecord[] {
  const projSlug = project?.trim() ? slugify(project.trim(), 48) : undefined;
  const sql = projSlug
    ? `SELECT p.note_id, p.project, p.reason, p.pinned_at,
              n.title, n.type, n.status, n.token_count, n.rev
       FROM pins p
       JOIN notes n ON n.id = p.note_id
       WHERE p.project = ? OR p.project IS NULL
       ORDER BY p.pinned_at DESC`
    : `SELECT p.note_id, p.project, p.reason, p.pinned_at,
              n.title, n.type, n.status, n.token_count, n.rev
       FROM pins p
       JOIN notes n ON n.id = p.note_id
       ORDER BY p.pinned_at DESC`;

  const rows = (
    projSlug ? engine.vdb.db.prepare(sql).all(projSlug) : engine.vdb.db.prepare(sql).all()
  ) as unknown as RawPinRow[];

  return rows.map((r) => ({
    noteId: r.note_id,
    title: r.title,
    type: r.type as NoteType,
    status: r.status as NoteStatus,
    project: r.project,
    tokenCount: r.token_count,
    rev: r.rev,
    reason: r.reason,
    pinnedAt: r.pinned_at,
  }));
}

export function formatPinsCompact(pins: PinRecord[], project?: string): string {
  const scope = project?.trim() ? ` | proj:${slugify(project.trim(), 48)}` : "";
  const totalTokens = pins.reduce((acc, p) => acc + p.tokenCount, 0);
  if (pins.length === 0) {
    return `PINS (0${scope}) | No pinned core notes. Use vault_pin(action="pin", id="...", reason="...") to keep key notes in vault_brief.`;
  }
  const lines: string[] = [`PINS (${pins.length}${scope}) | total:~${totalTokens}t`];
  for (const p of pins) {
    const reasonPart = p.reason ? ` — ${p.reason}` : "";
    lines.push(
      `- [${p.noteId}] ${p.title} (${p.type}|proj:${p.project ?? "global"}|~${p.tokenCount}t|r${p.rev})${reasonPart}`,
    );
  }
  return lines.join("\n");
}

// ── Protected Handle Artifact Offloader ──────────────────────────────────────

const ERROR_WARN_RE =
  /\b(error|err|fatal|panic|exception|traceback|failed|failure|warn|warning|caused by|uncaught|typeerror|referenceerror|syntaxerror|assertionerror|enoent|econnrefused|etimedout|segfault|oom)\b|HTTP\s+[45]\d\d/i;

function normalizeNewlines(raw: string): string {
  return raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function trimPreviewLine(text: string, maxLen = 76): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > maxLen ? `${single.slice(0, maxLen - 1)}…` : single;
}

function computeSafeFence(content: string): string {
  let maxRun = 0;
  let current = 0;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 96) {
      current++;
      if (current > maxRun) maxRun = current;
    } else {
      current = 0;
    }
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

/**
 * Produces an extractive 4-line preview: first non-empty lines, plus key
 * error/warning lines for logs and stack traces.
 */
export function extractArtifactPreview(content: string, kind: ArtifactKind): string[] {
  const lines = normalizeNewlines(content).split("\n");
  const nonEmpty: Array<{ lineNum: number; text: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed) {
      nonEmpty.push({ lineNum: i + 1, text: trimmed });
    }
  }

  if (nonEmpty.length === 0) return [];

  if (kind === "trace" || kind === "log") {
    const picked: Array<{ lineNum: number; formatted: string }> = [];
    const seenNorm = new Set<string>();

    const tryAdd = (entry: { lineNum: number; text: string }, includeLineNum: boolean): boolean => {
      const norm = entry.text.toLowerCase();
      if (seenNorm.has(norm)) return false;
      seenNorm.add(norm);
      const prefix = includeLineNum ? `L${entry.lineNum}: ` : "";
      picked.push({
        lineNum: entry.lineNum,
        formatted: trimPreviewLine(`${prefix}${entry.text}`),
      });
      return true;
    };

    // First 2 non-empty lines establish header/context
    for (const entry of nonEmpty.slice(0, 2)) {
      tryAdd(entry, false);
    }

    // Highlight up to 2 error/warning lines anywhere in the log/trace
    for (const entry of nonEmpty.slice(2)) {
      if (picked.length >= 4) break;
      if (ERROR_WARN_RE.test(entry.text)) {
        tryAdd(entry, true);
      }
    }

    // Fill remaining slots up to 4 with subsequent non-empty lines
    for (const entry of nonEmpty.slice(2)) {
      if (picked.length >= 4) break;
      tryAdd(entry, false);
    }

    return picked.map((p) => p.formatted);
  }

  // For JSON, skip bare opening delimiter if informative lines follow
  const filtered =
    kind === "json" && nonEmpty.length > 2
      ? nonEmpty.filter((e) => e.text !== "{" && e.text !== "[")
      : nonEmpty;
  const source = filtered.length > 0 ? filtered : nonEmpty;
  return source.slice(0, 4).map((e) => trimPreviewLine(e.text));
}

export function stashArtifact(
  engine: VaultEngine,
  opts: {
    title: string;
    content: string;
    project?: string;
    kind?: ArtifactKind;
    tags?: string[];
    author?: string;
  },
): StashArtifactResult {
  const start = performance.now();
  const kind: ArtifactKind = opts.kind ?? "log";
  const project = opts.project?.trim() ? slugify(opts.project.trim(), 48) : null;
  const nowIso = new Date().toISOString();
  const datePart = nowIso.slice(0, 10);
  const warnings: string[] = [];

  const guardTitle = applySecretPolicy(opts.title.trim(), engine.config.secretPolicy);
  const guardContent = applySecretPolicy(opts.content, engine.config.secretPolicy);
  const totalFindings = guardTitle.findings.length + guardContent.findings.length;
  if (totalFindings > 0) {
    warnings.push(
      `Secret guard (${engine.config.secretPolicy}): ${totalFindings} finding(s) handled.`,
    );
  }

  const normalizedContent = normalizeNewlines(guardContent.content);
  const trimmedForCount = normalizedContent.endsWith("\n")
    ? normalizedContent.slice(0, -1)
    : normalizedContent;
  const lineCount = Math.max(1, trimmedForCount.split("\n").length);
  const contentTokens = estimateTokens(normalizedContent);
  const preview = extractArtifactPreview(normalizedContent, kind);

  const baseSlug = slugify(guardTitle.content, 36);
  let id = `art-${baseSlug}`;
  let relPath = path.posix.join("04_SESSIONS", "artifacts", `${datePart}_${id}.md`);
  let absPath = assertInsideVault(engine.config.vaultRoot, relPath);
  let attempt = 2;
  while (getNoteByIdOrPath(engine.vdb.db, id) || fs.existsSync(absPath)) {
    id = `art-${baseSlug}-${attempt++}`;
    relPath = path.posix.join("04_SESSIONS", "artifacts", `${datePart}_${id}.md`);
    absPath = assertInsideVault(engine.config.vaultRoot, relPath);
  }

  const tags = Array.from(
    new Set(
      ["artifact", kind, ...(opts.tags ?? [])]
        .map((t) => t.trim().toLowerCase().replace(/^#/, ""))
        .filter(Boolean),
    ),
  );

  const firstPreview = preview[0] ?? guardTitle.content;
  const tldr = `${kind.toUpperCase()} artifact (${lineCount} lines, ~${contentTokens}t): ${firstPreview}`.slice(
    0,
    200,
  );

  const frontmatter: NoteFrontmatter = {
    id,
    title: guardTitle.content,
    type: "log",
    status: "active",
    project,
    tags,
    tldr,
    created: nowIso,
    updated: nowIso,
    author: opts.author ?? "agent:stash",
    rev: 1,
    superseded_by: null,
    expires_at: null,
  };

  let artifactBlock: string;
  if (kind === "research") {
    artifactBlock = normalizedContent;
  } else {
    const fence = computeSafeFence(normalizedContent);
    const fenceLang = kind === "json" ? "json" : kind === "code" ? "" : "text";
    artifactBlock = `${fence}${fenceLang}\n${normalizedContent}\n${fence}`;
  }

  const body = [
    "## Executive Summary",
    `- Kind: \`${kind}\` | Lines: ${lineCount} | Content: ~${contentTokens}t`,
    ...(preview.length > 0 ? preview.map((line) => `- ${line}`) : ["- (whitespace only)"]),
    "",
    "## Artifact Content",
    artifactBlock,
  ].join("\n");

  const fullMarkdown = serializeNote(frontmatter, body);
  atomicWriteFileSync(absPath, fullMarkdown);
  const parsed = indexSingleFile(engine.vdb, engine.config.vaultRoot, absPath);

  try {
    engine.vdb.withTransaction(() => {
      engine.vdb.db
        .prepare(
          `INSERT OR REPLACE INTO note_revisions (note_id, rev, content, author, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(id, 1, fullMarkdown, frontmatter.author, nowIso);
    });
  } catch {
    // non-fatal revision snapshot
  }

  const tokenCount = parsed?.tokenCount ?? estimateTokens(fullMarkdown);
  const receiptLines: string[] = [
    `STASHED [${id}] lines:${lineCount} ~${tokenCount}t | ${kind}`,
    ...(preview.length > 0 ? preview.map((p) => `| ${p}`) : ["| (whitespace only)"]),
    ...(warnings.length > 0 ? [`WARN: ${warnings.join(" | ")}`] : []),
    `NEXT: vault_read(id="${id}", level="section", line_range=[1, 60])`,
  ];
  const receipt = receiptLines.join("\n");

  recordTelemetry(engine.vdb.db, {
    tool: "vault_stash",
    agent: opts.author,
    tokensServed: estimateTokens(receipt),
    baselineTokens: Math.max(tokenCount, estimateTokens(receipt)),
    latencyMs: performance.now() - start,
  });

  return {
    id,
    path: toPosixRelPath(engine.config.vaultRoot, absPath),
    kind,
    lineCount,
    tokenCount,
    preview,
    warnings,
    receipt,
  };
}

// ── Chronological Activity & Decision Timeline ───────────────────────────────

interface RawTimelineNoteRow {
  matched: number;
  id: string;
  title: string;
  type: string;
  status: string;
  project: string | null;
  tldr: string;
  token_count: number;
  rev: number;
  updated_at: string;
  is_archived: number;
}

interface RawTimelineFactRow {
  matched: number;
  id: string;
  project: string | null;
  entity: string;
  fact: string;
  valid_from: string;
  valid_until: string | null;
  superseded_by: string | null;
  updated_at: string;
}

function formatShortTimestamp(iso: string): string {
  if (iso.length >= 16 && iso[10] === "T") {
    return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
  }
  const parsed = Date.parse(iso);
  if (!Number.isNaN(parsed)) {
    const norm = new Date(parsed).toISOString();
    return `${norm.slice(0, 10)} ${norm.slice(11, 16)}`;
  }
  return iso.slice(0, 16);
}

export function getVaultTimeline(
  engine: VaultEngine,
  opts?: {
    sinceHours?: number;
    project?: string;
    type?: NoteType;
    limit?: number;
  },
): TimelineResult {
  const start = performance.now();
  const sinceHours = Math.max(1, Math.min(8760, opts?.sinceHours ?? 168));
  const limit = Math.max(1, Math.min(40, opts?.limit ?? 20));
  const projSlug = opts?.project?.trim() ? slugify(opts.project.trim(), 48) : undefined;
  const cutoffIso = new Date(Date.now() - sinceHours * 3_600_000).toISOString();

  const noteClauses: string[] = [
    "updated_at >= ?",
    "id NOT IN ('idx-master', 'idx-facts')",
  ];
  const noteParams: Array<string | number> = [cutoffIso];
  if (projSlug) {
    noteClauses.push("project = ?");
    noteParams.push(projSlug);
  }
  if (opts?.type) {
    noteClauses.push("type = ?");
    noteParams.push(opts.type);
  }

  const noteRows = engine.vdb.db
    .prepare(
      `SELECT COUNT(*) OVER () AS matched, id, title, type, status, project, tldr, token_count, rev, updated_at, is_archived
       FROM notes
       WHERE ${noteClauses.join(" AND ")}
       ORDER BY updated_at DESC
       LIMIT ?`,
    )
    .all(...noteParams, limit) as unknown as RawTimelineNoteRow[];

  let totalMatched = noteRows[0]?.matched ?? 0;
  const combined: TimelineEntry[] = noteRows.map((r) => {
    const stateSuffix =
      r.status === "superseded"
        ? "|superseded"
        : r.is_archived === 1
          ? "|archived"
          : "";
    return {
      ts: r.updated_at,
      id: r.id,
      kind: "note",
      badge: `${r.type}|r${r.rev}${stateSuffix}`,
      title: r.title,
      summary: r.tldr,
      project: r.project,
      tokenCount: r.token_count,
    };
  });

  // Include recently added/invalidated facts unless caller filtered to a specific note type
  if (!opts?.type) {
    const factClauses: string[] = [
      "(updated_at >= ? OR valid_from >= ? OR (valid_until IS NOT NULL AND valid_until >= ?))",
    ];
    const factParams: Array<string | number> = [cutoffIso, cutoffIso, cutoffIso];
    if (projSlug) {
      factClauses.push("project = ?");
      factParams.push(projSlug);
    }

    const factRows = engine.vdb.db
      .prepare(
        `SELECT COUNT(*) OVER () AS matched, id, project, entity, fact, valid_from, valid_until, superseded_by, updated_at
         FROM facts
         WHERE ${factClauses.join(" AND ")}
         ORDER BY updated_at DESC
         LIMIT ?`,
      )
      .all(...factParams, limit) as unknown as RawTimelineFactRow[];

    totalMatched += factRows[0]?.matched ?? 0;
    for (const f of factRows) {
      const invalidated = f.valid_until !== null;
      const ts = invalidated ? (f.valid_until ?? f.updated_at) : f.updated_at;
      const summary =
        invalidated && f.superseded_by
          ? `${f.fact} (superseded by ${f.superseded_by})`
          : f.fact;
      combined.push({
        ts,
        id: f.id,
        kind: invalidated ? "fact_invalidated" : "fact_added",
        badge: invalidated ? "fact:ended" : "fact",
        title: f.entity,
        summary,
        project: f.project,
        tokenCount: estimateTokens(`${f.entity}: ${f.fact}`),
      });
    }
  }

  combined.sort((a, b) => b.ts.localeCompare(a.ts));
  const entries = combined.slice(0, limit);

  const scopeParts = [
    `last:${sinceHours}h`,
    projSlug ? `proj:${projSlug}` : null,
    opts?.type ? `type:${opts.type}` : null,
    `events:${entries.length}/${totalMatched}`,
  ].filter(Boolean);

  const lines: string[] = [`TIMELINE ${scopeParts.join(" | ")}`];
  if (entries.length === 0) {
    lines.push(`No note or fact activity in the last ${sinceHours}h.`);
  } else {
    for (const e of entries) {
      lines.push(
        `${formatShortTimestamp(e.ts)} [${e.id}] (${e.badge}) ${e.title} — ${e.summary}`,
      );
    }
  }

  const text = lines.join("\n");
  const servedTokens = estimateTokens(text);
  const baselineTokens = entries.reduce((sum, e) => sum + e.tokenCount, 0);

  recordTelemetry(engine.vdb.db, {
    tool: "vault_timeline",
    tokensServed: servedTokens,
    baselineTokens: Math.max(baselineTokens, servedTokens),
    latencyMs: performance.now() - start,
  });

  return {
    sinceHours,
    totalMatched,
    entries,
    text,
  };
}

// ── Note Revisions, Unified Line Diff & Safe Restore ─────────────────────────

interface RawRevisionRow {
  note_id: string;
  rev: number;
  content: string;
  author: string;
  created_at: string;
}

interface DiffOp {
  kind: "eq" | "del" | "add";
  line: string;
  oldLine: number;
  newLine: number;
}

function diffMiddleLcs(
  midA: string[],
  midB: string[],
  prefix: number,
): DiffOp[] {
  const n = midA.length;
  const m = midB.length;
  const cols = m + 1;
  const dp = new Int32Array((n + 1) * cols);

  for (let i = n - 1; i >= 0; i--) {
    const ai = midA[i]!;
    const rowOff = i * cols;
    const nextRowOff = (i + 1) * cols;
    for (let j = m - 1; j >= 0; j--) {
      if (ai === midB[j]!) {
        dp[rowOff + j] = dp[nextRowOff + j + 1]! + 1;
      } else {
        const down = dp[nextRowOff + j]!;
        const right = dp[rowOff + j + 1]!;
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (midA[i] === midB[j]) {
      ops.push({ kind: "eq", line: midA[i]!, oldLine: prefix + i + 1, newLine: prefix + j + 1 });
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
      ops.push({ kind: "del", line: midA[i]!, oldLine: prefix + i + 1, newLine: prefix + j + 1 });
      i++;
    } else {
      ops.push({ kind: "add", line: midB[j]!, oldLine: prefix + i + 1, newLine: prefix + j + 1 });
      j++;
    }
  }
  while (i < n) {
    ops.push({ kind: "del", line: midA[i]!, oldLine: prefix + i + 1, newLine: prefix + j + 1 });
    i++;
  }
  while (j < m) {
    ops.push({ kind: "add", line: midB[j]!, oldLine: prefix + i + 1, newLine: prefix + j + 1 });
    j++;
  }
  return ops;
}

function diffMiddleMyers(
  midA: string[],
  midB: string[],
  prefix: number,
  maxD = 2000,
): DiffOp[] {
  const n = midA.length;
  const m = midB.length;
  const limit = Math.min(n + m, maxD);
  const offset = limit;
  const v = new Int32Array(2 * limit + 1).fill(-1);
  const trace: Int32Array[] = [];

  // d = 0 initial snake
  let x0 = 0;
  while (x0 < n && x0 < m && midA[x0] === midB[x0]) x0++;
  v[offset] = x0;

  for (let d = 1; d <= limit; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      const prevDown = k < d ? v[offset + k + 1]! : -1;
      const prevRight = k > -d ? v[offset + k - 1]! : -1;
      const canDown = prevDown >= 0 && prevDown - k <= m;
      const canRight = prevRight >= 0 && prevRight + 1 <= n && prevRight + 1 - k <= m;

      if (!canDown && !canRight) {
        v[offset + k] = -1;
        continue;
      }

      const goDown = canDown && (!canRight || prevRight < prevDown);
      let x = goDown ? prevDown : prevRight + 1;
      let y = x - k;
      while (x < n && y < m && midA[x] === midB[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;

      if (x === n && y === m) {
        const revOps: DiffOp[] = [];
        let cx = n;
        let cy = m;
        for (let step = d; step >= 1; step--) {
          const prevV = trace[step - 1]!;
          const ck = cx - cy;
          const pDown = ck < step ? prevV[offset + ck + 1]! : -1;
          const pRight = ck > -step ? prevV[offset + ck - 1]! : -1;
          const cDown = pDown >= 0 && pDown - ck <= m;
          const cRight = pRight >= 0 && pRight + 1 <= n && pRight + 1 - ck <= m;
          const prevK = cDown && (!cRight || pRight < pDown) ? ck + 1 : ck - 1;
          const prevX = prevV[offset + prevK]!;
          const prevY = prevX - prevK;

          while (cx > prevX && cy > prevY) {
            cx--;
            cy--;
            revOps.push({
              kind: "eq",
              line: midA[cx]!,
              oldLine: prefix + cx + 1,
              newLine: prefix + cy + 1,
            });
          }

          if (cx === prevX) {
            cy--;
            revOps.push({
              kind: "add",
              line: midB[cy]!,
              oldLine: prefix + cx + 1,
              newLine: prefix + cy + 1,
            });
          } else {
            cx--;
            revOps.push({
              kind: "del",
              line: midA[cx]!,
              oldLine: prefix + cx + 1,
              newLine: prefix + cy + 1,
            });
          }
        }
        while (cx > 0 && cy > 0) {
          cx--;
          cy--;
          revOps.push({
            kind: "eq",
            line: midA[cx]!,
            oldLine: prefix + cx + 1,
            newLine: prefix + cy + 1,
          });
        }
        return revOps.reverse();
      }
    }
  }

  // Fallback when edit distance exceeds maxD
  const fallback: DiffOp[] = [];
  for (let i = 0; i < n; i++) {
    fallback.push({ kind: "del", line: midA[i]!, oldLine: prefix + i + 1, newLine: prefix + 1 });
  }
  for (let j = 0; j < m; j++) {
    fallback.push({ kind: "add", line: midB[j]!, oldLine: prefix + n + 1, newLine: prefix + j + 1 });
  }
  return fallback;
}

/**
 * Computes a concise unified line diff (`-` / `+` with configurable context lines).
 */
export function computeUnifiedLineDiff(
  fromText: string,
  toText: string,
  contextLines = 1,
): { added: number; removed: number; hasChanges: boolean; body: string } {
  const aLines = normalizeNewlines(fromText).split("\n");
  const bLines = normalizeNewlines(toText).split("\n");

  let prefix = 0;
  const minLen = Math.min(aLines.length, bLines.length);
  while (prefix < minLen && aLines[prefix] === bLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < aLines.length - prefix &&
    suffix < bLines.length - prefix &&
    aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = aLines.slice(prefix, aLines.length - suffix);
  const midB = bLines.slice(prefix, bLines.length - suffix);

  if (midA.length === 0 && midB.length === 0) {
    return { added: 0, removed: 0, hasChanges: false, body: "" };
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: "eq", line: aLines[i]!, oldLine: i + 1, newLine: i + 1 });
  }

  let midOps: DiffOp[];
  if (midA.length === 0) {
    midOps = midB.map((line, idx) => ({
      kind: "add",
      line,
      oldLine: prefix + 1,
      newLine: prefix + idx + 1,
    }));
  } else if (midB.length === 0) {
    midOps = midA.map((line, idx) => ({
      kind: "del",
      line,
      oldLine: prefix + idx + 1,
      newLine: prefix + 1,
    }));
  } else if (midA.length * midB.length <= 400_000) {
    midOps = diffMiddleLcs(midA, midB, prefix);
  } else {
    midOps = diffMiddleMyers(midA, midB, prefix);
  }

  for (const op of midOps) ops.push(op);

  const aSuffixStart = aLines.length - suffix;
  const bSuffixStart = bLines.length - suffix;
  for (let s = 0; s < suffix; s++) {
    ops.push({
      kind: "eq",
      line: aLines[aSuffixStart + s]!,
      oldLine: aSuffixStart + s + 1,
      newLine: bSuffixStart + s + 1,
    });
  }

  let added = 0;
  let removed = 0;
  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx]!;
    if (op.kind === "add") {
      added++;
      changedIndices.push(idx);
    } else if (op.kind === "del") {
      removed++;
      changedIndices.push(idx);
    }
  }

  if (changedIndices.length === 0) {
    return { added: 0, removed: 0, hasChanges: false, body: "" };
  }

  const ctx = Math.max(0, contextLines);
  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - ctx);
    const end = Math.min(ops.length - 1, idx + ctx);
    const last = hunks[hunks.length - 1];
    if (last && start <= last.end + 1) {
      if (end > last.end) last.end = end;
    } else {
      hunks.push({ start, end });
    }
  }

  const outLines: string[] = [];
  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end + 1);
    let oldCount = 0;
    let newCount = 0;
    let oldStart: number | null = null;
    let newStart: number | null = null;

    for (const op of slice) {
      if (op.kind !== "add") {
        if (oldStart === null) oldStart = op.oldLine;
        oldCount++;
      }
      if (op.kind !== "del") {
        if (newStart === null) newStart = op.newLine;
        newCount++;
      }
    }

    const finalOldStart = oldStart ?? Math.max(0, (slice[0]?.oldLine ?? 1) - 1);
    const finalNewStart = newStart ?? Math.max(0, (slice[0]?.newLine ?? 1) - 1);
    outLines.push(`@@ -${finalOldStart},${oldCount} +${finalNewStart},${newCount} @@`);

    for (const op of slice) {
      const sigil = op.kind === "del" ? "-" : op.kind === "add" ? "+" : " ";
      outLines.push(`${sigil}${op.line}`);
    }
  }

  return {
    added,
    removed,
    hasChanges: true,
    body: outLines.join("\n"),
  };
}

export function listNoteRevisions(
  engine: VaultEngine,
  id: string,
  maxTokens = 1200,
): RevisionHistoryResult {
  const note = getNoteByIdOrPath(engine.vdb.db, id);
  if (!note) {
    throw new Error(`Note not found: "${id}". Use vault_search() to find valid note IDs.`);
  }

  const rows = engine.vdb.db
    .prepare(
      `SELECT note_id, rev, content, author, created_at
       FROM note_revisions
       WHERE note_id = ?
       ORDER BY rev DESC`,
    )
    .all(note.id) as unknown as RawRevisionRow[];

  const revisions: RevisionSummary[] = rows.map((r) => ({
    noteId: r.note_id,
    rev: r.rev,
    author: r.author,
    createdAt: r.created_at,
    tokenCount: estimateTokens(r.content),
    isCurrent: r.rev === note.rev,
  }));

  const lines: string[] = [
    `HISTORY [${note.id}] "${note.title}" | current:r${note.rev} | stored:${revisions.length}`,
  ];
  if (revisions.length === 0) {
    lines.push(
      `No stored snapshots in note_revisions yet (disk is r${note.rev} by ${note.author}, ~${note.tokenCount}t, updated ${formatShortTimestamp(note.updatedAt)}).`,
    );
  } else {
    lines.push("rev | author | created_at | ~tokens");
    for (const r of revisions) {
      lines.push(
        `r${r.rev} | ${r.author} | ${formatShortTimestamp(r.createdAt)} | ~${r.tokenCount}t${r.isCurrent ? " (current)" : ""}`,
      );
    }
  }

  const bounded = truncateToTokenBudget(
    lines.join("\n"),
    Math.max(120, maxTokens),
    "increase max_tokens to see older revisions",
  );

  return {
    note,
    revisions,
    truncated: bounded.truncated,
    text: bounded.text,
  };
}

export function diffNoteRevisions(
  engine: VaultEngine,
  opts: {
    id: string;
    fromRev?: number;
    toRev?: number;
    maxTokens?: number;
  },
): DiffResult {
  const start = performance.now();
  const note = getNoteByIdOrPath(engine.vdb.db, opts.id);
  if (!note) {
    throw new Error(`Note not found: "${opts.id}". Use vault_search() to find valid note IDs.`);
  }

  const maxTokens = Math.max(120, Math.min(4000, opts.maxTokens ?? 1200));
  const storedRows = engine.vdb.db
    .prepare(
      `SELECT note_id, rev, content, author, created_at
       FROM note_revisions
       WHERE note_id = ?
       ORDER BY rev ASC`,
    )
    .all(note.id) as unknown as RawRevisionRow[];

  const byRev = new Map<number, RawRevisionRow>();
  for (const r of storedRows) byRev.set(r.rev, r);

  const absPath = assertInsideVault(engine.config.vaultRoot, note.path);
  const diskContent = fs.existsSync(absPath) ? fs.readFileSync(absPath, "utf8") : null;
  const availableList = storedRows.map((r) => `r${r.rev}`).join(", ") || "none";

  // Resolve target ("to") revision
  let toContent: string;
  let toRev: number;
  let toLabel: string;
  let toIsDiskModified = false;

  if (opts.toRev !== undefined) {
    const found = byRev.get(opts.toRev);
    if (found) {
      toContent = found.content;
      toRev = found.rev;
      toLabel = `r${found.rev}`;
    } else if (opts.toRev === note.rev && diskContent !== null) {
      toContent = diskContent;
      toRev = note.rev;
      toLabel = `r${note.rev}(disk)`;
    } else {
      throw new Error(
        `Revision r${opts.toRev} not found for [${note.id}]. Available: ${availableList}.`,
      );
    }
  } else {
    const latestStored = storedRows[storedRows.length - 1];
    if (
      diskContent !== null &&
      (!latestStored ||
        note.rev > latestStored.rev ||
        normalizeNewlines(diskContent) !== normalizeNewlines(latestStored.content))
    ) {
      toContent = diskContent;
      toRev = note.rev;
      toIsDiskModified = Boolean(latestStored && latestStored.rev === note.rev);
      toLabel = toIsDiskModified ? `r${note.rev}(disk)` : `r${note.rev}`;
    } else if (latestStored) {
      toContent = latestStored.content;
      toRev = latestStored.rev;
      toLabel = `r${latestStored.rev}`;
    } else if (diskContent !== null) {
      toContent = diskContent;
      toRev = note.rev;
      toLabel = `r${note.rev}(disk)`;
    } else {
      throw new Error(`No stored revisions or file content found for [${note.id}].`);
    }
  }

  // Resolve base ("from") revision
  let fromContent: string;
  let fromLabel: string;

  if (opts.fromRev !== undefined) {
    const found = byRev.get(opts.fromRev);
    if (found) {
      fromContent = found.content;
      fromLabel = `r${found.rev}`;
    } else if (opts.fromRev === note.rev && diskContent !== null) {
      fromContent = diskContent;
      fromLabel = `r${note.rev}(disk)`;
    } else {
      throw new Error(
        `Revision r${opts.fromRev} not found for [${note.id}]. Available: ${availableList}.`,
      );
    }
  } else if (toIsDiskModified && byRev.has(toRev)) {
    const storedCurrent = byRev.get(toRev)!;
    fromContent = storedCurrent.content;
    fromLabel = `r${storedCurrent.rev}`;
  } else {
    const prevRows = storedRows.filter((r) => r.rev < toRev);
    const prev = prevRows[prevRows.length - 1];
    if (!prev) {
      const msg = `DIFF [${note.id}] ${toLabel} | No earlier revision stored to compare (available: ${availableList}).`;
      return {
        noteId: note.id,
        fromLabel: toLabel,
        toLabel,
        added: 0,
        removed: 0,
        hasChanges: false,
        truncated: false,
        text: msg,
      };
    }
    fromContent = prev.content;
    fromLabel = `r${prev.rev}`;
  }

  const computed = computeUnifiedLineDiff(fromContent, toContent, 1);
  if (!computed.hasChanges) {
    const msg = `DIFF [${note.id}] ${fromLabel} -> ${toLabel} | No changes.`;
    return {
      noteId: note.id,
      fromLabel,
      toLabel,
      added: 0,
      removed: 0,
      hasChanges: false,
      truncated: false,
      text: msg,
    };
  }

  const fullText = [
    `DIFF [${note.id}] ${fromLabel} -> ${toLabel} | +${computed.added} -${computed.removed} lines`,
    computed.body,
  ].join("\n");

  const bounded = truncateToTokenBudget(
    fullText,
    maxTokens,
    `raise max_tokens or inspect full note with vault_read(id="${note.id}", level="full")`,
  );

  const baselineTokens = estimateTokens(fromContent) + estimateTokens(toContent);
  recordTelemetry(engine.vdb.db, {
    tool: "vault_diff",
    tokensServed: bounded.keptTokens,
    baselineTokens: Math.max(baselineTokens, bounded.keptTokens),
    latencyMs: performance.now() - start,
  });

  return {
    noteId: note.id,
    fromLabel,
    toLabel,
    added: computed.added,
    removed: computed.removed,
    hasChanges: true,
    truncated: bounded.truncated,
    text: bounded.text,
  };
}

export function restoreNoteRevision(
  engine: VaultEngine,
  opts: {
    id: string;
    rev: number;
    author?: string;
  },
): RestoreRevisionResult {
  const start = performance.now();
  const note = getNoteByIdOrPath(engine.vdb.db, opts.id);
  if (!note) {
    throw new Error(`Note not found: "${opts.id}". Use vault_search() to find valid note IDs.`);
  }

  const targetRow = engine.vdb.db
    .prepare(
      `SELECT note_id, rev, content, author, created_at
       FROM note_revisions
       WHERE note_id = ? AND rev = ?`,
    )
    .get(note.id, opts.rev) as RawRevisionRow | undefined;

  if (!targetRow) {
    const avail = (
      engine.vdb.db
        .prepare("SELECT rev FROM note_revisions WHERE note_id = ? ORDER BY rev ASC")
        .all(note.id) as Array<{ rev: number }>
    ).map((r) => `r${r.rev}`);
    throw new Error(
      `Revision r${opts.rev} not found for [${note.id}]. Available: ${avail.join(", ") || "none"}.`,
    );
  }

  const absPath = assertInsideVault(engine.config.vaultRoot, note.path);
  const nowIso = new Date().toISOString();

  // Preserve current on-disk revision in note_revisions if it was never snapshotted
  if (fs.existsSync(absPath)) {
    try {
      const currentDisk = fs.readFileSync(absPath, "utf8");
      engine.vdb.withTransaction(() => {
        engine.vdb.db
          .prepare(
            `INSERT OR IGNORE INTO note_revisions (note_id, rev, content, author, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(note.id, note.rev, currentDisk, note.author, note.updatedAt);
      });
    } catch {
      // non-fatal pre-restore snapshot
    }
  }

  const maxRevRow = engine.vdb.db
    .prepare("SELECT COALESCE(MAX(rev), 0) AS max_rev FROM note_revisions WHERE note_id = ?")
    .get(note.id) as { max_rev: number };
  const newRev = Math.max(note.rev, Number(maxRevRow.max_rev ?? 0)) + 1;

  const parsedTarget = parseMarkdownNote(note.path, targetRow.content);
  const warnings: string[] = [];

  const guardBody = applySecretPolicy(parsedTarget.body, engine.config.secretPolicy);
  const guardTldr = applySecretPolicy(parsedTarget.frontmatter.tldr, engine.config.secretPolicy);
  if (guardBody.findings.length > 0 || guardTldr.findings.length > 0) {
    warnings.push(
      `Secret guard (${engine.config.secretPolicy}): ${guardBody.findings.length + guardTldr.findings.length} finding(s) handled.`,
    );
  }

  const nextFrontmatter: NoteFrontmatter = {
    ...parsedTarget.frontmatter,
    id: note.id,
    tldr: guardTldr.content,
    created: note.createdAt,
    updated: nowIso,
    author: opts.author ?? `restore:r${opts.rev}`,
    rev: newRev,
  };

  const serialized = serializeNote(nextFrontmatter, guardBody.content, targetRow.content);
  atomicWriteFileSync(absPath, serialized);
  const indexed = indexSingleFile(engine.vdb, engine.config.vaultRoot, absPath);

  engine.vdb.withTransaction(() => {
    engine.vdb.db
      .prepare(
        `INSERT INTO note_revisions (note_id, rev, content, author, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(note.id, newRev, serialized, nextFrontmatter.author, nowIso);
  });

  const tokenCount = indexed?.tokenCount ?? estimateTokens(serialized);
  recordTelemetry(engine.vdb.db, {
    tool: "vault_diff",
    agent: nextFrontmatter.author,
    tokensServed: 35,
    baselineTokens: Math.max(tokenCount, 35),
    latencyMs: performance.now() - start,
  });

  return {
    noteId: note.id,
    restoredFromRev: opts.rev,
    newRev,
    path: note.path,
    tokenCount,
    warnings,
  };
}
