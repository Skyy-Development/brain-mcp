---
id: prj-ai-brain
title: AI Brain MCP Vault
type: project
status: active
project: ai-brain
tags:
  - mcp
  - sqlite
  - fts5
  - knowledge-vault
tldr: Dual-plane Markdown + SQLite WAL FTS5 MCP vault cutting agent context burn by 75-96%.
created: 2026-12-29T16:42:44.000Z
updated: 2026-12-29T16:42:44.000Z
author: agent:antigravity
rev: 1
---

## Executive Summary
- Canonical .md notes in vault/ stay Git & Obsidian native; .vault/index.db accelerates search (<5ms).
- 7 lean MCP tools + 4 vault:// resources + 3 workflow prompts (~1.5k tok schema vs ~10k naive).
- Dual transport: zero-config Stdio + stateless Streamable HTTP daemon for concurrent swarms.

## Architecture
Built on Node 26 native `node:sqlite` WAL + FTS5 BM25, Markdown AST section indexing, and atomic tmp->fsync->rename writes.
Key decisions: [[adr-dual-plane-sqlite]], [[adr-lean-7-tool-surface]], [[adr-stateless-streamable-http]].

## Entry Points
- Stdio MCP: `dist/mcp-stdio.js`
- Streamable HTTP Daemon: `dist/mcp-http.js` (`http://127.0.0.1:4173/mcp`)
- Executive ASCII CLI: `dist/cli.js` (`init | status | serve | search | graph | doctor | compact | bench | config`)

## Operating Rules
- Always hydrate via `vault_brief` before scanning raw files.
- Follow [[con-progressive-disclosure]] (L0 -> L1 -> L2) and [[con-surgical-occ-patching]].
