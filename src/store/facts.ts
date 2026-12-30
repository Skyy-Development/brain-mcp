import crypto from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { atomicWriteFileSync } from "../core/fs-atomic.js";
import { slugify } from "../core/parser.js";
import { DELIVERY_STAGES, type DeliveryStage, type FactRecord } from "../core/types.js";
import type { VaultDatabase } from "./db.js";

const VALID_STAGES = new Set<string>(DELIVERY_STAGES);

const LIFECYCLE_SUMMARY_ORDER: readonly DeliveryStage[] = [
  "implemented",
  "tested",
  "pushed",
  "published",
  "deployed",
  "verified",
];

// Strip negated/caveat clauses before inferring positive delivery stage so
// e.g. "Image published; live deployment unverified" infers "published", never "deployed".
const NEGATED_STAGE_PHRASE_RE =
  /\b(?:(?:not\s+(?:yet\s+)?|never\s+|no\s+|without\s+|not\s+establish(?:es|ed)?\s+|pending\s+)(?:live\s+deployment|live\s+in\s+prod(?:uction)?|running\s+live|deployed|deployment|live|in\s+production|production|published|released|pushed|merged|tested|verified|implemented)|live\b[^.!?;,\n]{0,40}\b(?:unverified|not\s+verified|pending|unconfirmed|untested|unknown)|(?:deployment|production)\s+(?:is\s+|remains\s+)?(?:unverified|not\s+verified|pending|unconfirmed|untested|unknown)|un(?:deployed|live|published|released|pushed|tested|implemented|verified))\b/gi;

function normalizeDeliveryStage(raw?: string | null): DeliveryStage {
  const clean = raw?.trim().toLowerCase() ?? "";
  return VALID_STAGES.has(clean) ? (clean as DeliveryStage) : "general";
}

/**
 * Infers delivery lifecycle stage from fact text without conflating
 * pushed/published artifacts with live production deployment.
 */
export function inferDeliveryStage(text: string): DeliveryStage {
  const positiveText = text
    .replace(/\b(?:not\s+(?:yet\s+)?|never\s+|un)deployed\s+(?:in|to|on)\s+production\b/gi, " ")
    .replace(NEGATED_STAGE_PHRASE_RE, " ");

  if (
    /\b(?:deployed|running\s+live|live\s+(?:in\s+prod(?:uction)?|deployment|on\s+\S+|service|endpoint|now)|(?:is|are|now)\s+live\b|(?:in|to|on)\s+production\b|production\s+(?:deploy(?:ed|ment)?|live|rollout))\b/i.test(
      positiveText,
    )
  ) {
    return "deployed";
  }
  if (
    /\b(?:published|released|image\s+published|package\s+published|release\s+published|pushed\s+to\s+(?:ghcr|docker\s*hub|npm|pypi|registry))\b/i.test(
      positiveText,
    )
  ) {
    return "published";
  }
  if (/\b(?:pushed|merged\b[^.!?;,\n]{0,40}\b(?:to|into)\s+(?:main|master))\b/i.test(positiveText)) {
    return "pushed";
  }
  if (
    /\b(?:tested|smoke\b[^.!?;,\n]{0,30}\b(?:green|pass(?:ed|ing)?)|all\s+(?:tests?\s+)?(?:green|pass(?:ed|ing)?)|tests?\s+pass(?:ed|ing)?|passed\b|verified\s+parity|parity\s+verified|ci\s+green)\b/i.test(
      positiveText,
    )
  ) {
    return "tested";
  }
  if (/\b(?:verified|confirmed|validated|signed\s+off)\b/i.test(positiveText)) {
    return "verified";
  }
  if (/\b(?:implemented|wired|coded|built)\b/i.test(positiveText)) {
    return "implemented";
  }
  return "general";
}

export function buildAuthoritativeDeliverySummary(
  facts: FactRecord[],
): { lines: string[]; byStage: Record<string, FactRecord[]> } {
  const byStage: Record<string, FactRecord[]> = {
    implemented: [],
    tested: [],
    pushed: [],
    published: [],
    deployed: [],
    verified: [],
  };

  for (const f of facts) {
    if (f.validUntil !== null) continue;
    const effectiveStage = f.stage && f.stage !== "general" ? f.stage : inferDeliveryStage(f.fact);
    if (effectiveStage === "general" && !f.commitSha) continue;
    const list = byStage[effectiveStage] ?? [];
    list.push(f);
    byStage[effectiveStage] = list;
  }

  const lines: string[] = [];
  const orderedStages: string[] = [
    ...LIFECYCLE_SUMMARY_ORDER,
    ...(byStage.general && byStage.general.length > 0 ? ["general"] : []),
  ];

  for (const stage of orderedStages) {
    const bucket = byStage[stage];
    if (!bucket || bucket.length === 0) continue;
    bucket.sort((a, b) => {
      const aPin = a.commitSha ? 1 : 0;
      const bPin = b.commitSha ? 1 : 0;
      if (aPin !== bPin) return bPin - aPin;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    for (const f of bucket) {
      const shaTag = f.commitSha ? ` [${f.commitSha}]` : "";
      lines.push(`- ${stage}${shaTag} (${f.entity}): ${f.fact} [${f.id}]`);
    }
  }

  return { lines, byStage };
}

interface RawFactRow {
  id: string;
  project: string | null;
  entity: string;
  fact: string;
  source_note: string | null;
  commit_sha?: string | null;
  stage?: string | null;
  valid_from: string;
  valid_until: string | null;
  superseded_by: string | null;
  confidence: number;
  updated_at: string;
}

function mapFact(r: RawFactRow): FactRecord {
  return {
    id: r.id,
    project: r.project,
    entity: r.entity,
    fact: r.fact,
    sourceNote: r.source_note,
    commitSha: r.commit_sha ?? null,
    stage: normalizeDeliveryStage(r.stage),
    validFrom: r.valid_from,
    validUntil: r.valid_until,
    supersededBy: r.superseded_by,
    confidence: r.confidence,
    updatedAt: r.updated_at,
  };
}

export function listFacts(
  db: DatabaseSync,
  opts?: {
    project?: string | null;
    entity?: string;
    query?: string;
    stage?: DeliveryStage;
    includeExpired?: boolean;
    commitOnly?: boolean;
    /** Scope-only queries must exclude global facts before applying the limit. */
    strictProject?: boolean;
    limit?: number;
  },
): FactRecord[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (!opts?.includeExpired) {
    clauses.push("valid_until IS NULL");
  }
  const strictProjectSlug = opts?.strictProject && opts.project?.trim()
    ? slugify(opts.project.trim(), 48) : null;
  if (strictProjectSlug) clauses.push("project IS NOT NULL");
  if (opts?.project?.trim() && !opts.strictProject) {
    const normProject = slugify(opts.project.trim(), 48);
    clauses.push("(LOWER(project) = ? OR LOWER(project) = LOWER(?) OR project IS NULL)");
    params.push(normProject, opts.project.trim());
  }
  if (opts?.entity) {
    clauses.push("LOWER(entity) = LOWER(?)");
    params.push(opts.entity.trim());
  }
  if (opts?.stage) {
    clauses.push("stage = ?");
    params.push(normalizeDeliveryStage(opts.stage));
  }

  if (opts?.commitOnly) clauses.push("commit_sha IS NOT NULL AND commit_sha != ''");
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const terms = opts?.query?.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const limit = Math.max(1, Math.min(500, opts?.limit ?? 30));
  // Filter before limiting, retaining Unicode case folding for external notes.
  const scopeOrder = opts?.commitOnly && opts.project ? "project IS NULL, " : "";
  const rows = db.prepare(`SELECT * FROM facts ${where} ORDER BY ${scopeOrder}updated_at DESC, rowid DESC`);
  const result: FactRecord[] = [];
  for (const row of rows.iterate(...params)) {
    const f = mapFact(row as unknown as RawFactRow);
    if (strictProjectSlug &&
        (!f.project?.trim() || slugify(f.project.trim(), 48) !== strictProjectSlug)) continue;
    if (terms.length) {
      const hay = `${f.entity} ${f.fact} ${f.stage} ${f.commitSha ?? ""}`.toLowerCase();
      if (!terms.some((t) => hay.includes(t))) continue;
    }
    result.push(f);
    if (result.length >= limit) break;
  }
  return result;
}

export function upsertAtomicFact(
  vdb: VaultDatabase,
  vaultRoot: string,
  opts: {
    entity: string;
    fact: string;
    project?: string | null;
    sourceNote?: string | null;
    commitSha?: string | null;
    stage?: DeliveryStage;
    supersedesId?: string;
    confidence?: number;
  },
): { record: FactRecord; created: boolean } {
  const entity = opts.entity.trim().slice(0, 64) || "global";
  const factText = opts.fact.trim().slice(0, 240);
  const project = opts.project?.trim() ? slugify(opts.project.trim(), 48) : null;
  const commitSha = opts.commitSha?.trim() ? opts.commitSha.trim().slice(0, 40) : null;
  const stage: DeliveryStage =
    opts.stage !== undefined ? normalizeDeliveryStage(opts.stage) : inferDeliveryStage(factText);
  const nowIso = new Date().toISOString();

  if (!factText) throw new Error("A fact must not be empty.");
  const result = vdb.withTransaction(() => {
    // Resolve duplicates and expire the previous version under one write lock.
    const existing = vdb.db.prepare(
      `SELECT * FROM facts
       WHERE LOWER(entity) = LOWER(?) AND LOWER(fact) = LOWER(?)
         AND COALESCE(LOWER(project), '') = COALESCE(?, '') AND valid_until IS NULL
       LIMIT 1`,
    ).get(entity, factText, project) as RawFactRow | undefined;
    const id = existing?.id ?? `fct-${slugify(entity, 16)}-${crypto.randomBytes(3).toString("hex")}`;
    let changed = false;
    if (opts.supersedesId && opts.supersedesId !== id) {
      const expired = vdb.db.prepare(
        `UPDATE facts SET valid_until = ?, superseded_by = ?, updated_at = ?
         WHERE id = ? AND valid_until IS NULL`,
      ).run(nowIso, id, nowIso, opts.supersedesId);
      if (!expired.changes) throw new Error(`No active fact "${opts.supersedesId}" to supersede.`);
      changed = true;
    }

    if (existing) {
      const oldStage = normalizeDeliveryStage(existing.stage);
      const nextStage = opts.stage !== undefined || oldStage === "general" ? stage : oldStage;
      if ((commitSha && existing.commit_sha !== commitSha) || nextStage !== oldStage) {
        vdb.db.prepare(
          "UPDATE facts SET commit_sha = COALESCE(?, commit_sha), stage = ?, updated_at = ? WHERE id = ?",
        ).run(commitSha, nextStage, nowIso, id);
        changed = true;
      }
    } else {
      vdb.db.prepare(
        `INSERT INTO facts (
          id, project, entity, fact, source_note, commit_sha, stage,
          valid_from, valid_until, superseded_by, confidence, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      ).run(id, project, entity, factText, opts.sourceNote ?? null, commitSha, stage,
        nowIso, opts.confidence ?? 1.0, nowIso);
      changed = true;
    }
    if (changed) syncFactsMarkdown(vdb.db, vaultRoot);
    const row = vdb.db.prepare("SELECT * FROM facts WHERE id = ?").get(id) as unknown as RawFactRow;
    return { record: mapFact(row), created: !existing };
  });
  return result;
}

export function invalidateAtomicFact(
  vdb: VaultDatabase,
  vaultRoot: string,
  factId: string,
  supersededBy?: string,
): boolean {
  const nowIso = new Date().toISOString();
  const changes = vdb.withTransaction(() => {
    const res = vdb.db
      .prepare(
        `UPDATE facts SET valid_until = ?, superseded_by = COALESCE(?, superseded_by), updated_at = ?
         WHERE id = ? AND valid_until IS NULL`,
      )
      .run(nowIso, supersededBy ?? null, nowIso, factId);
    if (res.changes) syncFactsMarkdown(vdb.db, vaultRoot);
    return Number(res.changes ?? 0);
  });
  return changes > 0;
}

/**
 * Mirrors active & historical atomic facts to vault/00_INDEX/FACTS.md
 * so bi-temporal memory remains human-readable and Git-tracked.
 */
export function syncFactsMarkdown(db: DatabaseSync, vaultRoot: string): void {
  const active = listFacts(db, { includeExpired: false, limit: 100 });
  const expired = listFacts(db, { includeExpired: true, limit: 100 }).filter(
    (f) => f.validUntil !== null,
  );
  const nowIso = new Date().toISOString();

  const activeRows =
    active.length === 0
      ? "_No active atomic facts yet._"
      : [
          "| ID | Project | Entity | Stage | Commit | Fact | Valid Since | Source |",
          "| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
          ...active.map(
            (f) =>
              `| \`${f.id}\` | \`${f.project ?? "global"}\` | **${f.entity}** | \`${f.stage}\` | ${f.commitSha ? `\`${f.commitSha}\`` : "-"} | ${f.fact.replace(/\|/g, "\\|")} | ${f.validFrom.slice(0, 10)} | ${f.sourceNote ? `[[${f.sourceNote}]]` : "-"} |`,
          ),
        ].join("\n");

  const historyRows =
    expired.length === 0
      ? "_No invalidated facts._"
      : expired
          .slice(0, 20)
          .map(
            (f) =>
              `- ~~\`${f.id}\` **${f.entity}**${f.commitSha ? ` [\`${f.commitSha}\`]` : ""}: ${f.fact}~~ (ended ${f.validUntil?.slice(0, 10)}${f.supersededBy ? ` → \`${f.supersededBy}\`` : ""})`,
          )
          .join("\n");

  const md = [
    "---",
    "id: idx-facts",
    'title: "Bi-Temporal Atomic Facts Ledger"',
    "type: summary",
    "status: evergreen",
    "project: null",
    "tags: [facts, memory, bi-temporal]",
    'tldr: "Mem0/Zep-style active atomic facts with bi-temporal validity windows for ultra-dense agent recall."',
    `created: ${nowIso}`,
    `updated: ${nowIso}`,
    "author: system:vault-engine",
    "rev: 1",
    "---",
    "",
    "## Executive Summary",
    `- Tracks ${active.length} active atomic fact(s) and ${expired.length} historical superseded fact(s).`,
    "- Automatically injected at the top of `vault_brief` (~10 tokens/fact) to prevent redundant file reads.",
    "",
    "## Active Facts",
    activeRows,
    "",
    "## Superseded History",
    historyRows,
    "",
  ].join("\n");

  atomicWriteFileSync(path.join(vaultRoot, "00_INDEX", "FACTS.md"), md);
}
