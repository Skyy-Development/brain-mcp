import path from "node:path";
import { renderProgressBar } from "../core/templates.js";
import type { VaultStats } from "../store/engine.js";
import type { GraphNeighborhood } from "../store/graph.js";

function fit(str: string, width: number): string {
  if (str.length > width) return `${str.slice(0, Math.max(1, width - 1))}…`;
  return str.padEnd(width, " ");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function renderCliBanner(): string {
  return [
    "╔══════════════════════════════════════════════════════════════════════════════╗",
    "║    █████╗ ██╗    ██████╗ ██████╗  █████╗ ██╗███╗   ██╗                       ║",
    "║   ██╔══██╗██║    ██╔══██╗██╔══██╗██╔══██╗██║████╗  ██║   MCP KNOWLEDGE VAULT ║",
    "║   ███████║██║    ██████╔╝██████╔╝███████║██║██╔██╗ ██║   Dual-Plane · FTS5   ║",
    "║   ██╔══██║██║    ██╔══██╗██╔══██╗██╔══██║██║██║╚██╗██║   L0→L3 Token Guard   ║",
    "║   ██║  ██║██║    ██████╔╝██║  ██║██║  ██║██║██║ ╚████║   Stdio + HTTP MCP    ║",
    "║   ╚═╝  ╚═╝╚═╝    ╚═════╝ ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝╚═╝  ╚═══╝                       ║",
    "╚══════════════════════════════════════════════════════════════════════════════╝",
  ].join("\n");
}

export function renderStatusDashboard(stats: VaultStats, endpoint?: string): string {
  const t = stats.telemetry;
  const bar = renderProgressBar(t.savingsPercent, 16);
  const cachePct = t.totalCalls > 0 ? Math.round((t.cacheHits304 / t.totalCalls) * 100) : 0;

  const lines: string[] = [
    "┌──────────────────────────────────────────────────────────────────────────────┐",
    `│  ${fit("AI BRAIN · MCP VAULT STATUS", 46)} ${fit(endpoint ? `HTTP: ${endpoint}` : "Mode: Local / Dual-Transport", 29)}│`,
    `│  Vault: ${fit(stats.vaultRoot, 68)} │`,
    "├──────────────────────────────────────┬───────────────────────────────────────┤",
    `│  ${fit("STORAGE & INDEX", 35)} │  ${fit("TOKEN SAVINGS (30 DAYS)", 36)} │`,
    `│  Notes Indexed : ${fit(`${stats.activeNotes} (${stats.archivedNotes} arch)`, 19)} │  Baseline Raw : ${fit(`${t.totalBaselineTokens.toLocaleString("en-US")} tok`, 21)} │`,
    `│  Sections AST  : ${fit(String(stats.sectionCount), 19)} │  Served Wire  : ${fit(`${t.totalServedTokens.toLocaleString("en-US")} tok`, 21)} │`,
    `│  Graph Edges   : ${fit(`${stats.edgeCount} (${stats.danglingLinkCount} dang)`, 19)} │  Net Saved    : ${fit(`${t.totalSavedTokens.toLocaleString("en-US")} (${t.savingsPercent.toFixed(1)}%)`, 21)} │`,
    `│  Index Health  : ${fit(`[OK] WAL · ${formatBytes(stats.dbSizeBytes)}`, 19)} │  Efficiency   : ${fit(bar, 21)} │`,
    `│  Query p95     : ${fit(`${t.p95LatencyMs.toFixed(2)} ms (${t.totalCalls} calls)`, 19)} │  304 Cache    : ${fit(`${t.cacheHits304} hits (${cachePct}%)`, 21)} │`,
    "├──────────────────────────────────────┴───────────────────────────────────────┤",
    `│  ${fit("ACTIVE PROJECTS", 75)} │`,
  ];

  if (stats.projects.length === 0) {
    lines.push(
      `│  ${fit("(no project notes yet — create via vault_write(type='project'))", 75)} │`,
    );
  } else {
    for (const p of stats.projects.slice(0, 8)) {
      const row = `● ${fit(p.name, 22)} │ ${fit(`${p.noteCount} notes`, 10)} │ ${fit(`${p.checkpointCount} chk`, 8)} │ Updated: ${p.latestUpdated.slice(0, 10)}`;
      lines.push(`│  ${fit(row, 75)} │`);
    }
  }

  lines.push("└──────────────────────────────────────────────────────────────────────────────┘");
  return lines.join("\n");
}

export function renderGraphTree(g: GraphNeighborhood): string {
  const nodeMap = new Map(g.nodes.map((n) => [n.id, n]));
  const lines: string[] = [];

  if (g.rootId) {
    const root = nodeMap.get(g.rootId);
    lines.push(
      `  [${g.rootId}] ${root?.title ?? g.rootId}  (${root?.type ?? "?"} · ${root?.status ?? "?"} · ~${root?.tokenCount ?? 0}t)`,
    );

    const outgoing = g.edges.filter((e) => e.sourceId === g.rootId);
    const incoming = g.edges.filter((e) => e.targetId === g.rootId);
    const items: string[] = [];

    for (const e of outgoing) {
      const targetNode = e.targetId ? nodeMap.get(e.targetId) : undefined;
      const label = targetNode
        ? `[${targetNode.id}] ${targetNode.title} (${targetNode.status})`
        : `[[${e.targetRef}]] (dangling)`;
      items.push(`──${e.relation}──▶ ${label}`);
    }

    for (const e of incoming) {
      const srcNode = nodeMap.get(e.sourceId);
      const label = srcNode
        ? `[${srcNode.id}] ${srcNode.title} (${srcNode.type})`
        : `[${e.sourceId}]`;
      items.push(`◀── ${e.relation} by  ${label}`);
    }

    if (items.length === 0) {
      lines.push("  └── (no connected edges yet)");
    } else {
      items.forEach((item, idx) => {
        const branch = idx === items.length - 1 ? "└──" : "├──";
        lines.push(`  ${branch} ${item}`);
      });
    }
  } else {
    lines.push(
      `  KNOWLEDGE GRAPH (${g.project ? `project:${g.project}` : "vault"}) — ${g.nodes.length} nodes · ${g.edges.length} edges`,
    );
    for (const e of g.edges.slice(0, 30)) {
      const dst = e.targetId ? `[${e.targetId}]` : `[[${e.targetRef}]]?`;
      lines.push(`  ├── [${e.sourceId}] ──${e.relation}──▶ ${dst}`);
    }
    if (g.edges.length === 0) {
      lines.push("  └── (no wikilink edges found yet)");
    }
  }

  if (g.danglingLinks.length > 0) {
    lines.push(
      `\n  [WARN] Dangling links (${g.danglingLinks.length}): ${g.danglingLinks
        .slice(0, 8)
        .map((d) => `${d.sourceId}→${d.targetRef}`)
        .join(", ")}`,
    );
  }
  if (g.orphanIds.length > 0) {
    lines.push(
      `  [INFO] Orphan notes (${g.orphanIds.length}): ${g.orphanIds.slice(0, 10).join(", ")}`,
    );
  }

  return lines.join("\n");
}

export function renderDoctorReport(
  stats: VaultStats,
  lint: {
    danglingLinks: Array<{ sourceId: string; targetRef: string }>;
    orphanNotes: string[];
    staleCheckpoints: string[];
    expiredNotes: string[];
  },
): string {
  const check = (ok: boolean, label: string, detail: string) =>
    `│  ${ok ? "[ OK ]" : "[WARN]"} ${fit(label, 24)} │ ${fit(detail, 42)} │`;

  return [
    "┌──────────────────────────────────────────────────────────────────────────────┐",
    `│  ${fit("AI BRAIN · VAULT DOCTOR DIAGNOSTICS", 75)} │`,
    "├──────────────────────────────────┬───────────────────────────────────────────┤",
    check(true, "SQLite WAL Index", `${stats.activeNotes} active, ${stats.sectionCount} sections`),
    check(
      lint.danglingLinks.length === 0,
      "Wikilink Integrity",
      lint.danglingLinks.length === 0
        ? "All wikilinks resolved"
        : `${lint.danglingLinks.length} dangling link(s)`,
    ),
    check(
      lint.staleCheckpoints.length === 0,
      "Session Compaction",
      lint.staleCheckpoints.length === 0
        ? "No stale checkpoints"
        : `${lint.staleCheckpoints.length} checkpoint(s) ready to compact`,
    ),
    check(
      lint.expiredNotes.length === 0,
      "TTL / Expirations",
      lint.expiredNotes.length === 0
        ? "No expired notes"
        : `${lint.expiredNotes.length} expired note(s)`,
    ),
    check(
      lint.orphanNotes.length <= 5,
      "Graph Connectivity",
      `${lint.orphanNotes.length} unlinked orphan note(s)`,
    ),
    "└──────────────────────────────────┴───────────────────────────────────────────┘",
  ].join("\n");
}

export function renderMcpConfigSnippets(repoRoot: string, vaultRoot: string, port: number): string {
  const stdioEntry = path.join(repoRoot, "dist", "mcp-stdio.js").replace(/\\/g, "/");
  const normVault = vaultRoot.replace(/\\/g, "/");

  const stdioJson = JSON.stringify(
    {
      mcpServers: {
        "ai-brain-vault": {
          command: "node",
          args: [stdioEntry],
          env: {
            VAULT_ROOT: normVault,
          },
        },
      },
    },
    null,
    2,
  );

  const httpJson = JSON.stringify(
    {
      mcpServers: {
        "ai-brain-vault": {
          url: `http://127.0.0.1:${port}/mcp`,
        },
      },
    },
    null,
    2,
  );

  return [
    "── Option A: Stdio (Zero-config single-client) ───────────────────────────────",
    stdioJson,
    "",
    "── Option B: Streamable HTTP Daemon (Recommended for multi-agent swarms) ─────",
    "Run daemon: `npm run mcp:http` (or `node dist/cli.js serve`)",
    httpJson,
  ].join("\n");
}
