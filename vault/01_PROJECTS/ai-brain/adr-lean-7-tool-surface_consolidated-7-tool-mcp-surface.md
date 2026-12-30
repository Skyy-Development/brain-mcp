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
tldr: Historical seven-tool design now used as the core discovery page, with optional extended tools.
created: 2026-12-29T16:42:44.044Z
updated: 2026-12-29T16:42:44.044Z
author: agent:antigravity
rev: 1
---

## Executive Summary
- Historical v1 prioritized compact discovery. The current surface exposes seven core tools and a discoverable extension page; the model context cost depends on each client's loading and caching strategy.
- Supports batch `vault_read(ids[])` to collapse N sequential tool roundtrips into 1.
- Read-only tools carry MCP `readOnlyHint: true` and `idempotentHint: true` annotations.

## Rationale
Part of [[prj-ai-brain]]. Keeps tool menu compact while routing static context through `vault://` MCP Resources.

## Guardrails
The historical schema budget applied to the seven-tool design, not the full extension catalog. Keep discovery and per-response budgets regression-tested.
