import fs from "node:fs";
import path from "node:path";
import { DEFAULT_CONFIG_TOML, loadVaultConfig } from "../core/config.js";
import { atomicWriteFileSync, toPosixRelPath } from "../core/fs-atomic.js";
import {
  appendToSectionInBody,
  generateNoteId,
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
import { VaultDatabase } from "./db.js";
import {
  CognitiveTracker,
  getBrainEvolutionStatus,
  getMemoryStateMap,
  listActiveSynapses,
  runSleepConsolidation,
  spreadActivation,
} from "./cognition.js";
import { EmbeddingStore } from "./embeddings.js";
import {
  buildAuthoritativeDeliverySummary,
  invalidateAtomicFact,
  listFacts,
  upsertAtomicFact,
} from "./facts.js";
import { queryKnowledgeGraph, type GraphNeighborhood } from "./graph.js";
import {
  indexSingleFile,
  reindexVault,
  removeFileFromIndex,
  type ReindexStats,
} from "./indexer.js";
import {
  findNearDuplicateNote,
  getNoteByIdOrPath,
  getNoteSections,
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
  tokensServed: number;
  baselineTokens: number;
  truncated: boolean;
}

export interface ReadResult {
  status: "ok" | "not_modified";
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
      removeFileFromIndex(this.vdb, this.config.vaultRoot, absPath);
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
    const budget = Math.max(150, opts.budgetTokens ?? this.config.defaultBriefTokens);
    const normProject = normalizeProjectSlug(opts.project) ?? undefined;
    const excludeSet = new Set(opts.excludeIds ?? []);
    excludeSet.add("idx-master");

    const scopeLabel = normProject
      ? `project:${normProject}`
      : opts.topic
        ? `topic:${opts.topic}`
        : "vault:global";

    const picked: NoteRecord[] = [];
    const seen = new Set<string>(excludeSet);

    const addCandidate = (n: NoteRecord | undefined) => {
      if (!n || seen.has(n.id) || n.isArchived || n.status === "superseded") return;
      seen.add(n.id);
      picked.push(n);
    };

    const activeNotes = listAllNotes(this.vdb.db, {
      project: normProject,
      includeArchived: false,
    }).filter((n) => n.status !== "superseded");

    // 0. Always-on Letta-style pinned core notes first
    const pinnedRows = this.vdb.db
      .prepare(
        normProject
          ? "SELECT note_id FROM pins WHERE LOWER(project) = LOWER(?) OR project IS NULL ORDER BY pinned_at DESC"
          : "SELECT note_id FROM pins ORDER BY pinned_at DESC",
      )
      .all(...(normProject ? [normProject] : [])) as Array<{ note_id: string }>;
    for (const pr of pinnedRows) {
      const pn = getNoteByIdOrPath(this.vdb.db, pr.note_id) ?? undefined;
      if (pn && (!normProject || normalizeProjectSlug(pn.project) === normProject || pn.project === null)) {
        addCandidate(pn);
      }
    }

    // 1. Project overview first
    addCandidate(activeNotes.find((n) => n.type === "project"));

    // 2. Latest checkpoint
    const checkpoints = activeNotes
      .filter((n) => n.type === "checkpoint")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    addCandidate(checkpoints[0]);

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
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 4);
    for (const d of decisions) addCandidate(d);

    // 4b. Active bi-temporal atomic facts (ultra-dense ~10 tok/fact recall)
    const activeFacts = listFacts(this.vdb.db, {
      project: opts.project,
      query: opts.topic,
      limit: 8,
    });
    const fallbackFacts =
      activeFacts.length > 0
        ? activeFacts
        : listFacts(this.vdb.db, { project: opts.project, limit: 6 });

    // 5. Fill remaining high-value evergreen / long-term / recent notes (demoting dormant noise)
    const memMap = getMemoryStateMap(this.vdb.db);
    const remaining = activeNotes
      .filter((n) => !seen.has(n.id))
      .sort((a, b) => {
        const scoreOf = (n: NoteRecord) => {
          const m = memMap.get(n.id);
          const tierW = m?.memoryTier === "long_term" ? 3 : m?.memoryTier === "dormant" ? -2 : 1;
          return tierW + (n.status === "evergreen" ? 1.5 : 0);
        };
        const diff = scoreOf(b) - scoreOf(a);
        if (diff !== 0) return diff;
        return b.updatedAt.localeCompare(a.updatedAt);
      })
      .slice(0, 6);
    for (const n of remaining) addCandidate(n);

    // 6. Spreading Activation: pull up to 2 learned Hebbian associations within project scope
    if (picked.length > 0) {
      const assoc = spreadActivation(
        this.vdb.db,
        picked.slice(0, 3).map((n) => n.id),
        { hops: 1, limit: 3, project: normProject, allowCrossProject: !normProject },
      );
      for (const a of assoc) {
        if (a.via.startsWith("synapse(") && !seen.has(a.noteId)) {
          addCandidate(getNoteByIdOrPath(this.vdb.db, a.noteId) ?? undefined);
        }
      }
    }

    const baselineTokens = picked.reduce((acc, n) => acc + n.tokenCount, 0);

    if (picked.length === 0) {
      const emptyMsg = `BRIEF ${scopeLabel} | 0 active notes found. Use vault_write() to record project overview, decisions, or checkpoints.`;
      const served = estimateTokens(emptyMsg);
      recordTelemetry(this.vdb.db, {
        tool: "vault_brief",
        agent: opts.agent,
        tokensServed: served,
        baselineTokens: served,
        latencyMs: performance.now() - start,
      });
      return {
        scope: scopeLabel,
        text: emptyMsg,
        includedIds: [],
        tokensServed: served,
        baselineTokens: served,
        truncated: false,
      };
    }

    const lines: string[] = [
      `BRIEF ${scopeLabel} | notes:${picked.length} | facts:${fallbackFacts.length} | raw_baseline:~${baselineTokens}t`,
    ];

    if (fallbackFacts.length > 0) {
      const deliveryTruth = buildAuthoritativeDeliverySummary(fallbackFacts);
      if (deliveryTruth.lines.length > 0) {
        lines.push("DELIVERY TRUTH (authoritative commit-pinned facts):");
        lines.push(...deliveryTruth.lines);
      }
      lines.push("FACTS (active):");
      for (const f of fallbackFacts) {
        const metaTag = [
          f.stage && f.stage !== "general" ? f.stage : "",
          f.commitSha ? `@${f.commitSha.slice(0, 7)}` : "",
        ]
          .filter(Boolean)
          .join("|");
        lines.push(`- [${f.id}]${metaTag ? ` (${metaTag})` : ""} ${f.entity}: ${f.fact}`);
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
      if (i < 2 && (n.type === "project" || n.type === "checkpoint" || n.type === "summary")) {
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

    // Record organic Hebbian activation across hydrated memories (skip when learn=false for audits)
    if (opts.learn !== false && opts.agent !== "web-ui" && picked.length > 0) {
      this.cognition.recordActivation(
        this.vdb,
        picked.slice(0, 4).map((n) => n.id),
        0.75,
        () => setImmediate(() => { try { runSleepConsolidation(this, { trigger: "auto" }); } catch {} }),
      );
    }

    return {
      scope: scopeLabel,
      text: bounded.text,
      includedIds: picked.map((n) => n.id),
      tokensServed: bounded.keptTokens,
      baselineTokens,
      truncated: bounded.truncated,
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
    const maxTokens = Math.max(120, opts.maxTokens ?? this.config.defaultSearchTokens);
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

    if (res.hits.length === 0) {
      lines.push("No matching notes. Try broader terms, mode=\"tags\", or include_archived=true.");
    } else {
      res.hits.forEach((hit, idx) => {
        const n = hit.note;
        const tags = n.tags.length > 0 ? ` [${n.tags.slice(0, 4).join(",")}]` : "";
        lines.push(
          `${idx + 1}. [${n.id}] ${n.title} (${n.type}|${n.status}|~${n.tokenCount}t|rev:${n.rev}|s:${hit.score})${tags}`,
        );
        lines.push(`   tldr: ${n.tldr}`);
        if (depth === "snippets" && hit.snippet && hit.snippet !== n.tldr) {
          lines.push(`   hit: ${hit.snippet}`);
        }
      });
      lines.push(`NEXT: vault_read(id, level="summary") or vault_read(id, level="section", sections=["..."])`);
    }

    const bounded = truncateToTokenBudget(
      lines.join("\n"),
      maxTokens,
      "narrow query or lower limit",
    );

    recordTelemetry(this.vdb.db, {
      tool: "vault_search",
      agent: opts.agent,
      tokensServed: bounded.keptTokens,
      baselineTokens: Math.max(baselineTokens, bounded.keptTokens),
      latencyMs: performance.now() - start,
    });

    return {
      text: bounded.text,
      hits: res.hits,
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
    const maxTokens = Math.max(120, opts.maxTokens ?? this.config.defaultSearchTokens);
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
      await this.embeddings.syncMissing(this.vdb);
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
    for (const q of queryList) {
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
        const ftsWeight = mode === "semantic" && useVectors ? 0.45 : 1.0;
        const contrib = ftsWeight * (normBm25 * 0.65 + lex * 0.3 + rrf * 6.0);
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
        project: normProject,
        type: opts.type,
        status: opts.status,
        includeArchived: opts.includeArchived,
        includeSuperseded: opts.includeSuperseded,
        excludeIds: excludeSet,
        limit: Math.max(20, limit * 2),
        minSimilarity: mode === "semantic" ? 0.16 : 0.24,
      });

      vecHits.forEach((vh, idx) => {
        const note = getNoteByIdOrPath(this.vdb.db, vh.noteId);
        if (!note || !matchesNoteFilters(note, filterOpts)) return;
        const lex = lexicalCoverage(note);
        const vecWeight = mode === "semantic" ? 0.9 : 0.42;
        const vecContrib = vecWeight * (vh.similarity * 0.55 + lex * 0.25 + (1.0 / (RRF_K + idx + 1)) * 4.0);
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
    const seeds = directCandidates.slice(0, 3);
    let edgesVisited = 0;
    const MAX_EXPANSION_EDGES = 60;

    for (const seed of seeds) {
      if (edgesVisited >= MAX_EXPANSION_EDGES) break;
      const neighbors = this.vdb.db
        .prepare(
          `SELECT target_id AS nid FROM links WHERE source_id = ? AND target_id IS NOT NULL
           UNION
           SELECT source_id AS nid FROM links WHERE target_id = ?`,
        )
        .all(seed.note.id, seed.note.id) as Array<{ nid: string }>;

      for (const nb of neighbors) {
        if (++edgesVisited > MAX_EXPANSION_EDGES) break;
        const cur = fused.get(nb.nid);
        if (cur) {
          // Small tie-breaker boost only; never lets a weak match overtake a much stronger direct hit
          cur.graphBoost = Math.min(0.08, cur.graphBoost + seed.directScore * 0.05);
        } else {
          const nbNote = getNoteByIdOrPath(this.vdb.db, nb.nid);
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

    if (ranked.length === 0) {
      lines.push("No matching notes. Try broader terms or include_archived=true.");
    } else {
      ranked.forEach((hit, idx) => {
        const n = hit.note;
        const tags = n.tags.length > 0 ? ` [${n.tags.slice(0, 4).join(",")}]` : "";
        lines.push(
          `${idx + 1}. [${n.id}] ${n.title} (${n.type}|~${n.tokenCount}t|rev:${n.rev}|${hit.matchSource}:${hit.score})${tags}`,
        );
        lines.push(`   tldr: ${n.tldr}`);
        if (depth === "snippets" && hit.snippet && hit.snippet !== n.tldr) {
          lines.push(`   hit: ${hit.snippet}`);
        }
      });
      lines.push(`NEXT: vault_read(id, level="summary") or vault_read(ids=[...], level="summary")`);
    }

    const bounded = truncateToTokenBudget(lines.join("\n"), maxTokens, "narrow query or lower limit");
    recordTelemetry(this.vdb.db, {
      tool: "vault_search",
      agent: opts.agent,
      tokensServed: bounded.keptTokens,
      baselineTokens: Math.max(baselineTokens, bounded.keptTokens),
      latencyMs: performance.now() - start,
    });

    return {
      text: bounded.text,
      hits: ranked,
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
    });
    const base = this.brief(opts);
    const missingFromBase = hybridRes.hits.filter((h) => !base.includedIds.includes(h.note.id));
    if (missingFromBase.length === 0) return base;

    const extra = missingFromBase
      .slice(0, 3)
      .map(
        (h) =>
          `- [${h.note.id}] ${h.note.title} (${h.matchSource}|~${h.note.tokenCount}t|rev:${h.note.rev}) — ${h.note.tldr}`,
      )
      .join("\n");
    const merged = `${base.text}\n\nSEMANTIC/GRAPH MATCHES:\n${extra}`;
    const budget = Math.max(150, opts.budgetTokens ?? this.config.defaultBriefTokens);
    const bounded = truncateToTokenBudget(merged, budget, "call vault_read(id, level='summary')");
    return {
      ...base,
      text: bounded.text,
      includedIds: [...base.includedIds, ...missingFromBase.map((h) => h.note.id)],
      tokensServed: bounded.keptTokens,
      baselineTokens: base.baselineTokens + missingFromBase.reduce((s, h) => s + h.note.tokenCount, 0),
      truncated: bounded.truncated,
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
    return upsertAtomicFact(this.vdb, this.config.vaultRoot, opts);
  }

  invalidateFact(factId: string, supersededBy?: string): boolean {
    return invalidateAtomicFact(this.vdb, this.config.vaultRoot, factId, supersededBy);
  }

  listFacts(opts?: { project?: string | null; entity?: string; query?: string; includeExpired?: boolean; limit?: number }): FactRecord[] {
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
      throw new Error(`Note not found: "${opts.id}". Use vault_search() to find valid note IDs.`);
    }

    const level: ReadLevel = opts.level ?? (opts.sections || opts.lineRange ? "section" : "summary");
    const maxTokens = Math.max(100, opts.maxTokens ?? this.config.defaultReadTokens);

    // 304 Delta cache short-circuit
    if (opts.ifChangedSinceRev !== undefined && opts.ifChangedSinceRev >= note.rev) {
      const msg = `304 UNCHANGED [${note.id}] rev:${note.rev}`;
      const served = estimateTokens(msg);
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
        note,
        level,
        sections: [],
        linksOut: [],
        linksIn: [],
        content: msg,
        tokensServed: served,
        baselineTokens: note.tokenCount,
        truncated: false,
      };
    }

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
          blocks.push(`LINES ${s}-${e}:`);
          blocks.push(allLines.slice(s - 1, e).join("\n"));
        } else if (opts.sections && opts.sections.length > 0) {
          const wanted = opts.sections.map((s) =>
            s.replace(/^#{1,6}\s+/, "").trim().toLowerCase(),
          );
          const matched = parsed.sections.filter((sec) =>
            wanted.some(
              (w) =>
                sec.heading.toLowerCase() === w ||
                sec.headingPath.toLowerCase() === w ||
                sec.heading.toLowerCase().includes(w),
            ),
          );
          if (matched.length === 0) {
            blocks.push(
              `No sections matched [${opts.sections.join(", ")}]. Available: ${parsed.sections.map((s) => s.heading).join(", ")}`,
            );
          } else {
            for (const sec of matched) {
              blocks.push(
                `\n--- ${sec.headingPath} (L${sec.startLine}-${sec.endLine}, ~${sec.tokenCount}t) ---`,
              );
              blocks.push(sec.body);
            }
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

    if (opts.learn !== false && opts.agent !== "web-ui") {
      this.cognition.recordActivation(
        this.vdb,
        [note.id],
        level === "section" || level === "full" ? 1.25 : 0.85,
        () => setImmediate(() => { try { runSleepConsolidation(this, { trigger: "auto" }); } catch {} }),
      );
    }

    return {
      status: "ok",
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
    const type: NoteType = opts.type ?? "note";
    const status: NoteStatus = opts.status ?? (type === "concept" ? "evergreen" : "active");
    const project = opts.project ? slugify(opts.project, 48) : null;
    const autoTldr =
      opts.tldr?.trim() ||
      opts.summary?.[0]?.replace(/^[-*]\s*/, "").trim() ||
      opts.body
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.length >= 12 && !l.startsWith("#") && !l.startsWith("```")) ||
      opts.title.trim();
    const cleanTldr = autoTldr.slice(0, 200);
    const nowIso = new Date().toISOString();
    const warnings: string[] = [];

    // Resolve existing or create fresh unique ID
    const existing = opts.id ? getNoteByIdOrPath(this.vdb.db, opts.id) : null;
    if (!existing && !opts.force) {
      const dup = findNearDuplicateNote(
        this.vdb.db,
        opts.title,
        cleanTldr,
        this.config.nearDuplicateThreshold,
      );
      if (dup) {
        throw new DuplicateNoteError(dup.note.id, dup.note.title, dup.similarity);
      }
    }

    let id = existing?.id ?? opts.id?.trim();
    if (!id) {
      let candidate = generateNoteId(type, opts.title);
      let attempt = 2;
      while (getNoteByIdOrPath(this.vdb.db, candidate)) {
        candidate = generateNoteId(type, opts.title, String(attempt++));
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

    const rawBody = bodyParts.join("\n\n");

    // Pre-write secret guard across title + tldr + body
    const guardBody = applySecretPolicy(rawBody, this.config.secretPolicy);
    const guardTldr = applySecretPolicy(cleanTldr, this.config.secretPolicy);
    if (guardBody.findings.length > 0 || guardTldr.findings.length > 0) {
      warnings.push(
        `Secret guard (${this.config.secretPolicy}): ${guardBody.findings.length + guardTldr.findings.length} finding(s) handled.`,
      );
    }

    const relPath =
      existing?.path ??
      routeNoteRelativePath({
        id,
        type,
        title: opts.title,
        project,
        createdIso: nowIso,
      });

    const absPath = assertInsideVault(this.config.vaultRoot, relPath);

    const frontmatter: NoteFrontmatter = {
      id,
      title: opts.title.trim(),
      type,
      status,
      project,
      tags: Array.from(
        new Set((opts.tags ?? []).map((t) => t.trim().toLowerCase().replace(/^#/, "")).filter(Boolean)),
      ),
      tldr: guardTldr.content,
      created: existing?.createdAt ?? nowIso,
      updated: nowIso,
      author: opts.author ?? "agent:mcp",
      rev: existing ? existing.rev + 1 : 1,
      superseded_by: existing?.supersededBy ?? null,
      expires_at: opts.expiresAt ?? existing?.expiresAt ?? null,
    };

    const fullMarkdown = serializeNote(frontmatter, guardBody.content);
    atomicWriteFileSync(absPath, fullMarkdown);
    const parsed = indexSingleFile(this.vdb, this.config.vaultRoot, absPath);
    try {
      this.vdb.db
        .prepare(
          "INSERT OR REPLACE INTO note_revisions (note_id, rev, content, author, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(id, frontmatter.rev, fullMarkdown, frontmatter.author, nowIso);
    } catch {
      // non-fatal revision snapshot
    }

    if (opts.facts && opts.facts.length > 0) {
      for (const item of opts.facts) {
        const entity = typeof item === "string" ? (project ?? opts.title.slice(0, 32)) : item.entity;
        const factText = typeof item === "string" ? item : item.fact;
        const guardedFact = applySecretPolicy(factText, this.config.secretPolicy).content;
        this.addFact({ entity, fact: guardedFact, project, sourceNote: id });
      }
    }

    if (id !== "idx-master") {
      this.maybeRegenerateMasterIndex();
    }

    const tokenCount = parsed?.tokenCount ?? estimateTokens(fullMarkdown);
    recordTelemetry(this.vdb.db, {
      tool: "vault_write",
      agent: opts.author,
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
      path: toPosixRelPath(this.config.vaultRoot, absPath),
      rev: frontmatter.rev,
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
    const parsed = parseMarkdownNote(existing.path, raw);
    const fm: NoteFrontmatter = { ...parsed.frontmatter };
    let nextBody = parsed.body;
    const warnings: string[] = [];

    if (opts.op === "upsert_section") {
      if (!opts.target) throw new Error(`vault_patch(op="upsert_section") requires target heading.`);
      const guard = applySecretPolicy(opts.content ?? "", this.config.secretPolicy);
      if (guard.findings.length > 0) warnings.push(`Secret guard handled ${guard.findings.length} match(es).`);
      nextBody = upsertSectionInBody(nextBody, opts.target, guard.content).body;
    } else if (opts.op === "append_section") {
      if (!opts.target) throw new Error(`vault_patch(op="append_section") requires target heading.`);
      const guard = applySecretPolicy(opts.content ?? "", this.config.secretPolicy);
      if (guard.findings.length > 0) warnings.push(`Secret guard handled ${guard.findings.length} match(es).`);
      nextBody = appendToSectionInBody(nextBody, opts.target, guard.content).body;
    } else if (opts.op === "replace_block") {
      if (!opts.target) throw new Error(`vault_patch(op="replace_block") requires exact target block.`);
      const guard = applySecretPolicy(opts.content ?? "", this.config.secretPolicy);
      if (guard.findings.length > 0) warnings.push(`Secret guard handled ${guard.findings.length} match(es).`);
      nextBody = replaceBlockInBody(nextBody, opts.target, guard.content);
    } else if (opts.op === "update_meta") {
      if (opts.meta?.title) fm.title = opts.meta.title.trim();
      if (opts.meta?.status) fm.status = opts.meta.status;
      if (opts.meta?.project !== undefined) {
        fm.project = opts.meta.project ? slugify(opts.meta.project, 48) : null;
      }
      if (opts.meta?.tags) {
        fm.tags = Array.from(
          new Set(opts.meta.tags.map((t) => t.trim().toLowerCase().replace(/^#/, "")).filter(Boolean)),
        );
      }
      if (opts.meta?.tldr) {
        const g = applySecretPolicy(opts.meta.tldr.trim().slice(0, 200), this.config.secretPolicy);
        fm.tldr = g.content;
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
      fm.superseded_by = replacementId.replace(/^\[\[|\]\]$/g, "").trim();
      nextBody = appendToSectionInBody(
        nextBody,
        "Superseded Notice",
        `- Superseded on ${new Date().toISOString().slice(0, 10)} by [[${fm.superseded_by}]].`,
      ).body;
    }

    fm.rev = existing.rev + 1;
    fm.updated = new Date().toISOString();
    if (opts.author) fm.author = opts.author;

    const serialized = serializeNote(fm, nextBody);
    atomicWriteFileSync(absPath, serialized);
    const updated = indexSingleFile(this.vdb, this.config.vaultRoot, absPath);
    try {
      this.vdb.db
        .prepare(
          "INSERT OR REPLACE INTO note_revisions (note_id, rev, content, author, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(existing.id, fm.rev, serialized, fm.author, fm.updated);
    } catch {
      // non-fatal revision snapshot
    }

    if (existing.id !== "idx-master") {
      this.maybeRegenerateMasterIndex();
    }

    const fullTokens = updated?.tokenCount ?? estimateTokens(serialized);
    const patchTokens = estimateTokens(opts.content ?? JSON.stringify(opts.meta ?? {}));
    recordTelemetry(this.vdb.db, {
      tool: "vault_patch",
      agent: opts.author,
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
      rev: fm.rev,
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
          `SELECT status FROM verifications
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

  getStats(): VaultStats {
    const allNotes = listAllNotes(this.vdb.db, { includeArchived: true });
    const activeNotes = allNotes.filter((n) => !n.isArchived);
    const archivedNotes = allNotes.length - activeNotes.length;

    const secRow = this.vdb.db
      .prepare("SELECT COUNT(*) AS c FROM sections")
      .get() as { c: number };
    const edgeRow = this.vdb.db
      .prepare("SELECT COUNT(*) AS c FROM links")
      .get() as { c: number };
    const danglingRow = this.vdb.db
      .prepare("SELECT COUNT(*) AS c FROM links WHERE target_id IS NULL")
      .get() as { c: number };

    const projMap = new Map<string, { count: number; latest: string; checkpoints: number }>();
    for (const n of activeNotes) {
      if (!n.project) continue;
      const cur = projMap.get(n.project) ?? { count: 0, latest: "", checkpoints: 0 };
      cur.count++;
      if (n.updatedAt > cur.latest) cur.latest = n.updatedAt;
      if (n.type === "checkpoint") cur.checkpoints++;
      projMap.set(n.project, cur);
    }

    const dbSizeBytes =
      this.config.dbPath !== ":memory:" && fs.existsSync(this.config.dbPath)
        ? fs.statSync(this.config.dbPath).size
        : 0;

    return {
      vaultRoot: this.config.vaultRoot,
      dbPath: this.config.dbPath,
      dbSizeBytes,
      activeNotes: activeNotes.length,
      archivedNotes,
      sectionCount: Number(secRow.c ?? 0),
      edgeCount: Number(edgeRow.c ?? 0),
      danglingLinkCount: Number(danglingRow.c ?? 0),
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
    if (note.isArchived) return { id: note.id, oldPath: note.path, newPath: note.path };

    const oldAbs = assertInsideVault(this.config.vaultRoot, note.path);
    const subdir = note.type === "checkpoint" ? "sessions" : "superseded";
    const newRel = path.posix.join("99_ARCHIVE", subdir, path.posix.basename(note.path));
    const newAbs = assertInsideVault(this.config.vaultRoot, newRel);

    const raw = fs.readFileSync(oldAbs, "utf8");
    const parsed = parseMarkdownNote(note.path, raw);
    const fm: NoteFrontmatter = {
      ...parsed.frontmatter,
      status: "archived",
      updated: new Date().toISOString(),
      rev: parsed.frontmatter.rev + 1,
    };
    const nextContent = serializeNote(fm, parsed.body);

    atomicWriteFileSync(newAbs, nextContent);
    if (oldAbs !== newAbs && fs.existsSync(oldAbs)) {
      fs.unlinkSync(oldAbs);
    }
    removeFileFromIndex(this.vdb, this.config.vaultRoot, oldAbs);
    indexSingleFile(this.vdb, this.config.vaultRoot, newAbs);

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
      return this.getStats() as unknown as Record<string, unknown>;
    }

    if (opts.action === "reindex") {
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
      const graph = this.graph({ maxNodes: 100 });
      const nowMs = Date.now();
      const staleCutoffMs = nowMs - this.config.compactAfterDays * 86_400_000;
      const active = listAllNotes(this.vdb.db, { includeArchived: false });
      const staleCheckpoints = active
        .filter((n) => n.type === "checkpoint" && Date.parse(n.updatedAt) < staleCutoffMs)
        .map((n) => n.id);
      const expiredNotes = active
        .filter((n) => n.expiresAt && Date.parse(n.expiresAt) < nowMs)
        .map((n) => n.id);

      return {
        action: "lint",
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

      const bullets = candidates.map(
        (c) => `- **${c.updatedAt.slice(0, 10)} [${c.id}] ${c.title}**: ${c.tldr}`,
      );
      const rollupProject = opts.project ?? candidates[0]?.project ?? null;
      const rollupId = rollupProject
        ? `sum-${slugify(rollupProject, 28)}-rollup`
        : `sum-sessions-${new Date().toISOString().slice(0, 7)}`;

      const existingRollup = getNoteByIdOrPath(this.vdb.db, rollupId);
      const sectionHeading = `Compacted ${new Date().toISOString().slice(0, 10)}`;

      if (existingRollup) {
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
          tldr: `Compacted digest of ${candidates.length} historical session checkpoints.`,
          summary: bullets.slice(0, 5),
          body: `## ${sectionHeading}\n${bullets.join("\n")}`,
          author: "system:compactor",
          force: true,
        });
      }

      const archived: string[] = [];
      for (const c of candidates) {
        this.archiveNote(c.id);
        archived.push(c.id);
      }
      if (this.config.autoRegenIndex) this.regenerateMasterIndex();

      const beforeTokens = candidates.reduce((s, c) => s + c.tokenCount, 0);
      const afterNote = getNoteByIdOrPath(this.vdb.db, rollupId);
      return {
        action: "compact_sessions",
        dryRun: false,
        rollupId,
        archivedIds: archived,
        tokensBefore: beforeTokens,
        rollupTokens: afterNote?.tokenCount ?? 0,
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
