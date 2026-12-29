---
id: adr-legacy-sse-transport
title: Legacy HTTP+SSE Transport
type: decision
status: superseded
project: ai-brain
tags:
  - mcp
  - transport
  - sse
tldr: Initial draft proposed stateful HTTP+SSE sessions for remote agents.
created: 2026-12-29T16:42:44.024Z
updated: 2026-12-29T16:42:44.069Z
author: agent:antigravity
rev: 2
superseded_by: adr-stateless-streamable-http
---

## Context
Legacy MCP 2024-11-05 used dual SSE/POST endpoints.

## Limitations
Deprecated in current MCP specs and incompatible with Antigravity Streamable HTTP.

## Superseded Notice
- Superseded on 2026-12-29 by [[adr-stateless-streamable-http]].
