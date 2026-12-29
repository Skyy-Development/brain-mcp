import type { DatabaseSync } from "node:sqlite";
import type { GraphEdge, LinkRelation, NoteRecord } from "../core/types.js";
import { getNoteByIdOrPath, listAllNotes, normalizeProjectSlug } from "./search.js";

export interface GraphNeighborhood {
  rootId: string | null;
  project: string | null;
  nodes: NoteRecord[];
  edges: GraphEdge[];
  danglingLinks: Array<{ sourceId: string; targetRef: string; relation: LinkRelation }>;
  orphanIds: string[];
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
  const hops = opts.hops ?? 1;
  const direction = opts.direction ?? "both";
  const maxNodes = Math.max(1, Math.min(100, opts.maxNodes ?? 25));
  const allowCrossProject = opts.allowCrossProject ?? false;
  const normProject = normalizeProjectSlug(opts.project);
  const maxEdgesVisited = Math.max(1, opts.maxEdgesVisited ?? Math.max(maxNodes * 16, 200));

  const allNotes = listAllNotes(db, { includeArchived: true });
  const noteById = new Map<string, NoteRecord>(allNotes.map((n) => [n.id, n]));

  const rawEdges = db
    .prepare("SELECT source_id, target_ref, target_id, relation, context FROM links")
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

  // Compute orphans (active non-index notes with 0 in-links and 0 out-links)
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

  // Project-wide subgraph
  if (!opts.id && normProject) {
    const projectNotes = allNotes
      .filter((n) => normalizeProjectSlug(n.project) === normProject && !n.isArchived)
      .slice(0, maxNodes);
    const idSet = new Set(projectNotes.map((n) => n.id));
    const subEdges = allEdges
      .filter((e) =>
        allowCrossProject
          ? idSet.has(e.sourceId) || (e.targetId !== null && idSet.has(e.targetId))
          : idSet.has(e.sourceId) && e.targetId !== null && idSet.has(e.targetId),
      )
      .slice(0, maxEdgesVisited);
    return {
      rootId: null,
      project: normProject,
      nodes: projectNotes,
      edges: subEdges,
      danglingLinks: danglingLinks.filter((d) => idSet.has(d.sourceId)),
      orphanIds: orphanIds.filter((id) => idSet.has(id)),
    };
  }

  // Whole-vault overview if neither id nor project specified
  if (!opts.id) {
    const topNodes = allNotes.filter((n) => !n.isArchived).slice(0, maxNodes);
    const idSet = new Set(topNodes.map((n) => n.id));
    return {
      rootId: null,
      project: null,
      nodes: topNodes,
      edges: allEdges
        .filter((e) => idSet.has(e.sourceId) && e.targetId !== null && idSet.has(e.targetId))
        .slice(0, maxEdgesVisited),
      danglingLinks,
      orphanIds,
    };
  }

  // BFS neighborhood around a specific root note
  const root = getNoteByIdOrPath(db, opts.id);
  if (!root) {
    throw new Error(`Note not found: "${opts.id}"`);
  }

  const scopeProject = !allowCrossProject && normProject ? normProject : null;
  if (scopeProject && normalizeProjectSlug(root.project) !== scopeProject) {
    return {
      rootId: root.id,
      project: scopeProject,
      nodes: [],
      edges: [],
      danglingLinks: [],
      orphanIds: [],
    };
  }

  const isInScope = (noteId: string): boolean => {
    if (!scopeProject) return true;
    const note = noteById.get(noteId);
    return Boolean(note && normalizeProjectSlug(note.project) === scopeProject);
  };

  // Index edges by endpoint so BFS inspects only incident edges under maxEdgesVisited budget
  const outBySource = new Map<string, GraphEdge[]>();
  const inByTarget = new Map<string, GraphEdge[]>();
  for (const edge of allEdges) {
    const outList = outBySource.get(edge.sourceId) ?? [];
    outList.push(edge);
    outBySource.set(edge.sourceId, outList);
    if (edge.targetId) {
      const inList = inByTarget.get(edge.targetId) ?? [];
      inList.push(edge);
      inByTarget.set(edge.targetId, inList);
    }
  }

  const visited = new Set<string>([root.id]);
  let frontier = new Set<string>([root.id]);
  const matchedEdges: GraphEdge[] = [];
  const edgeSeen = new Set<string>();
  let edgesVisited = 0;

  for (let depth = 0; depth < hops && edgesVisited < maxEdgesVisited; depth++) {
    const nextFrontier = new Set<string>();
    for (const nodeId of frontier) {
      if (edgesVisited >= maxEdgesVisited) break;

      if (direction === "both" || direction === "out") {
        for (const edge of outBySource.get(nodeId) ?? []) {
          if (edgesVisited >= maxEdgesVisited) break;
          edgesVisited++;
          if (edge.targetId && !isInScope(edge.targetId)) continue;

          const key = `${edge.sourceId}->${edge.targetRef}:${edge.relation}`;
          if (!edgeSeen.has(key)) {
            edgeSeen.add(key);
            matchedEdges.push(edge);
          }
          if (edge.targetId && !visited.has(edge.targetId) && visited.size < maxNodes) {
            visited.add(edge.targetId);
            nextFrontier.add(edge.targetId);
          }
        }
      }

      if (direction === "both" || direction === "in") {
        for (const edge of inByTarget.get(nodeId) ?? []) {
          if (edgesVisited >= maxEdgesVisited) break;
          edgesVisited++;
          if (!isInScope(edge.sourceId)) continue;

          const key = `${edge.sourceId}->${edge.targetRef}:${edge.relation}`;
          if (!edgeSeen.has(key)) {
            edgeSeen.add(key);
            matchedEdges.push(edge);
          }
          if (!visited.has(edge.sourceId) && visited.size < maxNodes) {
            visited.add(edge.sourceId);
            nextFrontier.add(edge.sourceId);
          }
        }
      }
    }
    frontier = nextFrontier;
    if (frontier.size === 0) break;
  }

  const nodes = Array.from(visited)
    .map((id) => noteById.get(id))
    .filter((n): n is NoteRecord => Boolean(n));

  return {
    rootId: root.id,
    project: scopeProject ?? root.project,
    nodes,
    edges: matchedEdges,
    danglingLinks: danglingLinks.filter((d) => visited.has(d.sourceId)),
    orphanIds: [],
  };
}
