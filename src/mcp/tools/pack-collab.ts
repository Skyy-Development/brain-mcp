import { z } from "zod";
import {
  acceptHandoff,
  checkConflicts,
  claimWork,
  createHandoff,
  listActiveClaims,
  listHandoffs,
  releaseClaim,
  renewClaim,
  syncCollabMarkdown,
  type ClaimConflict,
  type HandoffRecord,
  type WorkClaimRecord,
} from "../../store/collab.js";
import type { ToolPackContext, ToolTextResult } from "./shared.js";

function singleLine(text: string, maxLen = 100): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
}

function collectResources(resource?: string, resources?: string[]): string[] {
  const out: string[] = [];
  if (resource?.trim()) out.push(resource.trim());
  if (resources) {
    for (const item of resources) {
      if (item.trim()) out.push(item.trim());
    }
  }
  return out;
}

function formatConflictLines(conflicts: ClaimConflict[]): string[] {
  return conflicts.map(
    (c) =>
      `- [${c.claimId}]${c.leaseId ? ` lease_id=${c.leaseId}` : ""} rev=${c.rev} agent_id=${c.agentId}${c.project ? ` proj=${c.project}` : ""} scope=${c.scopeKind} resource=${c.resource} (requested:${c.requestedResource}) intent="${singleLine(c.intent || "-", 80)}" expires_at=${c.expiresAt}`,
  );
}

function formatClaimLine(c: WorkClaimRecord, includeAgent: boolean): string {
  return [
    `- [${c.id}]`,
    c.leaseId ? `lease_id=${c.leaseId}` : "",
    `rev=${c.rev}`,
    includeAgent ? `agent:${c.agentId}` : "",
    `${c.scopeKind}:${c.resource}`,
    c.project ? `proj:${c.project}` : "",
    c.repoRoot ? `repo:${c.repoRoot}` : "",
    c.commitSha ? `commit_sha=${c.commitSha}` : "",
    `exp:${c.expiresAt}`,
    c.intent ? `— ${singleLine(c.intent, 80)}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

interface CollabJsonPayload {
  ok: boolean;
  action: string;
  lease_id: string | null;
  rev: number | null;
  commit_sha: string | null;
  claims: WorkClaimRecord[];
  conflicts: ClaimConflict[];
  handoff: HandoffRecord | null;
  handoffs: HandoffRecord[];
  released_count?: number;
  released_ids?: string[];
  has_conflict?: boolean;
  warnings?: string[];
}

export function registerCollabToolPack(ctx: ToolPackContext): void {
  const { server, engine, mutating, runLogged } = ctx;

  server.registerTool(
    "vault_collab",
    {
      description:
        "Multi-agent coordination: atomic multi-file leases (claim/release/renew/claims/check_conflict) and commit-pinned handoffs (handoff/accept_handoff/handoffs) with revision checks and optional JSON output.",
      inputSchema: {
        action: z.enum([
          "claim",
          "release",
          "renew",
          "claims",
          "check_conflict",
          "handoff",
          "accept_handoff",
          "handoffs",
        ]),
        agent_id: z.string().optional(),
        id: z.string().optional(),
        lease_id: z.string().optional(),
        project: z.string().optional(),
        repo_root: z.string().optional(),
        commit_sha: z.string().optional(),
        expected_rev: z.number().int().min(1).optional(),
        scope_kind: z.enum(["file", "symbol", "task", "module"]).optional(),
        resource: z.string().optional(),
        resources: z.array(z.string()).max(30).optional(),
        intent: z.string().optional(),
        ttl_minutes: z.number().int().min(1).max(480).optional(),
        to_agent: z.string().optional(),
        summary: z.string().optional(),
        files: z.array(z.string()).max(30).optional(),
        next_actions: z.array(z.string()).max(20).optional(),
        blockers: z.array(z.string()).max(20).optional(),
        release_claims: z.boolean().optional(),
        claim_files: z.boolean().optional(),
        status: z.enum(["open", "accepted", "all"]).optional(),
        force: z.boolean().optional(),
        format: z.enum(["text", "json"]).optional(),
      },
      annotations: mutating,
    },
    async (args) => {
      const asJson = args.format === "json";
      const detail = [
        `action=${args.action}`,
        args.agent_id ? `agent=${args.agent_id}` : "",
        args.id ? `id=${args.id}` : "",
        args.lease_id ? `lease=${args.lease_id}` : "",
        args.project ? `proj=${args.project}` : "",
        args.commit_sha ? `sha=${args.commit_sha.slice(0, 7)}` : "",
        args.expected_rev !== undefined ? `rev=${args.expected_rev}` : "",
        args.resource ? `res=${args.resource}` : "",
        args.resources?.length ? `res=${args.resources.length}` : "",
        args.force ? "force=true" : "",
        asJson ? "fmt=json" : "",
      ]
        .filter(Boolean)
        .join(" ");

      let rawJsonPayload: string | null = null;
      const jsonText = (payload: CollabJsonPayload) => {
        rawJsonPayload = JSON.stringify(payload);
        return { content: [{ type: "text" as const, text: rawJsonPayload }] };
      };

      const result = await runLogged<ToolTextResult>("vault_collab", detail, () => {
        if (args.action === "claim") {
          if (!args.agent_id?.trim()) {
            throw new Error('vault_collab(action="claim") requires agent_id.');
          }
          const resources = collectResources(args.resource, args.resources);
          if (resources.length === 0) {
            throw new Error(
              'vault_collab(action="claim") requires resource or resources.',
            );
          }

          const res = claimWork(engine.vdb, engine.config.vaultRoot, {
            agentId: args.agent_id,
            project: args.project,
            repoRoot: args.repo_root,
            commitSha: args.commit_sha,
            leaseId: args.lease_id,
            expectedRev: args.expected_rev,
            scopeKind: args.scope_kind,
            resources,
            intent: args.intent,
            ttlMinutes: args.ttl_minutes,
            force: args.force,
            secretPolicy: engine.config.secretPolicy,
          });

          const firstClaim = res.claims[0];
          if (asJson) {
            return jsonText({
              ok: res.ok,
              action: "claim",
              lease_id: res.leaseId,
              rev: firstClaim ? firstClaim.rev : null,
              commit_sha: firstClaim ? firstClaim.commitSha : null,
              claims: res.claims,
              conflicts: res.conflicts,
              handoff: null,
              handoffs: [],
              ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
            });
          }

          if (!res.ok) {
            const lines = [
              `CONFLICT (${res.conflicts.length}) — claim rejected for agent_id=${args.agent_id.trim()}. Pass force=true to preempt.`,
              ...formatConflictLines(res.conflicts),
            ];
            return { content: [{ type: "text", text: lines.join("\n") }] };
          }

          const head = [
            `CLAIMED ${res.claims.length} resource(s) for agent:${args.agent_id.trim()}`,
            res.leaseId ? `lease_id=${res.leaseId}` : "",
            firstClaim ? `rev=${firstClaim.rev}` : "",
            firstClaim?.commitSha ? `commit_sha=${firstClaim.commitSha}` : "",
          ]
            .filter(Boolean)
            .join(" ");

          const lines = [head, ...res.claims.map((c) => formatClaimLine(c, false))];
          if (res.warnings.length > 0) {
            lines.push(`WARN: ${res.warnings.join(" | ")}`);
          }
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        if (args.action === "release") {
          if (
            !args.id?.trim() &&
            !args.lease_id?.trim() &&
            !args.agent_id?.trim() &&
            !args.resource?.trim()
          ) {
            throw new Error(
              'vault_collab(action="release") requires id, lease_id, agent_id, or resource.',
            );
          }
          const res = releaseClaim(engine.vdb, engine.config.vaultRoot, {
            id: args.id,
            leaseId: args.lease_id,
            agentId: args.agent_id,
            resource: args.resource,
            project: args.project,
            repoRoot: args.repo_root,
            expectedRev: args.expected_rev,
          });

          const primaryLease = args.lease_id?.trim() || res.leaseIds[0] || null;
          if (asJson) {
            return jsonText({
              ok: true,
              action: "release",
              lease_id: primaryLease,
              rev: res.rev,
              commit_sha: null,
              claims: [],
              conflicts: [],
              handoff: null,
              handoffs: [],
              released_count: res.releasedCount,
              released_ids: res.ids,
            });
          }

          const leaseTail = primaryLease ? ` lease_id=${primaryLease}` : "";
          const revTail = res.rev !== null ? ` rev=${res.rev}` : "";
          const idTail = res.ids.length > 0 ? ` [${res.ids.join(", ")}]` : "";
          return {
            content: [
              {
                type: "text",
                text: `RELEASED ${res.releasedCount} claim(s)${leaseTail}${revTail}${idTail}`,
              },
            ],
          };
        }

        if (args.action === "renew") {
          if (!args.id?.trim() && !args.lease_id?.trim()) {
            throw new Error(
              'vault_collab(action="renew") requires id or lease_id.',
            );
          }
          const res = renewClaim(engine.vdb, {
            id: args.id,
            leaseId: args.lease_id,
            agentId: args.agent_id,
            expectedRev: args.expected_rev,
            ttlMinutes: args.ttl_minutes,
          });
          syncCollabMarkdown(engine.vdb.db, engine.config.vaultRoot);

          if (asJson) {
            return jsonText({
              ok: true,
              action: "renew",
              lease_id: res.leaseId,
              rev: res.rev,
              commit_sha: res.commitSha,
              claims: res.claims,
              conflicts: [],
              handoff: null,
              handoffs: [],
            });
          }

          if (res.claims.length === 1) {
            const text = [
              `RENEWED [${res.id}]`,
              res.leaseId ? `lease_id=${res.leaseId}` : "",
              `rev=${res.rev}`,
              res.commitSha ? `commit_sha=${res.commitSha}` : "",
              `agent:${res.agentId}`,
              `${res.scopeKind}:${res.resource}`,
              `exp:${res.expiresAt}`,
            ]
              .filter(Boolean)
              .join(" ");
            return { content: [{ type: "text", text }] };
          }

          const head = [
            `RENEWED ${res.claims.length} claim(s)`,
            res.leaseId ? `lease_id=${res.leaseId}` : "",
            `rev=${res.rev}`,
            res.commitSha ? `commit_sha=${res.commitSha}` : "",
            `agent:${res.agentId}`,
          ]
            .filter(Boolean)
            .join(" ");
          const lines = [head, ...res.claims.map((c) => formatClaimLine(c, false))];
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        if (args.action === "claims") {
          const claims = listActiveClaims(engine.vdb.db, {
            project: args.project,
            agentId: args.agent_id,
            leaseId: args.lease_id,
            repoRoot: args.repo_root,
          });

          if (asJson) {
            return jsonText({
              ok: true,
              action: "claims",
              lease_id: args.lease_id?.trim() || null,
              rev: null,
              commit_sha: null,
              claims,
              conflicts: [],
              handoff: null,
              handoffs: [],
            });
          }

          if (claims.length === 0) {
            return { content: [{ type: "text", text: "CLAIMS 0 active" }] };
          }
          const lines = [
            `CLAIMS ${claims.length} active`,
            ...claims.map((c) => formatClaimLine(c, true)),
          ];
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        if (args.action === "check_conflict") {
          const resources = collectResources(args.resource, args.resources);
          if (resources.length === 0) {
            throw new Error(
              'vault_collab(action="check_conflict") requires resource or resources.',
            );
          }
          const res = checkConflicts(engine.vdb.db, {
            agentId: args.agent_id ?? "",
            project: args.project,
            repoRoot: args.repo_root,
            scopeKind: args.scope_kind,
            resources,
          });

          if (asJson) {
            return jsonText({
              ok: !res.hasConflict,
              action: "check_conflict",
              lease_id: null,
              rev: null,
              commit_sha: null,
              claims: [],
              conflicts: res.conflicts,
              handoff: null,
              handoffs: [],
              has_conflict: res.hasConflict,
            });
          }

          if (res.hasConflict) {
            const lines = [
              `CONFLICT (${res.conflicts.length}) detected`,
              ...formatConflictLines(res.conflicts),
            ];
            return { content: [{ type: "text", text: lines.join("\n") }] };
          }
          return {
            content: [
              {
                type: "text",
                text: `CLEAR 0 conflicts (${resources.join(", ")})`,
              },
            ],
          };
        }

        if (args.action === "handoff") {
          if (!args.agent_id?.trim()) {
            throw new Error('vault_collab(action="handoff") requires agent_id.');
          }
          if (!args.summary?.trim()) {
            throw new Error('vault_collab(action="handoff") requires summary.');
          }
          const res = createHandoff(engine.vdb, engine.config.vaultRoot, {
            fromAgent: args.agent_id,
            toAgent: args.to_agent,
            project: args.project,
            repoRoot: args.repo_root,
            commitSha: args.commit_sha,
            summary: args.summary,
            files: args.files,
            nextActions: args.next_actions,
            blockers: args.blockers,
            releaseClaims: args.release_claims,
            leaseId: args.lease_id,
            secretPolicy: engine.config.secretPolicy,
          });
          const h = res.handoff;

          if (asJson) {
            return jsonText({
              ok: true,
              action: "handoff",
              lease_id: args.lease_id?.trim() || null,
              rev: h.rev,
              commit_sha: h.commitSha,
              claims: [],
              conflicts: [],
              handoff: h,
              handoffs: [],
              released_ids: res.releasedClaimIds,
              ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
            });
          }

          const head = [
            `HANDOFF_CREATED [${h.id}] ${h.fromAgent} -> ${h.toAgent}`,
            `rev=${h.rev}`,
            h.project ? `proj:${h.project}` : "",
            h.commitSha ? `commit_sha=${h.commitSha}` : "",
          ]
            .filter(Boolean)
            .join(" ");
          const lines = [head, `summary: ${singleLine(h.summary, 140)}`];
          if (h.repoRoot) lines.push(`repo_root: ${h.repoRoot}`);
          if (h.files.length > 0) lines.push(`files: ${h.files.join(", ")}`);
          if (h.nextActions.length > 0) {
            lines.push(`next_actions: ${h.nextActions.join(" | ")}`);
          }
          if (h.blockers.length > 0) lines.push(`blockers: ${h.blockers.join(" | ")}`);
          if (res.releasedClaimIds.length > 0) {
            lines.push(`released_claims: ${res.releasedClaimIds.join(", ")}`);
          }
          if (res.warnings.length > 0) {
            lines.push(`WARN: ${res.warnings.join(" | ")}`);
          }
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        if (args.action === "accept_handoff") {
          if (!args.id?.trim()) {
            throw new Error('vault_collab(action="accept_handoff") requires id.');
          }
          if (!args.agent_id?.trim()) {
            throw new Error('vault_collab(action="accept_handoff") requires agent_id.');
          }
          const res = acceptHandoff(engine.vdb, engine.config.vaultRoot, {
            id: args.id,
            agentId: args.agent_id,
            expectedRev: args.expected_rev,
            expectedCommitSha: args.commit_sha,
            claimFiles: args.claim_files,
            ttlMinutes: args.ttl_minutes,
          });
          const h = res.handoff;

          if (asJson) {
            return jsonText({
              ok: res.ok,
              action: "accept_handoff",
              lease_id: res.leaseId,
              rev: h.rev,
              commit_sha: h.commitSha,
              claims: res.claims,
              conflicts: res.conflicts,
              handoff: h,
              handoffs: [],
            });
          }

          if (!res.ok) {
            const lines = [
              `CONFLICT (${res.conflicts.length}) — handoff [${h.id}] left open (rev=${h.rev}); auto-claim rejected for agent_id=${args.agent_id.trim()}.`,
              ...formatConflictLines(res.conflicts),
            ];
            return { content: [{ type: "text", text: lines.join("\n") }] };
          }

          const head = [
            `HANDOFF_ACCEPTED [${h.id}] by:${h.toAgent} (from:${h.fromAgent})`,
            `rev=${h.rev}`,
            h.project ? `proj:${h.project}` : "",
            h.commitSha ? `commit_sha=${h.commitSha}` : "",
            res.leaseId ? `lease_id=${res.leaseId}` : "",
          ]
            .filter(Boolean)
            .join(" ");
          const lines = [head, `summary: ${h.summary}`];
          if (h.repoRoot) lines.push(`repo_root: ${h.repoRoot}`);
          if (h.files.length > 0) lines.push(`files: ${h.files.join(", ")}`);
          if (h.nextActions.length > 0) {
            lines.push(`next_actions: ${h.nextActions.join(" | ")}`);
          }
          if (h.blockers.length > 0) lines.push(`blockers: ${h.blockers.join(" | ")}`);
          if (res.claims.length > 0) {
            lines.push(
              `claimed: ${res.claims.map((c) => `[${c.id}] ${c.resource}`).join(", ")}`,
            );
          }
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        // action === "handoffs"
        const status = args.status ?? "open";
        const items = listHandoffs(engine.vdb.db, {
          project: args.project,
          repoRoot: args.repo_root,
          status,
          toAgent: args.to_agent,
        });

        if (asJson) {
          return jsonText({
            ok: true,
            action: "handoffs",
            lease_id: null,
            rev: null,
            commit_sha: null,
            claims: [],
            conflicts: [],
            handoff: null,
            handoffs: items,
          });
        }

        if (items.length === 0) {
          return { content: [{ type: "text", text: `HANDOFFS 0 (${status})` }] };
        }
        const lines = [
          `HANDOFFS ${items.length} (${status})`,
          ...items.map((h) => {
            const head = [
              `- [${h.id}] ${h.status} ${h.fromAgent} -> ${h.toAgent}`,
              `rev=${h.rev}`,
              h.project ? `proj:${h.project}` : "",
              h.commitSha ? `commit_sha=${h.commitSha}` : "",
              `(${h.createdAt.slice(0, 16)}Z)`,
              `— ${singleLine(h.summary, 100)}`,
            ]
              .filter(Boolean)
              .join(" ");
            const extras: string[] = [];
            if (h.repoRoot) extras.push(`repo:${h.repoRoot}`);
            if (h.files.length > 0) extras.push(`files:[${h.files.join(", ")}]`);
            if (h.nextActions.length > 0) {
              extras.push(`next:[${h.nextActions.slice(0, 3).join("; ")}]`);
            }
            if (h.blockers.length > 0) {
              extras.push(`blockers:[${h.blockers.slice(0, 3).join("; ")}]`);
            }
            return extras.length > 0 ? `${head}\n  ${extras.join(" | ")}` : head;
          }),
        ];
        return { content: [{ type: "text", text: lines.join("\n") }] };
      });

      // Keep format="json" strictly machine-parseable even if runLogged attaches a refresh banner
      if (asJson && !result.isError && rawJsonPayload !== null) {
        return { content: [{ type: "text", text: rawJsonPayload }] };
      }
      return result;
    },
  );
}
