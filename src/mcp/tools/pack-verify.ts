import { z } from "zod";
import { getNoteByIdOrPath } from "../../store/search.js";
import {
  auditVaultKnowledge,
  collectRefreshRequests,
  detectContradictions,
  downgradeStaleKnowledge,
  getVerificationSummary,
  requestRefresh,
  verifyNote,
  type DowngradedItem,
  type VerificationFinding,
  type VerificationTargetType,
} from "../../store/verifier.js";
import type { ToolPackContext } from "./shared.js";

function formatFindings(findings: VerificationFinding[], limit: number): string[] {
  return findings.slice(0, limit).map((f) => {
    const ev = f.evidencePath ? ` | evidence:${f.evidencePath}` : "";
    return `- [${f.status}|${f.issueKind}] ${f.targetType}:${f.targetId} (conf:${f.confidence}) ${f.detail}${ev}`;
  });
}

function formatDowngraded(items: DowngradedItem[]): string[] {
  if (items.length === 0) return [];
  return [
    `DOWNGRADED (${items.length}):`,
    ...items.map((d) => `- ${d.targetType}:${d.targetId} [${d.status}] ${d.action}`),
  ];
}

/**
 * Registers `vault_verify` — Knowledge Verification Engine (source-drift,
 * contradictions, auto-downgrade, manual refresh requests, and status reports).
 */
export function registerVerifyToolPack(ctx: ToolPackContext): void {
  const { server, engine, mutating, runLogged } = ctx;

  server.registerTool(
    "vault_verify",
    {
      description:
        "Verify vault knowledge: audit drift/staleness, check_note, detect_contradictions, downgrade_stale confidence/retention, request_refresh, or report summary.",
      inputSchema: {
        action: z.enum([
          "audit",
          "check_note",
          "detect_contradictions",
          "downgrade_stale",
          "request_refresh",
          "report",
        ]),
        id: z.string().optional(),
        project: z.string().optional(),
        repo_root: z.string().optional(),
        reason: z.string().optional(),
        auto_downgrade: z.boolean().optional(),
        stale_days: z.number().int().min(1).max(365).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: mutating,
    },
    async (args) => {
      const detail = [
        `action=${args.action}`,
        args.id ? `id=${args.id}` : "",
        args.project ? `proj=${args.project}` : "",
        args.repo_root ? `repo=${args.repo_root}` : "",
        args.auto_downgrade ? "auto_downgrade=true" : "",
      ]
        .filter(Boolean)
        .join(" ");

      return runLogged("vault_verify", detail, () => {
        const limit = args.limit ?? 20;

        if (args.action === "audit") {
          const res = auditVaultKnowledge(engine.vdb, {
            vaultRoot: engine.config.vaultRoot,
            project: args.project,
            repoRoot: args.repo_root,
            staleDays: args.stale_days,
            autoDowngrade: Boolean(args.auto_downgrade),
          });
          const lines = [
            `VERIFY_AUDIT | checked notes:${res.notesChecked} facts:${res.factsChecked} | verified:${res.verifiedCount} stale:${res.staleCount} drifted:${res.driftedCount} contradicted:${res.contradictedCount} | downgraded:${res.downgraded.length}`,
            ...formatFindings(res.findings, limit),
            ...formatDowngraded(res.downgraded),
          ];
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        if (args.action === "check_note") {
          const id = args.id?.trim();
          if (!id) {
            throw new Error(`vault_verify(action="check_note") requires id.`);
          }
          const res = verifyNote(engine.vdb, id, {
            vaultRoot: engine.config.vaultRoot,
            repoRoot: args.repo_root,
            staleDays: args.stale_days,
            record: true,
            autoDowngrade: Boolean(args.auto_downgrade),
          });
          const lines = [
            `VERIFY_NOTE [${res.noteId}] "${res.title}" | status:${res.status} | issues:${res.findings.length} | path:${res.path}`,
            ...formatFindings(res.findings, limit),
            ...formatDowngraded(res.downgraded),
          ];
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        if (args.action === "detect_contradictions") {
          const res = detectContradictions(engine.vdb, {
            project: args.project,
            record: true,
            autoDowngrade: Boolean(args.auto_downgrade),
          });
          const lines = [
            `CONTRADICTIONS | found:${res.findings.length} | downgraded:${res.downgraded.length}`,
            ...formatFindings(res.findings, limit),
            ...formatDowngraded(res.downgraded),
          ];
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        if (args.action === "downgrade_stale") {
          if (args.repo_root || args.stale_days !== undefined) {
            const res = auditVaultKnowledge(engine.vdb, {
              vaultRoot: engine.config.vaultRoot,
              project: args.project,
              repoRoot: args.repo_root,
              staleDays: args.stale_days,
              autoDowngrade: true,
            });
            const lines = [
              `DOWNGRADE_STALE (fresh audit) | issues:${res.findings.length} | downgraded:${res.downgraded.length}`,
              ...formatDowngraded(res.downgraded),
              ...formatFindings(res.findings, Math.min(limit, 10)),
            ];
            return { content: [{ type: "text", text: lines.join("\n") }] };
          }

          const existing = getVerificationSummary(engine.vdb.db, 1);
          const hasRecordedIssues =
            existing.staleCount + existing.driftedCount + existing.contradictedCount > 0;
          const dg = hasRecordedIssues
            ? downgradeStaleKnowledge(engine.vdb, { project: args.project })
            : (() => {
                const audit = auditVaultKnowledge(engine.vdb, {
                  vaultRoot: engine.config.vaultRoot,
                  project: args.project,
                  autoDowngrade: true,
                });
                return { downgradedCount: audit.downgraded.length, items: audit.downgraded };
              })();
          const lines = [
            `DOWNGRADE_STALE | downgraded:${dg.downgradedCount}`,
            ...formatDowngraded(dg.items),
          ];
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        if (args.action === "request_refresh") {
          const rawId = args.id?.trim();
          const rawRepo = args.repo_root?.trim();
          if (!rawId && !rawRepo) {
            throw new Error(`vault_verify(action="request_refresh") requires id or repo_root.`);
          }

          let targetType: VerificationTargetType = "note";
          let targetId = rawId ?? rawRepo!;
          let evidencePath: string | undefined;

          if (!rawId && rawRepo) {
            targetType = "repo";
            targetId = rawRepo;
            evidencePath = rawRepo;
          } else if (rawId) {
            const factRow = engine.vdb.db
              .prepare("SELECT id, source_note FROM facts WHERE id = ? LIMIT 1")
              .get(rawId) as { id: string; source_note: string | null } | undefined;
            if (factRow || rawId.startsWith("fct-")) {
              targetType = "fact";
              targetId = factRow?.id ?? rawId;
              evidencePath = factRow?.source_note ?? undefined;
            } else {
              const repoRow = engine.vdb.db
                .prepare("SELECT repo_root FROM code_files WHERE repo_root = ? LIMIT 1")
                .get(rawId) as { repo_root: string } | undefined;
              if (repoRow) {
                targetType = "repo";
                targetId = repoRow.repo_root;
                evidencePath = repoRow.repo_root;
              } else {
                const note = getNoteByIdOrPath(engine.vdb.db, rawId);
                targetType = "note";
                targetId = note?.id ?? rawId;
                evidencePath = note?.path;
              }
            }
          }

          const rec = requestRefresh(engine.vdb, {
            targetType,
            targetId,
            reason: args.reason?.trim() || "Manual refresh requested",
            evidencePath,
          });
          const ev = rec.evidencePath ? ` | evidence:${rec.evidencePath}` : "";
          return {
            content: [
              {
                type: "text",
                text: `REFRESH_REQUESTED [${rec.targetType}:${rec.targetId}] | status:${rec.status} | conf:${rec.confidence} | reason: ${rec.detail}${ev}`,
              },
            ],
          };
        }

        // action === "report"
        const summary = getVerificationSummary(engine.vdb.db, limit);
        const queue = collectRefreshRequests(engine.vdb.db, {
          project: args.project,
          staleDays: args.stale_days,
          limit: Math.min(limit, 10),
        });
        const lines = [
          `VERIFY_REPORT | verified:${summary.verifiedCount} stale:${summary.staleCount} drifted:${summary.driftedCount} contradicted:${summary.contradictedCount} refresh_requested:${summary.refreshRequestedCount}`,
        ];
        if (summary.recentIssues.length > 0) {
          lines.push("RECENT_ISSUES:");
          lines.push(...formatFindings(summary.recentIssues, limit));
        }
        if (queue.length > 0) {
          lines.push("REFRESH_QUEUE:");
          for (const q of queue) {
            lines.push(
              `- [${q.priority}] ${q.targetType}:${q.targetId} — ${q.reason} -> ${q.suggestedAction}`,
            );
          }
        }
        return { content: [{ type: "text", text: lines.join("\n") }] };
      });
    },
  );
}
