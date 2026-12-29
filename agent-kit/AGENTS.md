# AI Brain MCP Vault — Agent Memory Protocol

When the `ai-brain-vault` MCP server is connected, follow this protocol to minimize token burn and preserve institutional memory:

1. **HYDRATE ONCE (Start of Task):**
   Prefer `vault_context(project="<slug>", task="<task>", budget_tokens=800)` for checkpoint, constraints, ranked notes and bounded evidence in one call. Fall back to `vault_brief` on older servers. Use `vault_tools` for intent-based discovery and `vault_tool_help` for the exact arguments of one tool; do not enumerate full schemas unnecessarily.
2. **PROGRESSIVE READS (`L0 → L1 → L2`):**
   - Search with `vault_search(query, depth="index" | "snippets")`.
   - Read `vault_read(id, level="summary")` to inspect Executive Summary + Section TOC with per-section token counts.
   - Fetch only needed sections with `vault_read(id, level="section", sections=["..."])`. Avoid `level="full"` unless auditing or rewriting.
   - Use `vault_batch` for independent scoped reads and `vault_delta` to refresh known note revisions. Pass `known_revs` for heterogeneous batch revisions or `if_changed_since_rev` for a single note (`304 UNCHANGED`).
   - Before changing source, use `vault_preflight` with exact repo, commit, file paths and agent/project. `vault_trace` / `vault_impact` provide bounded static dependency evidence; they do not prove runtime coverage or replace tests. Use `vault_handoff_brief` to inspect work ready for handoff, then explicitly claim or accept via `vault_collab` when authorized.
3. **SURGICAL WRITES:**
   - Prefer `vault_patch(id, op="upsert_section" | "append_section", expected_rev=...)` over rewriting entire notes.
   - When creating notes with `vault_write`, always write a crisp `tldr` (≤160 chars), 3–5 bullet `summary`, clear `##` headings, and `[[note-id]]` links.
   - Use `vault_patch(op="supersede")` when an older decision is replaced.
4. **CHECKPOINT BEFORE EXIT / COMPACTION:**
   After completing a milestone or before ending a long session, save a compact `checkpoint` note (`type="checkpoint"`, ≤350 tokens) covering: Completed, Key Decisions, Open Blockers, Next 3 Steps, and File Pointers.
