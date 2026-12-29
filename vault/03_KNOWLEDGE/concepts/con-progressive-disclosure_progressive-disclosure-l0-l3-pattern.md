---
id: con-progressive-disclosure
title: Progressive Disclosure L0-L3 Pattern
type: concept
status: evergreen
project: ai-brain
tags:
  - tokens
  - context-engineering
  - pattern
tldr: Zoom from L0 index (25t) -> L1 summary+TOC (140t) -> L2 section slice -> L3 full only on demand.
created: 2026-12-29T16:42:44.079Z
updated: 2026-12-29T16:42:44.079Z
author: agent:antigravity
rev: 1
---

## Executive Summary
- Eliminates blind full-document dumps that saturate agent context windows.
- L1 TOC exposes exact per-section token counts before fetching L2 slices.
- Delta rev checks (`if_changed_since_rev`) return 10-token `304 UNCHANGED` replies.

## Zoom Tiers
- **L0 (`meta`)**: ID, tags, rev, 1-line TL;DR.
- **L1 (`summary`)**: Executive summary + heading line ranges & token costs.
- **L2 (`section`)**: Surgical heading or line-range slice.
- **L3 (`full`)**: Full canonical body capped by `max_tokens`.

## Related
Depends on [[adr-dual-plane-sqlite]] and pairs with [[con-surgical-occ-patching]].
