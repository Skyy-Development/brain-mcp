---
name: vault-memory
description: Use AI Brain MCP to hydrate project context, retrieve targeted evidence, inspect exact code provenance, coordinate agents and write revision-safe checkpoints with bounded context.
---

# Vault Memory Workflow

Use this skill whenever the `ai-brain-vault` MCP server is available.

## 1. Session Start — Hydrate in One Call
Instead of reading multiple history files or re-discovering past decisions, invoke:
- `vault_context(project="<project-slug>", task="<current task>", budget_tokens=800)` for a scoped checkpoint, facts, ranked notes and selected evidence.
- Discover extensions with `vault_tools` and inspect a single tool's arguments with `vault_tool_help`. Older deployments can use `vault_brief(project="<project-slug>", topic="<current task>", budget_tokens=800)`.

If a note ID from the brief is already in your conversation context, pass `exclude_ids` to avoid paying for it twice.

## 2. Targeted Lookup — Zoom L0 → L1 → L2
1. **L0/L1 Search:** `vault_search(query="...", project="...", depth="snippets", max_tokens=700)`
2. **L1 Summary & TOC:** `vault_read(id="...", level="summary")` — inspect the per-section token counts before fetching body text.
3. **L2 Slice:** `vault_read(id="...", level="section", sections=["Exact Heading"])`
4. **Delta Check:** Use `vault_delta` for multiple known project revisions or pass `if_changed_since_rev=<rev>` for an unchanged single note. Use `known_revs` for mixed batch revisions; `vault_batch` groups independent scoped reads.
5. **Code scope:** `vault_preflight` checks indexed commit/file status and conflicts without mutating claims. `vault_repo_summary`, `vault_trace`, and `vault_impact` summarize the exact indexed snapshot, not remote HEAD or runtime proof. Respect returned scope/partial evidence. Use `vault_handoff_brief` to inspect handoffs, then act explicitly through `vault_collab`.

## 3. Low-Token Writing & Editing
- **Updating an existing note:** Use `vault_patch` (`upsert_section`, `append_section`, `replace_block`, or `update_meta`) with `expected_rev` so you only emit the changed section rather than regenerating the entire note.
- **Replacing an outdated decision:** Use `vault_patch(id="<old-id>", op="supersede", superseded_by="<new-id>")` so search automatically demotes the old ADR.
- **Creating a new note:** Use `vault_write` with:
  - `tldr`: ≤160 chars, information-dense
  - `summary`: 3–5 bullet takeaways (auto-formatted into `## Executive Summary`)
  - `body`: clean `##` headings and `[[note-id]]` wikilinks
  - Never write raw secrets, tokens, or API keys (blocked/redacted by the vault security guard).

## 4. Session End — Save a Checkpoint
Before finishing a multi-step task or compacting context, call `vault_write`:
- `type: "checkpoint"`
- `project: "<project-slug>"`
- Sections: `## Completed`, `## Key Decisions`, `## Open Blockers`, `## Next 3 Steps`, `## File Pointers`
- Target ≤350 tokens total so future sessions hydrate instantaneously.
