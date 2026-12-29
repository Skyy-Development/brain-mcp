---
id: idx-master
title: "AI Brain — Master Map of Content"
type: summary
status: evergreen
project: null
tags: [index, moc, dashboard]
tldr: "Auto-generated master index, project directory, and token-savings telemetry for the AI Brain vault."
created: 2026-12-29T20:41:03.635Z
updated: 2026-12-29T20:41:03.635Z
author: system:vault-engine
rev: 1
---

```text
╔══════════════════════════════════════════════════════════════════════════════╗
║    █████╗ ██╗    ██████╗ ██████╗  █████╗ ██╗███╗   ██╗   ·  MCP VAULT        ║
║   ██╔══██╗██║    ██╔══██╗██╔══██╗██╔══██╗██║████╗  ██║   ·  MAP OF CONTENT   ║
║   ███████║██║    ██████╔╝██████╔╝███████║██║██╔██╗ ██║   ·  DUAL-PLANE FS    ║
║   ██╔══██║██║    ██╔══██╗██╔══██╗██╔══██║██║██║╚██╗██║   ·  SQLITE FTS5      ║
║   ██║  ██║██║    ██████╔╝██║  ██║██║  ██║██║██║ ╚████║   ·  L0→L3 ZOOM       ║
║   ╚═╝  ╚═╝╚═╝    ╚═════╝ ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝╚═╝  ╚═══╝                       ║
╠══════════════════════════════════════════════════════════════════════════════╣
║  Active: 9     │ Archived: 0    │ Sections: 33    │ Edges: 28                ║
║  Saved : 6,639 (58.0%)        [█████████░░░░░░░]  p95: 7.0ms                 ║
║  Synced: 2026-12-29T20:41:03.635Z                                            ║
╚══════════════════════════════════════════════════════════════════════════════╝
```

## Active Projects
| Project | Notes | Latest Update | Overview |
| :--- | :-: | :--- | :--- |
| `ai-brain` | 8 | 2026-12-29 | [[prj-ai-brain\|AI Brain MCP Vault]] |

## Recent Session Checkpoints
- **[[chk-v1-launch-verified|v1.0 Build & Real-Time Verification Checkpoint]]** (`ai-brain` · ~345t · 2026-12-29) — v1.0 built & verified: 9/9 tests, live Stdio + HTTP + watcher pass, 96%+ token reduction.

## Key Decisions & Evergreen Knowledge
- **[[con-surgical-occ-patching|Surgical Section Patching & OCC]]** `[concept/evergreen]` (~185t) — Patch single Markdown headings with expected_rev to cut output tokens 80-95% and stop clobbers.
- **[[con-progressive-disclosure|Progressive Disclosure L0-L3 Pattern]]** `[concept/evergreen]` (~261t) — Zoom from L0 index (25t) -> L1 summary+TOC (140t) -> L2 section slice -> L3 full only on demand.
- **[[adr-legacy-sse-transport|Legacy HTTP+SSE Transport]]** `[decision/superseded]` (~158t) — Initial draft proposed stateful HTTP+SSE sessions for remote agents.
- **[[adr-stateless-streamable-http|Stateless Streamable HTTP Daemon]]** `[decision/evergreen]` (~202t) — Serve /mcp via stateless StreamableHTTPServerTransport on loopback with Host DNS-rebinding guard.
- **[[adr-lean-7-tool-surface|Consolidated 7-Tool MCP Surface]]** `[decision/evergreen]` (~226t) — Cap MCP surface at 7 high-leverage tools (~1.6k tok schema) instead of 30+ granular CRUD tools.
- **[[adr-dual-plane-sqlite|Dual-Plane Markdown + node:sqlite WAL]]** `[decision/evergreen]` (~305t) — Store canonical notes as Obsidian/Git Markdown and mirror into built-in node:sqlite WAL FTS5.
- **[[idx-taxonomy|Vault Taxonomy & Writing Contract]]** `[concept/evergreen]` (~379t) — Canonical note types, status lifecycle, and token-saving writing rules for AI agents and humans.

## Directory Guide
```text
vault/
├── 00_INDEX/       Master MOC, taxonomy, auto-generated dashboards
├── 01_PROJECTS/    Active project contexts, overviews & local decisions
├── 02_AREAS/       Ongoing domains (infrastructure, standards, workflows)
├── 03_KNOWLEDGE/   Atomic evergreen concepts, patterns & snippets
├── 04_SESSIONS/    Rolling agent checkpoints (compacted & archived over time)
├── 05_LOGS/        Global ADRs (decisions/) and daily rollups (daily/)
└── 99_ARCHIVE/     Cold storage (excluded from default agent search)
```
