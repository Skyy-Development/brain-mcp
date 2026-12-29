# AI Brain MCP Vault — Agent Memory Protocol

When the `ai-brain-vault` MCP server is connected, follow this protocol to minimize token burn and preserve institutional memory:

1. **HYDRATE ONCE (Start of Task):**
   Call `vault_brief(project="<slug>", topic="<task>", budget_tokens=800)` before doing broad codebase or note exploration.
2. **PROGRESSIVE READS (`L0 → L1 → L2`):**
   - Search with `vault_search(query, depth="index" | "snippets")`.
   - Read `vault_read(id, level="summary")` to inspect Executive Summary + Section TOC with per-section token counts.
   - Fetch only needed sections with `vault_read(id, level="section", sections=["..."])`. Avoid `level="full"` unless auditing or rewriting.
   - Pass `if_changed_since_rev` when re-checking a note already in context (`304 UNCHANGED`).
3. **SURGICAL WRITES:**
   - Prefer `vault_patch(id, op="upsert_section" | "append_section", expected_rev=...)` over rewriting entire notes.
   - When creating notes with `vault_write`, always write a crisp `tldr` (≤160 chars), 3–5 bullet `summary`, clear `##` headings, and `[[note-id]]` links.
   - Use `vault_patch(op="supersede")` when an older decision is replaced.
4. **CHECKPOINT BEFORE EXIT / COMPACTION:**
   After completing a milestone or before ending a long session, save a compact `checkpoint` note (`type="checkpoint"`, ≤350 tokens) covering: Completed, Key Decisions, Open Blockers, Next 3 Steps, and File Pointers.
