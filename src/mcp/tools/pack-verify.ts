import { z } from "zod";
import { getNoteByIdOrPath, normalizeProjectSlug } from "../../store/search.js";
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
  type ContradictionEvidenceSide,
  type VerificationTargetType,
} from "../../store/verifier.js";
import type { ToolPackContext } from "./shared.js";

function findingRef({ targetType, targetId, status, confidence, issueKind, detail, evidencePath, checkedAt, evidence }: VerificationFinding) {
  return {
    targetType, targetId, status, confidence, issueKind,
    detail: detail.slice(0, 360), evidencePath, checkedAt,
    ...(evidence ? { evidence, requiresReview: evidence.strength !== "explicit" } : {}),
  };
}

function verificationResult(
  lines: string[],
  action: string,
  limit: number,
  { findings, downgraded }: { findings: VerificationFinding[]; downgraded: DowngradedItem[] },
  details?: Record<string, unknown>,
) {
  return {
    structuredContent: {
      truncated: findings.length > limit || downgraded.length > limit ||
        (typeof details?.resolvedCount === "number" && details.resolvedCount > limit),
      data: {
        action,
        ...details,
        findingCount: findings.length,
        findings: findings.slice(0, limit).map(findingRef),
        downgradedCount: downgraded.length,
        downgraded: downgraded.slice(0, limit).map(({ targetType, targetId, status, action }) => ({
          targetType, targetId, status, action,
        })),
      },
    },
    content: [{ type: "text" as const, text: lines.join("\n") }],
  };
}

function formatEvidenceSide(side: ContradictionEvidenceSide): string {
  const rev = side.sourceNoteId && side.sourceNoteRevision !== null
    ? ` source:[${side.sourceNoteId}]@rev${side.sourceNoteRevision}${side.sourceNoteRevisionKind === "observed_at_audit" ? "(observed)" : ""}` : "";
  const line = side.bodyLine !== undefined ? ` bodyL${side.bodyLine}` : "";
  const clipped = side.excerptTruncated ? " (excerpt clipped)" : "";
  const commit = side.commitSha ? ` commit:${side.commitSha}` : "";
  return `${side.kind}:[${side.id}]${rev}${line}${commit} ${JSON.stringify(side.excerpt)}${clipped}`;
}

function formatFindings(findings: VerificationFinding[], limit: number): string[] {
  return findings.slice(0, limit).map((f) => {
    const ev = f.evidencePath ? ` | evidence:${f.evidencePath}` : "";
    const lines = [`- [${f.status}|${f.issueKind}] ${f.targetType}:${f.targetId} (conf:${f.confidence}) ${f.detail}${ev}`];
    if (f.evidence) {
      lines.push(`  ${f.evidence.strength === "heuristic" ? "REVIEW ONLY" : "Explicit evidence"} — ${formatEvidenceSide(f.evidence.target)}`);
      lines.push(`  conflicts with ${formatEvidenceSide(f.evidence.conflicting)}`);
    }
    return lines.join("\n");
  });
}

function formatDowngraded(items: DowngradedItem[], limit: number): string[] {
  if (items.length === 0) return [];
  return [
    `DOWNGRADED (${items.length}):`,
    ...items.slice(0, limit).map((d) => `- ${d.targetType}:${d.targetId} [${d.status}] ${d.action}`),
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
            ...formatDowngraded(res.downgraded, limit),
          ];
          return verificationResult(lines, args.action, limit, res, {
            project: normalizeProjectSlug(args.project),
            notesChecked: res.notesChecked, factsChecked: res.factsChecked,
            verifiedCount: res.verifiedCount, staleCount: res.staleCount,
            driftedCount: res.driftedCount, contradictedCount: res.contradictedCount,
          });
        }

        if (args.action === "check_note") {
          const id = args.id?.trim();
          if (!id) {
            throw new Error(`vault_verify(action="check_note") requires id.`);
          }
          const scope = normalizeProjectSlug(args.project);
          if (scope) {
            const found = getNoteByIdOrPath(engine.vdb.db, id);
            if (!found || normalizeProjectSlug(found.project) !== scope) {
              throw new Error(`Note not found in project "${scope}".`);
            }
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
            ...formatDowngraded(res.downgraded, limit),
          ];
          return verificationResult(lines, args.action, limit, res, {
            noteId: res.noteId, path: res.path, status: res.status,
          });
        }

        if (args.action === "detect_contradictions") {
          const res = detectContradictions(engine.vdb, {
            vaultRoot: engine.config.vaultRoot,
            project: args.project,
            record: true,
            autoDowngrade: Boolean(args.auto_downgrade),
          });
          const lines = [
            `CONTRADICTIONS | found:${res.findings.length} | downgraded:${res.downgraded.length} | retracted_reviews:${res.resolved.length}`,
            ...formatFindings(res.findings, limit),
            ...res.resolved.slice(0, limit).map(r => `- [${r.provenance} retracted] ${r.targetType}:${r.targetId} ${r.issueKind} vs ${r.conflictingType}:${r.conflictingId} (historical finding #${r.findingId} retained; confidence unchanged)`),
            ...formatDowngraded(res.downgraded, limit),
          ];
          return verificationResult(lines, args.action, limit, res, {
            project: normalizeProjectSlug(args.project),
            resolvedCount: res.resolved.length,
            resolved: res.resolved.slice(0, limit),
          });
        }

        if (args.action === "downgrade_stale") {
          const existing = getVerificationSummary(engine.vdb.db, {
            limit: 1,
            project: args.project,
          });
          const hasRecordedIssues =
            existing.staleCount + existing.driftedCount + existing.contradictedCount > 0;
          if (!hasRecordedIssues || args.repo_root || args.stale_days !== undefined) {
            const res = auditVaultKnowledge(engine.vdb, {
              vaultRoot: engine.config.vaultRoot,
              project: args.project,
              repoRoot: args.repo_root,
              staleDays: args.stale_days,
              autoDowngrade: true,
            });
            const lines = [
              `DOWNGRADE_STALE (fresh audit) | issues:${res.findings.length} | downgraded:${res.downgraded.length}`,
              ...formatDowngraded(res.downgraded, limit),
              ...formatFindings(res.findings, limit),
            ];
            return verificationResult(lines, args.action, limit, res, {
              project: normalizeProjectSlug(args.project),
              freshAudit: true,
            });
          }

          const dg = downgradeStaleKnowledge(engine.vdb, { project: args.project });
          const lines = [
            `DOWNGRADE_STALE | downgraded:${dg.downgradedCount}`,
            ...formatDowngraded(dg.items, limit),
          ];
          return verificationResult(lines, args.action, limit, { findings: [], downgraded: dg.items }, {
            project: normalizeProjectSlug(args.project),
            freshAudit: false,
          });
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
            structuredContent: { data: { action: args.action, ...findingRef(rec) } },
            content: [
              {
                type: "text",
                text: `REFRESH_REQUESTED [${rec.targetType}:${rec.targetId}] | status:${rec.status} | conf:${rec.confidence} | reason: ${rec.detail}${ev}`,
              },
            ],
          };
        }

        // action === "report"
        const summary = getVerificationSummary(engine.vdb.db, {
          limit,
          project: args.project,
        });
        const queueLimit = Math.min(limit, 10);
        const requests = collectRefreshRequests(engine.vdb.db, {
          project: args.project,
          staleDays: args.stale_days,
          limit: queueLimit + 1,
        });
        const queue = requests.slice(0, queueLimit);
        const projTag = summary.project ? ` | proj:${summary.project}` : "";
        const lines = [
          `VERIFY_REPORT${projTag} | verified:${summary.verifiedCount} stale:${summary.staleCount} drifted:${summary.driftedCount} contradicted:${summary.contradictedCount} refresh_requested:${summary.refreshRequestedCount}`,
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
        const { recentIssues, project: summaryProject, ...counts } = summary;
        const totalIssues = summary.staleCount + summary.driftedCount +
          summary.contradictedCount + summary.refreshRequestedCount;
        return {
          structuredContent: {
            truncated: recentIssues.length < totalIssues || requests.length > queueLimit,
            data: {
              action: args.action,
              project: summaryProject ?? null,
              ...counts,
              recentIssues: recentIssues.map(findingRef),
              queue: queue.map(({ targetType, targetId, priority, detectedAt }) => ({
                targetType, targetId, priority, detectedAt,
              })),
            },
          },
          content: [{ type: "text", text: lines.join("\n") }],
        };
      });
    },
  );
}
