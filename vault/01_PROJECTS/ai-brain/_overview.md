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
tldr: Dual-plane Markdown and SQLite WAL/FTS5 vault with progressive retrieval, graph, code memory and agent collaboration.
created: 2026-12-29T16:42:44.000Z
updated: 2026-12-29T16:42:44.000Z
author: agent:antigravity
rev: 1
---

## Executive Summary
- Markdown notes stay Git and Obsidian native; SQLite accelerates search and stores authoritative non-note state. Original v1 benchmark figures are historical.
- Seven core tools plus discoverable extensions, resources and workflow prompts. Retrieved-context savings are estimates against a full-read baseline, not actual model billing.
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
