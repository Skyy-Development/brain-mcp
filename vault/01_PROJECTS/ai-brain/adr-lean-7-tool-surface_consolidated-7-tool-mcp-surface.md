---
id: adr-lean-7-tool-surface
title: Consolidated 7-Tool MCP Surface
type: decision
status: evergreen
project: ai-brain
tags:
  - mcp
  - tokens
  - api-design
tldr: Cap MCP surface at 7 high-leverage tools (~1.6k tok schema) instead of 30+ granular CRUD tools.
created: 2026-12-29T16:42:44.044Z
updated: 2026-12-29T16:42:44.044Z
author: agent:antigravity
rev: 1
---

## Executive Summary
- Every tool definition is paid on every conversational turn; cutting 30 tools to 7 saves ~8k tok/turn.
- Supports batch `vault_read(ids[])` to collapse N sequential tool roundtrips into 1.
- Read-only tools carry MCP `readOnlyHint: true` and `idempotentHint: true` annotations.

## Rationale
Part of [[prj-ai-brain]]. Keeps tool menu compact while routing static context through `vault://` MCP Resources.

## Guardrails
Automated test asserts `estimateTokens(JSON.stringify(tools)) < 1700`.
