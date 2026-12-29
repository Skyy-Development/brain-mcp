import { estimateTokens, truncateToTokenBudget } from "../core/tokens.js";
import type { NoteRecord } from "../core/types.js";
import { getMemoryStateMap, listActiveSynapses, runSleepConsolidation } from "./cognition.js";
import type { VaultEngine } from "./engine.js";
import {
  getNoteByIdOrPath,
  listAllNotes,
  normalizeProjectSlug,
  searchVaultNotes,
} from "./search.js";
import { recordTelemetry } from "./telemetry.js";

export type CrawlStrategy = "best_first" | "bfs" | "dfs";
export type CrawlEdgeKind = "wikilink" | "backlink" | "synapse" | "tag" | "project";

export interface CrawlStep {
  step: number;
  fromId: string | null;
  toId: string;
  via: CrawlEdgeKind | "seed";
  depth: number;
  score: number;
  edgeLabel: string;
}

export interface CrawlVisitedNode {
  step: number;
  id: string;
  title: string;
  type: string;
  project: string | null;
  depth: number;
  via: CrawlEdgeKind | "seed";
  fromId: string | null;
  score: number;
  tldr: string;
  snippet: string | null;
  tokenCount: number;
  memoryTier: string;
}

export interface CrawlFrontierNode {
  id: string;
  title: string;
  fromId: string;
  via: CrawlEdgeKind;
  depth: number;
  score: number;
}

export interface CrawlTrace {
  agentId: string;
  goal: string;
  strategy: CrawlStrategy;
  seedIds: string[];
  visitedIds: string[];
  frontierIds: string[];
  steps: Array<{
    from: string | null;
    to: string;
    via: string;
    depth: number;
    score: number;
  }>;
}

export interface CrawlOptions {
  seedId?: string;
  query?: string;
  project?: string;
  strategy?: CrawlStrategy;
  maxDepth?: number;
  maxNodes?: number;
  maxEdgesVisited?: number;
  includeSynapses?: boolean;
  includeImplicit?: boolean;
  allowCrossProject?: boolean;
  learn?: boolean;
  budgetTokens?: number;
  agentId?: string;
}

export interface CrawlResult {
  seedIds: string[];
  goal: string;
  strategy: CrawlStrategy;
  visited: CrawlVisitedNode[];
  steps: CrawlStep[];
  frontier: CrawlFrontierNode[];
  trace: CrawlTrace;
  text: string;
  truncated: boolean;
  tokensServed: number;
  baselineTokens: number;
  edgesEvaluated?: number;
  durationMs: number;
}

interface AdjEdge {
  to: string;
  via: CrawlEdgeKind;
  weight: number;
  label: string;
}

interface QueueEntry {
  id: string;
  fromId: string | null;
  via: CrawlEdgeKind | "seed";
  edgeLabel: string;
  depth: number;
  score: number;
  seq: number;
}

const SYSTEM_NOTE_IDS = new Set(["idx-master", "idx-facts"]);

function tokenizeQuery(text: string): string[] {
  return Array.from(
    new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9_-]+/)
        .filter((w) => w.length >= 2),
    ),
  );
}

function lexicalOverlap(terms: string[], note: NoteRecord): number {
  if (terms.length === 0) return 0;
  const hay = `${note.title} ${note.tldr} ${note.tags.join(" ")} ${note.project ?? ""}`.toLowerCase();
  let hits = 0;
  for (const t of terms) {
    if (hay.includes(t)) hits++;
  }
  return hits / terms.length;
}

/**
 * Goal-directed multi-hop crawler across explicit wikilinks, backlinks,
 * learned Hebbian synapses, and implicit tag/project bridges.
 * Enforces strict project boundaries by default, min-depth DFS completeness,
 * hard edge budgets, explicit NO_MATCH reporting, and opt-out learning.
 */
export function crawlVaultBrain(engine: VaultEngine, opts: CrawlOptions): CrawlResult {
  const start = performance.now();
  const db = engine.vdb.db;
  const strategy: CrawlStrategy = opts.strategy ?? "best_first";
  const maxDepth = Math.max(1, Math.min(6, opts.maxDepth ?? 3));
  const maxNodes = Math.max(1, Math.min(40, opts.maxNodes ?? 12));
  const maxEdgesVisited = Math.max(1, opts.maxEdgesVisited ?? Math.max(maxNodes * 16, 200));
  const includeSynapses = opts.includeSynapses ?? true;
  const includeImplicit = opts.includeImplicit ?? true;
  const allowCrossProject = opts.allowCrossProject ?? false;
  const learn = opts.learn ?? true;
  const budgetTokens = Math.max(200, Math.min(4000, opts.budgetTokens ?? 1200));
  const goal = (opts.query ?? "").trim();
  const normProject = normalizeProjectSlug(opts.project);
  const agentId = (opts.agentId ?? "agent").trim() || "agent";

  const makeNoMatch = (reason: string): CrawlResult => {
    const rawText = [
      `NO_MATCH | BRAIN_CRAWL agent:${agentId} | strategy:${strategy} | visited:0 | max_depth:${maxDepth}${normProject ? ` | proj:${normProject}` : ""}${goal ? ` | goal:"${goal}"` : ""}`,
      reason,
    ].join("\n");
    const bounded = truncateToTokenBudget(rawText, budgetTokens, "broaden query or adjust project");
    const durationMs = Math.round((performance.now() - start) * 100) / 100;
    recordTelemetry(db, {
      tool: "vault_crawl",
      agent: agentId,
      tokensServed: bounded.keptTokens,
      baselineTokens: bounded.keptTokens,
      latencyMs: durationMs,
    });
    return {
      seedIds: [],
      goal,
      strategy,
      visited: [],
      steps: [],
      frontier: [],
      trace: {
        agentId,
        goal,
        strategy,
        seedIds: [],
        visitedIds: [],
        frontierIds: [],
        steps: [],
      },
      text: bounded.text,
      truncated: bounded.truncated,
      tokensServed: bounded.keptTokens,
      baselineTokens: bounded.keptTokens,
      edgesEvaluated: 0,
      durationMs,
    };
  };

  // Resolve explicit seed first so we can validate project boundary and infer seed project scope
  let explicitSeed: NoteRecord | null = null;
  if (opts.seedId?.trim()) {
    explicitSeed = getNoteByIdOrPath(db, opts.seedId.trim());
    if (!explicitSeed) {
      throw new Error(`Crawl seed note not found: "${opts.seedId}".`);
    }
    const seedProj = normalizeProjectSlug(explicitSeed.project);
    if (normProject && !allowCrossProject && seedProj !== normProject) {
      return makeNoMatch(
        `Seed note [${explicitSeed.id}] belongs to project "${seedProj ?? "none"}", outside requested project "${normProject}". Set allow_cross_project=true to traverse across projects.`,
      );
    }
  }

  // Strict traversal project boundary unless allowCrossProject is true
  const effectiveProject = allowCrossProject
    ? null
    : normProject ?? (explicitSeed ? normalizeProjectSlug(explicitSeed.project) : null);

  const activeNotes = listAllNotes(db, {
    project: effectiveProject ?? undefined,
    includeArchived: false,
  }).filter(
    (n) =>
      !SYSTEM_NOTE_IDS.has(n.id) &&
      n.status !== "superseded" &&
      (!effectiveProject || normalizeProjectSlug(n.project) === effectiveProject),
  );

  const noteMap = new Map<string, NoteRecord>(activeNotes.map((n) => [n.id, n]));
  if (explicitSeed && !noteMap.has(explicitSeed.id)) {
    noteMap.set(explicitSeed.id, explicitSeed);
  }
  const memMap = getMemoryStateMap(db);

  // Query relevance scores + matched snippets (pure FTS5 + lexical boost)
  const ftsScore = new Map<string, number>();
  const ftsSnippet = new Map<string, string>();
  const queryTerms = tokenizeQuery(goal);

  if (goal) {
    const found = searchVaultNotes(db, {
      query: goal,
      project: effectiveProject ?? undefined,
      limit: 40,
    });
    const topScore = found.hits[0]?.score || 1;
    for (const h of found.hits) {
      if (!noteMap.has(h.note.id)) continue;
      ftsScore.set(h.note.id, Math.max(0.15, Math.min(1, h.score / Math.max(0.01, topScore))));
      if (h.snippet) ftsSnippet.set(h.note.id, h.snippet);
    }
  }

  const relevanceOf = (n: NoteRecord): number => {
    const fts = ftsScore.get(n.id) ?? 0;
    const lex = lexicalOverlap(queryTerms, n);
    return Math.min(1, fts * 0.75 + lex * 0.45);
  };

  // Build weighted adjacency list across links + Hebbian synapses + implicit bridges
  // noteMap already enforces the project boundary for ALL edge kinds when !allowCrossProject.
  const adj = new Map<string, AdjEdge[]>();
  const pushEdge = (from: string, edge: AdjEdge) => {
    if (from === edge.to || !noteMap.has(from) || !noteMap.has(edge.to)) return;
    const list = adj.get(from) ?? [];
    const existing = list.find((e) => e.to === edge.to);
    if (existing) {
      if (edge.weight > existing.weight) {
        existing.via = edge.via;
        existing.weight = edge.weight;
        existing.label = edge.label;
      }
      return;
    }
    list.push(edge);
    adj.set(from, list);
  };

  const linkRows = db
    .prepare("SELECT source_id, target_id, relation FROM links WHERE target_id IS NOT NULL")
    .all() as Array<{ source_id: string; target_id: string; relation: string }>;

  for (const r of linkRows) {
    const relW = r.relation === "supersedes" ? 0.55 : 1.0;
    pushEdge(r.source_id, { to: r.target_id, via: "wikilink", weight: relW, label: r.relation });
    pushEdge(r.target_id, { to: r.source_id, via: "backlink", weight: relW * 0.88, label: `backlink:${r.relation}` });
  }

  if (includeSynapses) {
    const synapses = listActiveSynapses(db, 0.15, 500);
    for (const s of synapses) {
      const w = Math.min(1.2, 0.65 + s.weight * 0.25);
      const label = `synapse(${s.weight.toFixed(2)})`;
      pushEdge(s.noteA, { to: s.noteB, via: "synapse", weight: w, label });
      pushEdge(s.noteB, { to: s.noteA, via: "synapse", weight: w, label });
    }
  }

  if (includeImplicit) {
    // Bridge sparsely linked notes via shared tags or shared project (capped to avoid dense hairballs)
    const byTag = new Map<string, string[]>();
    const byProj = new Map<string, string[]>();
    for (const n of activeNotes) {
      for (const tg of n.tags) {
        const list = byTag.get(tg) ?? [];
        list.push(n.id);
        byTag.set(tg, list);
      }
      const nProj = normalizeProjectSlug(n.project);
      if (nProj) {
        const list = byProj.get(nProj) ?? [];
        list.push(n.id);
        byProj.set(nProj, list);
      }
    }

    for (const n of activeNotes) {
      const explicitCount = adj.get(n.id)?.length ?? 0;
      if (explicitCount >= 4) continue;
      let added = 0;

      for (const tg of n.tags) {
        for (const peerId of byTag.get(tg) ?? []) {
          if (peerId === n.id || added >= 3) continue;
          pushEdge(n.id, { to: peerId, via: "tag", weight: 0.45, label: `#${tg}` });
          added++;
        }
      }
      const nProj = normalizeProjectSlug(n.project);
      if (added < 2 && nProj) {
        for (const peerId of byProj.get(nProj) ?? []) {
          if (peerId === n.id || added >= 3) continue;
          pushEdge(n.id, { to: peerId, via: "project", weight: 0.35, label: `proj:${nProj}` });
          added++;
        }
      }
    }
  }

  // Pick seed node(s) — NEVER fall back to an unrelated hub when goal or project yields 0 matches
  const seedCandidates = normProject
    ? activeNotes.filter((n) => normalizeProjectSlug(n.project) === normProject)
    : activeNotes;

  const seedIds: string[] = [];
  if (explicitSeed) {
    seedIds.push(explicitSeed.id);
  } else if (goal) {
    const topByGoal = seedCandidates
      .map((n) => ({ id: n.id, score: relevanceOf(n) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);
    for (const s of topByGoal) seedIds.push(s.id);
  } else if (seedCandidates.length > 0) {
    // Only fall back to hub when NEITHER seedId NOR query was provided (within requested project if set)
    const hub = [...seedCandidates].sort((a, b) => {
      const aProj = a.type === "project" ? 1 : 0;
      const bProj = b.type === "project" ? 1 : 0;
      if (aProj !== bProj) return bProj - aProj;
      return (adj.get(b.id)?.length ?? 0) - (adj.get(a.id)?.length ?? 0);
    })[0];
    if (hub) seedIds.push(hub.id);
  }

  if (seedIds.length === 0) {
    const reason = goal
      ? `No active notes matched query "${goal}"${normProject ? ` in project "${normProject}"` : ""}.`
      : normProject
        ? `No active notes found in project "${normProject}".`
        : "No active notes available to crawl.";
    return makeNoMatch(reason);
  }

  // Run multi-hop traversal with min-depth tracking (fixes DFS shallow-rediscovery pruning bug)
  let seqCounter = 0;
  const queue: QueueEntry[] = seedIds.map((id) => {
    const note = noteMap.get(id)!;
    return {
      id,
      fromId: null,
      via: "seed",
      edgeLabel: "seed",
      depth: 0,
      score: Math.round((1.0 + relevanceOf(note)) * 1000) / 1000,
      seq: seqCounter++,
    };
  });

  const bestDepth = new Map<string, number>();
  const visitedById = new Map<string, CrawlVisitedNode>();
  const visited: CrawlVisitedNode[] = [];
  const steps: CrawlStep[] = [];
  const frontierBest = new Map<string, CrawlFrontierNode>();
  let edgesEvaluated = 0;

  const popNext = (): QueueEntry | undefined => {
    if (queue.length === 0) return undefined;
    if (strategy === "bfs") return queue.shift();
    if (strategy === "dfs") return queue.pop();
    // best_first: pick highest score (tie-break shallowest depth, then earliest seq)
    let bestIdx = 0;
    for (let i = 1; i < queue.length; i++) {
      const cur = queue[i]!;
      const best = queue[bestIdx]!;
      if (
        cur.score > best.score ||
        (cur.score === best.score && (cur.depth < best.depth || (cur.depth === best.depth && cur.seq < best.seq)))
      ) {
        bestIdx = i;
      }
    }
    return queue.splice(bestIdx, 1)[0];
  };

  while (queue.length > 0 && visited.length < maxNodes) {
    const item = popNext()!;
    const prevDepth = bestDepth.get(item.id);
    if (prevDepth !== undefined && item.depth >= prevDepth) continue;

    const note = noteMap.get(item.id);
    if (!note) continue;

    bestDepth.set(item.id, item.depth);
    frontierBest.delete(item.id);

    if (prevDepth === undefined) {
      const stepNum = visited.length + 1;
      const mem = memMap.get(note.id);

      steps.push({
        step: stepNum,
        fromId: item.fromId,
        toId: note.id,
        via: item.via,
        depth: item.depth,
        score: item.score,
        edgeLabel: item.edgeLabel,
      });

      const nodeRecord: CrawlVisitedNode = {
        step: stepNum,
        id: note.id,
        title: note.title,
        type: note.type,
        project: note.project,
        depth: item.depth,
        via: item.via,
        fromId: item.fromId,
        score: item.score,
        tldr: note.tldr,
        snippet: ftsSnippet.get(note.id) ?? null,
        tokenCount: note.tokenCount,
        memoryTier: mem?.memoryTier ?? (note.type === "project" ? "long_term" : "working"),
      };
      visited.push(nodeRecord);
      visitedById.set(note.id, nodeRecord);
    } else {
      // Rediscovered at a strictly shallower depth: update recorded depth and re-expand neighbors
      const existing = visitedById.get(item.id);
      if (existing) {
        existing.depth = item.depth;
        existing.fromId = item.fromId;
        existing.via = item.via;
      }
    }

    if (item.depth >= maxDepth || edgesEvaluated >= maxEdgesVisited) continue;

    const edges = adj.get(note.id) ?? [];
    const nextDepth = item.depth + 1;
    const scoredEdges: Array<{ edge: AdjEdge; target: NoteRecord; nextDepth: number; hopScore: number }> = [];

    for (const e of edges) {
      if (edgesEvaluated >= maxEdgesVisited) break;
      edgesEvaluated++;
      const targetPrevDepth = bestDepth.get(e.to);
      if (targetPrevDepth !== undefined && nextDepth >= targetPrevDepth) continue;
      const target = noteMap.get(e.to);
      if (!target) continue;
      const targetMem = memMap.get(e.to);
      const ret = targetMem?.retention ?? 0.8;
      const rel = relevanceOf(target);
      const hopScore =
        Math.round(
          ((e.weight * (0.45 + rel * 1.25 + ret * 0.2)) / (1 + 0.18 * nextDepth)) * 1000,
        ) / 1000;
      scoredEdges.push({ edge: e, target, nextDepth, hopScore });
    }

    // Sort neighbors deterministically so DFS/BFS are repeatable
    scoredEdges.sort((a, b) => b.hopScore - a.hopScore || a.target.id.localeCompare(b.target.id));

    const pushOrder = strategy === "dfs" ? [...scoredEdges].reverse() : scoredEdges;
    for (const se of pushOrder) {
      queue.push({
        id: se.target.id,
        fromId: note.id,
        via: se.edge.via,
        edgeLabel: se.edge.label,
        depth: se.nextDepth,
        score: se.hopScore,
        seq: seqCounter++,
      });

      if (!bestDepth.has(se.target.id)) {
        const prevF = frontierBest.get(se.target.id);
        if (!prevF || se.hopScore > prevF.score) {
          frontierBest.set(se.target.id, {
            id: se.target.id,
            title: se.target.title,
            fromId: note.id,
            via: se.edge.via,
            depth: se.nextDepth,
            score: se.hopScore,
          });
        }
      }
    }
  }

  // Remaining unvisited frontier leads
  const frontier = Array.from(frontierBest.values())
    .filter((f) => !bestDepth.has(f.id))
    .sort((a, b) => b.score - a.score)
    .slice(0, 6);

  // Format crisp token-budgeted crawl digest
  const baselineTokens = visited.reduce((acc, v) => acc + v.tokenCount, 0);
  const lines: string[] = [
    `BRAIN_CRAWL agent:${agentId} | strategy:${strategy} | visited:${visited.length} | max_depth:${maxDepth}${effectiveProject ? ` | proj:${effectiveProject}` : ""}${goal ? ` | goal:"${goal}"` : ""}`,
  ];

  lines.push(`TRAIL: ${visited.map((v) => `[${v.id}]`).join(" -> ")}`);
  for (const v of visited) {
    const hopTag =
      v.fromId === null ? "seed" : `from:[${v.fromId}] via:${v.via} d:${v.depth}`;
    lines.push(
      `${v.step}. [${v.id}] ${v.title} (${v.type}|${v.memoryTier}|${hopTag}|score:${v.score})\n   tldr: ${v.tldr}`,
    );
    if (v.snippet && v.snippet !== v.tldr) {
      lines.push(`   match: ${v.snippet}`);
    }
  }
  if (frontier.length > 0) {
    lines.push(
      `FRONTIER (${frontier.length} unvisited leads): ${frontier
        .map((f) => `[${f.id}] (${f.via}<-${f.fromId})`)
        .join(", ")}`,
    );
  }
  lines.push(`NEXT: vault_crawl(seed_id="<frontier_id>", query="...") to go deeper, or vault_read(id, level="summary").`);

  const bounded = truncateToTokenBudget(lines.join("\n"), budgetTokens, "narrow max_nodes or raise budget_tokens");
  const durationMs = Math.round((performance.now() - start) * 100) / 100;

  recordTelemetry(db, {
    tool: "vault_crawl",
    agent: agentId,
    tokensServed: bounded.keptTokens,
    baselineTokens: Math.max(baselineTokens, bounded.keptTokens),
    latencyMs: durationMs,
  });

  // Organic Hebbian reinforcement along the crawled path (skip when learn=false or web-ui dry previews)
  if (learn && agentId !== "web-ui" && visited.length >= 2) {
    engine.cognition.recordActivation(
      engine.vdb,
      visited.slice(0, 6).map((v) => v.id),
      0.85,
      () => setImmediate(() => { try { runSleepConsolidation(engine, { trigger: "auto" }); } catch {} }),
    );
  }

  const trace: CrawlTrace = {
    agentId,
    goal,
    strategy,
    seedIds,
    visitedIds: visited.map((v) => v.id),
    frontierIds: frontier.map((f) => f.id),
    steps: steps.map((s) => ({
      from: s.fromId,
      to: s.toId,
      via: s.via,
      depth: s.depth,
      score: s.score,
    })),
  };

  return {
    seedIds,
    goal,
    strategy,
    visited,
    steps,
    frontier,
    trace,
    text: bounded.text,
    truncated: bounded.truncated,
    tokensServed: bounded.keptTokens,
    baselineTokens,
    edgesEvaluated,
    durationMs,
  };
}
