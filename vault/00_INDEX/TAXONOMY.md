---
id: idx-taxonomy
title: "Vault Taxonomy & Writing Contract"
type: concept
status: evergreen
project: null
tags: [taxonomy, guidelines, agent-protocol]
tldr: "Canonical note types, status lifecycle, and token-saving writing rules for AI agents and humans."
created: 2026-12-29T16:38:46.903Z
updated: 2026-12-29T16:38:46.903Z
author: system:vault-engine
rev: 1
---

## Executive Summary
- Every note must include a crisp `tldr` (<= 160 chars) to power L0 zero-bloat search.
- Put 3–5 bullet takeaways under `## Executive Summary` to power L1 hydration.
- Use clear `##` headings so agents can read and patch L2 slices without full rewrites.
- Link related concepts with `[[note-id]]` to grow the knowledge graph automatically.

## Note Types
| Type | Folder | Purpose |
| :--- | :--- | :--- |
| `project` | `01_PROJECTS/<slug>/_overview.md` | High-level project mission, stack, entry points |
| `decision` | `05_LOGS/decisions/` or project folder | Architecture Decision Records (ADRs) |
| `checkpoint` | `04_SESSIONS/YYYY-MM/` | Compact session handoff (Done / Decisions / Next) |
| `concept` | `03_KNOWLEDGE/concepts/` | Atomic evergreen knowledge (1 idea = 1 note) |
| `summary` | `03_KNOWLEDGE/patterns/` or project folder | Rolled-up digests and research syntheses |
| `log` | `05_LOGS/daily/` | Dated journals and operational notes |
| `note` | Project folder or `03_KNOWLEDGE/concepts/` | General structured working note |

## Status Lifecycle
`draft` -> `active` -> `evergreen` (or `superseded` -> `archived`)
