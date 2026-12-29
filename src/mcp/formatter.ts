import type { GraphNeighborhood } from "../store/graph.js";
import type { VaultStats, WriteResult } from "../store/engine.js";

export function formatWriteReceipt(res: WriteResult, opLabel?: string): string {
  const action = opLabel ? `PATCHED(${opLabel})` : res.created ? "CREATED" : "UPDATED";
  const parts = [
    `${action} [${res.id}] rev:${res.rev} ~${res.tokenCount}t path:${res.path}`,
  ];
  if (res.warnings.length > 0) {
    parts.push(`WARN: ${res.warnings.join(" | ")}`);
  }
  return parts.join("\n");
}

export function formatGraphCompact(g: GraphNeighborhood): string {
  const scope = g.rootId
    ? `root:[${g.rootId}]`
    : g.project
      ? `project:${g.project}`
      : "vault:all";
  const prefix = g.nodes.length === 0 ? "NO_MATCH | " : "";
  const lines: string[] = [
    `${prefix}GRAPH ${scope} | nodes:${g.nodes.length} | edges:${g.edges.length} | dangling:${g.danglingLinks.length}`,
  ];
  if (g.truncated) {
    lines.push(`STOP: ${g.stopReasons.join(", ")} | nodes:${g.nodes.length}/${g.limits.maxNodes} | edges evaluated:${g.edgesEvaluated}/${g.limits.maxEdgesVisited}`);
  }

  if (g.nodes.length > 0) {
    lines.push("NODES:");
    for (const n of g.nodes) {
      lines.push(`- [${n.id}] ${n.title} (${n.type}|${n.status}|~${n.tokenCount}t)`);
    }
  }

  if (g.edges.length > 0) {
    lines.push("EDGES:");
    for (const e of g.edges) {
      const target = e.targetId ? `[${e.targetId}]` : `[[${e.targetRef}]]?`;
      lines.push(`  [${e.sourceId}] --${e.relation}--> ${target}`);
    }
  }

  if (g.danglingLinks.length > 0) {
    lines.push(
      `DANGLING: ${g.danglingLinks.slice(0, 10).map((d) => `${d.sourceId}->${d.targetRef}`).join(", ")}`,
    );
  }
  if (g.orphanIds.length > 0) {
    lines.push(`ORPHANS(${g.orphanIds.length}): ${g.orphanIds.slice(0, 12).join(", ")}`);
  }

  return lines.join("\n");
}

export function formatMaintainCompact(result: Record<string, unknown>): string {
  if ("telemetry" in result && "activeNotes" in result) {
    const s = result as unknown as VaultStats;
    const t = s.telemetry;
    const scope = s.project ? ` proj:${s.project} |` : "";
    const lines = [
      `STATS${scope} notes:${s.activeNotes} active / ${s.archivedNotes} archived | sections:${s.sectionCount} | edges:${s.edgeCount} (dangling:${s.danglingLinkCount})`,
      `SAVINGS served:${t.totalServedTokens}t vs baseline:${t.totalBaselineTokens}t | saved:${t.totalSavedTokens}t (${t.savingsPercent.toFixed(1)}%) | p95:${t.p95LatencyMs.toFixed(1)}ms | 304_hits:${t.cacheHits304}`,
    ];
    if (s.projects.length > 0) {
      lines.push(
        `PROJECTS: ${s.projects.map((p) => `${p.name}(${p.noteCount})`).join(", ")}`,
      );
    }
    return lines.join("\n");
  }
  return JSON.stringify(result, null, 2);
}
