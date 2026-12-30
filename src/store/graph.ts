import type { DatabaseSync } from "node:sqlite";
import type { GraphEdge, LinkRelation, NoteRecord } from "../core/types.js";
import { getNoteByIdOrPath, listAllNotes, normalizeProjectSlug } from "./search.js";

export type GraphStopReason = "complete" | "no_match" | "node_limit_reached" | "edge_limit_reached";

export interface GraphNeighborhood {
  rootId: string | null;
  project: string | null;
  nodes: NoteRecord[];
  /** Resolved edges whose two endpoints are present in nodes. */
  edges: GraphEdge[];
  danglingLinks: Array<{ sourceId: string; targetRef: string; relation: LinkRelation }>;
  orphanIds: string[];
  truncated: boolean;
  stopReason: GraphStopReason;
  stopReasons: GraphStopReason[];
  edgesEvaluated: number;
  limits: { hops: number; maxNodes: number; maxEdgesVisited: number };
}

function boundedInt(input: number | undefined, fallback: number, min: number, max: number): number {
  const n = typeof input === "number" && Number.isFinite(input) ? Math.floor(input) : fallback;
  return Math.max(min, Math.min(max, n));
}

export function queryKnowledgeGraph(
  db: DatabaseSync,
  opts: {
    id?: string;
    project?: string;
    hops?: 1 | 2;
    direction?: "both" | "in" | "out";
    maxNodes?: number;
    allowCrossProject?: boolean;
    maxEdgesVisited?: number;
  },
): GraphNeighborhood {
  const hops = opts.hops === 2 ? 2 : 1;
  const direction = opts.direction ?? "both";
  const maxNodes = boundedInt(opts.maxNodes, 25, 1, 100);
  const allowCrossProject = opts.allowCrossProject ?? false;
  const normProject = normalizeProjectSlug(opts.project);
  const maxEdgesVisited = boundedInt(opts.maxEdgesVisited, Math.max(maxNodes * 16, 200), 1, 2000);
  const limits = { hops, maxNodes, maxEdgesVisited };
  const allNotes = listAllNotes(db, { includeArchived: true });
  const noteById = new Map<string, NoteRecord>(allNotes.map((n) => [n.id, n]));

  const rawEdges = db
    .prepare("SELECT source_id, target_ref, target_id, relation, context FROM links ORDER BY source_id, target_ref, relation")
    .all() as Array<{
    source_id: string;
    target_ref: string;
    target_id: string | null;
    relation: string;
    context: string;
  }>;

  const allEdges: GraphEdge[] = rawEdges.map((r) => ({
    sourceId: r.source_id,
    targetRef: r.target_ref,
    targetId: r.target_id,
    relation: r.relation as LinkRelation,
    context: r.context,
  }));

  const danglingLinks = allEdges
    .filter((e) => e.targetId === null)
    .map((e) => ({
      sourceId: e.sourceId,
      targetRef: e.targetRef,
      relation: e.relation,
    }));

  // Global link diagnostics are preserved for vault_maintain(action=lint).
  // Overview diagnostics describe the whole requested scope independently of
  // the graph display's node/edge cap; rooted diagnostics describe admitted nodes.
  const connectedIds = new Set<string>();
  for (const e of allEdges) {
    if (e.targetId) {
      connectedIds.add(e.sourceId);
      connectedIds.add(e.targetId);
    }
  }
  const orphanIds = allNotes
    .filter((n) => !n.isArchived && !n.id.startsWith("idx-") && !connectedIds.has(n.id))
    .map((n) => n.id);

  let edgesEvaluated = 0;
  let nodeLimitReached = false;
  let edgeLimitReached = false;
  function result(
    rootId: string | null,
    project: string | null,
    nodeIds: Set<string>,
    edges: GraphEdge[],
    diagnosticsIds: Set<string>,
  ): GraphNeighborhood {
    const nodes = Array.from(nodeIds)
      .map((id) => noteById.get(id))
      .filter((n): n is NoteRecord => Boolean(n));
    const stopReasons: GraphStopReason[] = [];
    if (nodeLimitReached) stopReasons.push("node_limit_reached");
    if (edgeLimitReached) stopReasons.push("edge_limit_reached");
    const truncated = stopReasons.length > 0;
    if (!truncated) stopReasons.push(nodes.length ? "complete" : "no_match");
    return {
      rootId, project, nodes,
      // Never return an edge whose endpoint is absent, even under an explicit
      // cross-project request. Unresolved references have a separate field.
      edges: edges.filter((e) => e.targetId !== null && nodeIds.has(e.sourceId) && nodeIds.has(e.targetId)),
      danglingLinks: danglingLinks.filter((d) => diagnosticsIds.has(d.sourceId)),
      orphanIds: orphanIds.filter((id) => diagnosticsIds.has(id)),
      truncated, stopReason: stopReasons[0]!, stopReasons, edgesEvaluated, limits,
    };
  }

  // Project-wide or whole-vault overview.
  if (!opts.id) {
    const active = allNotes.filter((n) => !n.isArchived && n.status !== "archived");
    const candidates = normProject
      ? active.filter((n) => normalizeProjectSlug(n.project) === normProject)
      : active;
    const diagnosticIds = new Set((normProject ? candidates : allNotes).map((n) => n.id));
    const visited = new Set(candidates.slice(0, maxNodes).map((n) => n.id));
    const seedIds = new Set(visited);
    const activeIds = new Set(active.map((n) => n.id));
    nodeLimitReached = candidates.length > maxNodes;

    // Cross-project overview expansion is explicit: include reachable neighbor
    // endpoints when room remains, never emit unattached external edges.
    const expand = Boolean(normProject && allowCrossProject);
    const candidateEdges = allEdges.filter((e) => {
      if (!e.targetId || !activeIds.has(e.sourceId) || !activeIds.has(e.targetId)) return false;
      return expand
        ? seedIds.has(e.sourceId) || seedIds.has(e.targetId)
        : seedIds.has(e.sourceId) && seedIds.has(e.targetId);
    });
    const matchedEdges: GraphEdge[] = [];
    for (const edge of candidateEdges) {
      if (edgesEvaluated >= maxEdgesVisited) {
        edgeLimitReached = true;
        break;
      }
      edgesEvaluated++;
      if (expand) {
        const peer = seedIds.has(edge.sourceId) ? edge.targetId! : edge.sourceId;
        if (!visited.has(peer)) {
          if (visited.size >= maxNodes) {
            nodeLimitReached = true;
            continue;
          }
          visited.add(peer);
        }
      }
      matchedEdges.push(edge);
    }
    return result(null, normProject, visited, matchedEdges, diagnosticIds);
  }

  // BFS neighborhood around a specific root note. A supplied project takes
  // precedence, otherwise infer the root's project (including global/null).
  const root = getNoteByIdOrPath(db, opts.id);
  if (!root) throw new Error(`Note not found: "${opts.id}"`);
  const rootProject = normalizeProjectSlug(root.project);
  const scopeProject = normProject ?? rootProject;
  if (!allowCrossProject && normProject && rootProject !== normProject) {
    return result(root.id, normProject, new Set(), [], new Set());
  }
  const isInScope = (noteId: string): boolean => {
    const note = noteById.get(noteId);
    return Boolean(note && (allowCrossProject || normalizeProjectSlug(note.project) === scopeProject));
  };

  // Index edges by endpoint so BFS examines only bounded incident edges. The
  // cap counts incidence examinations, not SQL rows used to build the index.
  const outBySource = new Map<string, GraphEdge[]>();
  const inByTarget = new Map<string, GraphEdge[]>();
  for (const edge of allEdges) {
    if (!edge.targetId || !isInScope(edge.sourceId) || !isInScope(edge.targetId)) continue;
    const outList = outBySource.get(edge.sourceId) ?? [];
    outList.push(edge);
    outBySource.set(edge.sourceId, outList);
    const inList = inByTarget.get(edge.targetId) ?? [];
    inList.push(edge);
    inByTarget.set(edge.targetId, inList);
  }

  const visited = new Set<string>([root.id]);
  let frontier = [root.id];
  const matchedEdges: GraphEdge[] = [];
  const edgeSeen = new Set<GraphEdge>();

  function observeEdge(edge: GraphEdge, neighbor: string, nextFrontier: string[]): boolean {
    if (edgesEvaluated >= maxEdgesVisited) {
      edgeLimitReached = true;
      return false;
    }
    edgesEvaluated++;
    if (!edgeSeen.has(edge)) {
      edgeSeen.add(edge);
      matchedEdges.push(edge);
    }
    if (!visited.has(neighbor)) {
      if (visited.size >= maxNodes) {
        nodeLimitReached = true;
      } else {
        visited.add(neighbor);
        nextFrontier.push(neighbor);
      }
    }
    return true;
  }

  traversal: for (let depth = 0; depth < hops && frontier.length > 0; depth++) {
    const nextFrontier: string[] = [];
    for (const nodeId of frontier) {
      if (direction === "both" || direction === "out") {
        for (const edge of outBySource.get(nodeId) ?? []) {
          if (!observeEdge(edge, edge.targetId!, nextFrontier)) break traversal;
        }
      }
      if (direction === "both" || direction === "in") {
        for (const edge of inByTarget.get(nodeId) ?? []) {
          if (!observeEdge(edge, edge.sourceId, nextFrontier)) break traversal;
        }
      }
    }
    frontier = nextFrontier;
  }
  return result(root.id, normProject ?? rootProject, visited, matchedEdges, visited);
}
