import { z } from "zod";
import {
  findKnowledgePath,
  findRelatedNotes,
  getProjectsPortfolio,
  getRecentActiveNotes,
  getStaleActiveNotes,
  getTagTaxonomy,
  mergeVaultNotes,
  type KnowledgePathResult,
  type MergeNotesResult,
  type ProjectsPortfolioResult,
  type RecentNotesResult,
  type RelatedNotesResult,
  type StaleNotesResult,
  type TagTaxonomyResult,
} from "../../store/synthesis.js";
import type { ToolPackContext } from "./shared.js";

function formatPathResult(res: KnowledgePathResult): string {
  if (!res.found) {
    return [
      `PATH [${res.from.id}] -> [${res.to.id}] | No path found within ${res.maxHops} hops.`,
      `  from: [${res.from.id}] ${res.from.title} — ${res.from.tldr}`,
      `  to:   [${res.to.id}] ${res.to.title} — ${res.to.tldr}`,
    ].join("\n");
  }

  if (res.hops === 0) {
    return [
      `PATH [${res.from.id}] | 0 hops (same note)`,
      `  0. [${res.from.id}] ${res.from.title} (${res.from.type}|${res.from.status}) — ${res.from.tldr}`,
    ].join("\n");
  }

  const chainParts: string[] = [`[${res.from.id}]`];
  for (const step of res.steps) {
    const arrow =
      step.direction === "out" ? `--${step.relation}-->` : `<--${step.relation}--`;
    chainParts.push(`${arrow} [${step.toId}]`);
  }

  const lines: string[] = [
    `PATH [${res.from.id}] -> [${res.to.id}] | ${res.hops} hop(s)`,
    `CHAIN: ${chainParts.join(" ")}`,
    "STEPS:",
  ];

  res.steps.forEach((step, idx) => {
    const arrow =
      step.direction === "out" ? `--${step.relation}-->` : `<--${step.relation}--`;
    lines.push(`  ${idx + 1}. [${step.fromId}] ${arrow} [${step.toId}]`);
  });

  lines.push("NODES:");
  res.nodes.forEach((node, idx) => {
    lines.push(
      `  ${idx}. [${node.id}] ${node.title} (${node.type}|${node.status}|~${node.tokenCount}t) — ${node.tldr}`,
    );
  });

  return lines.join("\n");
}

function formatRelatedResult(
  res: RelatedNotesResult,
  autoLinked?: { ids: string[]; rev: number; skippedReason?: string },
): string {
  const scope = res.anchor ? `id:[${res.anchor.id}]` : "text";
  const lines: string[] = [
    `RELATED ${scope} | hits:${res.recommendations.length}${res.anchor ? ` | excluded_direct:${res.excludedDirectLinks}` : ""}`,
  ];

  if (res.recommendations.length === 0) {
    lines.push("No unlinked related active notes found.");
  } else {
    res.recommendations.forEach((rec, idx) => {
      const signals: string[] = [];
      if (rec.sharedTags.length > 0) {
        signals.push(`tags:${rec.sharedTags.slice(0, 3).map((t) => `#${t}`).join(",")}`);
      }
      if (rec.ftsScore > 0) {
        signals.push(`fts:${rec.ftsScore}`);
      }
      if (rec.commonNeighbors.length > 0) {
        signals.push(`2hop:${rec.commonNeighbors.slice(0, 3).join(",")}`);
      }
      lines.push(
        `${idx + 1}. [${rec.note.id}] ${rec.note.title} (${rec.note.type}|s:${rec.score}|${signals.join(" ")}) — ${rec.note.tldr}`,
      );
    });
  }

  if (autoLinked) {
    if (autoLinked.ids.length > 0) {
      lines.push(
        `AUTO_LINKED -> [${res.anchor?.id}] ## Related (rev:${autoLinked.rev}): ${autoLinked.ids.map((id) => `[[${id}]]`).join(", ")}`,
      );
    } else if (autoLinked.skippedReason) {
      lines.push(`AUTO_LINK: ${autoLinked.skippedReason}`);
    }
  }

  return lines.join("\n");
}

function formatProjectsView(res: ProjectsPortfolioResult): string {
  const lines: string[] = [`PROJECTS (${res.projects.length}/${res.totalProjects})`];

  if (res.projects.length === 0) {
    lines.push("No active projects found.");
  } else {
    lines.push("project | notes | open tasks | active facts | latest checkpoint | last updated");
    for (const p of res.projects) {
      const chk = p.latestCheckpointId
        ? `${p.latestCheckpointId} (${(p.latestCheckpointUpdated ?? "").slice(0, 10)})`
        : "-";
      const updated = p.lastUpdated ? p.lastUpdated.slice(0, 10) : "-";
      lines.push(
        `${p.project} | ${p.noteCount} | ${p.openTasks} | ${p.activeFacts} | ${chk} | ${updated}`,
      );
    }
  }

  if (res.globalNotes > 0 || res.globalOpenTasks > 0 || res.globalActiveFacts > 0) {
    lines.push(
      `GLOBAL (no project): notes:${res.globalNotes} | open tasks:${res.globalOpenTasks} | active facts:${res.globalActiveFacts}`,
    );
  }

  return lines.join("\n");
}

function formatTagsView(res: TagTaxonomyResult): string {
  if (res.tags.length === 0) {
    return "TAGS (0) | No tags found on active notes.";
  }
  const items = res.tags.map((t) => `#${t.tag} (${t.count})`);
  return [`TAGS (${res.tags.length}/${res.totalUniqueTags} unique)`, items.join(", ")].join("\n");
}

function formatRecentView(res: RecentNotesResult): string {
  const lines: string[] = [`RECENT (${res.notes.length}/${res.totalActive} active)`];
  if (res.notes.length === 0) {
    lines.push("No active notes found.");
    return lines.join("\n");
  }
  res.notes.forEach((n, idx) => {
    const proj = n.project ? `|proj:${n.project}` : "";
    lines.push(
      `${idx + 1}. [${n.id}] ${n.title} (${n.type}${proj}|~${n.tokenCount}t|${n.updatedAt.slice(0, 10)}) — ${n.tldr}`,
    );
  });
  return lines.join("\n");
}

function formatStaleView(res: StaleNotesResult): string {
  const lines: string[] = [
    `STALE (${res.items.length}/${res.totalStale} older than ${res.staleDays}d)`,
  ];
  if (res.items.length === 0) {
    lines.push(`All active notes were updated within the last ${res.staleDays} day(s).`);
    return lines.join("\n");
  }
  res.items.forEach((item, idx) => {
    const n = item.note;
    const proj = n.project ? `|proj:${n.project}` : "";
    lines.push(
      `${idx + 1}. [${n.id}] ${n.title} (${n.type}|${n.status}${proj}|${item.ageDays}d old|${n.updatedAt.slice(0, 10)}) — ${n.tldr}`,
    );
  });
  lines.push(
    `NEXT: Update via vault_patch(), archive, or run vault_maintain(action="compact_sessions").`,
  );
  return lines.join("\n");
}

function formatMergeResult(res: MergeNotesResult): string {
  const header = res.dryRun
    ? `MERGE_PREVIEW (dry_run) [${res.source.id}] -> [${res.target.id}]`
    : `MERGED [${res.source.id}] -> [${res.target.id}] | target_rev:${res.targetRevAfter} | source_rev:${res.sourceRevAfter}`;

  const lines: string[] = [header];

  lines.push(
    `TAGS: +${res.addedTags.length} (${res.addedTags.length > 0 ? res.addedTags.map((t) => `#${t}`).join(", ") : "none"}) -> [${res.mergedTags.join(", ")}]`,
  );

  if (res.uniqueSections.length === 0) {
    lines.push("SECTIONS: 0 unique non-summary sections to append.");
  } else {
    lines.push(
      `SECTIONS (${res.uniqueSections.length} ${res.dryRun ? "to append" : "appended"}):`,
    );
    for (const sec of res.uniqueSections) {
      const firstLine = (sec.content.split("\n")[0] ?? "").trim().slice(0, 90);
      lines.push(`  - ## ${sec.heading} (~${sec.tokenCount}t): ${firstLine}`);
    }
  }

  if (res.skippedHeadings.length > 0) {
    lines.push(`SKIPPED (summary/existing): ${res.skippedHeadings.join(", ")}`);
  }

  if (res.backlinks.length > 0) {
    lines.push(
      `BACKLINKS to [${res.source.id}] (${res.backlinks.length}): ${res.backlinks
        .slice(0, 12)
        .map((b) => `[${b.sourceId}](${b.relation})`)
        .join(", ")}`,
    );
  } else {
    lines.push(`BACKLINKS to [${res.source.id}]: 0`);
  }

  if (res.dryRun) {
    lines.push(
      `PLAN: supersede [${res.source.id}] -> [${res.target.id}], archive_source=${res.archiveSource}`,
    );
  } else {
    lines.push(
      `SOURCE: superseded_by=[${res.target.id}]${res.archivedPath ? ` | archived:${res.archivedPath}` : " | archived:false"}`,
    );
  }

  return lines.join("\n");
}

export function registerGraphToolPack(ctx: ToolPackContext): void {
  const { server, engine, readOnly, mutating, runLogged } = ctx;

  // ── 1. vault_path ──────────────────────────────────────────────────────────
  server.registerTool(
    "vault_path",
    {
      description:
        "BFS shortest undirected path between two notes across resolved wikilink/supersedes edges with edge relations and 1-line TL;DRs.",
      inputSchema: {
        from_id: z.string(),
        to_id: z.string(),
        max_hops: z.number().int().min(1).max(6).optional(),
      },
      annotations: readOnly,
    },
    async (args) => {
      const detail = [
        `from=${args.from_id}`,
        `to=${args.to_id}`,
        args.max_hops !== undefined ? `max_hops=${args.max_hops}` : "",
      ]
        .filter(Boolean)
        .join(" ");

      return runLogged("vault_path", detail, () => {
        const res = findKnowledgePath(engine.vdb.db, {
          fromId: args.from_id,
          toId: args.to_id,
          maxHops: args.max_hops,
        });
        return {
          structuredContent: {
            status: res.found ? "ok" : "no_match",
            data: {
              found: res.found, fromId: res.from.id, toId: res.to.id,
              hops: res.found ? res.hops : null, maxHops: res.maxHops,
              steps: res.steps.map(({ fromId, toId, direction, relation }) => ({ fromId, toId, direction, relation })),
            },
          },
          content: [{ type: "text" as const, text: formatPathResult(res) }],
        };
      });
    },
  );

  // ── 2. vault_related ───────────────────────────────────────────────────────
  server.registerTool(
    "vault_related",
    {
      description:
        "Recommend related active notes by shared tags, FTS5 overlap, and 2-hop common neighbors. Set auto_link=true with id to append top 3 links to ## Related.",
      inputSchema: {
        id: z.string().optional(),
        text: z.string().optional(),
        limit: z.number().int().min(1).max(15).optional(),
        auto_link: z.boolean().optional(),
      },
      annotations: mutating,
    },
    async (args) => {
      const detail = [
        args.id ? `id=${args.id}` : "",
        args.text ? `text="${args.text.slice(0, 32)}"` : "",
        args.limit !== undefined ? `limit=${args.limit}` : "",
        args.auto_link ? "auto_link=true" : "",
      ]
        .filter(Boolean)
        .join(" ");

      return runLogged("vault_related", detail, () => {
        const res = findRelatedNotes(engine.vdb.db, {
          id: args.id,
          text: args.text,
          limit: args.limit,
        });

        let autoLinked: { ids: string[]; rev: number; skippedReason?: string } | undefined;
        if (args.auto_link) {
          if (!res.anchor) {
            autoLinked = { ids: [], rev: 0, skippedReason: "skipped (no anchor id provided)" };
          } else {
            const top = res.recommendations.slice(0, 3);
            if (top.length === 0) {
              autoLinked = {
                ids: [],
                rev: res.anchor.rev,
                skippedReason: "skipped (no unlinked recommendations)",
              };
            } else {
              const content = top
                .map((r) => `- [[${r.note.id}]] — ${r.note.title}`)
                .join("\n");
              const patched = engine.patch({
                id: res.anchor.id,
                op: "append_section",
                target: "Related",
                content,
                author: "agent:mcp",
              });
              autoLinked = {
                ids: top.map((r) => r.note.id),
                rev: patched.rev,
              };
            }
          }
        }

        const items = res.recommendations.map(({ note, score, sharedTags, commonNeighbors, ftsScore }) => ({
          id: note.id, rev: note.rev, score, ftsScore,
          sharedTagCount: sharedTags.length, commonNeighborCount: commonNeighbors.length,
        }));
        return {
          structuredContent: {
            status: items.length ? "ok" : "no_match",
            data: {
              anchorId: res.anchor?.id ?? null,
              excludedDirectLinks: res.excludedDirectLinks,
              items, autoLinked,
            },
          },
          content: [{ type: "text" as const, text: formatRelatedResult(res, autoLinked) }],
        };
      });
    },
  );

  // ── 3. vault_projects ──────────────────────────────────────────────────────
  server.registerTool(
    "vault_projects",
    {
      description:
        "Zero-bloat navigator: project portfolio (notes/tasks/facts/checkpoints), tag taxonomy, recent active notes, or stale notes for review/compaction.",
      inputSchema: {
        view: z.enum(["projects", "tags", "recent", "stale"]).optional(),
        stale_days: z.number().int().min(1).max(365).optional(),
        limit: z.number().int().min(1).max(40).optional(),
      },
      annotations: readOnly,
    },
    async (args) => {
      const view = args.view ?? "projects";
      const detail = [
        `view=${view}`,
        args.stale_days !== undefined ? `stale_days=${args.stale_days}` : "",
        args.limit !== undefined ? `limit=${args.limit}` : "",
      ]
        .filter(Boolean)
        .join(" ");

      return runLogged("vault_projects", detail, () => {
        function result(text: string, items: unknown[], total: number, extra?: Record<string, unknown>) {
          return {
            structuredContent: {
              status: items.length ? "ok" : "no_match",
              truncated: items.length < total,
              data: { view, total, items, ...extra },
            },
            content: [{ type: "text" as const, text }],
          };
        }
        const options = { limit: args.limit };
        if (view === "tags") {
          const res = getTagTaxonomy(engine.vdb.db, options);
          return result(formatTagsView(res), res.tags, res.totalUniqueTags);
        }
        if (view === "recent") {
          const res = getRecentActiveNotes(engine.vdb.db, options);
          const items = res.notes.map(({ id, rev, project, updatedAt }) => ({ id, rev, project, updatedAt }));
          return result(formatRecentView(res), items, res.totalActive);
        }
        if (view === "stale") {
          const res = getStaleActiveNotes(engine.vdb.db, { ...options, staleDays: args.stale_days });
          const items = res.items.map(({ note, ageDays }) => ({
            id: note.id, rev: note.rev, project: note.project, ageDays,
          }));
          return result(formatStaleView(res), items, res.totalStale, { staleDays: res.staleDays });
        }
        const res = getProjectsPortfolio(engine.vdb.db, options);
        const { projects, totalProjects, ...globalCounts } = res;
        return result(formatProjectsView(res), projects, totalProjects, globalCounts);
      });
    },
  );

  // ── 4. vault_merge ─────────────────────────────────────────────────────────
  server.registerTool(
    "vault_merge",
    {
      description:
        "Safely consolidate duplicate note source_id into target_id: merge tags, append unique non-summary sections, mark source superseded, and optionally archive it. Supports dry_run preview.",
      inputSchema: {
        source_id: z.string(),
        target_id: z.string(),
        archive_source: z.boolean().optional(),
        dry_run: z.boolean().optional(),
      },
      annotations: mutating,
    },
    async (args) => {
      const detail = [
        `src=${args.source_id}`,
        `dst=${args.target_id}`,
        args.archive_source === false ? "archive=false" : "archive=true",
        args.dry_run ? "dry_run=true" : "",
      ]
        .filter(Boolean)
        .join(" ");

      return runLogged("vault_merge", detail, () => {
        const res = mergeVaultNotes(engine, {
          sourceId: args.source_id,
          targetId: args.target_id,
          archiveSource: args.archive_source,
          dryRun: args.dry_run,
        });
        return {
          structuredContent: {
            data: {
              dryRun: res.dryRun, sourceId: res.source.id, targetId: res.target.id,
              sourceRev: res.sourceRevAfter, targetRev: res.targetRevAfter,
              archiveSource: res.archiveSource, archivedPath: res.archivedPath,
              addedTagCount: res.addedTags.length, uniqueSectionCount: res.uniqueSections.length,
              skippedHeadingCount: res.skippedHeadings.length, backlinkCount: res.backlinks.length,
            },
          },
          content: [{ type: "text" as const, text: formatMergeResult(res) }],
        };
      });
    },
  );
}
