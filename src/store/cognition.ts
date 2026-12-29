import type { DatabaseSync } from "node:sqlite";
import type { NoteRecord } from "../core/types.js";
import type { VaultDatabase } from "./db.js";
import type { VaultEngine } from "./engine.js";
import { listAllNotes, normalizeProjectSlug } from "./search.js";

const MAX_SYNAPSE_WEIGHT = 3.0;
const PAIR_COOLDOWN_MS = 60_000;
const DEFAULT_MAX_NODE_SYNAPSE_SUM = 6.0;

export type MemoryTier = "sensory" | "working" | "short_term" | "long_term" | "dormant";

export interface MemoryStateRecord {
  noteId: string;
  accessCount: number;
  stabilityDays: number;
  retention: number;
  memoryTier: MemoryTier;
  clusterId: string;
  lastAccessedAt: string;
}

export interface SynapseRecord {
  noteA: string;
  noteB: string;
  weight: number;
  coActivations: number;
  lastFiredAt: string;
  promoted: boolean;
}

export interface CorticalCluster {
  clusterId: string;
  label: string;
  noteIds: string[];
  avgRetention: number;
  internalSynapses: number;
}

export interface SleepCycleResult {
  generation: number;
  trigger: string;
  notesEvaluated: number;
  synapsesActive: number;
  synapsesPruned: number;
  synapsesPromoted: number;
  clustersFound: number;
  tiers: Record<MemoryTier, number>;
  clusters: CorticalCluster[];
  summary: string;
  durationMs: number;
}

export interface ActivatedMemory {
  noteId: string;
  title: string;
  type: string;
  tier: MemoryTier;
  activation: number;
  hop: number;
  via: string;
  tldr: string;
}

function canonicalPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

function computeRetention(lastIso: string, stabilityDays: number, nowMs: number): number {
  const elapsedDays = Math.max(0, (nowMs - Date.parse(lastIso)) / 86_400_000);
  const s = Math.max(1, stabilityDays);
  const r = Math.exp(-elapsedDays / s);
  return Math.round(Math.max(0.05, Math.min(1, r)) * 1000) / 1000;
}

function isImmortalCore(opts: { isPinned: boolean; status: string; type: string }): boolean {
  return (
    opts.isPinned ||
    opts.status === "evergreen" ||
    opts.type === "decision" ||
    opts.type === "project"
  );
}

function classifyTier(opts: {
  accessCount: number;
  stabilityDays: number;
  retention: number;
  isPinned: boolean;
  status: string;
  type: string;
}): MemoryTier {
  if (isImmortalCore(opts)) return "long_term";
  if (opts.retention < 0.28 && opts.stabilityDays < 21) {
    return "dormant";
  }
  if (opts.accessCount >= 5 || opts.stabilityDays >= 30) {
    return "long_term";
  }
  if (opts.accessCount >= 3 || opts.stabilityDays >= 14) return "short_term";
  if (opts.accessCount >= 2) return "working";
  return "sensory";
}

/**
 * Homeostatic per-node synapse normalization: if the sum of incident synapse
 * weights for a touched node exceeds maxTotalWeight, scales them down
 * proportionally so repeated reads never saturate all edges of a hub node.
 */
export function normalizeNodeSynapses(
  db: DatabaseSync,
  noteIds: Iterable<string>,
  maxTotalWeight = DEFAULT_MAX_NODE_SYNAPSE_SUM,
): number {
  const cap = Math.max(0.5, maxTotalWeight);
  const uniqueIds = new Set<string>();
  for (const id of noteIds) {
    if (id) uniqueIds.add(id);
  }
  if (uniqueIds.size === 0) return 0;

  const selectIncident = db.prepare(
    "SELECT note_a, note_b, weight FROM synapses WHERE note_a = ? OR note_b = ?",
  );
  const updateWeight = db.prepare(
    "UPDATE synapses SET weight = ? WHERE note_a = ? AND note_b = ?",
  );

  let normalizedNodes = 0;
  for (const noteId of uniqueIds) {
    const rows = selectIncident.all(noteId, noteId) as Array<{
      note_a: string;
      note_b: string;
      weight: number;
    }>;
    if (rows.length === 0) continue;

    let totalWeight = 0;
    for (const r of rows) totalWeight += r.weight;
    if (totalWeight <= cap) continue;

    const scale = cap / totalWeight;
    for (const r of rows) {
      const nextW = Math.max(0.001, Math.floor(r.weight * scale * 1000) / 1000);
      updateWeight.run(nextW, r.note_a, r.note_b);
    }
    normalizedNodes++;
  }

  return normalizedNodes;
}

/**
 * Tracks a live sliding working-memory window so neurons recalled/edited together
 * automatically wire together (Hebbian synaptic plasticity) with burst cooldown,
 * asymptotic diminishing returns, and homeostatic per-node weight normalization.
 */
export class CognitiveTracker {
  private readonly recentWindow: Array<{ noteId: string; ts: number }> = [];
  private readonly pairLastFired = new Map<string, number>();
  private interactionCounter = 0;

  /**
   * Records activation of one or more notes (read, search hit, write, patch, brief).
   * Reinforces Ebbinghaus stability (spaced repetition) and strengthens Hebbian
   * synapses between notes co-activated within the last 10 minutes.
   */
  recordActivation(
    vdb: VaultDatabase,
    noteIds: string[],
    strengthBoost = 1.0,
    autoSleepCallback?: () => void,
  ): void {
    const cleanIds = Array.from(
      new Set(noteIds.filter((id) => Boolean(id) && id !== "idx-master" && id !== "idx-facts")),
    ).slice(0, 8);
    if (cleanIds.length === 0) return;

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const WINDOW_MS = 10 * 60_000;

    // Prune expired working-memory window entries
    while (this.recentWindow.length > 0 && nowMs - this.recentWindow[0]!.ts > WINDOW_MS) {
      this.recentWindow.shift();
    }
    // Bound burst-cooldown cache memory
    if (this.pairLastFired.size > 512) {
      for (const [key, ts] of this.pairLastFired.entries()) {
        if (nowMs - ts >= PAIR_COOLDOWN_MS) this.pairLastFired.delete(key);
      }
    }

    const existingSet = new Set<string>();
    for (const id of cleanIds) {
      const row = vdb.db.prepare("SELECT id, status, type FROM notes WHERE id = ? AND is_archived = 0").get(id) as
        | { id: string; status: string; type: string }
        | undefined;
      if (row) existingSet.add(row.id);
    }
    const validIds = Array.from(existingSet);
    if (validIds.length === 0) return;

    const pinnedSet = new Set(
      (vdb.db.prepare("SELECT note_id FROM pins").all() as Array<{ note_id: string }>).map(
        (r) => r.note_id,
      ),
    );

    const firedKeys: string[] = [];

    try {
      vdb.withTransaction(() => {
        // 1. Spaced-repetition reinforcement on each touched neuron
        for (const id of validIds) {
          const note = vdb.db
            .prepare("SELECT status, type, project FROM notes WHERE id = ?")
            .get(id) as { status: string; type: string; project: string | null } | undefined;
          if (!note) continue;

          const cur = vdb.db
            .prepare("SELECT access_count, stability_days, cluster_id, last_accessed_at FROM memory_state WHERE note_id = ?")
            .get(id) as
            | { access_count: number; stability_days: number; cluster_id: string; last_accessed_at: string }
            | undefined;

          const nextAccess = (cur?.access_count ?? 0) + 1;
          // Spaced repetition: spaced recalls (>1h apart) boost stability much more than rapid bursts
          const hoursSince = cur ? (nowMs - Date.parse(cur.last_accessed_at)) / 3_600_000 : 24;
          const spacingMult = hoursSince >= 12 ? 1.45 : hoursSince >= 1 ? 1.2 : 1.04;
          const baseStab = cur?.stability_days ?? (note.status === "evergreen" ? 18 : 7);
          const nextStability = Math.min(365, Math.round(baseStab * spacingMult * 100) / 100);
          const tier = classifyTier({
            accessCount: nextAccess,
            stabilityDays: nextStability,
            retention: 1.0,
            isPinned: pinnedSet.has(id),
            status: note.status,
            type: note.type,
          });
          const cluster = cur?.cluster_id ?? note.project ?? "general";

          vdb.db
            .prepare(
              `INSERT INTO memory_state (note_id, access_count, stability_days, retention, memory_tier, cluster_id, last_accessed_at)
               VALUES (?, ?, ?, 1.0, ?, ?, ?)
               ON CONFLICT(note_id) DO UPDATE SET
                 access_count = excluded.access_count,
                 stability_days = excluded.stability_days,
                 retention = 1.0,
                 memory_tier = excluded.memory_tier,
                 last_accessed_at = excluded.last_accessed_at`,
            )
            .run(id, nextAccess, nextStability, tier, cluster, nowIso);
        }

        // 2. Hebbian synaptic wiring: pair newly touched notes with each other & recent working window
        const partnerPool = new Set<string>(this.recentWindow.map((w) => w.noteId));
        const pairs = new Map<string, [string, string]>();

        for (let i = 0; i < validIds.length; i++) {
          const a = validIds[i]!;
          for (let j = i + 1; j < validIds.length; j++) {
            const [p1, p2] = canonicalPair(a, validIds[j]!);
            pairs.set(`${p1}::${p2}`, [p1, p2]);
          }
          for (const prev of partnerPool) {
            if (prev === a) continue;
            // Ensure partner still exists
            const ok = vdb.db.prepare("SELECT 1 FROM notes WHERE id = ? AND is_archived = 0").get(prev);
            if (!ok) continue;
            const [p1, p2] = canonicalPair(a, prev);
            pairs.set(`${p1}::${p2}`, [p1, p2]);
          }
        }

        const delta = Math.max(0.1, Math.min(0.5, 0.22 * strengthBoost));
        const initWeight = Math.round(Math.min(MAX_SYNAPSE_WEIGHT, delta) * 1000) / 1000;
        const upsertSyn = vdb.db.prepare(
          `INSERT INTO synapses (note_a, note_b, weight, co_activations, last_fired_at, promoted)
           VALUES (?, ?, ?, 1, ?, 0)
           ON CONFLICT(note_a, note_b) DO UPDATE SET
             weight = ROUND(MIN(3.0, MAX(0.05, weight * 0.98 + ? * (1.0 - MIN(3.0, weight) / 3.0))), 3),
             co_activations = co_activations + 1,
             last_fired_at = excluded.last_fired_at`,
        );

        let wired = 0;
        const touchedSynapseNodes = new Set<string>();
        for (const [pairKey, [p1, p2]] of pairs.entries()) {
          if (wired >= 16) break;
          const lastFired = this.pairLastFired.get(pairKey);
          if (lastFired !== undefined && nowMs - lastFired < PAIR_COOLDOWN_MS) continue;
          upsertSyn.run(p1, p2, initWeight, nowIso, delta);
          firedKeys.push(pairKey);
          touchedSynapseNodes.add(p1);
          touchedSynapseNodes.add(p2);
          wired++;
        }

        // 3. Homeostatic per-node weight normalization
        if (touchedSynapseNodes.size > 0) {
          normalizeNodeSynapses(vdb.db, touchedSynapseNodes, DEFAULT_MAX_NODE_SYNAPSE_SUM);
        }
      });

      for (const pairKey of firedKeys) {
        this.pairLastFired.set(pairKey, nowMs);
      }
    } catch {
      // Cognitive tracking must never break primary vault operations
    }

    for (const id of validIds) {
      this.recentWindow.push({ noteId: id, ts: nowMs });
    }
    while (this.recentWindow.length > 8) this.recentWindow.shift();

    // Auto-run lightweight sleep consolidation every 20 cognitive interactions
    this.interactionCounter++;
    if (autoSleepCallback && this.interactionCounter % 20 === 0) {
      try {
        autoSleepCallback();
      } catch {
        // non-fatal
      }
    }
  }
}

export function getMemoryStateMap(db: DatabaseSync, noteIds?: Iterable<string>): Map<string, MemoryStateRecord> {
  const ids = noteIds ? [...new Set(noteIds)] : undefined;
  if (ids?.length === 0) return new Map();
  const rows = db
    .prepare(
      `SELECT note_id, access_count, stability_days, retention, memory_tier, cluster_id, last_accessed_at
       FROM memory_state${ids ? " WHERE note_id IN (SELECT value FROM json_each(?))" : ""}`,
    )
    .all(...(ids ? [JSON.stringify(ids)] : [])) as Array<{
    note_id: string;
    access_count: number;
    stability_days: number;
    retention: number;
    memory_tier: string;
    cluster_id: string;
    last_accessed_at: string;
  }>;

  const map = new Map<string, MemoryStateRecord>();
  for (const r of rows) {
    map.set(r.note_id, {
      noteId: r.note_id,
      accessCount: r.access_count,
      stabilityDays: r.stability_days,
      retention: r.retention,
      memoryTier: r.memory_tier as MemoryTier,
      clusterId: r.cluster_id,
      lastAccessedAt: r.last_accessed_at,
    });
  }
  return map;
}

export function listActiveSynapses(db: DatabaseSync, minWeight = 0.2, limit = 120): SynapseRecord[] {
  const rows = db
    .prepare(
      `SELECT s.note_a, s.note_b, s.weight, s.co_activations, s.last_fired_at, s.promoted
       FROM synapses s
       JOIN notes na ON na.id = s.note_a AND na.is_archived = 0
       JOIN notes nb ON nb.id = s.note_b AND nb.is_archived = 0
       WHERE s.weight >= ?
       ORDER BY s.weight DESC
       LIMIT ?`,
    )
    .all(minWeight, limit) as Array<{
    note_a: string;
    note_b: string;
    weight: number;
    co_activations: number;
    last_fired_at: string;
    promoted: number;
  }>;

  return rows.map((r) => ({
    noteA: r.note_a,
    noteB: r.note_b,
    weight: r.weight,
    coActivations: r.co_activations,
    lastFiredAt: r.last_fired_at,
    promoted: r.promoted === 1,
  }));
}

/**
 * 2-hop Spreading Activation across BOTH explicit wikilinks AND learned Hebbian synapses,
 * weighted by Ebbinghaus memory retention (simulates real human associative recall),
 * bounded by maxEdgesVisited and optional project isolation.
 */
export function spreadActivation(
  db: DatabaseSync,
  seedIds: string[],
  opts?: {
    hops?: 1 | 2;
    limit?: number;
    includeSeeds?: boolean;
    project?: string;
    allowCrossProject?: boolean;
    maxEdgesVisited?: number;
  },
): ActivatedMemory[] {
  const hops = opts?.hops ?? 2;
  const limit = Math.max(1, Math.min(25, opts?.limit ?? 10));
  const includeSeeds = opts?.includeSeeds ?? false;
  const allowCrossProject = opts?.allowCrossProject ?? false;
  const maxEdgesVisited = Math.max(1, opts?.maxEdgesVisited ?? 250);

  // Only hydrate seeds and the endpoints touched by each hop. The former
  // implementation read every note's full summary/tags, all memory states
  // and every wikilink on each brief, even for an isolated one-hop seed.
  type ActivationNote = Pick<NoteRecord, "id" | "title" | "type" | "project" | "tldr" | "status">;
  const noteById = new Map<string, ActivationNote>();
  const memMap = new Map<string, MemoryStateRecord>();
  const lookedUp = new Set<string>();
  const hydrate = (ids: Iterable<string>) => {
    const pending = [...new Set(ids)].filter((id) => !lookedUp.has(id));
    if (pending.length === 0) return;
    const rows = db.prepare(
      `SELECT id, title, type, project, tldr, status FROM notes
       WHERE is_archived = 0 AND id IN (SELECT value FROM json_each(?))`,
    ).all(JSON.stringify(pending)) as unknown as ActivationNote[];
    for (const id of pending) lookedUp.add(id);
    for (const row of rows) noteById.set(row.id, row);
    for (const [id, state] of getMemoryStateMap(db, rows.map((row) => row.id))) memMap.set(id, state);
  };
  hydrate(seedIds);

  // Determine project boundary: explicit project takes precedence; otherwise infer single shared seed project unless allowCrossProject
  const explicitProject = normalizeProjectSlug(opts?.project);
  let scopeProject: string | null = null;
  if (!allowCrossProject) {
    if (explicitProject) {
      scopeProject = explicitProject;
    } else {
      const seedProjects = new Set<string | null>();
      for (const sid of seedIds) {
        const sn = noteById.get(sid);
        if (sn) seedProjects.add(normalizeProjectSlug(sn.project));
      }
      if (seedProjects.size === 1) {
        const onlyProj = Array.from(seedProjects)[0];
        if (onlyProj) scopeProject = onlyProj;
      }
    }
  }

  const isAllowedNote = (noteId: string): boolean => {
    const n = noteById.get(noteId);
    if (!n || n.status === "superseded" || n.id.startsWith("idx-")) return false;
    if (scopeProject && normalizeProjectSlug(n.project) !== scopeProject) return false;
    return true;
  };

  const validSeedIds = seedIds.filter((s) => isAllowedNote(s));
  if (validSeedIds.length === 0) return [];

  // Keep the existing globally ranked top-300 synapse policy so scores and
  // edge ordering stay consistent; only expand the current frontier's edges.
  const synapses = listActiveSynapses(db, 0.18, 300);
  const incidentLinks = db.prepare(
    `SELECT source_id, target_id, relation FROM links WHERE target_id IS NOT NULL
     AND (source_id IN (SELECT value FROM json_each(?)) OR target_id IN (SELECT value FROM json_each(?)))
     ORDER BY rowid ASC`,
  );

  const seedSet = new Set(validSeedIds);
  const energy = new Map<string, { score: number; hop: number; via: string }>();
  for (const s of validSeedIds) energy.set(s, { score: 1.0, hop: 0, via: "seed" });

  let frontier = new Map<string, number>(validSeedIds.map((s) => [s, 1.0]));
  let edgesVisited = 0;

  for (let h = 1; h <= hops && edgesVisited < maxEdgesVisited; h++) {
    const next = new Map<string, number>();
    const damping = h === 1 ? 0.62 : 0.38;
    const frontierIds = JSON.stringify([...frontier.keys()]);
    const linkRows = incidentLinks.all(frontierIds, frontierIds) as Array<{
      source_id: string; target_id: string; relation: string;
    }>;
    const matchingSynapses = synapses.filter((s) => frontier.has(s.noteA) || frontier.has(s.noteB));
    const endpoints = new Set<string>();
    for (const l of linkRows) {
      endpoints.add(l.source_id);
      endpoints.add(l.target_id);
    }
    for (const syn of matchingSynapses) {
      endpoints.add(syn.noteA);
      endpoints.add(syn.noteB);
    }
    hydrate(endpoints);
    const adj = new Map<string, Array<{ to: string; weight: number; via: string }>>();
    const addEdge = (a: string, b: string, weight: number, via: string) => {
      if (!frontier.has(a) || a === b || !isAllowedNote(a) || !isAllowedNote(b)) return;
      const list = adj.get(a) ?? [];
      list.push({ to: b, weight, via });
      adj.set(a, list);
    };
    for (const l of linkRows) {
      addEdge(l.source_id, l.target_id, 0.85, `link:${l.relation}`);
      addEdge(l.target_id, l.source_id, 0.65, `backlink:${l.relation}`);
    }
    for (const syn of matchingSynapses) {
      const normW = Math.min(1.2, 0.35 + syn.weight * 0.28);
      const via = `synapse(w:${syn.weight.toFixed(2)},×${syn.coActivations})`;
      addEdge(syn.noteA, syn.noteB, normW, via);
      addEdge(syn.noteB, syn.noteA, normW, via);
    }

    for (const [nodeId, curEnergy] of frontier.entries()) {
      if (edgesVisited >= maxEdgesVisited) break;
      for (const edge of adj.get(nodeId) ?? []) {
        if (edgesVisited >= maxEdgesVisited) break;
        edgesVisited++;
        const retention = memMap.get(edge.to)?.retention ?? 0.75;
        const delta = curEnergy * edge.weight * damping * (0.5 + 0.5 * retention);
        if (delta < 0.04) continue;
        const prev = energy.get(edge.to);
        const total = (prev?.score ?? 0) + delta;
        if (!prev || total > prev.score) {
          energy.set(edge.to, { score: total, hop: prev ? Math.min(prev.hop, h) : h, via: edge.via });
        }
        next.set(edge.to, Math.max(next.get(edge.to) ?? 0, delta));
      }
    }
    frontier = next;
    if (frontier.size === 0) break;
  }

  const results: ActivatedMemory[] = [];
  for (const [noteId, info] of energy.entries()) {
    if (!includeSeeds && seedSet.has(noteId)) continue;
    const note = noteById.get(noteId);
    if (!note || !isAllowedNote(noteId)) continue;
    const mem = memMap.get(noteId);
    results.push({
      noteId: note.id,
      title: note.title,
      type: note.type,
      tier: mem?.memoryTier ?? "working",
      activation: Math.round(info.score * 1000) / 1000,
      hop: info.hop,
      via: info.via,
      tldr: note.tldr,
    });
  }

  results.sort((a, b) => b.activation - a.activation);
  return results.slice(0, limit);
}

/**
 * Sleep Consolidation Cycle (REM + Slow-Wave Self-Organization):
 * 1. Recomputes Ebbinghaus forgetting curves & promotes/demotes cortical tiers.
 * 2. Decays & prunes stale weak Hebbian synapses.
 * 3. Runs deterministic Label Propagation to organize notes into emergent cortical clusters.
 * 4. Optionally promotes strong organic synapses into explicit Markdown [[wikilinks]].
 */
export function runSleepConsolidation(
  engine: VaultEngine,
  opts?: { trigger?: string; promoteLinks?: boolean },
): SleepCycleResult {
  const start = performance.now();
  const trigger = opts?.trigger ?? "manual";
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const { db } = engine.vdb;

  const activeNotes = listAllNotes(db, { includeArchived: false }).filter(
    (n) => !n.id.startsWith("idx-"),
  );
  const pinnedSet = new Set(
    (db.prepare("SELECT note_id FROM pins").all() as Array<{ note_id: string }>).map(
      (r) => r.note_id,
    ),
  );
  const existingMem = getMemoryStateMap(db);

  // Build weighted undirected adjacency for Label Propagation clustering
  const adj = new Map<string, Array<{ to: string; w: number }>>();
  const pushAdj = (a: string, b: string, w: number) => {
    if (a === b) return;
    const l = adj.get(a) ?? [];
    l.push({ to: b, w });
    adj.set(a, l);
  };

  const links = db
    .prepare("SELECT source_id, target_id FROM links WHERE target_id IS NOT NULL")
    .all() as Array<{ source_id: string; target_id: string }>;
  for (const l of links) {
    if (l.source_id.startsWith("idx-") || l.target_id.startsWith("idx-")) continue;
    pushAdj(l.source_id, l.target_id, 1.0);
    pushAdj(l.target_id, l.source_id, 1.0);
  }

  let synapsesPruned = 0;
  let synapsesActive = 0;
  const strongUnpromoted: Array<{ noteA: string; noteB: string; weight: number }> = [];

  engine.vdb.withTransaction(() => {
    // Decay unused synapses & prune noise
    const allSyn = db
      .prepare("SELECT note_a, note_b, weight, co_activations, last_fired_at, promoted FROM synapses")
      .all() as Array<{
      note_a: string;
      note_b: string;
      weight: number;
      co_activations: number;
      last_fired_at: string;
      promoted: number;
    }>;

    const synNodeIds = new Set<string>();
    for (const s of allSyn) {
      const idleDays = Math.max(0, (nowMs - Date.parse(s.last_fired_at)) / 86_400_000);
      // Gentle synaptic decay (half-life ~30 days unless repeatedly reinforced), clamped to MAX_SYNAPSE_WEIGHT
      const decayed = Math.min(
        MAX_SYNAPSE_WEIGHT,
        Math.round(s.weight * Math.exp(-idleDays / (25 + s.co_activations * 8)) * 1000) / 1000,
      );
      if (decayed < 0.14 && idleDays >= 7 && s.promoted === 0) {
        db.prepare("DELETE FROM synapses WHERE note_a = ? AND note_b = ?").run(s.note_a, s.note_b);
        synapsesPruned++;
      } else {
        db.prepare("UPDATE synapses SET weight = ? WHERE note_a = ? AND note_b = ?").run(
          decayed,
          s.note_a,
          s.note_b,
        );
        synNodeIds.add(s.note_a);
        synNodeIds.add(s.note_b);
      }
    }

    // Homeostatic per-node weight normalization during sleep consolidation
    if (synNodeIds.size > 0) {
      normalizeNodeSynapses(db, synNodeIds, DEFAULT_MAX_NODE_SYNAPSE_SUM);
    }

    const postNormSyn = db
      .prepare("SELECT note_a, note_b, weight, co_activations, promoted FROM synapses")
      .all() as Array<{
      note_a: string;
      note_b: string;
      weight: number;
      co_activations: number;
      promoted: number;
    }>;
    for (const s of postNormSyn) {
      synapsesActive++;
      pushAdj(s.note_a, s.note_b, Math.min(2.0, s.weight));
      pushAdj(s.note_b, s.note_a, Math.min(2.0, s.weight));
      if (s.weight >= 0.9 && s.co_activations >= 3 && s.promoted === 0) {
        strongUnpromoted.push({ noteA: s.note_a, noteB: s.note_b, weight: s.weight });
      }
    }
  });

  // Deterministic Label Propagation (6 passes) -> emergent cortical clusters
  const labels = new Map<string, string>();
  for (const n of activeNotes) {
    labels.set(n.id, n.project || n.tags[0] || n.type || "general");
  }
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    for (const n of activeNotes) {
      const nbrs = adj.get(n.id);
      if (!nbrs || nbrs.length === 0) continue;
      const tally = new Map<string, number>();
      // Retain self anchor weight so distinct projects don't collapse needlessly
      const curLabel = labels.get(n.id)!;
      tally.set(curLabel, 0.8);
      for (const nb of nbrs) {
        const lbl = labels.get(nb.to);
        if (!lbl) continue;
        tally.set(lbl, (tally.get(lbl) ?? 0) + nb.w);
      }
      let bestLabel = curLabel;
      let bestScore = -1;
      for (const [lbl, sc] of tally.entries()) {
        if (sc > bestScore || (sc === bestScore && lbl < bestLabel)) {
          bestScore = sc;
          bestLabel = lbl;
        }
      }
      if (bestLabel !== curLabel) {
        labels.set(n.id, bestLabel);
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Recompute Ebbinghaus retention & cortical tiers
  const tiers: Record<MemoryTier, number> = {
    sensory: 0,
    working: 0,
    short_term: 0,
    long_term: 0,
    dormant: 0,
  };
  const clusterGroups = new Map<string, { ids: string[]; retSum: number }>();

  engine.vdb.withTransaction(() => {
    const upsertMem = db.prepare(
      `INSERT INTO memory_state (note_id, access_count, stability_days, retention, memory_tier, cluster_id, last_accessed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(note_id) DO UPDATE SET
         retention = excluded.retention,
         memory_tier = excluded.memory_tier,
         cluster_id = excluded.cluster_id`,
    );

    for (const n of activeNotes) {
      const cur = existingMem.get(n.id);
      const accessCount = cur?.accessCount ?? 1;
      const stability = cur?.stabilityDays ?? (n.status === "evergreen" ? 21 : 7);
      const lastAccessed = cur?.lastAccessedAt ?? n.updatedAt;
      const immortal = isImmortalCore({ isPinned: pinnedSet.has(n.id), status: n.status, type: n.type });
      const rawRetention = computeRetention(lastAccessed, stability, nowMs);
      const retention = immortal ? Math.max(0.85, rawRetention) : rawRetention;
      const tier = classifyTier({
        accessCount,
        stabilityDays: stability,
        retention,
        isPinned: pinnedSet.has(n.id),
        status: n.status,
        type: n.type,
      });
      const clusterId = labels.get(n.id) ?? "general";

      tiers[tier]++;
      const g = clusterGroups.get(clusterId) ?? { ids: [], retSum: 0 };
      g.ids.push(n.id);
      g.retSum += retention;
      clusterGroups.set(clusterId, g);

      upsertMem.run(n.id, accessCount, stability, retention, tier, clusterId, lastAccessed);
    }
  });

  // Optionally promote strong Hebbian synapses into real Markdown [[wikilinks]]
  let synapsesPromoted = 0;
  if (opts?.promoteLinks && strongUnpromoted.length > 0) {
    for (const pair of strongUnpromoted.slice(0, 5)) {
      const alreadyLinked = db
        .prepare(
          "SELECT 1 FROM links WHERE (source_id = ? AND target_id = ?) OR (source_id = ? AND target_id = ?) LIMIT 1",
        )
        .get(pair.noteA, pair.noteB, pair.noteB, pair.noteA);
      if (!alreadyLinked) {
        try {
          engine.patch({
            id: pair.noteA,
            op: "append_section",
            target: "Emergent Associations",
            content: `- [[${pair.noteB}]] *(auto-wired by sleep consolidation, weight ${pair.weight.toFixed(2)})*`,
            author: "system:sleep-consolidation",
          });
          synapsesPromoted++;
        } catch {
          // skip if locked/read-only
        }
      }
      db.prepare("UPDATE synapses SET promoted = 1 WHERE note_a = ? AND note_b = ?").run(
        pair.noteA,
        pair.noteB,
      );
    }
  }

  const clusters: CorticalCluster[] = Array.from(clusterGroups.entries())
    .map(([clusterId, g]) => ({
      clusterId,
      label: clusterId,
      noteIds: g.ids,
      avgRetention: Math.round((g.retSum / Math.max(1, g.ids.length)) * 100) / 100,
      internalSynapses: 0,
    }))
    .sort((a, b) => b.noteIds.length - a.noteIds.length);

  const summary = `Gen consolidation: ${activeNotes.length} neurons (${tiers.long_term} long-term, ${tiers.working + tiers.short_term} active, ${tiers.dormant} dormant), ${synapsesActive} synapses (${synapsesPruned} pruned, ${synapsesPromoted} promoted), ${clusters.length} cortical clusters.`;

  const ins = db
    .prepare(
      `INSERT INTO brain_evolution (
        ts, trigger, notes_evaluated, synapses_active, synapses_pruned,
        clusters_found, long_term_count, dormant_count, summary
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      nowIso,
      trigger,
      activeNotes.length,
      synapsesActive,
      synapsesPruned,
      clusters.length,
      tiers.long_term,
      tiers.dormant,
      summary,
    );

  return {
    generation: Number(ins.lastInsertRowid ?? 1),
    trigger,
    notesEvaluated: activeNotes.length,
    synapsesActive,
    synapsesPruned,
    synapsesPromoted,
    clustersFound: clusters.length,
    tiers,
    clusters,
    summary,
    durationMs: Math.round((performance.now() - start) * 100) / 100,
  };
}

export function getBrainEvolutionStatus(db: DatabaseSync) {
  const latestGen = db
    .prepare("SELECT * FROM brain_evolution ORDER BY generation DESC LIMIT 1")
    .get() as
    | {
        generation: number;
        ts: string;
        trigger: string;
        notes_evaluated: number;
        synapses_active: number;
        synapses_pruned: number;
        clusters_found: number;
        long_term_count: number;
        dormant_count: number;
        summary: string;
      }
    | undefined;

  const memMap = getMemoryStateMap(db);
  const tiers: Record<MemoryTier, number> = {
    sensory: 0,
    working: 0,
    short_term: 0,
    long_term: 0,
    dormant: 0,
  };
  const clusterCounts = new Map<string, number>();
  for (const m of memMap.values()) {
    tiers[m.memoryTier] = (tiers[m.memoryTier] ?? 0) + 1;
    clusterCounts.set(m.clusterId, (clusterCounts.get(m.clusterId) ?? 0) + 1);
  }

  const topSynapses = listActiveSynapses(db, 0.2, 12);

  return {
    generation: latestGen?.generation ?? 0,
    lastSleepAt: latestGen?.ts ?? null,
    tiers,
    synapseCount: topSynapses.length,
    totalSynapses: Number(
      (db.prepare("SELECT COUNT(*) AS c FROM synapses").get() as { c: number }).c ?? 0,
    ),
    clusters: Array.from(clusterCounts.entries())
      .map(([clusterId, count]) => ({ clusterId, count }))
      .sort((a, b) => b.count - a.count),
    topSynapses,
    lastSummary: latestGen?.summary ?? "No sleep consolidation cycle run yet.",
  };
}
