import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_VERSION = 8;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notes (
  id            TEXT PRIMARY KEY,
  path          TEXT UNIQUE NOT NULL,
  title         TEXT NOT NULL,
  type          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active',
  project       TEXT,
  tldr          TEXT NOT NULL,
  summary       TEXT NOT NULL DEFAULT '',
  token_count   INTEGER NOT NULL,
  char_count    INTEGER NOT NULL,
  content_hash  TEXT NOT NULL,
  rev           INTEGER NOT NULL DEFAULT 1,
  author        TEXT NOT NULL DEFAULT 'human',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  superseded_by TEXT,
  expires_at    TEXT,
  is_archived   INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_notes_project ON notes(project, is_archived, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_notes_type_status ON notes(type, status, is_archived);
CREATE INDEX IF NOT EXISTS idx_notes_updated ON notes(updated_at DESC);

CREATE TABLE IF NOT EXISTS sections (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id       TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  heading_path  TEXT NOT NULL,
  heading       TEXT NOT NULL,
  depth         INTEGER NOT NULL,
  ordinal       INTEGER NOT NULL,
  start_line    INTEGER NOT NULL,
  end_line      INTEGER NOT NULL,
  token_count   INTEGER NOT NULL,
  content_hash  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sections_note ON sections(note_id, ordinal);

CREATE TABLE IF NOT EXISTS note_tags (
  note_id       TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  tag           TEXT NOT NULL,
  PRIMARY KEY (note_id, tag)
);

CREATE INDEX IF NOT EXISTS idx_tags_tag ON note_tags(tag);

CREATE TABLE IF NOT EXISTS links (
  source_id     TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  target_ref    TEXT NOT NULL,
  target_id     TEXT,
  relation      TEXT NOT NULL DEFAULT 'references',
  context       TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (source_id, target_ref, relation)
);

CREATE INDEX IF NOT EXISTS idx_links_target ON links(target_id);

CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
  note_id UNINDEXED,
  title,
  tags,
  tldr,
  summary,
  headings,
  body,
  tokenize = 'porter unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS telemetry (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  ts              TEXT NOT NULL,
  tool            TEXT NOT NULL,
  agent           TEXT NOT NULL DEFAULT 'unknown',
  tokens_served   INTEGER NOT NULL,
  baseline_tokens INTEGER NOT NULL,
  latency_ms      REAL NOT NULL,
  cache_hit       INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_telemetry_ts ON telemetry(ts DESC);

CREATE TABLE IF NOT EXISTS note_embeddings (
  note_id      TEXT PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE,
  model        TEXT NOT NULL,
  dim          INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  vec          BLOB NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS facts (
  id            TEXT PRIMARY KEY,
  project       TEXT,
  entity        TEXT NOT NULL,
  fact          TEXT NOT NULL,
  source_note   TEXT REFERENCES notes(id) ON DELETE SET NULL,
  valid_from    TEXT NOT NULL,
  valid_until   TEXT,
  superseded_by TEXT,
  confidence    REAL NOT NULL DEFAULT 1.0,
  updated_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_facts_active ON facts(project, valid_until);
CREATE INDEX IF NOT EXISTS idx_facts_entity ON facts(entity);

CREATE TABLE IF NOT EXISTS scratchpad (
  scope       TEXT NOT NULL DEFAULT 'global',
  key         TEXT NOT NULL,
  value       TEXT NOT NULL,
  token_count INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL,
  expires_at  TEXT,
  PRIMARY KEY (scope, key)
);

CREATE TABLE IF NOT EXISTS tasks (
  id          TEXT PRIMARY KEY,
  project     TEXT,
  title       TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'todo',
  priority    INTEGER NOT NULL DEFAULT 2,
  notes       TEXT NOT NULL DEFAULT '',
  linked_note TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, priority ASC, updated_at DESC);

CREATE TABLE IF NOT EXISTS pins (
  note_id     TEXT PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE,
  project     TEXT,
  reason      TEXT NOT NULL DEFAULT '',
  pinned_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS note_revisions (
  note_id     TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  rev         INTEGER NOT NULL,
  content     TEXT NOT NULL,
  author      TEXT NOT NULL DEFAULT 'agent',
  created_at  TEXT NOT NULL,
  PRIMARY KEY (note_id, rev)
);

-- Cognitive Evolution Layer (Hebbian Plasticity, Ebbinghaus Retention, Cortical Clusters)
CREATE TABLE IF NOT EXISTS memory_state (
  note_id          TEXT PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE,
  access_count     INTEGER NOT NULL DEFAULT 1,
  stability_days   REAL NOT NULL DEFAULT 7.0,
  retention        REAL NOT NULL DEFAULT 1.0,
  memory_tier      TEXT NOT NULL DEFAULT 'working',
  cluster_id       TEXT NOT NULL DEFAULT 'core',
  last_accessed_at TEXT NOT NULL,
  promoted_at      TEXT
);

CREATE INDEX IF NOT EXISTS idx_memory_tier ON memory_state(memory_tier, retention DESC);

CREATE TABLE IF NOT EXISTS synapses (
  note_a         TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  note_b         TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  weight         REAL NOT NULL DEFAULT 0.25,
  co_activations INTEGER NOT NULL DEFAULT 1,
  last_fired_at  TEXT NOT NULL,
  promoted       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (note_a, note_b)
);

CREATE INDEX IF NOT EXISTS idx_synapses_weight ON synapses(weight DESC);

CREATE TABLE IF NOT EXISTS brain_evolution (
  generation         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts                 TEXT NOT NULL,
  trigger            TEXT NOT NULL,
  notes_evaluated    INTEGER NOT NULL,
  synapses_active    INTEGER NOT NULL,
  synapses_pruned    INTEGER NOT NULL,
  clusters_found     INTEGER NOT NULL,
  long_term_count    INTEGER NOT NULL,
  dormant_count      INTEGER NOT NULL,
  summary            TEXT NOT NULL
);

-- 1. Code-Aware Memory (Symbols, Dependencies, Commit-Pinned Source Content & Git Commit SHAs)
CREATE TABLE IF NOT EXISTS code_files (
  repo_root    TEXT NOT NULL,
  rel_path     TEXT NOT NULL,
  language     TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  line_count   INTEGER NOT NULL,
  indexed_at   TEXT NOT NULL,
  content      TEXT,
  commit_sha   TEXT,
  PRIMARY KEY (repo_root, rel_path)
);

CREATE INDEX IF NOT EXISTS idx_code_files_repo_indexed ON code_files(repo_root, indexed_at DESC);

CREATE TABLE IF NOT EXISTS code_file_revs (
  repo_root    TEXT NOT NULL,
  commit_sha   TEXT NOT NULL,
  rel_path     TEXT NOT NULL,
  language     TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  line_count   INTEGER NOT NULL,
  fetched_at   TEXT NOT NULL,
  content      TEXT NOT NULL,
  PRIMARY KEY (repo_root, commit_sha, rel_path)
);

CREATE INDEX IF NOT EXISTS idx_code_file_revs_repo ON code_file_revs(repo_root, commit_sha);

CREATE TABLE IF NOT EXISTS code_symbols (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_root  TEXT NOT NULL,
  rel_path   TEXT NOT NULL,
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL,
  signature  TEXT NOT NULL DEFAULT '',
  start_line INTEGER NOT NULL,
  end_line   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_code_symbols_name ON code_symbols(name);
CREATE INDEX IF NOT EXISTS idx_code_symbols_path ON code_symbols(repo_root, rel_path);

CREATE VIRTUAL TABLE IF NOT EXISTS code_symbols_fts USING fts5(
  symbol_id UNINDEXED,
  repo_root UNINDEXED,
  rel_path,
  name,
  kind,
  signature,
  tokenize = 'porter unicode61'
);

CREATE TABLE IF NOT EXISTS code_deps (
  repo_root     TEXT NOT NULL,
  source_path   TEXT NOT NULL,
  target_spec   TEXT NOT NULL,
  resolved_path TEXT,
  PRIMARY KEY (repo_root, source_path, target_spec)
);

CREATE INDEX IF NOT EXISTS idx_code_deps_resolved ON code_deps(resolved_path);

CREATE TABLE IF NOT EXISTS code_commits (
  repo_root    TEXT NOT NULL,
  sha          TEXT NOT NULL,
  short_sha    TEXT NOT NULL,
  author       TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  subject      TEXT NOT NULL,
  files_json   TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (repo_root, sha)
);

CREATE VIRTUAL TABLE IF NOT EXISTS code_commits_fts USING fts5(
  repo_root UNINDEXED,
  sha UNINDEXED,
  subject,
  files,
  tokenize = 'porter unicode61'
);

-- 2. Knowledge Verification Engine (Contradiction & Source-Drift Tracking)
CREATE TABLE IF NOT EXISTS verifications (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type   TEXT NOT NULL,
  target_id     TEXT NOT NULL,
  status        TEXT NOT NULL,
  confidence    REAL NOT NULL DEFAULT 1.0,
  issue_kind    TEXT NOT NULL DEFAULT 'none',
  detail        TEXT NOT NULL DEFAULT '',
  evidence_path TEXT,
  checked_at    TEXT NOT NULL,
  evidence_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_verifications_target ON verifications(target_type, target_id, checked_at DESC);

-- A detector may retract one obsolete review-only finding without mutating its
-- historical evidence, or changing the target's factual confidence.
CREATE TABLE IF NOT EXISTS verification_resolutions (
  finding_id  INTEGER PRIMARY KEY REFERENCES verifications(id) ON DELETE CASCADE,
  resolved_at TEXT NOT NULL,
  detector    TEXT NOT NULL,
  reason      TEXT NOT NULL
);

CREATE VIEW IF NOT EXISTS unresolved_verifications AS
SELECT v.* FROM verifications v
WHERE NOT EXISTS (SELECT 1 FROM verification_resolutions r WHERE r.finding_id = v.id);


-- 3. Agent Collaboration Layer (Atomic Multi-File Leases, Conflict Detection & Commit-Pinned Handoffs)
CREATE TABLE IF NOT EXISTS work_claims (
  id          TEXT PRIMARY KEY,
  agent_id    TEXT NOT NULL,
  project     TEXT,
  scope_kind  TEXT NOT NULL DEFAULT 'file',
  resource    TEXT NOT NULL,
  intent      TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'active',
  claimed_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  lease_id    TEXT,
  repo_root   TEXT,
  commit_sha  TEXT,
  rev         INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_claims_active ON work_claims(status, expires_at);

CREATE TABLE IF NOT EXISTS handoffs (
  id                TEXT PRIMARY KEY,
  project           TEXT,
  from_agent        TEXT NOT NULL,
  to_agent          TEXT NOT NULL DEFAULT 'any',
  status            TEXT NOT NULL DEFAULT 'open',
  summary           TEXT NOT NULL,
  files_json        TEXT NOT NULL DEFAULT '[]',
  next_actions_json TEXT NOT NULL DEFAULT '[]',
  blockers_json     TEXT NOT NULL DEFAULT '[]',
  created_at        TEXT NOT NULL,
  accepted_at       TEXT,
  repo_root         TEXT,
  commit_sha        TEXT,
  rev               INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_handoffs_status ON handoffs(status, created_at DESC);

-- 4. Agent Workbench (Reusable Agent-Built Tools, Scripts, Patches & Specs)
CREATE TABLE IF NOT EXISTS agent_workbench (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL UNIQUE,
  kind         TEXT NOT NULL DEFAULT 'tool',
  language     TEXT NOT NULL DEFAULT 'text',
  target_repo  TEXT,
  target_path  TEXT,
  for_agent    TEXT NOT NULL DEFAULT 'any',
  author       TEXT NOT NULL DEFAULT 'agent',
  summary      TEXT NOT NULL DEFAULT '',
  content      TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  rev          INTEGER NOT NULL DEFAULT 1,
  tags_json    TEXT NOT NULL DEFAULT '[]',
  status       TEXT NOT NULL DEFAULT 'active',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workbench_status ON agent_workbench(status, updated_at DESC);

-- 5. Visual Media & GIF References (PNG, JPEG, GIF, WebP, AVIF)
CREATE TABLE IF NOT EXISTS media_assets (
  id          TEXT PRIMARY KEY,
  rel_path    TEXT UNIQUE NOT NULL,
  mime_type   TEXT NOT NULL,
  byte_size   INTEGER NOT NULL,
  sha256      TEXT NOT NULL,
  project     TEXT,
  note_id     TEXT,
  title       TEXT NOT NULL DEFAULT '',
  caption     TEXT NOT NULL DEFAULT '',
  tags_json   TEXT NOT NULL DEFAULT '[]',
  commit_sha  TEXT,
  author      TEXT NOT NULL DEFAULT 'agent',
  created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_media_note ON media_assets(note_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_media_project ON media_assets(project, created_at DESC);
`;

function sleepSync(ms: number): void {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

export class VaultDatabase {
  readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.bootstrap();
  }

  private bootstrap(): void {
    this.db.exec("PRAGMA busy_timeout = 5000;");
    if (this.dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    this.db.exec("PRAGMA cache_size = -32000;");
    this.db.exec(SCHEMA_SQL);

    // Safe additive migrations for existing pre-v7 databases (zero data loss)
    const ensureColumn = (table: string, col: string, defSql: string) => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === col)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${defSql};`);
      }
    };
    ensureColumn("code_files", "content", "TEXT");
    ensureColumn("code_files", "commit_sha", "TEXT");
    ensureColumn("facts", "commit_sha", "TEXT");
    ensureColumn("facts", "stage", "TEXT NOT NULL DEFAULT 'general'");
    ensureColumn("verifications", "evidence_json", "TEXT");
    ensureColumn("work_claims", "lease_id", "TEXT");
    ensureColumn("work_claims", "repo_root", "TEXT");
    ensureColumn("work_claims", "commit_sha", "TEXT");
    ensureColumn("work_claims", "rev", "INTEGER NOT NULL DEFAULT 1");
    ensureColumn("handoffs", "repo_root", "TEXT");
    ensureColumn("handoffs", "commit_sha", "TEXT");
    ensureColumn("handoffs", "rev", "INTEGER NOT NULL DEFAULT 1");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_claims_lease ON work_claims(lease_id);");

    this.db
      .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)")
      .run(String(SCHEMA_VERSION));
  }

  /**
   * Executes a synchronous write transaction using BEGIN IMMEDIATE with
   * automatic retry backoff on SQLITE_BUSY / database locked errors.
   */
  withTransaction<T>(fn: () => T): T {
    const maxAttempts = 8;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        this.db.exec("BEGIN IMMEDIATE;");
        try {
          const result = fn();
          this.db.exec("COMMIT;");
          return result;
        } catch (innerErr) {
          try {
            this.db.exec("ROLLBACK;");
          } catch {
            // ignore rollback error
          }
          throw innerErr;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isBusy =
          msg.includes("SQLITE_BUSY") ||
          msg.includes("database is locked") ||
          msg.includes("database table is locked");
        if (isBusy && attempt < maxAttempts - 1) {
          sleepSync(20 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw new Error("Transaction exceeded SQLITE_BUSY retries");
  }

  close(): void {
    this.db.close();
  }
}
