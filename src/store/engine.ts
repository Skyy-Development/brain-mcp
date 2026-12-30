import fs from "node:fs";
import path from "node:path";
import { DEFAULT_CONFIG_TOML, loadVaultConfig } from "../core/config.js";
import { atomicWriteFileSync, sha256, toPosixRelPath } from "../core/fs-atomic.js";
import {
  appendToSectionInBody,
  generateNoteId,
  normalizeTags,
  parseMarkdownNote,
  replaceBlockInBody,
  serializeNote,
  slugify,
  upsertSectionInBody,
} from "../core/parser.js";
import { applySecretPolicy, assertInsideVault } from "../core/security.js";
import {
  renderMasterIndexMarkdown,
  renderTaxonomyMarkdown,
  routeNoteRelativePath,
  VAULT_DIRECTORIES,
} from "../core/templates.js";
import { estimateTokens, truncateToTokenBudget } from "../core/tokens.js";
import type {
  DeliveryStage,
  FactRecord,
  MaintainAction,
  NoteFrontmatter,
  NoteRecord,
  NoteStatus,
  NoteType,
  PatchOp,
  ReadLevel,
  SearchDepth,
  SearchHit,
  SearchMode,
  SectionRecord,
  TelemetrySummary,
  VaultConfig,
} from "../core/types.js";
import { hasIncompleteVaultRestore } from "./backup.js";
import { VaultDatabase } from "./db.js";
import {
  CognitiveTracker,
  getBrainEvolutionStatus,
  listActiveSynapses,
  runSleepConsolidation,
  spreadActivation,
} from "./cognition.js";
import { EmbeddingStore } from "./embeddings.js";
import {
  invalidateAtomicFact,
  listFacts,
  upsertAtomicFact,
} from "./facts.js";
import { queryKnowledgeGraph, type GraphNeighborhood } from "./graph.js";
import {
  indexSingleFile,
  reindexVault,
  resolveAllLinksInTx,
  upsertParsedNoteInTx,
  walkVaultMarkdownFiles,
  type ReindexStats,
} from "./indexer.js";
import {
  findNearDuplicateNote,
  getNoteByIdOrPath,
  getNotesByIds,
  getNoteSections,
  listBriefCandidates,
  listAllNotes,
  matchesNoteFilters,
  normalizeProjectSlug,
  searchVaultNotes,
} from "./search.js";
import { getTelemetrySummary, recordTelemetry } from "./telemetry.js";
import {
  collectRefreshRequests,
  findSummaryFactConflictsForNotes,
  resolveRefreshTarget,
  type RefreshRequestItem,
} from "./verifier.js";

export class ConflictError extends Error {
  readonly code = "REV_CONFLICT";
  readonly currentRev: number;
  readonly noteId: string;
  constructor(noteId: string, expectedRev: number, currentRev: number) {
    super(
      `Optimistic concurrency conflict on "${noteId}": expected rev ${expectedRev}, actual rev ${currentRev}. Re-read note metadata/summary before patching.`,
    );
    this.name = "ConflictError";
    this.noteId = noteId;
    this.currentRev = currentRev;
  }
}

export class DuplicateNoteError extends Error {
  readonly code = "NEAR_DUPLICATE";
  readonly existingId: string;
  readonly similarity: number;
  constructor(existingId: string, existingTitle: string, similarity: number) {
    super(
      `Near-duplicate note detected: [${existingId}] "${existingTitle}" (similarity ${Math.round(similarity * 100)}%). Prefer vault_patch(id="${existingId}") or pass force=true to create anyway.`,
    );
    this.name = "DuplicateNoteError";
    this.existingId = existingId;
    this.similarity = similarity;
  }
}

export interface BriefResult {
  scope: string;
  text: string;
  includedIds: string[];
  omittedIds: string[];
  includedFacts: FactRecord[];
  checkpoint?: { id: string; rev: number; commitSha?: string };
  tokensServed: number;
  budgetTokens: number;
  baselineTokens: number;
  truncated: boolean;
  stopReason: "complete" | "token_budget_exhausted" | "token_budget_truncated" | "no_match";
}

interface SearchDisplayMarker {
  id: string;
  rankLine: number;
  rankPrefix: string;
  snippetLine?: number;
  snippetText?: string;
}

/** Count only the rank entries actually displayed, not IDs mentioned inside
 * other snippets. Keep the library's full ranked hit list for callers while
 * exposing an exact displayed subset to the budgeted MCP response.
 */
function boundSearchDisplay(lines: string[], markers: SearchDisplayMarker[], maxTokens: number) {
  const starts: number[] = [];
  let pos = 0;
  for (const line of lines) {
    starts.push(pos);
    pos += line.length + 1;
  }
  const bounded = truncateToTokenBudget(lines.join("\n"), maxTokens, "narrow query or lower limit");
  const displayedHitIds: string[] = [];
  const displayedSnippetIds: string[] = [];
  for (const marker of markers) {
    if (!bounded.text.startsWith(marker.rankPrefix, starts[marker.rankLine])) continue;
    displayedHitIds.push(marker.id);
    if (marker.snippetLine !== undefined && marker.snippetText &&
      bounded.text.startsWith(marker.snippetText, starts[marker.snippetLine])) {
      displayedSnippetIds.push(marker.id);
    }
  }
  // The numerator can only decrease, so this cannot increase the token cost
  // under the calibrated estimator. No extra truncation of the final result.
  const text = bounded.text.replace(/^(NO_MATCH \| )?HITS \d+\/(\d+)/, (_m, noMatch, total) =>
    `${noMatch ?? ""}HITS ${displayedHitIds.length}/${total}`);
  return {
    ...bounded,
    text,
    keptTokens: estimateTokens(text),
    displayedHitIds,
    displayedSnippetIds,
  };
}

export interface ReadResult {
  status: "ok" | "not_modified" | "not_found" | "partial";
  missingSections?: string[];
  notFoundReason?: "SECTION_NOT_FOUND" | "LINE_RANGE_NOT_FOUND";
  requestedRev?: number;
  revisionMismatch?: boolean;
  note: NoteRecord;
  level: ReadLevel;
  sections: SectionRecord[];
  linksOut: Array<{ targetRef: string; targetId: string | null; relation: string }>;
  linksIn: Array<{ sourceId: string; relation: string }>;
  content: string;
  tokensServed: number;
  baselineTokens: number;
  truncated: boolean;
}

export interface WriteResult {
  id: string;
  path: string;
  rev: number;
  tokenCount: number;
  created: boolean;
  warnings: string[];
}

export interface VaultStats {
  project?: string | null;
  vaultRoot: string;
  dbPath: string;
  dbSizeBytes: number;
  activeNotes: number;
  archivedNotes: number;
  sectionCount: number;
  edgeCount: number;
  danglingLinkCount: number;
  projects: Array<{
    name: string;
    noteCount: number;
    latestUpdated: string;
    checkpointCount: number;
  }>;
  telemetry: TelemetrySummary;
}

export class VaultEngine {
  readonly config: VaultConfig;
  readonly vdb: VaultDatabase;
  readonly embeddings: EmbeddingStore;
  readonly cognition = new CognitiveTracker();
  private lastIndexRegenMs = 0;

  constructor(explicitVaultRoot?: string) {
    this.config = loadVaultConfig(explicitVaultRoot);
    if (hasIncompleteVaultRestore(this.config.vaultRoot)) {
      throw new Error("Incomplete vault restore. Restore a verified backup into a fresh directory before initializing.");
    }
    fs.mkdirSync(this.config.vaultRoot, { recursive: true });
    fs.mkdirSync(this.config.stateDir, { recursive: true });
    this.vdb = new VaultDatabase(this.config.dbPath);
    this.embeddings = new EmbeddingStore(
      this.config.embeddingProvider,
      this.config.embeddingModel,
    );
  }

  // Throttle master MOC rewrites during multi-agent write bursts to avoid lock contention
  private maybeRegenerateMasterIndex(): void {
    if (!this.config.autoRegenIndex) return;
    const now = Date.now();
    if (now - this.lastIndexRegenMs < 750) return;
    this.lastIndexRegenMs = now;
    try {
      this.regenerateMasterIndex();
    } catch {
      // Non-fatal: canonical note & SQLite are already committed
    }
  }

  /**
   * Initializes directory taxonomy, config.toml, starter taxonomy doc,
   * indexes any existing markdown files, and writes the ASCII Master MOC.
   */
  init(): { createdDirs: number; reindex: ReindexStats } {
    let createdDirs = 0;
    for (const relDir of VAULT_DIRECTORIES) {
      const full = path.join(this.config.vaultRoot, relDir);
      if (!fs.existsSync(full)) {
        fs.mkdirSync(full, { recursive: true });
        createdDirs++;
      }
    }

    const configPath = path.join(this.config.stateDir, "config.toml");
    if (!fs.existsSync(configPath)) {
      atomicWriteFileSync(configPath, DEFAULT_CONFIG_TOML);
    }

    const taxonomyPath = path.join(this.config.vaultRoot, "00_INDEX", "TAXONOMY.md");
    if (!fs.existsSync(taxonomyPath)) {
      atomicWriteFileSync(taxonomyPath, renderTaxonomyMarkdown(new Date().toISOString()));
    }

    const reindex = reindexVault(this.vdb, this.config.vaultRoot, false);
    this.regenerateMasterIndex();
    return { createdDirs, reindex };
  }

  reindex(fullRebuild = false): ReindexStats {
    const stats = reindexVault(this.vdb, this.config.vaultRoot, fullRebuild);
    if (this.config.autoRegenIndex) {
      this.regenerateMasterIndex();
    }
    return stats;
  }

  syncExternalFile(absPath: string): void {
    try {
      assertInsideVault(this.config.vaultRoot, absPath);
    } catch {
      return;
    }
    if (!absPath.toLowerCase().endsWith(".md")) return;
    if (fs.existsSync(absPath)) {
      indexSingleFile(this.vdb, this.config.vaultRoot, absPath);
    } else {
      // Watchers can report unlink before add during a rename. Reconcile
      // existing IDs before allowing a deletion to cascade to revision history.
      const rel = toPosixRelPath(this.config.vaultRoot, absPath);
      if (this.vdb.db.prepare("SELECT 1 FROM notes WHERE path = ?").get(rel)) {
        reindexVault(this.vdb, this.config.vaultRoot);
      }
    }
  }

  regenerateMasterIndex(): void {
    const allNotes = listAllNotes(this.vdb.db, { includeArchived: true });
    const secRow = this.vdb.db
      .prepare("SELECT COUNT(*) AS c FROM sections")
      .get() as { c: number };
    const edgeRow = this.vdb.db
      .prepare("SELECT COUNT(*) AS c FROM links")
      .get() as { c: number };
    const danglingRow = this.vdb.db
      .prepare("SELECT COUNT(*) AS c FROM links WHERE target_id IS NULL")
      .get() as { c: number };

    const telemetry = getTelemetrySummary(this.vdb.db, 30);
    const content = renderMasterIndexMarkdown({
      vaultRoot: this.config.vaultRoot,
      notes: allNotes.filter((n) => n.id !== "idx-master"),
      sectionCount: Number(secRow.c ?? 0),
      edgeCount: Number(edgeRow.c ?? 0),
      danglingCount: Number(danglingRow.c ?? 0),
      telemetry,
      generatedAt: new Date().toISOString(),
    });

    const masterPath = path.join(this.config.vaultRoot, "00_INDEX", "README.md");
    atomicWriteFileSync(masterPath, content);
    indexSingleFile(this.vdb, this.config.vaultRoot, masterPath);
  }

  /**
   * 1-call context hydrator: packs project overview, active decisions,
   * latest checkpoint, and top matching notes strictly within budgetTokens.
   */
  brief(opts: {
    project?: string;
    topic?: string;
    budgetTokens?: number;
    excludeIds?: string[];
    agent?: string;
    learn?: boolean;
  }): BriefResult {
    const start = performance.now();
    const budget = opts.budgetTokens ?? this.config.defaultBriefTokens;
    const normProject = normalizeProjectSlug(opts.project) ?? undefined;
    const excludeSet = new Set(opts.excludeIds ?? []);
    excludeSet.add("idx-master");
    excludeSet.add("idx-facts");

    const scopeLabel = normProject
      ? `project:${normProject}`
      : opts.topic
        ? `topic:${opts.topic}`
        : "vault:global";

    const picked: NoteRecord[] = [];
    const seen = new Set<string>(excludeSet);

    const inScope = (n: NoteRecord, allowGlobal = false) =>
      !normProject || normalizeProjectSlug(n.project) === normProject || (allowGlobal && n.project === null);
    const addCandidate = (n: NoteRecord | undefined, allowGlobal = false) => {
      if (!n || seen.has(n.id) || n.isArchived || n.status === "superseded" || !inScope(n, allowGlobal)) return;
      seen.add(n.id);
      picked.push(n);
    };

    const activeNotes = listBriefCandidates(this.vdb.db, normProject);

    // Put the current handoff ahead of verbose pinned notes and older context.
    const checkpointCandidate = activeNotes.find((n) => n.type === "checkpoint" && !seen.has(n.id));
    const hydratedCheckpoint = checkpointCandidate
      ? getNotesByIds(this.vdb.db, [checkpointCandidate.id]).get(checkpointCandidate.id)
      : undefined;
    const checkpoint = hydratedCheckpoint && inScope(hydratedCheckpoint) && !hydratedCheckpoint.isArchived &&
      hydratedCheckpoint.status !== "superseded" && hydratedCheckpoint.type === "checkpoint" ? hydratedCheckpoint : undefined;
    addCandidate(checkpoint);

    // Always-on pinned core notes
    const pinnedRows = this.vdb.db
      .prepare(
        normProject
          ? "SELECT note_id FROM pins WHERE LOWER(project) = LOWER(?) OR project IS NULL ORDER BY pinned_at DESC"
          : "SELECT note_id FROM pins ORDER BY pinned_at DESC",
      )
      .all(...(normProject ? [normProject] : [])) as Array<{ note_id: string }>;
    const pinnedNotes = getNotesByIds(this.vdb.db, pinnedRows.map((row) => row.note_id));
    for (const pr of pinnedRows) {
      const pn = pinnedNotes.get(pr.note_id);
      addCandidate(pn, true);
    }

    // 1. Project overview first
    const overview = activeNotes.find((n) => n.type === "project");
    if (overview) addCandidate(getNotesByIds(this.vdb.db, [overview.id]).get(overview.id));

    // 3. Topic-matched FTS hits prioritized ahead of generic decisions when topic is set
    const topicSnippets = new Map<string, string>();
    if (opts.topic?.trim()) {
      const searchRes = searchVaultNotes(this.vdb.db, {
        query: opts.topic,
        project: opts.project,
        mode: "hybrid",
        excludeIds: Array.from(seen),
        limit: 8,
      });
      for (const hit of searchRes.hits) {
        addCandidate(hit.note);
        if (hit.snippet) topicSnippets.set(hit.note.id, hit.snippet);
      }
    }

    // 4. Active decisions (top 4)
    const decisions = activeNotes
      .filter((n) => n.type === "decision")
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, 4);
    const decisionNotes = getNotesByIds(this.vdb.db, decisions.filter((d) => !seen.has(d.id)).map((d) => d.id));
    for (const d of decisions) addCandidate(decisionNotes.get(d.id));

    // 4b. Active bi-temporal atomic facts (ultra-dense ~10 tok/fact recall)
    const activeFacts = listFacts(this.vdb.db, {
      project: opts.project,
      query: opts.topic,
      limit: 8,
    });
    const fallbackFacts = activeFacts.length
      ? activeFacts
      : listFacts(this.vdb.db, { project: normProject, limit: 6 });
    // Recent unrelated facts or a topic filter must not bury the last known
    // commit. Prefer project-local evidence to global facts.
    const commitFacts = listFacts(this.vdb.db, { project: normProject, commitOnly: true, limit: 1 });
    const latestCommit = commitFacts[0];
    if (latestCommit) {
      const prior = fallbackFacts.findIndex((f) => f.id === latestCommit.id);
      if (prior >= 0) fallbackFacts.splice(prior, 1);
      fallbackFacts.unshift(latestCommit);
    }

    // 5. Fill remaining high-value evergreen / long-term / recent notes (demoting dormant noise)
    const remaining = activeNotes
      .filter((n) => !seen.has(n.id))
      .sort((a, b) => {
        const scoreOf = (n: typeof a) => {
          const tierW = n.memory_tier === "long_term" ? 3 : n.memory_tier === "dormant" ? -2 : 1;
          return tierW + (n.status === "evergreen" ? 1.5 : 0);
        };
        const diff = scoreOf(b) - scoreOf(a);
        if (diff !== 0) return diff;
        return b.updated_at.localeCompare(a.updated_at);
      })
      .slice(0, 6);
    const remainingNotes = getNotesByIds(this.vdb.db, remaining.map((n) => n.id));
    for (const n of remaining) addCandidate(remainingNotes.get(n.id));

    // 6. Spreading Activation: pull up to 2 learned Hebbian associations within project scope
    // The brief only uses associative (synaptic) hits. No learned synapses
    // means no possible additional result, so avoid traversing explicit links.
    if (picked.length > 0 && this.vdb.db.prepare("SELECT 1 FROM synapses WHERE weight >= 0.18 LIMIT 1").get()) {
      const assoc = spreadActivation(
        this.vdb.db,
        picked.slice(0, 3).map((n) => n.id),
        { hops: 1, limit: 3, project: normProject, allowCrossProject: !normProject },
      );
      const eligible = assoc.filter((a) => a.via.startsWith("synapse(") && !seen.has(a.noteId));
      const associatedNotes = getNotesByIds(this.vdb.db, eligible.map((a) => a.noteId));
      for (const a of eligible) addCandidate(associatedNotes.get(a.noteId));
    }

    const baselineTokens = picked.reduce((acc, n) => acc + n.tokenCount, 0);

    const lines = [`BRIEF ${scopeLabel.slice(0, 64)} | notes:${picked.length} | facts:${fallbackFacts.length}`];
    if (picked.length === 0 && !fallbackFacts.length) {
      lines.push("0 active notes found. Use vault_write() to record project overview, decisions, or checkpoints.");
    }

    // Reserve compact lines for the latest checkpoint and delivery evidence
    // before spending the rest of the budget on detailed summaries.
    let shortened = false;
    const compact = (value: string, limit: number) => {
      const summary = truncateToTokenBudget(value.replace(/\s+/g, " "), limit);
      shortened ||= summary.truncated;
      return summary.text.replace(/\n/g, " ");
    };
    // Carry the checkpoint identity separately from rendered prose so the MCP
    // JSON budgeter can retain it even when low-priority context is omitted.
    let checkpointRef: BriefResult["checkpoint"];
    if (checkpoint) {
      const checkpointText = [checkpoint.title, checkpoint.tldr, checkpoint.summary].join(" ");
      const sha = checkpointText.match(/\blast_reviewed_main:\s*([\da-f]{7,40})\b/i)?.[1]
        ?? checkpointText.match(/\b[\da-f]{7,40}\b/i)?.[0];
      checkpointRef = { id: checkpoint.id, rev: checkpoint.rev, ...(sha ? { commitSha: sha } : {}) };
      const ref = sha ? ` @${sha.slice(0, 12)}` : "";
      const summary = `${checkpoint.title} — ${checkpoint.tldr}`;
      lines.push(`CHECKPOINT [${checkpoint.id}]${ref} rev:${checkpoint.rev} ${compact(summary, Math.max(15, Math.floor(budget / 6)))}`);
    }
    if (fallbackFacts.length) {
      const delivery = fallbackFacts.some((f) => f.commitSha || f.stage !== "general");
      lines.push(delivery ? "DELIVERY TRUTH / ACTIVE FACTS:" : "FACTS (active):");
      for (const f of fallbackFacts) {
        const stage = f.stage !== "general" ? ` ${f.stage}` : "";
        const sha = f.commitSha ? ` @${f.commitSha.slice(0, 12)}` : "";
        lines.push(`- [${f.id}]${sha}${stage} ${f.entity}: ${f.fact}`);
      }
    }

    const summaryConflicts = findSummaryFactConflictsForNotes(
      this.vdb.db,
      picked,
      fallbackFacts,
    );

    // Top 2 highest-priority notes get L1 summary; the rest get crisp L0 index lines
    for (let i = 0; i < picked.length; i++) {
      const n = picked[i]!;
      const tagStr = n.tags.length > 0 ? ` #${n.tags.slice(0, 4).join(" #")}` : "";
      const conflicts = summaryConflicts.get(n.id) ?? [];
      if (n === checkpoint) {
        if (n.summary && n.summary !== n.tldr) lines.push(`[${n.id}] ${n.summary}`);
      } else if (i < 2 && (n.type === "project" || n.type === "summary")) {
        lines.push(`\n[${n.id}] ${n.title} (${n.type}|${n.status}|~${n.tokenCount}t|rev:${n.rev})${tagStr}`);
        lines.push(`tldr: ${n.tldr}`);
        if (n.summary && n.summary !== n.tldr) {
          lines.push(n.summary);
        }
      } else {
        const hitSnip = topicSnippets.get(n.id);
        lines.push(
          `- [${n.id}] ${n.title} (${n.type}|~${n.tokenCount}t|rev:${n.rev})${tagStr} — ${n.tldr}`,
        );
        if (hitSnip && hitSnip !== n.tldr) {
          lines.push(`  hit: ${hitSnip}`);
        }
      }
      for (const c of conflicts.slice(0, 2)) {
        lines.push(`  [STALE_SUMMARY_CONFLICT] ${c}`);
      }
    }
    const refreshReqs = collectRefreshRequests(this.vdb.db, {
      project: opts.project,
      limit: 3,
    });
    if (refreshReqs.length > 0) {
      lines.push(`\nREFRESH_REQUESTED (${refreshReqs.length}):`);
      for (const req of refreshReqs) {
        lines.push(`- [${req.priority.toUpperCase()}] ${req.targetType}:${req.targetId} — ${req.reason} -> ${req.suggestedAction}`);
      }
    }
    lines.push(`\nNEXT: vault_read(id, level="summary") for TOC or level="section" for L2 slice.`);

    const rawBrief = lines.join("\n");
    const bounded = truncateToTokenBudget(
      rawBrief,
      budget,
      "call vault_search() or raise budget_tokens",
    );

    recordTelemetry(this.vdb.db, {
      tool: "vault_brief",
      agent: opts.agent,
      tokensServed: bounded.keptTokens,
      baselineTokens: Math.max(baselineTokens, bounded.keptTokens),
      latencyMs: performance.now() - start,
    });

    // Never learn an association with a note omitted by the budget.
    const includedIds = picked.filter((n) => bounded.text.includes(`[${n.id}]`)).map((n) => n.id);
    const includedSet = new Set(includedIds);
    const omittedIds = picked.filter((n) => !includedSet.has(n.id)).map((n) => n.id);
    const truncated = shortened || bounded.truncated;
    const stopReason: BriefResult["stopReason"] =
      picked.length === 0 && fallbackFacts.length === 0
        ? "no_match"
        : omittedIds.length > 0
          ? "token_budget_exhausted"
          : truncated
            ? "token_budget_truncated"
            : "complete";
    if (opts.learn !== false && opts.agent !== "web-ui" && includedIds.length > 0) {
      this.cognition.recordActivation(
        this.vdb,
        includedIds.slice(0, 4),
        0.75,
        () => setImmediate(() => { try { runSleepConsolidation(this, { trigger: "auto" }); } catch {} }),
      );
    }

    return {
      scope: scopeLabel,
      text: bounded.text,
      includedIds,
      omittedIds,
      includedFacts: fallbackFacts.filter((f) => bounded.text.includes(`[${f.id}]`)),
      ...(checkpointRef ? { checkpoint: checkpointRef } : {}),
      tokensServed: bounded.keptTokens,
      budgetTokens: budget,
      baselineTokens,
      truncated,
      stopReason,
    };
  }

  search(opts: {
    query: string;
    mode?: SearchMode;
    project?: string;
    type?: NoteType;
    status?: NoteStatus;
    tags?: string[];
    depth?: SearchDepth;
    includeArchived?: boolean;
    includeSuperseded?: boolean;
    excludeIds?: string[];
    limit?: number;
    maxTokens?: number;
    agent?: string;
  }) {
    const start = performance.now();
    const depth = opts.depth ?? "snippets";
    const maxTokens = opts.maxTokens ?? this.config.defaultSearchTokens;
    const res = searchVaultNotes(this.vdb.db, opts);

    const baselineTokens = res.hits.reduce((sum, h) => sum + h.note.tokenCount, 0);

    const headerScope = [
      opts.project ? `proj:${opts.project}` : null,
      opts.type ? `type:${opts.type}` : null,
      opts.mode ? `mode:${opts.mode}` : null,
    ]
      .filter(Boolean)
      .join(" ");

    const lines: string[] = [
      res.hits.length === 0
        ? `NO_MATCH | HITS 0/0${headerScope ? ` | ${headerScope}` : ""}`
        : `HITS ${res.hits.length}/${res.totalMatched}${headerScope ? ` | ${headerScope}` : ""}`,
    ];

    const displayMarkers: SearchDisplayMarker[] = [];
    if (res.hits.length === 0) {
      lines.push("No matching notes. Try broader terms, mode=\"tags\", or include_archived=true.");
    } else {
      res.hits.forEach((hit, idx) => {
        const n = hit.note;
        const tags = n.tags.length > 0 ? ` [${n.tags.slice(0, 4).join(",")}]` : "";
        const rankPrefix = `${idx + 1}. [${n.id}]`;
        const marker: SearchDisplayMarker = { id: n.id, rankLine: lines.length, rankPrefix };
        displayMarkers.push(marker);
        lines.push(
          `${rankPrefix} ${n.title} (${n.type}|${n.status}|~${n.tokenCount}t|rev:${n.rev}|s:${hit.score})${tags}`,
        );
        if (depth === "snippets" && hit.snippet && hit.snippet === n.tldr) {
          marker.snippetLine = lines.length;
          marker.snippetText = `   tldr: ${n.tldr}`;
        }
        lines.push(`   tldr: ${n.tldr}`);
        if (depth === "snippets" && hit.snippet && hit.snippet !== n.tldr) {
          marker.snippetLine = lines.length;
          marker.snippetText = `   hit: ${hit.snippet}`;
          lines.push(marker.snippetText);
        }
      });
      lines.push(`NEXT: vault_read(id, level="summary") or vault_read(id, level="section", sections=["..."])`);
    }

    const bounded = boundSearchDisplay(lines, displayMarkers, maxTokens);

    recordTelemetry(this.vdb.db, {
      tool: "vault_search",
      agent: opts.agent,
      tokensServed: bounded.keptTokens,
      baselineTokens: Math.max(baselineTokens, bounded.keptTokens),
      latencyMs: performance.now() - start,
    });

    return {
      text: bounded.text,
      displayedHitIds: bounded.displayedHitIds,
      displayedSnippetIds: bounded.displayedSnippetIds,
      hits: res.hits,
      retrieval: { mode: opts.mode ?? "fts", vectors: false, graph: false },
      totalMatched: res.totalMatched,
      tokensServed: bounded.keptTokens,
      baselineTokens,
      truncated: bounded.truncated,
    };
  }

  /**
   * True Hybrid Search: FTS5 BM25 + Local ONNX Semantic Vectors (RRF k=60)
   * + HippoRAG 1-hop associative graph expansion for multi-hop recall.
   */
  async searchHybrid(opts: {
    query?: string;
    queries?: string[];
    mode?: SearchMode;
    project?: string;
    type?: NoteType;
    status?: NoteStatus;
    tags?: string[];
    depth?: SearchDepth;
    includeArchived?: boolean;
    includeSuperseded?: boolean;
    excludeIds?: string[];
    limit?: number;
    maxTokens?: number;
    agent?: string;
    learn?: boolean;
  }) {
    const queryList = Array.from(
      new Set(
        [opts.query ?? "", ...(opts.queries ?? [])]
          .map((q) => q.trim())
          .filter(Boolean),
      ),
    );
    const primaryQuery = queryList[0] ?? "";
    const mode = opts.mode ?? (this.embeddings.enabled ? "hybrid" : "fts");
    const normProject = normalizeProjectSlug(opts.project) ?? undefined;

    if (mode === "semantic") {
      if (!this.embeddings.enabled) {
        throw Object.assign(new Error(
          "Semantic search requires embeddings. Set VAULT_EMBEDDINGS=onnx and restart, or use mode=fts.",
        ), { code: "EMBEDDINGS_DISABLED" });
      }
      if (!primaryQuery) throw new Error("Semantic search requires a query.");
    }

    if (mode === "tags" || queryList.length === 0) {
      return this.search({ ...opts, project: normProject, query: primaryQuery, mode: mode === "tags" ? "tags" : "fts" });
    }

    // Zero-AI fast path: single-query pure FTS5 without graph/multi-query overhead
    if (mode === "fts" && queryList.length === 1) {
      return this.search({ ...opts, project: normProject, query: primaryQuery, mode: "fts" });
    }

    const start = performance.now();
    const depth = opts.depth ?? "snippets";
    const limit = Math.max(1, Math.min(30, opts.limit ?? 10));
    const maxTokens = opts.maxTokens ?? this.config.defaultSearchTokens;
    const excludeSet = new Set(opts.excludeIds ?? []);
    const filterOpts = {
      project: normProject,
      type: opts.type,
      status: opts.status,
      tags: opts.tags,
      includeArchived: opts.includeArchived,
      includeSuperseded: opts.includeSuperseded,
      excludeIds: excludeSet,
    };

    const queryTerms = Array.from(
      new Set(
        queryList
          .join(" ")
          .toLowerCase()
          .split(/[^a-z0-9_-]+/)
          .filter((t) => t.length >= 2),
      ),
    );
    const lexicalCoverage = (note: NoteRecord): number => {
      if (queryTerms.length === 0) return 0;
      const titleLow = note.title.toLowerCase();
      const tldrLow = note.tldr.toLowerCase();
      let score = 0;
      for (const term of queryTerms) {
        if (titleLow.includes(term)) score += 1.0;
        else if (tldrLow.includes(term)) score += 0.6;
        else if (note.tags.some((t) => t.includes(term))) score += 0.4;
      }
      return score / queryTerms.length;
    };

    const useVectors = this.embeddings.enabled && (mode === "semantic" || mode === "hybrid");
    if (useVectors) {
      await this.embeddings.syncMissing(this.vdb, { includeArchived: opts.includeArchived });
    }

    const RRF_K = 60;
    const fused = new Map<
      string,
      {
        note: NoteRecord;
        directScore: number;
        graphBoost: number;
        snippet: string;
        hasFts: boolean;
        hasVec: boolean;
        fromGraph: boolean;
      }
    >();

    // 1. Primary query-relevance signal: FTS5 BM25 magnitude + exact title/tldr coverage + RRF
    for (const q of mode === "semantic" ? [] : queryList) {
      const ftsRes = searchVaultNotes(this.vdb.db, {
        ...opts,
        project: normProject,
        query: q,
        mode: "fts",
        limit: Math.max(16, limit * 2),
      });
      const topBm25 = ftsRes.hits[0]?.score || 1;
      ftsRes.hits.forEach((h, idx) => {
        if (!matchesNoteFilters(h.note, filterOpts)) return;
        const normBm25 = Math.max(0.05, h.score / Math.max(0.01, topBm25));
        const rrf = 1.0 / (RRF_K + idx + 1);
        const lex = lexicalCoverage(h.note);
        // Query-relevance-first: preserve strong FTS rank separation instead of flattening to RRF noise
        const contrib = normBm25 * 0.65 + lex * 0.3 + rrf * 6.0;
        const cur = fused.get(h.note.id);
        if (cur) {
          cur.directScore += contrib;
          cur.hasFts = true;
        } else {
          fused.set(h.note.id, {
            note: h.note,
            directScore: contrib,
            graphBoost: 0,
            snippet: h.snippet,
            hasFts: true,
            hasVec: false,
            fromGraph: false,
          });
        }
      });
    }

    // 2. Secondary semantic vector signal (re-ranked after lexical relevance in hybrid mode)
    if (useVectors) {
      const vecHits = await this.embeddings.searchVector(this.vdb.db, queryList.join(" "), {
        ...filterOpts,
        limit: Math.max(20, limit * 2),
        minSimilarity: mode === "semantic" ? 0.16 : 0.24,
      });

      const vectorNotes = getNotesByIds(this.vdb.db, vecHits.map((vh) => vh.noteId));
      vecHits.forEach((vh, idx) => {
        const note = vectorNotes.get(vh.noteId);
        if (!note || !matchesNoteFilters(note, filterOpts)) return;
        // Pure semantic results expose cosine similarity, independent of
        // word overlap, BM25 and graph connectivity.
        const vecContrib = mode === "semantic"
          ? vh.similarity
          : 0.42 * (vh.similarity * 0.55 + lexicalCoverage(note) * 0.25 + 4 / (RRF_K + idx + 1));
        const existing = fused.get(note.id);
        if (existing) {
          existing.directScore += vecContrib;
          existing.hasVec = true;
        } else {
          fused.set(note.id, {
            note,
            directScore: vecContrib,
            graphBoost: 0,
            snippet: note.tldr,
            hasFts: false,
            hasVec: true,
            fromGraph: false,
          });
        }
      });
    }

    // 3. 1-hop graph expansion (strictly filtered AFTER expansion & capped BELOW direct query matches!)
    const directCandidates = Array.from(fused.values()).sort((a, b) => b.directScore - a.directScore);
    const minDirectScore =
      directCandidates.length > 0
        ? directCandidates[directCandidates.length - 1]!.directScore
        : 0;
    const seeds = mode === "hybrid" ? directCandidates.slice(0, 3) : [];
    let edgesVisited = 0;
    const MAX_EXPANSION_EDGES = 60;

    for (const seed of seeds) {
      if (edgesVisited >= MAX_EXPANSION_EDGES) break;
      const neighbors = this.vdb.db
        .prepare(
          `SELECT target_id AS nid FROM links WHERE source_id = ? AND target_id IS NOT NULL
           UNION
           SELECT source_id AS nid FROM links WHERE target_id = ?
           ORDER BY nid LIMIT ?`,
        )
        .all(seed.note.id, seed.note.id, MAX_EXPANSION_EDGES - edgesVisited) as Array<{ nid: string }>;

      const neighborNotes = getNotesByIds(this.vdb.db, neighbors.filter((nb) => !fused.has(nb.nid)).map((nb) => nb.nid));

      for (const nb of neighbors) {
        if (++edgesVisited > MAX_EXPANSION_EDGES) break;
        const cur = fused.get(nb.nid);
        if (cur) {
          // Small tie-breaker boost only; never lets a weak match overtake a much stronger direct hit
          cur.graphBoost = Math.min(0.08, cur.graphBoost + seed.directScore * 0.05);
        } else {
          const nbNote = neighborNotes.get(nb.nid);
          // Enforce ALL caller filters (status, tags, normalized project, type, archived, superseded, system notes) AFTER expansion!
          if (!nbNote || !matchesNoteFilters(nbNote, filterOpts)) continue;
          const lex = lexicalCoverage(nbNote);
          const cappedGraphScore = Math.min(
            minDirectScore * 0.72,
            seed.directScore * (0.2 + lex * 0.25),
          );
          fused.set(nbNote.id, {
            note: nbNote,
            directScore: 0,
            graphBoost: Math.max(0.01, cappedGraphScore),
            snippet: `linked to [${seed.note.id}]: ${nbNote.tldr}`,
            hasFts: false,
            hasVec: false,
            fromGraph: true,
          });
        }
      }
    }

    // Final authoritative filter & query-relevance-first ordering (direct matches ALWAYS precede pure graph expansions)
    const ranked: SearchHit[] = Array.from(fused.values())
      .filter((item) => matchesNoteFilters(item.note, filterOpts))
      .sort((a, b) => {
        if (a.fromGraph !== b.fromGraph) return a.fromGraph ? 1 : -1;
        return b.directScore + b.graphBoost - (a.directScore + a.graphBoost);
      })
      .slice(0, limit)
      .map((item) => ({
        note: item.note,
        score: Math.round((item.directScore + item.graphBoost) * 1000) / 1000,
        snippet: item.snippet,
        matchSource:
          item.hasFts && item.hasVec
            ? "hybrid"
            : item.hasVec
              ? "vec"
              : item.fromGraph
                ? "graph"
                : "fts",
      }));

    const baselineTokens = ranked.reduce((sum, h) => sum + h.note.tokenCount, 0);
    const lines: string[] = [
      ranked.length === 0
        ? `NO_MATCH | HITS 0/0 | mode:${mode}${normProject ? ` proj:${normProject}` : ""}`
        : `HITS ${ranked.length}/${fused.size} | mode:${mode}${normProject ? ` proj:${normProject}` : ""}`,
    ];

    const displayMarkers: SearchDisplayMarker[] = [];
    if (ranked.length === 0) {
      lines.push("No matching notes. Try broader terms or include_archived=true.");
    } else {
      ranked.forEach((hit, idx) => {
        const n = hit.note;
        const tags = n.tags.length > 0 ? ` [${n.tags.slice(0, 4).join(",")}]` : "";
        const rankPrefix = `${idx + 1}. [${n.id}]`;
        const marker: SearchDisplayMarker = { id: n.id, rankLine: lines.length, rankPrefix };
        displayMarkers.push(marker);
        lines.push(
          `${rankPrefix} ${n.title} (${n.type}|${n.status}|~${n.tokenCount}t|rev:${n.rev}|${hit.matchSource}:${hit.score})${tags}`,
        );
        if (depth === "snippets" && hit.snippet && hit.snippet === n.tldr) {
          marker.snippetLine = lines.length;
          marker.snippetText = `   tldr: ${n.tldr}`;
        }
        lines.push(`   tldr: ${n.tldr}`);
        if (depth === "snippets" && hit.snippet && hit.snippet !== n.tldr) {
          marker.snippetLine = lines.length;
          marker.snippetText = `   hit: ${hit.snippet}`;
          lines.push(marker.snippetText);
        }
      });
      lines.push(`NEXT: vault_read(id, level="summary") or vault_read(ids=[...], level="summary")`);
    }

    if (mode === "hybrid" && !useVectors) lines[0] += " | vectors:disabled";
    const bounded = boundSearchDisplay(lines, displayMarkers, maxTokens);
    recordTelemetry(this.vdb.db, {
      tool: "vault_search",
      agent: opts.agent,
      tokensServed: bounded.keptTokens,
      baselineTokens: Math.max(baselineTokens, bounded.keptTokens),
      latencyMs: performance.now() - start,
    });

    return {
      text: bounded.text,
      displayedHitIds: bounded.displayedHitIds,
      displayedSnippetIds: bounded.displayedSnippetIds,
      hits: ranked,
      retrieval: { mode, vectors: useVectors, model: useVectors ? this.config.embeddingModel : null, graph: mode === "hybrid" },
      totalMatched: fused.size,
      tokensServed: bounded.keptTokens,
      baselineTokens,
      truncated: bounded.truncated,
    };
  }

  /**
   * Async topic-aware brief using true hybrid semantic+BM25+graph search + atomic facts.
   */
  async briefAsync(opts: {
    project?: string;
    topic?: string;
    budgetTokens?: number;
    excludeIds?: string[];
    agent?: string;
    learn?: boolean;
  }): Promise<BriefResult> {
    if (!opts.topic?.trim() || !this.embeddings.enabled) {
      return this.brief(opts);
    }
    // Pre-sync vectors and augment brief if pure FTS missed conceptual topic hits
    const hybridRes = await this.searchHybrid({
      query: opts.topic,
      project: opts.project,
      mode: "hybrid",
      excludeIds: opts.excludeIds,
      limit: 5,
      agent: opts.agent,
      learn: opts.learn,
    });
    const base = this.brief(opts);
    const missingFromBase = hybridRes.hits.filter((h) => !base.includedIds.includes(h.note.id));
    if (missingFromBase.length === 0) return base;

    const additions = missingFromBase.slice(0, 3);
    const extra = additions
      .map(
        (h) =>
          `- [${h.note.id}] ${h.note.title} (${h.matchSource}|~${h.note.tokenCount}t|rev:${h.note.rev}) — ${h.note.tldr}`,
      )
      .join("\n");
    const merged = `${base.text}\n\nSEMANTIC/GRAPH MATCHES:\n${extra}`;
    const budget = opts.budgetTokens ?? this.config.defaultBriefTokens;
    const bounded = truncateToTokenBudget(merged, budget, "call vault_read(id, level='summary')");
    const candidateIds = Array.from(
      new Set([...base.includedIds, ...base.omittedIds, ...additions.map((h) => h.note.id)]),
    );
    const includedIds = candidateIds.filter((id) => bounded.text.includes(`[${id}]`));
    const includedSet = new Set(includedIds);
    const omittedIds = candidateIds.filter((id) => !includedSet.has(id));
    const includedFacts = base.includedFacts.filter((f) => bounded.text.includes(`[${f.id}]`));
    const truncated = base.truncated || bounded.truncated;
    const stopReason: BriefResult["stopReason"] =
      candidateIds.length === 0 && includedFacts.length === 0
        ? "no_match"
        : omittedIds.length > 0
          ? "token_budget_exhausted"
          : truncated
            ? "token_budget_truncated"
            : "complete";
    return {
      ...base,
      text: bounded.text,
      includedIds,
      omittedIds,
      includedFacts,
      tokensServed: bounded.keptTokens,
      budgetTokens: budget,
      baselineTokens: base.baselineTokens + additions.reduce((s, h) => s + h.note.tokenCount, 0),
      truncated,
      stopReason,
    };
  }

  addFact(opts: {
    entity: string;
    fact: string;
    project?: string | null;
    sourceNote?: string | null;
    commitSha?: string | null;
    stage?: DeliveryStage;
    supersedesId?: string;
    confidence?: number;
  }): { record: FactRecord; created: boolean } {
    const guard = (value: string) => applySecretPolicy(value, this.config.secretPolicy).content;
    return upsertAtomicFact(this.vdb, this.config.vaultRoot, {
      ...opts,
      entity: guard(opts.entity),
      fact: guard(opts.fact),
      commitSha: opts.commitSha && guard(opts.commitSha),
      project: opts.project && guard(opts.project),
    });
  }

  invalidateFact(factId: string, supersededBy?: string): boolean {
    return invalidateAtomicFact(this.vdb, this.config.vaultRoot, factId, supersededBy);
  }

  listFacts(opts?: { project?: string | null; entity?: string; query?: string; stage?: DeliveryStage; includeExpired?: boolean; limit?: number }): FactRecord[] {
    return listFacts(this.vdb.db, opts);
  }

  async syncEmbeddings() {
    return this.embeddings.syncMissing(this.vdb);
  }

  read(opts: {
    id: string;
    level?: ReadLevel;
    sections?: string[];
    lineRange?: [number, number];
    maxTokens?: number;
    includeLinks?: boolean;
    ifChangedSinceRev?: number;
    agent?: string;
    learn?: boolean;
  }): ReadResult {
    const start = performance.now();
    const note = getNoteByIdOrPath(this.vdb.db, opts.id);
    if (!note) {
      throw Object.assign(new Error(`Note not found: "${opts.id}". Use vault_search() to find valid note IDs.`), {
        code: "NOTE_NOT_FOUND",
      });
    }

    const level: ReadLevel = opts.level ?? (opts.sections || opts.lineRange ? "section" : "summary");
    const maxTokens = opts.maxTokens ?? this.config.defaultReadTokens;

    // 304 Delta cache short-circuit
    const sameRev = opts.ifChangedSinceRev !== undefined && opts.ifChangedSinceRev === note.rev;
    const hasSelector = level === "section" && (!!opts.lineRange || !!opts.sections?.length);
    const unchanged = (): ReadResult => {
      const msg = `304 UNCHANGED [${note.id}] rev:${note.rev}`;
      const bounded = truncateToTokenBudget(msg, maxTokens);
      const served = bounded.keptTokens;
      recordTelemetry(this.vdb.db, {
        tool: "vault_read",
        agent: opts.agent,
        tokensServed: served,
        baselineTokens: note.tokenCount,
        latencyMs: performance.now() - start,
        cacheHit: true,
      });
      return {
        status: "not_modified",
        requestedRev: opts.ifChangedSinceRev,
        note,
        level,
        sections: [],
        linksOut: [],
        linksIn: [],
        content: bounded.text,
        tokensServed: served,
        baselineTokens: note.tokenCount,
        truncated: bounded.truncated,
      };
    };
    if (sameRev && !hasSelector) return unchanged();
    const revMismatch = opts.ifChangedSinceRev !== undefined && opts.ifChangedSinceRev > note.rev;

    const secRecords = getNoteSections(this.vdb.db, note.id);
    const linksOut = (
      this.vdb.db
        .prepare("SELECT target_ref, target_id, relation FROM links WHERE source_id = ?")
        .all(note.id) as Array<{ target_ref: string; target_id: string | null; relation: string }>
    ).map((r) => ({ targetRef: r.target_ref, targetId: r.target_id, relation: r.relation }));

    const linksIn = (
      this.vdb.db
        .prepare("SELECT source_id, relation FROM links WHERE target_id = ?")
        .all(note.id) as Array<{ source_id: string; relation: string }>
    ).map((r) => ({ sourceId: r.source_id, relation: r.relation }));

    const header = `[${note.id}] ${note.title} | ${note.type}/${note.status} | proj:${note.project ?? "-"} | rev:${note.rev} | ~${note.tokenCount}t | path:${note.path}`;
    const tagsLine = note.tags.length > 0 ? `tags: ${note.tags.join(", ")}` : "";

    let assembled = "";
    let status: ReadResult["status"] = "ok";
    let missingSections: string[] | undefined;
    let notFoundReason: ReadResult["notFoundReason"];
    if (level === "meta") {
      assembled = [
        header,
        tagsLine,
        `tldr: ${note.tldr}`,
        `updated: ${note.updatedAt} | author: ${note.author}`,
        note.supersededBy ? `superseded_by: ${note.supersededBy}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    } else if (level === "summary") {
      const tocLines =
        secRecords.length > 0
          ? secRecords.map(
              (s) =>
                `  ${"  ".repeat(Math.max(0, s.depth - 1))}- ${s.heading} (L${s.startLine}-${s.endLine}, ~${s.tokenCount}t)`,
            )
          : ["  (no headings — call level=\"full\")"];

      const linkSection: string[] = [];
      if (opts.includeLinks !== false && (linksOut.length > 0 || linksIn.length > 0)) {
        if (linksOut.length > 0) {
          linkSection.push(
            `LINKS OUT: ${linksOut.map((l) => `${l.relation}->[${l.targetId ?? l.targetRef}]`).join(", ")}`,
          );
        }
        if (linksIn.length > 0) {
          linkSection.push(
            `BACKLINKS: ${linksIn.map((l) => `[${l.sourceId}](${l.relation})`).join(", ")}`,
          );
        }
      }

      assembled = [
        header,
        tagsLine,
        `tldr: ${note.tldr}`,
        "",
        "SUMMARY:",
        note.summary || note.tldr,
        "",
        "SECTIONS (TOC):",
        ...tocLines,
        ...linkSection,
        "",
        `NEXT: vault_read(id="${note.id}", level="section", sections=["<heading>"])`,
      ]
        .filter((l) => l !== undefined)
        .join("\n");
    } else {
      const absPath = assertInsideVault(this.config.vaultRoot, note.path);
      const raw = fs.readFileSync(absPath, "utf8");
      const parsed = parseMarkdownNote(note.path, raw);

      if (level === "section") {
        const blocks: string[] = [header];
        if (opts.lineRange) {
          const [startL, endL] = opts.lineRange;
          const allLines = parsed.rawContent.split("\n");
          const s = Math.max(1, startL);
          const e = Math.min(allLines.length, endL);
          if (s > e) {
            status = "not_found";
            notFoundReason = "LINE_RANGE_NOT_FOUND";
            blocks.push(`No lines matched [${startL}-${endL}]. Available: 1-${allLines.length}.`);
          } else {
            blocks.push(`LINES ${s}-${e}:`);
            blocks.push(allLines.slice(s - 1, e).join("\n"));
          }
        } else if (opts.sections && opts.sections.length > 0) {
          const wanted = opts.sections.map((s) =>
            s.replace(/^#{1,6}\s+/, "").trim().toLowerCase(),
          );
          const matches = (sec: (typeof parsed.sections)[number], w: string) => !!w && (
            sec.heading.toLowerCase() === w ||
            sec.headingPath.toLowerCase() === w ||
            sec.heading.toLowerCase().includes(w)
          );
          const matched = parsed.sections.filter((sec) => wanted.some((w) => matches(sec, w)));
          const missing = opts.sections.filter((_, i) => !parsed.sections.some((sec) => matches(sec, wanted[i]!)));
          if (missing.length > 0) {
            missingSections = missing;
            status = matched.length > 0 ? "partial" : "not_found";
            notFoundReason = "SECTION_NOT_FOUND";
          }
          for (const sec of matched) {
            blocks.push(
              `\n--- ${sec.headingPath} (L${sec.startLine}-${sec.endLine}, ~${sec.tokenCount}t) ---`,
            );
            blocks.push(sec.body);
          }
          if (missing.length > 0) {
            blocks.push(
              `No sections matched [${missing.join(", ")}]. Available: ${parsed.sections.map((s) => s.heading).join(", ")}`,
            );
          }
        } else {
          // Default L2 when no specific section given: first 2 sections
          for (const sec of parsed.sections.slice(0, 2)) {
            blocks.push(sec.body);
          }
        }
        assembled = blocks.join("\n");
      } else {
        // L3 full body
        assembled = `${header}\n${tagsLine ? `${tagsLine}\n` : ""}\n${parsed.body}`;
      }
    }

    if (sameRev && status === "ok") return unchanged();

    if (revMismatch) {
      assembled = `REV_MISMATCH [${note.id}] requested_rev:${opts.ifChangedSinceRev} > actual_rev:${note.rev}\n${assembled}`;
    }

    const bounded = truncateToTokenBudget(
      assembled,
      maxTokens,
      `call vault_read(id="${note.id}", level="section", sections=["..."]) or increase max_tokens`,
    );

    recordTelemetry(this.vdb.db, {
      tool: "vault_read",
      agent: opts.agent,
      tokensServed: bounded.keptTokens,
      baselineTokens: Math.max(note.tokenCount, bounded.keptTokens),
      latencyMs: performance.now() - start,
    });

    if (status !== "not_found" && opts.learn !== false && opts.agent !== "web-ui") {
      this.cognition.recordActivation(
        this.vdb,
        [note.id],
        level === "section" || level === "full" ? 1.25 : 0.85,
        () => setImmediate(() => { try { runSleepConsolidation(this, { trigger: "auto" }); } catch {} }),
      );
    }

    return {
      status,
      ...(missingSections ? { missingSections } : {}),
      ...(notFoundReason ? { notFoundReason } : {}),
      ...(opts.ifChangedSinceRev !== undefined ? { requestedRev: opts.ifChangedSinceRev } : {}),
      ...(revMismatch ? { revisionMismatch: true } : {}),
      note,
      level,
      sections: secRecords,
      linksOut,
      linksIn,
      content: bounded.text,
      tokensServed: bounded.keptTokens,
      baselineTokens: note.tokenCount,
      truncated: bounded.truncated,
    };
  }

  private writeGuard(warnings: string[]) {
    return (value: string): string => {
      const result = applySecretPolicy(value, this.config.secretPolicy);
      if (result.findings.length) {
        warnings.push(`Secret guard (${this.config.secretPolicy}): ${result.findings.length} finding(s) handled.`);
      }
      return result.content;
    };
  }

  private persistNote(
    existing: NoteRecord | null,
    relPath: string,
    fm: NoteFrontmatter,
    body: string,
  ) {
    // All vault writers share the SQLite write lock. Validate the snapshot
    // under that lock before publishing, including edits the watcher hasn't seen.
    return this.vdb.withTransaction(() => {
      const { db } = this.vdb;
      const absPath = assertInsideVault(this.config.vaultRoot, relPath);
      const current = getNoteByIdOrPath(db, fm.id);
      const newPath = existing?.path !== relPath;
      if (!existing && current) {
        throw new Error(`Note ID "${fm.id}" already exists. Re-read it before editing.`);
      }
      if (newPath && (fs.existsSync(absPath) || getNoteByIdOrPath(db, relPath))) {
        throw new Error(`Note already exists: "${relPath}". Use its existing ID to update it.`);
      }

      let previousRaw: string | undefined;
      let oldAbs: string | undefined;
      let mode: number | undefined;
      let rev = 1;
      if (existing) {
        if (current && current.rev !== existing.rev) {
          throw new ConflictError(existing.id, existing.rev, current.rev);
        }
        if (!current || current.path !== existing.path || current.contentHash !== existing.contentHash) {
          throw new Error(`Note "${existing.id}" changed during editing. Re-read it and retry.`);
        }
        oldAbs = assertInsideVault(this.config.vaultRoot, existing.path);
        previousRaw = fs.readFileSync(oldAbs, "utf8");
        mode = fs.statSync(oldAbs).mode & 0o777;
        if (sha256(previousRaw.replace(/\r\n?/g, "\n")) !== existing.contentHash) {
          throw new Error(`Note "${existing.id}" changed on disk. Reindex and re-read it before editing.`);
        }

        // Imported notes may have no snapshots yet. External editors can also
        // restore older revisions. Preserve the original and never reuse a number.
        db.prepare("INSERT OR IGNORE INTO note_revisions (note_id, rev, content, author, created_at) VALUES (?, ?, ?, ?, ?)")
          .run(existing.id, existing.rev, previousRaw, existing.author, existing.updatedAt);
        const latest = db.prepare("SELECT MAX(rev) AS rev FROM note_revisions WHERE note_id = ?")
          .get(existing.id) as { rev: number };
        rev = latest.rev + 1;
      }

      const serialized = serializeNote({ ...fm, rev }, body, previousRaw);
      const parsed = parseMarkdownNote(relPath, serialized);
      upsertParsedNoteInTx(this.vdb, parsed);
      resolveAllLinksInTx(this.vdb);
      db.prepare("INSERT INTO note_revisions (note_id, rev, content, author, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(fm.id, rev, serialized, fm.author, fm.updated);

      // Finish fallible database work first. A failed publication rolls back the index.
      atomicWriteFileSync(absPath, serialized, { exclusive: newPath, mode });
      if (newPath && oldAbs) {
        try {
          fs.unlinkSync(oldAbs);
        } catch (error) {
          fs.unlinkSync(absPath);
          throw error;
        }
      }
      return parsed;
    });
  }

  write(opts: {
    id?: string;
    title: string;
    type?: NoteType;
    status?: NoteStatus;
    project?: string | null;
    tags?: string[];
    tldr?: string;
    summary?: string[];
    body: string;
    links?: string[];
    facts?: Array<string | { entity: string; fact: string }>;
    author?: string;
    expiresAt?: string | null;
    force?: boolean;
  }): WriteResult {
    const start = performance.now();
    const warnings: string[] = [];
    const guard = this.writeGuard(warnings);
    const title = guard(opts.title.trim());
    if (!title) throw new Error("A non-empty title is required.");
    const requestedId = opts.id?.trim();
    const existing = requestedId ? getNoteByIdOrPath(this.vdb.db, requestedId) : null;
    const type = opts.type ?? existing?.type ?? "note";
    const status = opts.status ?? existing?.status ?? (type === "concept" ? "evergreen" : "active");
    let project = existing?.project ?? null;
    if (opts.project !== undefined) project = opts.project ? slugify(guard(opts.project), 48) : null;
    else if (!existing && type === "project") project = slugify(title, 40);
    const autoTldr =
      opts.tldr?.trim() ||
      opts.summary?.[0]?.replace(/^[-*]\s*/, "").trim() ||
      opts.body
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.length >= 12 && !l.startsWith("#") && !l.startsWith("```")) ||
      title;
    const cleanTldr = guard(autoTldr).slice(0, 200);
    const nowIso = new Date().toISOString();

    if (!existing && !opts.force) {
      const dup = findNearDuplicateNote(
        this.vdb.db,
        title,
        cleanTldr,
        this.config.nearDuplicateThreshold,
      );
      if (dup) {
        throw new DuplicateNoteError(dup.note.id, dup.note.title, dup.similarity);
      }
    }

    let id = existing?.id ?? requestedId;
    if (!existing && id && (/[\\/\r\n]/.test(id) || guard(id) !== id)) {
      throw new Error("A new note ID must be a single identifier without secrets or path separators.");
    }
    if (!id) {
      let candidate = generateNoteId(type, title);
      let attempt = 2;
      while (getNoteByIdOrPath(this.vdb.db, candidate)) {
        candidate = generateNoteId(type, title, String(attempt++));
      }
      id = candidate;
    }

    // Assemble structured body
    const bodyParts: string[] = [];
    const trimmedBody = opts.body.trim();
    if (opts.summary && opts.summary.length > 0 && !/^##\s+Executive Summary/im.test(trimmedBody)) {
      const bullets = opts.summary.map((b) => (b.trim().startsWith("-") ? b.trim() : `- ${b.trim()}`));
      bodyParts.push(`## Executive Summary\n${bullets.join("\n")}`);
    }
    if (trimmedBody) {
      bodyParts.push(trimmedBody);
    }
    if (opts.links && opts.links.length > 0) {
      const formattedLinks = opts.links
        .map((l) => {
          const clean = l.replace(/^\[\[|\]\]$/g, "").trim();
          return `- [[${clean}]]`;
        })
        .join("\n");
      if (!/^##\s+Related/im.test(trimmedBody)) {
        bodyParts.push(`## Related\n${formattedLinks}`);
      }
    }

    const rawBody = guard(bodyParts.join("\n\n"));
    // Check the entire request before publishing a note or any of its facts.
    const facts = (opts.facts ?? []).map((item) => ({
      entity: typeof item === "string" ? (project ?? title.slice(0, 32)) : guard(item.entity),
      fact: guard(typeof item === "string" ? item : item.fact),
    }));

    const relPath =
      existing?.path ??
      routeNoteRelativePath({
        id,
        type,
        title,
        project,
        createdIso: nowIso,
      });

    const frontmatter: NoteFrontmatter = {
      id,
      title,
      type,
      status,
      project,
      tags: opts.tags ? normalizeTags(opts.tags.map(guard)) : existing?.tags ?? [],
      tldr: cleanTldr,
      created: existing?.createdAt ?? nowIso,
      updated: nowIso,
      author: guard(opts.author ?? "agent:mcp"),
      rev: existing ? existing.rev + 1 : 1,
      superseded_by: existing?.supersededBy ?? null,
      expires_at: opts.expiresAt === undefined ? existing?.expiresAt ?? null : opts.expiresAt,
    };

    const parsed = this.persistNote(existing, relPath, frontmatter, rawBody);
    for (const fact of facts) {
      this.addFact({ ...fact, project, sourceNote: id });
    }

    if (id !== "idx-master") {
      this.maybeRegenerateMasterIndex();
    }

    const tokenCount = parsed.tokenCount;
    recordTelemetry(this.vdb.db, {
      tool: "vault_write",
      agent: frontmatter.author,
      tokensServed: 35,
      baselineTokens: tokenCount,
      latencyMs: performance.now() - start,
    });

    this.resolvePendingNoteRefresh(id, "Refreshed via vault_write");

    this.cognition.recordActivation(
      this.vdb,
      [id],
      1.3,
      () => setImmediate(() => { try { runSleepConsolidation(this, { trigger: "auto" }); } catch {} }),
    );

    return {
      id,
      path: parsed.relativePath,
      rev: parsed.frontmatter.rev,
      tokenCount,
      created: !existing,
      warnings,
    };
  }

  patch(opts: {
    id: string;
    op: PatchOp;
    expectedRev?: number;
    target?: string;
    content?: string;
    meta?: Partial<{
      title: string;
      status: NoteStatus;
      project: string | null;
      tags: string[];
      tldr: string;
      expiresAt: string | null;
    }>;
    supersededBy?: string;
    author?: string;
  }): WriteResult & { op: PatchOp } {
    const start = performance.now();
    const existing = getNoteByIdOrPath(this.vdb.db, opts.id);
    if (!existing) {
      throw new Error(`Note not found: "${opts.id}"`);
    }
    if (opts.expectedRev !== undefined && opts.expectedRev !== existing.rev) {
      throw new ConflictError(existing.id, opts.expectedRev, existing.rev);
    }

    const absPath = assertInsideVault(this.config.vaultRoot, existing.path);
    const raw = fs.readFileSync(absPath, "utf8");
    const parsed = parseMarkdownNote(existing.path, raw, existing.createdAt);
    const fm: NoteFrontmatter = { ...parsed.frontmatter };
    let nextBody = parsed.body;
    const warnings: string[] = [];
    const guard = this.writeGuard(warnings);

    if (opts.content === undefined &&
        (opts.op === "upsert_section" || opts.op === "append_section" || opts.op === "replace_block")) {
      throw new Error(`vault_patch(op="${opts.op}") requires content. Use an explicit empty string for deletion.`);
    }
    if (opts.op === "upsert_section" || opts.op === "append_section") {
      if (!opts.target) throw new Error(`vault_patch(op="${opts.op}") requires target heading.`);
      const edit = opts.op === "upsert_section" ? upsertSectionInBody : appendToSectionInBody;
      nextBody = edit(nextBody, guard(opts.target), guard(opts.content ?? "")).body;
    } else if (opts.op === "replace_block") {
      if (!opts.target) throw new Error(`vault_patch(op="replace_block") requires exact target block.`);
      nextBody = replaceBlockInBody(nextBody, opts.target, guard(opts.content ?? ""));
    } else if (opts.op === "update_meta") {
      if (opts.meta?.title !== undefined) {
        fm.title = guard(opts.meta.title.trim());
        if (!fm.title) throw new Error("A non-empty title is required.");
      }
      if (opts.meta?.status) fm.status = opts.meta.status;
      if (opts.meta?.project !== undefined) {
        fm.project = opts.meta.project ? slugify(guard(opts.meta.project), 48) : null;
      }
      if (opts.meta?.tags) {
        fm.tags = normalizeTags(opts.meta.tags.map(guard));
      }
      if (opts.meta?.tldr) {
        fm.tldr = guard(opts.meta.tldr.trim()).slice(0, 200);
      }
      if (opts.meta?.expiresAt !== undefined) {
        fm.expires_at = opts.meta.expiresAt;
      }
    } else if (opts.op === "supersede") {
      const replacementId = opts.supersededBy ?? opts.target;
      if (!replacementId) {
        throw new Error(`vault_patch(op="supersede") requires supersededBy (or target) note ID.`);
      }
      fm.status = "superseded";
      fm.superseded_by = guard(replacementId).replace(/^\[\[|\]\]$/g, "").trim();
      nextBody = appendToSectionInBody(
        nextBody,
        "Superseded Notice",
        `- Superseded on ${new Date().toISOString().slice(0, 10)} by [[${fm.superseded_by}]].`,
      ).body;
    }

    fm.updated = new Date().toISOString();
    if (opts.author) fm.author = guard(opts.author);

    const updated = this.persistNote(existing, existing.path, fm, nextBody);
    if (existing.id !== "idx-master") {
      this.maybeRegenerateMasterIndex();
    }

    const fullTokens = updated.tokenCount;
    const patchTokens = estimateTokens(opts.content ?? JSON.stringify(opts.meta ?? {}));
    recordTelemetry(this.vdb.db, {
      tool: "vault_patch",
      agent: fm.author,
      tokensServed: patchTokens + 25,
      baselineTokens: Math.max(fullTokens, patchTokens + 25),
      latencyMs: performance.now() - start,
    });

    if (opts.op !== "supersede") {
      this.resolvePendingNoteRefresh(existing.id, `Refreshed via vault_patch(${opts.op})`);
    }

    this.cognition.recordActivation(
      this.vdb,
      [existing.id],
      1.2,
      () => setImmediate(() => { try { runSleepConsolidation(this, { trigger: "auto" }); } catch {} }),
    );

    return {
      id: existing.id,
      path: existing.path,
      rev: updated.frontmatter.rev,
      tokenCount: fullTokens,
      created: false,
      warnings,
      op: opts.op,
    };
  }

  getRefreshRequests(opts?: {
    project?: string;
    staleDays?: number;
    codeStaleHours?: number;
    limit?: number;
  }): RefreshRequestItem[] {
    return collectRefreshRequests(this.vdb.db, opts);
  }

  private resolvePendingNoteRefresh(noteId: string, reason: string): void {
    try {
      const latest = this.vdb.db
        .prepare(
          `SELECT status FROM unresolved_verifications
           WHERE target_type = 'note' AND target_id = ?
           ORDER BY checked_at DESC, id DESC LIMIT 1`,
        )
        .get(noteId) as { status?: string } | undefined;
      if (latest?.status && latest.status !== "verified") {
        resolveRefreshTarget(this.vdb.db, "note", noteId, reason);
      }
    } catch {
      // non-fatal verification resolution
    }
  }

  graph(opts: {
    id?: string;
    project?: string;
    hops?: 1 | 2;
    direction?: "both" | "in" | "out";
    maxNodes?: number;
    allowCrossProject?: boolean;
    maxEdgesVisited?: number;
  }): GraphNeighborhood {
    return queryKnowledgeGraph(this.vdb.db, opts);
  }

  getStats(project?: string): VaultStats {
    const normProject = normalizeProjectSlug(project);
    const rawNotes = listAllNotes(this.vdb.db, { includeArchived: true });
    const allNotes = normProject
      ? rawNotes.filter(
          (n) =>
            n.id !== "idx-master" &&
            n.id !== "idx-facts" &&
            normalizeProjectSlug(n.project) === normProject,
        )
      : rawNotes;
    const activeNotes = allNotes.filter((n) => !n.isArchived);
    const archivedNotes = allNotes.length - activeNotes.length;

    let sectionCount: number;
    let edgeCount: number;
    let danglingLinkCount: number;
    if (normProject) {
      const idsJson = JSON.stringify(allNotes.map((n) => n.id));
      const secRow = this.vdb.db
        .prepare("SELECT COUNT(*) AS c FROM sections WHERE note_id IN (SELECT value FROM json_each(?))")
        .get(idsJson) as { c: number };
      const edgeRow = this.vdb.db
        .prepare("SELECT COUNT(*) AS c FROM links WHERE source_id IN (SELECT value FROM json_each(?))")
        .get(idsJson) as { c: number };
      const danglingRow = this.vdb.db
        .prepare("SELECT COUNT(*) AS c FROM links WHERE source_id IN (SELECT value FROM json_each(?)) AND target_id IS NULL")
        .get(idsJson) as { c: number };
      sectionCount = Number(secRow.c ?? 0);
      edgeCount = Number(edgeRow.c ?? 0);
      danglingLinkCount = Number(danglingRow.c ?? 0);
    } else {
      const secRow = this.vdb.db
        .prepare("SELECT COUNT(*) AS c FROM sections")
        .get() as { c: number };
      const edgeRow = this.vdb.db
        .prepare("SELECT COUNT(*) AS c FROM links")
        .get() as { c: number };
      const danglingRow = this.vdb.db
        .prepare("SELECT COUNT(*) AS c FROM links WHERE target_id IS NULL")
        .get() as { c: number };
      sectionCount = Number(secRow.c ?? 0);
      edgeCount = Number(edgeRow.c ?? 0);
      danglingLinkCount = Number(danglingRow.c ?? 0);
    }

    const projMap = new Map<string, { count: number; latest: string; checkpoints: number }>();
    for (const n of activeNotes) {
      const key = normProject ?? n.project;
      if (!key) continue;
      const cur = projMap.get(key) ?? { count: 0, latest: "", checkpoints: 0 };
      cur.count++;
      if (n.updatedAt > cur.latest) cur.latest = n.updatedAt;
      if (n.type === "checkpoint") cur.checkpoints++;
      projMap.set(key, cur);
    }

    const dbSizeBytes =
      this.config.dbPath !== ":memory:" && fs.existsSync(this.config.dbPath)
        ? fs.statSync(this.config.dbPath).size
        : 0;

    return {
      project: normProject,
      vaultRoot: this.config.vaultRoot,
      dbPath: this.config.dbPath,
      dbSizeBytes,
      activeNotes: activeNotes.length,
      archivedNotes,
      sectionCount,
      edgeCount,
      danglingLinkCount,
      projects: Array.from(projMap.entries())
        .map(([name, v]) => ({
          name,
          noteCount: v.count,
          latestUpdated: v.latest,
          checkpointCount: v.checkpoints,
        }))
        .sort((a, b) => b.latestUpdated.localeCompare(a.latestUpdated)),
      telemetry: getTelemetrySummary(this.vdb.db, 30),
    };
  }

  archiveNote(id: string): { id: string; oldPath: string; newPath: string } {
    const note = getNoteByIdOrPath(this.vdb.db, id);
    if (!note) throw new Error(`Note not found: "${id}"`);
    if (note.path.startsWith("99_ARCHIVE/")) return { id: note.id, oldPath: note.path, newPath: note.path };

    const oldAbs = assertInsideVault(this.config.vaultRoot, note.path);
    const subdir = note.type === "checkpoint" ? "sessions" : "superseded";
    const { name, ext } = path.posix.parse(note.path);
    const base = path.posix.join("99_ARCHIVE", subdir, name);
    let newRel = base + ext;
    let suffix = 2;
    while (
      fs.existsSync(assertInsideVault(this.config.vaultRoot, newRel)) ||
      getNoteByIdOrPath(this.vdb.db, newRel)
    ) {
      newRel = `${base}-${suffix++}${ext}`;
    }

    const raw = fs.readFileSync(oldAbs, "utf8");
    const parsed = parseMarkdownNote(note.path, raw, note.createdAt);
    this.persistNote(note, newRel, {
      ...parsed.frontmatter,
      status: "archived",
      updated: new Date().toISOString(),
    }, parsed.body);

    return { id: note.id, oldPath: note.path, newPath: newRel };
  }

  maintain(opts: {
    action: MaintainAction;
    project?: string;
    noteId?: string;
    olderThanDays?: number;
    dryRun?: boolean;
  }): Record<string, unknown> {
    const dryRun = opts.dryRun ?? false;

    if (opts.action === "stats") {
      return this.getStats(opts.project) as unknown as Record<string, unknown>;
    }

    if (opts.action === "reindex") {
      if (dryRun) {
        return { action: "reindex", dryRun, scanned: walkVaultMarkdownFiles(this.config.vaultRoot).length };
      }
      const stats = this.reindex(true);
      return { action: "reindex", ...stats };
    }

    if (opts.action === "archive") {
      if (!opts.noteId) throw new Error(`vault_maintain(action="archive") requires note_id.`);
      if (dryRun) {
        const note = getNoteByIdOrPath(this.vdb.db, opts.noteId);
        return { action: "archive", dryRun: true, candidate: note?.id ?? null };
      }
      const res = this.archiveNote(opts.noteId);
      if (this.config.autoRegenIndex) this.regenerateMasterIndex();
      return { action: "archive", ...res };
    }

    if (opts.action === "lint") {
      const normProject = normalizeProjectSlug(opts.project);
      const graph = this.graph({ project: opts.project, maxNodes: 100 });
      const nowMs = Date.now();
      const staleCutoffMs = nowMs - this.config.compactAfterDays * 86_400_000;
      const active = listAllNotes(this.vdb.db, { project: opts.project, includeArchived: false });
      const staleCheckpoints = active
        .filter((n) => n.type === "checkpoint" && Date.parse(n.updatedAt) < staleCutoffMs)
        .map((n) => n.id);
      const expiredNotes = active
        .filter((n) => n.expiresAt && Date.parse(n.expiresAt) < nowMs)
        .map((n) => n.id);

      return {
        action: "lint",
        ...(normProject ? { project: normProject } : {}),
        danglingLinks: graph.danglingLinks,
        orphanNotes: graph.orphanIds,
        staleCheckpoints,
        expiredNotes,
      };
    }

    if (opts.action === "compact_sessions") {
      const days = opts.olderThanDays ?? this.config.compactAfterDays;
      const cutoffMs = Date.now() - days * 86_400_000;
      const candidates = listAllNotes(this.vdb.db, {
        project: opts.project,
        type: "checkpoint",
        includeArchived: false,
      }).filter((n) => Date.parse(n.updatedAt) <= cutoffMs);

      if (candidates.length === 0 || dryRun) {
        return {
          action: "compact_sessions",
          dryRun,
          olderThanDays: days,
          matchedCount: candidates.length,
          candidates: candidates.map((c) => ({
            id: c.id,
            title: c.title,
            updatedAt: c.updatedAt,
            tokens: c.tokenCount,
          })),
        };
      }

      const groups = new Map<string | null, NoteRecord[]>();
      for (const note of candidates) {
        const group = groups.get(note.project) ?? [];
        group.push(note);
        groups.set(note.project, group);
      }
      const rollupIds: string[] = [];
      let rollupTokens = 0;
      for (const [rollupProject, group] of groups) {
        const bullets = group.map(
          (c) => `- **${c.updatedAt.slice(0, 10)} [${c.id}] ${c.title}**: ${c.tldr}`,
        );
        const rollupId = rollupProject
          ? `sum-${rollupProject}-rollup`
          : `sum-sessions-${new Date().toISOString().slice(0, 7)}`;

        const existingRollup = getNoteByIdOrPath(this.vdb.db, rollupId);
        const sectionHeading = `Compacted ${new Date().toISOString().slice(0, 10)}`;

        if (existingRollup) {
          if (existingRollup.project !== rollupProject || existingRollup.type !== "summary" ||
              existingRollup.isArchived || !existingRollup.tags.includes("rollup")) {
            throw new Error(`Cannot compact into unrelated or archived note "${rollupId}".`);
          }
          this.patch({
            id: existingRollup.id,
            op: "append_section",
            target: sectionHeading,
            content: bullets.join("\n"),
            author: "system:compactor",
          });
        } else {
          this.write({
            id: rollupId,
            title: rollupProject
              ? `${rollupProject} — Session Rollup`
              : `Session Rollup (${new Date().toISOString().slice(0, 7)})`,
            type: "summary",
            status: "active",
            project: rollupProject,
            tags: ["rollup", "compacted", ...(rollupProject ? [rollupProject] : [])],
            tldr: `Compacted digest of ${group.length} historical session checkpoints.`,
            summary: bullets.slice(0, 5),
            body: `## ${sectionHeading}\n${bullets.join("\n")}`,
            author: "system:compactor",
            force: true,
          });
        }

        rollupIds.push(rollupId);
        rollupTokens += getNoteByIdOrPath(this.vdb.db, rollupId)?.tokenCount ?? 0;
      }

      const archived: string[] = [];
      for (const c of candidates) {
        this.archiveNote(c.id);
        archived.push(c.id);
      }
      if (this.config.autoRegenIndex) this.regenerateMasterIndex();

      const beforeTokens = candidates.reduce((s, c) => s + c.tokenCount, 0);
      return {
        action: "compact_sessions",
        dryRun: false,
        ...(rollupIds.length === 1 ? { rollupId: rollupIds[0] } : { rollupIds }),
        archivedIds: archived,
        tokensBefore: beforeTokens,
        rollupTokens,
      };
    }

    throw new Error(`Unknown maintain action: ${String(opts.action)}`);
  }

  evolve(opts?: { trigger?: string; promoteLinks?: boolean }) {
    return runSleepConsolidation(this, opts);
  }

  getEvolutionStatus() {
    return getBrainEvolutionStatus(this.vdb.db);
  }

  getSynapses(minWeight = 0.2, limit = 120) {
    return listActiveSynapses(this.vdb.db, minWeight, limit);
  }

  spreadActivate(
    seedIds: string[],
    opts?: {
      hops?: 1 | 2;
      limit?: number;
      project?: string;
      allowCrossProject?: boolean;
      maxEdgesVisited?: number;
    },
  ) {
    return spreadActivation(this.vdb.db, seedIds, opts);
  }

  close(): void {
    this.vdb.close();
  }
}
