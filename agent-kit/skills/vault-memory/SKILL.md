---
name: vault-memory
description: Use the connected AI Brain MCP Vault (ai-brain-vault) to hydrate project context, read notes progressively (L0-L3), patch sections surgically, and save compact session checkpoints to cut token usage by 70-90%.
---

# Vault Memory Workflow

Use this skill whenever the `ai-brain-vault` MCP server is available.

## 1. Session Start — Hydrate in One Call
Instead of reading multiple history files or re-discovering past decisions, invoke:
- `vault_brief(project="<project-slug>", topic="<current task>", budget_tokens=800)`

If a note ID from the brief is already in your conversation context, pass `exclude_ids` to avoid paying for it twice.

## 2. Targeted Lookup — Zoom L0 → L1 → L2
1. **L0/L1 Search:** `vault_search(query="...", project="...", depth="snippets", max_tokens=700)`
2. **L1 Summary & TOC:** `vault_read(id="...", level="summary")` — inspect the per-section token counts before fetching body text.
3. **L2 Slice:** `vault_read(id="...", level="section", sections=["Exact Heading"])`
4. **Delta Check:** When polling a shared coordination note, pass `if_changed_since_rev=<rev>` to get a ~8-token `304 UNCHANGED` response if nothing changed.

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
