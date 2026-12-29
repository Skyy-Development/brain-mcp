import crypto from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { atomicWriteFileSync } from "../core/fs-atomic.js";
import { slugify } from "../core/parser.js";
import { applySecretPolicy } from "../core/security.js";
import { estimateTokens } from "../core/tokens.js";
import type { SecretPolicy } from "../core/types.js";
import type { VaultDatabase } from "./db.js";

export const TASK_STATUSES = ["todo", "in_progress", "blocked", "done"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export interface ScratchpadEntry {
  scope: string;
  key: string;
  value: string;
  tokenCount: number;
  updatedAt: string;
  expiresAt: string | null;
}

export interface ScratchpadSetResult {
  entry: ScratchpadEntry;
  warnings: string[];
}

export interface TaskRecord {
  id: string;
  project: string | null;
  title: string;
  status: TaskStatus;
  priority: number;
  notes: string;
  linkedNote: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskMutationResult {
  task: TaskRecord;
  warnings: string[];
}

interface RawScratchpadRow {
  scope: string;
  key: string;
  value: string;
  token_count: number;
  updated_at: string;
  expires_at: string | null;
}

interface RawTaskRow {
  id: string;
  project: string | null;
  title: string;
  status: string;
  priority: number;
  notes: string;
  linked_note: string | null;
  created_at: string;
  updated_at: string;
}

function normalizeScope(scope?: string): string {
  const cleaned = scope?.trim().slice(0, 64);
  return cleaned || "global";
}

function normalizeKey(key: string): string {
  const cleaned = key.trim().slice(0, 128);
  if (!cleaned) {
    throw new Error("Scratchpad key must be a non-empty string.");
  }
  return cleaned;
}

function normalizeProject(project?: string | null): string | null {
  const cleaned = project?.trim();
  return cleaned ? slugify(cleaned, 48) : null;
}

function normalizeLinkedNote(linkedNote?: string | null): string | null {
  const cleaned = linkedNote?.trim().replace(/^\[\[|\]\]$/g, "").trim();
  return cleaned || null;
}

function clampPriority(priority?: number): number {
  if (priority === undefined || Number.isNaN(priority)) return 2;
  return Math.max(1, Math.min(4, Math.trunc(priority)));
}

function mapScratchpadRow(r: RawScratchpadRow): ScratchpadEntry {
  return {
    scope: r.scope,
    key: r.key,
    value: r.value,
    tokenCount: r.token_count,
    updatedAt: r.updated_at,
    expiresAt: r.expires_at,
  };
}

function mapTaskRow(r: RawTaskRow): TaskRecord {
  return {
    id: r.id,
    project: r.project,
    title: r.title,
    status: r.status as TaskStatus,
    priority: r.priority,
    notes: r.notes,
    linkedNote: r.linked_note,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function escapeTableCell(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

// ── Scratchpad (Working-Memory RAM with TTL) ─────────────────────────────────

export function pruneExpiredScratchpad(
  db: DatabaseSync,
  nowIso = new Date().toISOString(),
): number {
  const res = db
    .prepare("DELETE FROM scratchpad WHERE expires_at IS NOT NULL AND expires_at < ?")
    .run(nowIso);
  return Number(res.changes ?? 0);
}

export function setScratchpad(
  vdb: VaultDatabase,
  opts: {
    scope?: string;
    key: string;
    value: string;
    ttlMinutes?: number;
    secretPolicy?: SecretPolicy;
  },
): ScratchpadSetResult {
  const scope = normalizeScope(opts.scope);
  const key = normalizeKey(opts.key);
  const policy: SecretPolicy = opts.secretPolicy ?? "block";
  const guarded = applySecretPolicy(opts.value, policy);
  const warnings: string[] = [];
  if (guarded.findings.length > 0) {
    warnings.push(
      `Secret guard (${policy}): ${guarded.findings.length} finding(s) handled.`,
    );
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt =
    opts.ttlMinutes !== undefined
      ? new Date(nowMs + opts.ttlMinutes * 60_000).toISOString()
      : null;
  const tokenCount = estimateTokens(guarded.content);

  vdb.withTransaction(() => {
    pruneExpiredScratchpad(vdb.db, nowIso);
    vdb.db
      .prepare(
        `INSERT INTO scratchpad (scope, key, value, token_count, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope, key) DO UPDATE SET
           value = excluded.value,
           token_count = excluded.token_count,
           updated_at = excluded.updated_at,
           expires_at = excluded.expires_at`,
      )
      .run(scope, key, guarded.content, tokenCount, nowIso, expiresAt);
  });

  const row = vdb.db
    .prepare("SELECT * FROM scratchpad WHERE scope = ? AND key = ? LIMIT 1")
    .get(scope, key) as unknown as RawScratchpadRow;

  return { entry: mapScratchpadRow(row), warnings };
}

export function getScratchpad(
  db: DatabaseSync,
  opts: { scope?: string; key: string },
): ScratchpadEntry | null {
  const scope = normalizeScope(opts.scope);
  const key = normalizeKey(opts.key);
  const nowIso = new Date().toISOString();
  pruneExpiredScratchpad(db, nowIso);

  const row = db
    .prepare(
      `SELECT * FROM scratchpad
       WHERE scope = ? AND key = ? AND (expires_at IS NULL OR expires_at >= ?)
       LIMIT 1`,
    )
    .get(scope, key, nowIso) as RawScratchpadRow | undefined;

  return row ? mapScratchpadRow(row) : null;
}

export function listScratchpad(
  db: DatabaseSync,
  opts?: { scope?: string },
): ScratchpadEntry[] {
  const nowIso = new Date().toISOString();
  pruneExpiredScratchpad(db, nowIso);

  const explicitScope = opts?.scope?.trim();
  const rows = explicitScope
    ? (db
        .prepare(
          `SELECT * FROM scratchpad
           WHERE scope = ? AND (expires_at IS NULL OR expires_at >= ?)
           ORDER BY updated_at DESC`,
        )
        .all(explicitScope.slice(0, 64), nowIso) as unknown as RawScratchpadRow[])
    : (db
        .prepare(
          `SELECT * FROM scratchpad
           WHERE expires_at IS NULL OR expires_at >= ?
           ORDER BY scope ASC, updated_at DESC`,
        )
        .all(nowIso) as unknown as RawScratchpadRow[]);

  return rows.map(mapScratchpadRow);
}

export function deleteScratchpad(
  vdb: VaultDatabase,
  opts: { scope?: string; key: string },
): boolean {
  const scope = normalizeScope(opts.scope);
  const key = normalizeKey(opts.key);
  const nowIso = new Date().toISOString();

  const changes = vdb.withTransaction(() => {
    pruneExpiredScratchpad(vdb.db, nowIso);
    const res = vdb.db
      .prepare("DELETE FROM scratchpad WHERE scope = ? AND key = ?")
      .run(scope, key);
    return Number(res.changes ?? 0);
  });

  return changes > 0;
}

export function clearScratchpad(
  vdb: VaultDatabase,
  opts?: { scope?: string },
): number {
  const explicitScope = opts?.scope?.trim();
  const nowIso = new Date().toISOString();

  return vdb.withTransaction(() => {
    pruneExpiredScratchpad(vdb.db, nowIso);
    const res = explicitScope
      ? vdb.db
          .prepare("DELETE FROM scratchpad WHERE scope = ?")
          .run(explicitScope.slice(0, 64))
      : vdb.db.prepare("DELETE FROM scratchpad").run();
    return Number(res.changes ?? 0);
  });
}

// ── Persistent Multi-Session Tasks + 00_INDEX/TASKS.md Mirror ────────────────

export function getTask(db: DatabaseSync, id: string): TaskRecord | null {
  const row = db
    .prepare("SELECT * FROM tasks WHERE id = ? LIMIT 1")
    .get(id.trim()) as RawTaskRow | undefined;
  return row ? mapTaskRow(row) : null;
}

export function addTask(
  vdb: VaultDatabase,
  vaultRoot: string,
  opts: {
    id?: string;
    project?: string | null;
    title: string;
    status?: TaskStatus;
    priority?: number;
    notes?: string;
    linkedNote?: string | null;
    secretPolicy?: SecretPolicy;
  },
): TaskMutationResult {
  const rawTitle = opts.title.trim();
  if (!rawTitle) {
    throw new Error("Task title is required.");
  }

  const policy: SecretPolicy = opts.secretPolicy ?? "block";
  const guardedTitle = applySecretPolicy(rawTitle, policy);
  const guardedNotes = applySecretPolicy((opts.notes ?? "").trim(), policy);
  const warnings: string[] = [];
  const findingCount = guardedTitle.findings.length + guardedNotes.findings.length;
  if (findingCount > 0) {
    warnings.push(`Secret guard (${policy}): ${findingCount} finding(s) handled.`);
  }

  const title = guardedTitle.content.slice(0, 200);
  const notes = guardedNotes.content;
  const project = normalizeProject(opts.project);
  const status: TaskStatus = opts.status ?? "todo";
  const priority = clampPriority(opts.priority);
  const linkedNote = normalizeLinkedNote(opts.linkedNote);
  const nowIso = new Date().toISOString();

  const customId = opts.id?.trim();
  if (customId && getTask(vdb.db, customId)) {
    throw new Error(`Task already exists: "${customId}". Use action="update" to modify it.`);
  }
  const id = customId || `tsk-${slugify(title, 18)}-${crypto.randomBytes(3).toString("hex")}`;

  vdb.withTransaction(() => {
    vdb.db
      .prepare(
        `INSERT INTO tasks (
          id, project, title, status, priority, notes, linked_note, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, project, title, status, priority, notes, linkedNote, nowIso, nowIso);
  });

  syncTasksMarkdown(vdb.db, vaultRoot);
  const inserted = vdb.db
    .prepare("SELECT * FROM tasks WHERE id = ?")
    .get(id) as unknown as RawTaskRow;

  return { task: mapTaskRow(inserted), warnings };
}

export function updateTask(
  vdb: VaultDatabase,
  vaultRoot: string,
  opts: {
    id: string;
    project?: string | null;
    title?: string;
    status?: TaskStatus;
    priority?: number;
    notes?: string;
    linkedNote?: string | null;
    secretPolicy?: SecretPolicy;
  },
): TaskMutationResult {
  const id = opts.id.trim();
  const existing = getTask(vdb.db, id);
  if (!existing) {
    throw new Error(`Task not found: "${id}"`);
  }

  const policy: SecretPolicy = opts.secretPolicy ?? "block";
  const warnings: string[] = [];
  let findingCount = 0;

  let nextTitle = existing.title;
  if (opts.title !== undefined) {
    const trimmed = opts.title.trim();
    if (!trimmed) throw new Error("Task title cannot be empty.");
    const g = applySecretPolicy(trimmed, policy);
    findingCount += g.findings.length;
    nextTitle = g.content.slice(0, 200);
  }

  let nextNotes = existing.notes;
  if (opts.notes !== undefined) {
    const g = applySecretPolicy(opts.notes.trim(), policy);
    findingCount += g.findings.length;
    nextNotes = g.content;
  }

  if (findingCount > 0) {
    warnings.push(`Secret guard (${policy}): ${findingCount} finding(s) handled.`);
  }

  const nextProject =
    opts.project !== undefined ? normalizeProject(opts.project) : existing.project;
  const nextStatus: TaskStatus = opts.status ?? existing.status;
  const nextPriority =
    opts.priority !== undefined ? clampPriority(opts.priority) : existing.priority;
  const nextLinkedNote =
    opts.linkedNote !== undefined
      ? normalizeLinkedNote(opts.linkedNote)
      : existing.linkedNote;
  const nowIso = new Date().toISOString();

  vdb.withTransaction(() => {
    vdb.db
      .prepare(
        `UPDATE tasks
         SET project = ?, title = ?, status = ?, priority = ?, notes = ?, linked_note = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextProject,
        nextTitle,
        nextStatus,
        nextPriority,
        nextNotes,
        nextLinkedNote,
        nowIso,
        id,
      );
  });

  syncTasksMarkdown(vdb.db, vaultRoot);
  const updated = vdb.db
    .prepare("SELECT * FROM tasks WHERE id = ?")
    .get(id) as unknown as RawTaskRow;

  return { task: mapTaskRow(updated), warnings };
}

export function completeTask(
  vdb: VaultDatabase,
  vaultRoot: string,
  id: string,
  opts?: { notes?: string; secretPolicy?: SecretPolicy },
): TaskMutationResult {
  const cleanId = id.trim();
  const existing = getTask(vdb.db, cleanId);
  if (!existing) {
    throw new Error(`Task not found: "${cleanId}"`);
  }

  const policy: SecretPolicy = opts?.secretPolicy ?? "block";
  const warnings: string[] = [];
  let nextNotes = existing.notes;

  if (opts?.notes !== undefined && opts.notes.trim()) {
    const g = applySecretPolicy(opts.notes.trim(), policy);
    if (g.findings.length > 0) {
      warnings.push(`Secret guard (${policy}): ${g.findings.length} finding(s) handled.`);
    }
    nextNotes = existing.notes ? `${existing.notes}\n${g.content}` : g.content;
  }

  const nowIso = new Date().toISOString();
  vdb.withTransaction(() => {
    vdb.db
      .prepare("UPDATE tasks SET status = 'done', notes = ?, updated_at = ? WHERE id = ?")
      .run(nextNotes, nowIso, cleanId);
  });

  syncTasksMarkdown(vdb.db, vaultRoot);
  const updated = vdb.db
    .prepare("SELECT * FROM tasks WHERE id = ?")
    .get(cleanId) as unknown as RawTaskRow;

  return { task: mapTaskRow(updated), warnings };
}

export function deleteTask(
  vdb: VaultDatabase,
  vaultRoot: string,
  id: string,
): boolean {
  const cleanId = id.trim();
  const changes = vdb.withTransaction(() => {
    const res = vdb.db.prepare("DELETE FROM tasks WHERE id = ?").run(cleanId);
    return Number(res.changes ?? 0);
  });
  if (changes > 0) {
    syncTasksMarkdown(vdb.db, vaultRoot);
  }
  return changes > 0;
}

export function listTasks(
  db: DatabaseSync,
  opts?: { project?: string; status?: TaskStatus; limit?: number },
): TaskRecord[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (opts?.project?.trim()) {
    clauses.push("project = ?");
    params.push(slugify(opts.project.trim(), 48));
  }
  if (opts?.status) {
    clauses.push("status = ?");
    params.push(opts.status);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.max(1, Math.min(50, opts?.limit ?? 20));

  const rows = db
    .prepare(
      `SELECT * FROM tasks ${where}
       ORDER BY
         CASE status
           WHEN 'in_progress' THEN 0
           WHEN 'todo' THEN 1
           WHEN 'blocked' THEN 2
           WHEN 'done' THEN 3
           ELSE 4
         END,
         priority ASC,
         updated_at DESC
       LIMIT ?`,
    )
    .all(...params, limit) as unknown as RawTaskRow[];

  return rows.map(mapTaskRow);
}

/**
 * Returns top highest-priority non-done tasks (default top 3),
 * ordered with in_progress first, then priority ASC, updated_at DESC.
 */
export function getNextTasks(
  db: DatabaseSync,
  opts?: { project?: string; limit?: number },
): TaskRecord[] {
  const clauses: string[] = ["status != 'done'"];
  const params: Array<string | number> = [];

  if (opts?.project?.trim()) {
    clauses.push("project = ?");
    params.push(slugify(opts.project.trim(), 48));
  }

  const limit = Math.max(1, Math.min(50, opts?.limit ?? 3));
  const rows = db
    .prepare(
      `SELECT * FROM tasks
       WHERE ${clauses.join(" AND ")}
       ORDER BY
         CASE WHEN status = 'in_progress' THEN 0 ELSE 1 END,
         priority ASC,
         updated_at DESC
       LIMIT ?`,
    )
    .all(...params, limit) as unknown as RawTaskRow[];

  return rows.map(mapTaskRow);
}

/**
 * Mirrors persistent SQLite tasks to vault/00_INDEX/TASKS.md
 * so multi-session plans remain human-readable and Git-tracked.
 */
export function syncTasksMarkdown(db: DatabaseSync, vaultRoot: string): void {
  const activeRows = db
    .prepare(
      `SELECT * FROM tasks
       WHERE status != 'done'
       ORDER BY
         CASE status
           WHEN 'in_progress' THEN 0
           WHEN 'todo' THEN 1
           WHEN 'blocked' THEN 2
           ELSE 3
         END,
         priority ASC,
         updated_at DESC
       LIMIT 200`,
    )
    .all() as unknown as RawTaskRow[];

  const doneRows = db
    .prepare(
      `SELECT * FROM tasks
       WHERE status = 'done'
       ORDER BY updated_at DESC
       LIMIT 30`,
    )
    .all() as unknown as RawTaskRow[];

  const active = activeRows.map(mapTaskRow);
  const done = doneRows.map(mapTaskRow);
  const inProgressCount = active.filter((t) => t.status === "in_progress").length;
  const todoCount = active.filter((t) => t.status === "todo").length;
  const blockedCount = active.filter((t) => t.status === "blocked").length;
  const nowIso = new Date().toISOString();

  const activeSection =
    active.length === 0
      ? "_No active tasks._"
      : [
          "| ID | Status | Pri | Project | Title | Link | Updated |",
          "| :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
          ...active.map(
            (t) =>
              `| \`${t.id}\` | ${t.status} | P${t.priority} | \`${t.project ?? "-"}\` | ${escapeTableCell(t.title)} | ${t.linkedNote ? `[[${escapeTableCell(t.linkedNote)}]]` : "-"} | ${t.updatedAt.slice(0, 10)} |`,
          ),
        ].join("\n");

  const doneSection =
    done.length === 0
      ? "_No completed tasks yet._"
      : done
          .map(
            (t) =>
              `- [x] \`${t.id}\` (P${t.priority}${t.project ? ` · \`${t.project}\`` : ""}) ${escapeTableCell(t.title)} _(${t.updatedAt.slice(0, 10)})_`,
          )
          .join("\n");

  const md = [
    "---",
    "id: idx-tasks",
    'title: "Multi-Session Task & Plan Board"',
    "type: summary",
    "status: evergreen",
    "project: null",
    "tags: [tasks, planning, workspace]",
    'tldr: "Persistent multi-session task board mirrored from SQLite tasks table."',
    `created: ${nowIso}`,
    `updated: ${nowIso}`,
    "author: system:vault-engine",
    "rev: 1",
    "---",
    "",
    "## Executive Summary",
    `- Active: ${active.length} (${inProgressCount} in_progress, ${todoCount} todo, ${blockedCount} blocked) | Completed shown: ${done.length}.`,
    "- Managed via `vault_task` and mirrored atomically from SQLite.",
    "",
    "## Active Tasks",
    activeSection,
    "",
    "## Completed Tasks",
    doneSection,
    "",
  ].join("\n");

  atomicWriteFileSync(path.join(vaultRoot, "00_INDEX", "TASKS.md"), md);
}
