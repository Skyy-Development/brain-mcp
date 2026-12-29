---
id: con-surgical-occ-patching
title: Surgical Section Patching & OCC
type: concept
status: evergreen
project: ai-brain
tags:
  - concurrency
  - tokens
  - editing
tldr: Patch single Markdown headings with expected_rev to cut output tokens 80-95% and stop clobbers.
created: 2026-12-29T16:42:44.089Z
updated: 2026-12-29T16:42:44.089Z
author: agent:antigravity
rev: 1
---

## Executive Summary
- Output tokens cost 3-5x input tokens; `vault_patch` sends only the changed heading.
- Optimistic Concurrency Control (`expected_rev`) catches stale parallel agent writes cleanly.

## Operations
`upsert_section`, `append_section`, `replace_block`, `update_meta`, `supersede`.

## Related
References [[con-progressive-disclosure]] and [[adr-dual-plane-sqlite]].
