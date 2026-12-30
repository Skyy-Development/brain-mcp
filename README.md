```text
╔══════════════════════════════════════════════════════════════════════════════════╗
║                                                                                  ║
║     █████╗ ██╗    ██████╗ ██████╗  █████╗ ██╗███╗   ██╗                          ║
║    ██╔══██╗██║    ██╔══██╗██╔══██╗██╔══██╗██║████╗  ██║   MCP KNOWLEDGE VAULT    ║
║    ███████║██║    ██████╔╝██████╔╝███████║██║██╔██╗ ██║   Dual-Plane · FTS5      ║
║    ██╔══██║██║    ██╔══██╗██╔══██╗██╔══██║██║██║╚██╗██║   L0→L3 Progressive Read ║
║    ██║  ██║██║    ██████╔╝██║  ██║██║  ██║██║██║ ╚████║   Stdio + Streamable HTTP║
║    ╚═╝  ╚═╝╚═╝    ╚═════╝ ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝╚═╝  ╚═══╝                          ║
║                                                                                  ║
╚══════════════════════════════════════════════════════════════════════════════════╝
```

A local-first **Model Context Protocol (MCP) Knowledge Vault** engineered to help AI agents take notes, maintain summaries, and recall project context efficiently. Built-in telemetry estimates retrieved context savings against a full-read baseline; it does not measure model billing or end-to-end development time.

---

## Architecture at a Glance

```text
  AI Agents (Antigravity, Claude Code, Cursor, Subagents)       Human (Obsidian / VS Code / CLI)
             │                                                                │
             ▼                                                                │
  ┌────────────────────────────────────────────┐                              │
  │ MCP Transports: Stdio  |  Streamable HTTP  │                              │
  │  • 7 core tools + discoverable extensions │                              │
  │  • 4 vault:// resources + 3 MCP prompts    │                              │
  └─────────────────────┬──────────────────────┘                              │
                        ▼                                                     │
  ┌────────────────────────────────────────────┐                              │
  │ Vault Core Engine                          │                              │
  │  • L0→L3 Progressive Disclosure + Budgets  │                              │
  │  • Surgical Section Patching + OCC rev     │                              │
  │  • Pre-Write Secret/PII Guard + Path Jail  │                              │
  └──────────┬─────────────────────┬───────────┘                              │
             ▼                     ▼                                          ▼
  ┌─────────────────────┐   ┌──────────────────────────────────────────────────────┐
  │ SQLite WAL Index    │◀─▶│ Canonical Markdown Vault (vault/ · Git & Obsidian)   │
  │ (.vault/index.db)   │   │  00_INDEX/ · 01_PROJECTS/ · 02_AREAS/ · 03_KNOWLEDGE │
  │ FTS5 BM25 + AST +   │   │  04_SESSIONS/ · 05_LOGS/ · 99_ARCHIVE/               │
  │ Wikilink Graph +    │   └──────────────────────────────────────────────────────┘
  │ Token Telemetry     │
  └─────────────────────┘
```

---

## Quickstart

```bash
# 1. Install dependencies & build bundles
pnpm install
pnpm build

# 2. Initialize the vault directory, config.toml & ASCII Master MOC
node dist/cli.js init

# 3. Inspect the live ASCII status dashboard
node dist/cli.js status

# 4. Print ready-to-paste MCP client configs (Antigravity / Claude Code / Cursor)
node dist/cli.js config

# 5. (Optional) Start the shared local Streamable HTTP daemon for multi-agent swarms
node dist/cli.js serve
```

---

## Core MCP Tools

| Tool | Role | Token-Saving Mechanism |
| :--- | :--- | :--- |
| `vault_brief` | 1-call session hydrator | Packs overview, latest checkpoint, active decisions & pointers inside `budget_tokens` |
| `vault_search` | Ranked FTS5 / tag search | Returns L0 index or L1 BM25 snippets; excludes `99_ARCHIVE/` & superseded notes by default |
| `vault_read` | Progressive reader (`L0`–`L3`) | Supports `meta`, `summary` (+ section TOC token counts), `section` slices, and `304 UNCHANGED` delta checks |
| `vault_write` | Structured note creator | Enforces `tldr` + Executive Summary, near-duplicate guard, secret scanner, tiny receipt |
| `vault_patch` | Surgical editor | `upsert_section`, `append_section`, `replace_block`, `update_meta`, `supersede` with `expected_rev` OCC |
| `vault_graph` | Knowledge graph explorer | 1-hop / 2-hop wikilinks, backlinks, supersedes chains, dangling & orphan detection |
| `vault_maintain` | Compaction & telemetry | `stats`, `compact_sessions`, `archive`, `lint`, `reindex` |

Tool discovery is paginated: the first page contains the seven core tools, followed by bounded category pages for extensions. Clients that cannot follow discovery cursors may set `VAULT_TOOL_PROFILE=full`. Routing-capable clients may opt in to `VAULT_TOOL_PROFILE=focused`: seven core tools plus `vault_tools` and `vault_tool_help`, with no additional discovery cursor. All tools remain callable by exact name. Clients that refuse to call undiscovered tools should retain the default/full profile. A local schema estimate for 36 tools was 9,855 tokens full versus 2,379 focused (75.9% smaller); actual model billing depends on client behavior.

### Task-oriented tools

| Tool | Purpose |
| --- | --- |
| `vault_tools`, `vault_tool_help` | Intent/category discovery and exact argument guidance without loading all schemas. |
| `vault_context`, `vault_resolve` | Load task-relevant project checkpoint, facts and evidence in one call; resolve exact note/project identities without guesses. |
| `vault_batch`, `vault_delta` | Combine bounded, scoped, read-only operations; retrieve changes from known note revisions. |
| `vault_repo_summary`, `vault_trace`, `vault_impact` | Summarize and navigate the coherent cached code index at a specific commit; static dependency/test candidates, not executed coverage. |
| `vault_preflight`, `vault_handoff_brief` | Inspect coding scope, commit, file evidence, conflicting leases, tasks and handoff readiness before explicitly acting. |

These shortcuts are read-only and do not silently acquire leases, fetch missing code, or change the vault. Prefer a target project and exact commit; respect partial results and explicit omissions.

For `format=json`, the token budget estimates one serialized result envelope including metadata. The MCP text compatibility block and structured result represent the same data; clients may account for them differently. Briefs reserve checkpoint identity first, and long omission lists can be summarized by counts. Missing requested sections or ranges report `not_found`; mixed section matches report `partial`.

For clients verified to consume `structuredContent`, opt in to `VAULT_JSON_WIRE_MODE=compact` for JSON-mode calls. This preserves the complete structured result while replacing the duplicated JSON text block with a short marker. The default retains legacy text compatibility. A local fixture reduced the wire response from 3,074 to 1,575 bytes (48.8%); this is payload size, not actual model-billing savings.

Some MCP connectors repeat initialize instructions for every advertised tool. The default guidance is concise and points to `vault_verify` for full refresh evidence. Clients with separate Agent Kit instructions may set `VAULT_CONNECT_GUIDANCE=off` to omit the duplicated initialize guidance; regular tool results and explicit verification reports still work.

The workbench can attach PNG, JPEG, GIF, WebP, and AVIF references to a project or note, optionally pinned to a GitHub commit. Media storage and inline MCP content have separate size limits (HTTP request limits also apply). For historical source inspection, always pass an explicit commit SHA and inspect the returned provenance; a partial result is not proof that a file or symbol is absent.

Do not delete `.vault/index.db` to rebuild the index: current SQLite-backed records include facts, tasks, collaboration state, and workbench metadata. Use the verified backup/recovery procedure in [deploy/DOCKER.md](deploy/DOCKER.md).

### Built-In MCP Resources & Prompts
- **Resources:** `vault://index`, `vault://stats`, `vault://project/{slug}/brief`, `vault://note/{id}`
- **Prompts:** `hydrate-context`, `checkpoint-session`, `distill-knowledge`
- **Drop-In Agent Protocol:** Copy `agent-kit/AGENTS.md` or install `agent-kit/skills/vault-memory/SKILL.md` so your agents automatically follow the Hydrate → Slice → Patch → Checkpoint loop.

---

## Connecting Clients

### Antigravity (`~/.gemini/config/mcp_config.json`)

**Option A — Zero-Config Stdio:**
```json
{
  "mcpServers": {
    "ai-brain-vault": {
      "command": "node",
      "args": ["C:/path/to/brain-mcp/dist/mcp-stdio.js"],
      "env": {
        "VAULT_ROOT": "C:/path/to/private-vault"
      }
    }
  }
}
```

**Option B — Multi-Agent Streamable HTTP Daemon (`node dist/cli.js serve`):**
```json
{
  "mcpServers": {
    "ai-brain-vault": {
      "url": "http://127.0.0.1:4173/mcp"
    }
  }
}
```

---

## Verification & Benchmarks

```bash
pnpm typecheck   # Strict TypeScript check
pnpm build       # Bundle dist/mcp-stdio.js, dist/mcp-http.js, dist/cli.js
pnpm test        # Unit, MCP protocol, Streamable HTTP, concurrency & token benchmarks
```
