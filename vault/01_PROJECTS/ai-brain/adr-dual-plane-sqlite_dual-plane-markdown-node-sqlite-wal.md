---
id: adr-dual-plane-sqlite
title: Dual-Plane Markdown + node:sqlite WAL
type: decision
status: evergreen
project: ai-brain
tags:
  - sqlite
  - fts5
  - storage
  - architecture
tldr: Store canonical notes as Obsidian/Git Markdown and mirror into built-in node:sqlite WAL FTS5.
created: 2026-12-29T16:42:44.034Z
updated: 2026-12-29T16:42:44.034Z
author: agent:antigravity
rev: 1
---

## Executive Summary
- Zero native C++ / node-gyp compile steps on Windows by using Node 26 built-in node:sqlite.
- SQLite WAL + busy_timeout=5000 + BEGIN IMMEDIATE safely handles 10+ concurrent agents.
- Original v1 treated the index as reconstructible. Current SQLite stores authoritative facts, tasks, collaboration state, workbench metadata, and other non-Markdown records. Never delete `.vault/index.db`; use a verified full-vault backup and restore, and rebuild only derived indexes.

## Context & Trade-offs
Database-only vaults break Git diffability and human inspection. File-only vaults force O(N) full-file scans.
Combining Markdown truth with a derived SQLite WAL index gives sub-5ms BM25 + section slicing.

## Implementation Invariants
- Use `snippet(notes_fts, -1, ...)` to highlight the best-matching column across title/tags/tldr/body.
- Atomic disk writes (`tmp -> fsync -> rename`) with Windows EPERM/EBUSY retry backoff.
- Part of [[prj-ai-brain]]; enables [[con-progressive-disclosure]].
