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

A high-performance, local-first **Model Context Protocol (MCP) Knowledge Vault** engineered to help AI agents take notes, maintain summaries, and recall project context while cutting context-window token burn by **70–90%**.

---

## Architecture at a Glance

```text
  AI Agents (Antigravity, Claude Code, Cursor, Subagents)       Human (Obsidian / VS Code / CLI)
             │                                                                │
             ▼                                                                │
  ┌────────────────────────────────────────────┐                              │
  │ MCP Transports: Stdio  |  Streamable HTTP  │                              │
  │  • 7 lean tools (~850t total schema cost)  │                              │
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

## The 7 Lean MCP Tools

| Tool | Role | Token-Saving Mechanism |
| :--- | :--- | :--- |
| `vault_brief` | 1-call session hydrator | Packs overview, latest checkpoint, active decisions & pointers inside `budget_tokens` |
| `vault_search` | Ranked FTS5 / tag search | Returns L0 index or L1 BM25 snippets; excludes `99_ARCHIVE/` & superseded notes by default |
| `vault_read` | Progressive reader (`L0`–`L3`) | Supports `meta`, `summary` (+ section TOC token counts), `section` slices, and `304 UNCHANGED` delta checks |
| `vault_write` | Structured note creator | Enforces `tldr` + Executive Summary, near-duplicate guard, secret scanner, tiny receipt |
| `vault_patch` | Surgical editor | `upsert_section`, `append_section`, `replace_block`, `update_meta`, `supersede` with `expected_rev` OCC |
| `vault_graph` | Knowledge graph explorer | 1-hop / 2-hop wikilinks, backlinks, supersedes chains, dangling & orphan detection |
| `vault_maintain` | Compaction & telemetry | `stats`, `compact_sessions`, `archive`, `lint`, `reindex` |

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
      "args": ["C:/Users/strik/Desktop/AI brain/dist/mcp-stdio.js"],
      "env": {
        "VAULT_ROOT": "C:/Users/strik/Desktop/AI brain/vault"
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
