import path from "node:path";
import { slugify } from "./parser.js";
import type { NoteRecord, NoteType, TelemetrySummary } from "./types.js";

export const VAULT_DIRECTORIES = [
  "00_INDEX",
  "01_PROJECTS",
  "02_AREAS/infrastructure",
  "02_AREAS/standards",
  "02_AREAS/workflows",
  "03_KNOWLEDGE/concepts",
  "03_KNOWLEDGE/patterns",
  "03_KNOWLEDGE/snippets",
  "04_SESSIONS",
  "05_LOGS/decisions",
  "05_LOGS/daily",
  "99_ARCHIVE/sessions",
  "99_ARCHIVE/superseded",
] as const;

export function routeNoteRelativePath(opts: {
  id: string;
  type: NoteType;
  title: string;
  project?: string | null;
  createdIso: string;
}): string {
  const slug = slugify(opts.title, 44);
  const datePart = opts.createdIso.slice(0, 10);
  const monthPart = opts.createdIso.slice(0, 7);

  switch (opts.type) {
    case "project": {
      const proj = slugify(opts.project ?? opts.title, 40);
      return path.posix.join("01_PROJECTS", proj, "_overview.md");
    }
    case "checkpoint":
      return path.posix.join("04_SESSIONS", monthPart, `${datePart}_${slug}_${opts.id}.md`);
    case "decision":
      if (opts.project) {
        return path.posix.join("01_PROJECTS", slugify(opts.project, 40), `${opts.id}_${slug}.md`);
      }
      return path.posix.join("05_LOGS/decisions", `${opts.id}_${slug}.md`);
    case "concept":
      return path.posix.join("03_KNOWLEDGE/concepts", `${opts.id}_${slug}.md`);
    case "log":
      return path.posix.join("05_LOGS/daily", `${datePart}_${opts.id}.md`);
    case "summary":
      if (opts.project) {
        return path.posix.join("01_PROJECTS", slugify(opts.project, 40), `${opts.id}_${slug}.md`);
      }
      return path.posix.join("03_KNOWLEDGE/patterns", `${opts.id}_${slug}.md`);
    case "note":
    default:
      if (opts.project) {
        return path.posix.join("01_PROJECTS", slugify(opts.project, 40), `${opts.id}_${slug}.md`);
      }
      return path.posix.join("03_KNOWLEDGE/concepts", `${opts.id}_${slug}.md`);
  }
}

export function renderProgressBar(percent: number, width = 18): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  return `[${"█".repeat(filled)}${"░".repeat(Math.max(0, width - filled))}]`;
}

function padRight(str: string, len: number): string {
  if (str.length >= len) return str.slice(0, len);
  return str + " ".repeat(len - str.length);
}

export function renderMasterIndexMarkdown(opts: {
  vaultRoot: string;
  notes: NoteRecord[];
  sectionCount: number;
  edgeCount: number;
  danglingCount: number;
  telemetry: TelemetrySummary;
  generatedAt: string;
}): string {
  const activeNotes = opts.notes.filter((n) => !n.isArchived);
  const archivedCount = opts.notes.length - activeNotes.length;

  const projectsMap = new Map<string, NoteRecord[]>();
  for (const n of activeNotes) {
    if (n.project) {
      const list = projectsMap.get(n.project) ?? [];
      list.push(n);
      projectsMap.set(n.project, list);
    }
  }

  const recentCheckpoints = activeNotes
    .filter((n) => n.type === "checkpoint")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 6);

  const evergreenNotes = activeNotes
    .filter((n) => n.status === "evergreen" || n.type === "decision" || n.type === "concept")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 10);

  const bar = renderProgressBar(opts.telemetry.savingsPercent, 16);
  const savedStr = opts.telemetry.totalSavedTokens.toLocaleString("en-US");
  const pctStr = `${opts.telemetry.savingsPercent.toFixed(1)}%`;

  const banner = [
    "```text",
    "╔══════════════════════════════════════════════════════════════════════════════╗",
    "║    █████╗ ██╗    ██████╗ ██████╗  █████╗ ██╗███╗   ██╗   ·  MCP VAULT        ║",
    "║   ██╔══██╗██║    ██╔══██╗██╔══██╗██╔══██╗██║████╗  ██║   ·  MAP OF CONTENT   ║",
    "║   ███████║██║    ██████╔╝██████╔╝███████║██║██╔██╗ ██║   ·  DUAL-PLANE FS    ║",
    "║   ██╔══██║██║    ██╔══██╗██╔══██╗██╔══██║██║██║╚██╗██║   ·  SQLITE FTS5      ║",
    "║   ██║  ██║██║    ██████╔╝██║  ██║██║  ██║██║██║ ╚████║   ·  L0→L3 ZOOM       ║",
    "║   ╚═╝  ╚═╝╚═╝    ╚═════╝ ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝╚═╝  ╚═══╝                       ║",
    "╠══════════════════════════════════════════════════════════════════════════════╣",
    `║  ${padRight(`Active: ${padRight(String(activeNotes.length), 5)} │ Archived: ${padRight(String(archivedCount), 4)} │ Sections: ${padRight(String(opts.sectionCount), 5)} │ Edges: ${opts.edgeCount}`, 74)}  ║`,
    `║  ${padRight(`Saved : ${padRight(`${savedStr} (${pctStr})`, 20)} ${bar}  p95: ${opts.telemetry.p95LatencyMs.toFixed(1)}ms`, 74)}  ║`,
    `║  ${padRight(`Synced: ${opts.generatedAt}`, 74)}  ║`,
    "╚══════════════════════════════════════════════════════════════════════════════╝",
    "```",
  ].join("\n");

  const projectRows =
    projectsMap.size === 0
      ? "_No active projects yet. Create one via `vault_write(type=\"project\", ...)`._"
      : [
          "| Project | Notes | Latest Update | Overview |",
          "| :--- | :-: | :--- | :--- |",
          ...Array.from(projectsMap.entries())
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([proj, items]) => {
              const latest = items
                .map((i) => i.updatedAt)
                .sort()
                .reverse()[0]
                ?.slice(0, 10);
              const overview = items.find((i) => i.type === "project") ?? items[0];
              return `| \`${proj}\` | ${items.length} | ${latest ?? "-"} | [[${overview?.id ?? proj}\\|${overview?.title ?? proj}]] |`;
            }),
        ].join("\n");

  const checkpointRows =
    recentCheckpoints.length === 0
      ? "_No session checkpoints yet. End long tasks with `vault_write(type=\"checkpoint\", ...)`._"
      : recentCheckpoints
          .map(
            (c) =>
              `- **[[${c.id}|${c.title}]]** (\`${c.project ?? "global"}\` · ~${c.tokenCount}t · ${c.updatedAt.slice(0, 10)}) — ${c.tldr}`,
          )
          .join("\n");

  const knowledgeRows =
    evergreenNotes.length === 0
      ? "_No decisions or evergreen notes recorded yet._"
      : evergreenNotes
          .map(
            (n) =>
              `- **[[${n.id}|${n.title}]]** \`[${n.type}/${n.status}]\` (~${n.tokenCount}t) — ${n.tldr}`,
          )
          .join("\n");

  return [
    "---",
    "id: idx-master",
    'title: "AI Brain — Master Map of Content"',
    "type: summary",
    "status: evergreen",
    "project: null",
    "tags: [index, moc, dashboard]",
    'tldr: "Auto-generated master index, project directory, and token-savings telemetry for the AI Brain vault."',
    `created: ${opts.generatedAt}`,
    `updated: ${opts.generatedAt}`,
    "author: system:vault-engine",
    "rev: 1",
    "---",
    "",
    banner,
    "",
    "## Active Projects",
    projectRows,
    "",
    "## Recent Session Checkpoints",
    checkpointRows,
    "",
    "## Key Decisions & Evergreen Knowledge",
    knowledgeRows,
    "",
    "## Directory Guide",
    "```text",
    "vault/",
    "├── 00_INDEX/       Master MOC, taxonomy, auto-generated dashboards",
    "├── 01_PROJECTS/    Active project contexts, overviews & local decisions",
    "├── 02_AREAS/       Ongoing domains (infrastructure, standards, workflows)",
    "├── 03_KNOWLEDGE/   Atomic evergreen concepts, patterns & snippets",
    "├── 04_SESSIONS/    Rolling agent checkpoints (compacted & archived over time)",
    "├── 05_LOGS/        Global ADRs (decisions/) and daily rollups (daily/)",
    "└── 99_ARCHIVE/     Cold storage (excluded from default agent search)",
    "```",
    "",
  ].join("\n");
}

export function renderTaxonomyMarkdown(nowIso: string): string {
  return `---
id: idx-taxonomy
title: "Vault Taxonomy & Writing Contract"
type: concept
status: evergreen
project: null
tags: [taxonomy, guidelines, agent-protocol]
tldr: "Canonical note types, status lifecycle, and token-saving writing rules for AI agents and humans."
created: ${nowIso}
updated: ${nowIso}
author: system:vault-engine
rev: 1
---

## Executive Summary
- Every note must include a crisp \`tldr\` (<= 160 chars) to power L0 zero-bloat search.
- Put 3–5 bullet takeaways under \`## Executive Summary\` to power L1 hydration.
- Use clear \`##\` headings so agents can read and patch L2 slices without full rewrites.
- Link related concepts with \`[[note-id]]\` to grow the knowledge graph automatically.

## Note Types
| Type | Folder | Purpose |
| :--- | :--- | :--- |
| \`project\` | \`01_PROJECTS/<slug>/_overview.md\` | High-level project mission, stack, entry points |
| \`decision\` | \`05_LOGS/decisions/\` or project folder | Architecture Decision Records (ADRs) |
| \`checkpoint\` | \`04_SESSIONS/YYYY-MM/\` | Compact session handoff (Done / Decisions / Next) |
| \`concept\` | \`03_KNOWLEDGE/concepts/\` | Atomic evergreen knowledge (1 idea = 1 note) |
| \`summary\` | \`03_KNOWLEDGE/patterns/\` or project folder | Rolled-up digests and research syntheses |
| \`log\` | \`05_LOGS/daily/\` | Dated journals and operational notes |
| \`note\` | Project folder or \`03_KNOWLEDGE/concepts/\` | General structured working note |

## Status Lifecycle
\`draft\` -> \`active\` -> \`evergreen\` (or \`superseded\` -> \`archived\`)
`;
}
