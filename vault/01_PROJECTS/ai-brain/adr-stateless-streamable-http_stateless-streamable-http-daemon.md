---
id: adr-stateless-streamable-http
title: Stateless Streamable HTTP Daemon
type: decision
status: evergreen
project: ai-brain
tags:
  - mcp
  - http
  - concurrency
  - security
tldr: Serve /mcp via stateless StreamableHTTPServerTransport on loopback with Host DNS-rebinding guard.
created: 2026-12-29T16:42:44.056Z
updated: 2026-12-29T16:42:44.056Z
author: agent:antigravity
rev: 1
---

## Executive Summary
- Supersedes [[adr-legacy-sse-transport]] (deprecated HTTP+SSE).
- Stateless per-request transport shares one warm VaultEngine + chokidar watcher across unlimited agents.
- Loopback Host-header validation blocks DNS rebinding attacks with HTTP 403.

## Design
Part of [[prj-ai-brain]]. Supports concurrent subagents without session leaks.

## Security
Rejects non-localhost Host headers when bound to `127.0.0.1`.
