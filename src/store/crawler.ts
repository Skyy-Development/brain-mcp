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
  fromId: string | null;
  via: CrawlEdgeKind | "seed";
  depth: number;
  score: number;
}

export type CrawlStopReason =
  | "complete"
  | "no_match"
  | "node_limit_reached"
  | "edge_limit_reached"
  | "token_budget_truncated";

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
  /** Best-depth provenance over evaluated edges; trace.steps preserves visit order. */
  steps: CrawlStep[];
  frontier: CrawlFrontierNode[];
  trace: CrawlTrace;
  text: string;
  truncated: boolean;
  stopReason: CrawlStopReason;
  stopReasons: CrawlStopReason[];
  traversalTruncated: boolean;
  outputTruncated: boolean;
  frontierCount: number;
  limits: { maxDepth: number; maxNodes: number; maxEdgesVisited: number; budgetTokens: number };
  tokensServed: number;
  baselineTokens: number;
  edgesEvaluated: number;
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

type PathEntry = Omit<QueueEntry, "seq">;

/** Prefer depth first, then the actual hop score, then stable source identity. */
function betterPath(candidate: PathEntry, existing?: PathEntry): boolean {
  if (!existing) return true;
  if (candidate.depth !== existing.depth) return candidate.depth < existing.depth;
  if (candidate.score !== existing.score) return candidate.score > existing.score;
  return (candidate.fromId ?? "").localeCompare(existing.fromId ?? "") < 0;
}

function boundedInt(input: number | undefined, fallback: number, min: number, max: number): number {
  const n = typeof input === "number" && Number.isFinite(input) ? Math.floor(input) : fallback;
  return Math.max(min, Math.min(max, n));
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
  const maxDepth = boundedInt(opts.maxDepth, 3, 1, 6);
  const maxNodes = boundedInt(opts.maxNodes, 12, 1, 40);
  const maxEdgesVisited = boundedInt(opts.maxEdgesVisited, Math.max(maxNodes * 16, 200), 1, 2000);
  const includeSynapses = opts.includeSynapses ?? true;
  const includeImplicit = opts.includeImplicit ?? true;
  const allowCrossProject = opts.allowCrossProject ?? false;
  const learn = opts.learn ?? true;
  const budgetTokens = boundedInt(opts.budgetTokens, 1200, 200, 4000);
  const limits = { maxDepth, maxNodes, maxEdgesVisited, budgetTokens };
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
      stopReason: "no_match",
      stopReasons: bounded.truncated ? ["no_match", "token_budget_truncated"] : ["no_match"],
      traversalTruncated: false,
      outputTruncated: bounded.truncated,
      frontierCount: 0,
      limits,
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
    if (explicitSeed.isArchived || explicitSeed.status === "archived" || explicitSeed.status === "superseded" || SYSTEM_NOTE_IDS.has(explicitSeed.id)) {
      return makeNoMatch(`Seed note [${explicitSeed.id}] is not eligible for active-memory crawl.`);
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
  const scoped = !allowCrossProject && Boolean(normProject || explicitSeed);

  const activeNotes = listAllNotes(db, {
    project: effectiveProject ?? undefined,
    includeArchived: false,
  }).filter(
    (n) =>
      !SYSTEM_NOTE_IDS.has(n.id) &&
      n.status !== "archived" &&
      n.status !== "superseded" &&
      (!scoped || normalizeProjectSlug(n.project) === effectiveProject),
  );

  const noteMap = new Map<string, NoteRecord>(activeNotes.map((n) => [n.id, n]));
  if (explicitSeed && !noteMap.has(explicitSeed.id)) return makeNoMatch("Seed note is outside active crawl scope.");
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
  const pushEdge = (from: string, edge: AdjEdge): boolean => {
    if (from === edge.to || !noteMap.has(from) || !noteMap.has(edge.to)) return false;
    // Even an unscoped query cannot implicitly cross project boundaries:
    // multiple seeds may reside in different projects, but their walks stay separate.
    if (!allowCrossProject && normalizeProjectSlug(noteMap.get(from)!.project) !== normalizeProjectSlug(noteMap.get(edge.to)!.project)) {
      return false;
    }
    const list = adj.get(from) ?? [];
    const existing = list.find((e) => e.to === edge.to);
    if (existing) {
      if (edge.weight > existing.weight) {
        existing.via = edge.via;
        existing.weight = edge.weight;
        existing.label = edge.label;
      }
      return false;
    }
    list.push(edge);
    adj.set(from, list);
    return true;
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
    const tagKey = (n: NoteRecord, tag: string) =>
      JSON.stringify([allowCrossProject ? null : normalizeProjectSlug(n.project), tag]);
    for (const n of activeNotes) {
      for (const tg of n.tags) {
        const key = tagKey(n, tg);
        const list = byTag.get(key) ?? [];
        list.push(n.id);
        byTag.set(key, list);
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
        if (added >= 3) break;
        for (const peerId of byTag.get(tagKey(n, tg)) ?? []) {
          if (added >= 3) break;
          if (pushEdge(n.id, { to: peerId, via: "tag", weight: 0.45, label: `#${tg}` })) added++;
        }
      }
      const nProj = normalizeProjectSlug(n.project);
      if (added < 2 && nProj) {
        for (const peerId of byProj.get(nProj) ?? []) {
          if (added >= 3) break;
          if (pushEdge(n.id, { to: peerId, via: "project", weight: 0.35, label: `proj:${nProj}` })) added++;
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
  const firstVisitSteps: CrawlStep[] = [];
  // Record only incidences actually charged to the traversal budget. Canonical
  // shortest-hop provenance below never consults an unevaluated edge.
  const evaluatedAdj = new Map<string, Map<string, AdjEdge>>();
  let edgesEvaluated = 0;
  let nodeLimitReached = false;
  let edgeLimitReached = false;

  const scoreForEdge = (edge: AdjEdge, target: NoteRecord, depth: number): number => {
    const ret = memMap.get(target.id)?.retention ?? 0.8;
    return Math.round(
      ((edge.weight * (0.45 + relevanceOf(target) * 1.25 + ret * 0.2)) / (1 + 0.18 * depth)) * 1000,
    ) / 1000;
  };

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

  while (queue.length > 0) {
    const item = popNext()!;
    const prevDepth = bestDepth.get(item.id);
    if (prevDepth !== undefined && item.depth >= prevDepth) continue;

    const note = noteMap.get(item.id);
    if (!note) continue;

    // At the node cap still process shallower rediscoveries of admitted nodes:
    // they can repair provenance/frontier without admitting another unique node.
    // Never mark an exactly-full, otherwise exhausted traversal as truncated.
    if (prevDepth === undefined && visited.length >= maxNodes) {
      nodeLimitReached = true;
      continue;
    }

    bestDepth.set(item.id, item.depth);

    if (prevDepth === undefined) {
      const stepNum = visited.length + 1;
      const mem = memMap.get(note.id);

      firstVisitSteps.push({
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
    }

    if (item.depth >= maxDepth) continue;

    const edges = adj.get(note.id) ?? [];
    const nextDepth = item.depth + 1;
    const scoredEdges: Array<{ edge: AdjEdge; target: NoteRecord; nextDepth: number; hopScore: number }> = [];

    for (const e of edges) {
      if (edgesEvaluated >= maxEdgesVisited) {
        edgeLimitReached = true;
        break;
      }
      edgesEvaluated++;
      let observed = evaluatedAdj.get(note.id);
      if (!observed) {
        observed = new Map();
        evaluatedAdj.set(note.id, observed);
      }
      observed.set(e.to, e);
      const targetPrevDepth = bestDepth.get(e.to);
      if (targetPrevDepth !== undefined && nextDepth >= targetPrevDepth) continue;
      const target = noteMap.get(e.to);
      if (!target) continue;
      const hopScore = scoreForEdge(e, target, nextDepth);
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
    }
  }

  // Derive canonical minimum-depth paths from the already evaluated graph.
  // DFS may first discover a node through a longer route and hit the node cap
  // before popping its direct route. A bounded second pass over observed edges
  // fixes depth, parent, edge kind AND score together, without reading further
  // edges or claiming routes through nodes the crawl never admitted.
  const paths = new Map<string, PathEntry>();
  const hopQueue: string[] = [];
  for (const id of seedIds) {
    const note = noteMap.get(id)!;
    paths.set(id, {
      id, fromId: null, via: "seed", edgeLabel: "seed", depth: 0,
      score: Math.round((1 + relevanceOf(note)) * 1000) / 1000,
    });
    if (visitedById.has(id)) hopQueue.push(id);
  }
  for (let cursor = 0; cursor < hopQueue.length; cursor++) {
    const from = hopQueue[cursor]!;
    const parent = paths.get(from)!;
    if (parent.depth >= maxDepth) continue;
    for (const edge of evaluatedAdj.get(from)?.values() ?? []) {
      const target = noteMap.get(edge.to)!;
      const candidate: PathEntry = {
        id: edge.to, fromId: from, via: edge.via, edgeLabel: edge.label,
        depth: parent.depth + 1, score: scoreForEdge(edge, target, parent.depth + 1),
      };
      const existing = paths.get(edge.to);
      if (!betterPath(candidate, existing)) continue;
      paths.set(edge.to, candidate);
      // Scores only affect final provenance; neighbors depend on depth, not
      // their parent's score. Equal-depth improvements need no re-expansion.
      if (visitedById.has(edge.to) && (!existing || candidate.depth < existing.depth)) {
        hopQueue.push(edge.to);
      }
    }
  }

  const steps = firstVisitSteps.map((step) => {
    const path = paths.get(step.toId);
    if (!path) return step;
    const node = visitedById.get(step.toId)!;
    Object.assign(node, { depth: path.depth, fromId: path.fromId, via: path.via, score: path.score });
    return {
      ...step, depth: path.depth, fromId: path.fromId, via: path.via, score: path.score,
      edgeLabel: path.edgeLabel,
    };
  });

  const allFrontier = Array.from(paths.values())
    .filter((path) => !visitedById.has(path.id))
    .map(({ id, fromId, via, depth, score }) => ({
      id, title: noteMap.get(id)!.title, fromId, via, depth, score,
    }))
    .sort((a, b) => b.score - a.score || a.depth - b.depth || a.id.localeCompare(b.id));
  const frontier = allFrontier.slice(0, 6);
  const traversalReasons: CrawlStopReason[] = [];
  if (nodeLimitReached) traversalReasons.push("node_limit_reached");
  if (edgeLimitReached) traversalReasons.push("edge_limit_reached");

  // Format crisp token-budgeted crawl digest
  const baselineTokens = visited.reduce((acc, v) => acc + v.tokenCount, 0);
  const lines: string[] = [
    `BRAIN_CRAWL agent:${agentId} | strategy:${strategy} | visited:${visited.length} | max_depth:${maxDepth}${effectiveProject ? ` | proj:${effectiveProject}` : ""}${goal ? ` | goal:"${goal}"` : ""}`,
    `STOP: ${traversalReasons.length ? traversalReasons.join(", ") : "complete"} | nodes:${visited.length}/${maxNodes} | edges:${edgesEvaluated}/${maxEdgesVisited}`,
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
      `FRONTIER (${frontier.length}/${allFrontier.length} unvisited leads): ${frontier
        .map((f) => `[${f.id}] (${f.fromId ? `${f.via}<-${f.fromId}` : "seed"})`)
        .join(", ")}`,
    );
  }
  lines.push(`NEXT: vault_crawl(seed_id="<frontier_id>", query="...") to go deeper, or vault_read(id, level="summary").`);

  const bounded = truncateToTokenBudget(lines.join("\n"), budgetTokens, "narrow max_nodes or raise budget_tokens");
  const stopReasons = [...traversalReasons];
  if (bounded.truncated) stopReasons.push("token_budget_truncated");
  if (stopReasons.length === 0) stopReasons.push("complete");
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
    // The animation must reflect the actual chronological first visits,
    // not a later-repaired shortest predecessor that may be visited after
    // its child. Result.steps and Result.visited carry canonical provenance.
    steps: firstVisitSteps.map((s) => ({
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
    truncated: traversalReasons.length > 0 || bounded.truncated,
    stopReason: stopReasons[0]!,
    stopReasons,
    traversalTruncated: traversalReasons.length > 0,
    outputTruncated: bounded.truncated,
    frontierCount: allFrontier.length,
    limits,
    tokensServed: bounded.keptTokens,
    baselineTokens,
    edgesEvaluated,
    durationMs,
  };
}
