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

function commonClaimRev(claims: WorkClaimRecord[]): number | null {
  const first = claims[0]?.rev;
  return first !== undefined && claims.every((claim) => claim.rev === first) ? first : null;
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

function collabMetadata(payload: CollabJsonPayload) {
  // Keep the original text/JSON response intact. Bound the additional
  // metadata when a lease or conflict spans many resources.
  let truncated = false;
  const limit = <T>(items: T[], max = 100): T[] => {
    if (items.length > max) truncated = true;
    return items.slice(0, max);
  };
  const preview = (value: string) => {
    if (value.length > 240) truncated = true;
    return value.slice(0, 240);
  };
  const handoff = (h: HandoffRecord) => ({
    ...h,
    summary: preview(h.summary),
    files: limit(h.files, 30),
    nextActions: limit(h.nextActions, 3).map(preview),
    blockers: limit(h.blockers, 3).map(preview),
  });
  const data = {
    ...payload,
    claimCount: payload.claims.length,
    conflictCount: payload.conflicts.length,
    claims: limit(payload.claims).map((c) => ({ ...c, intent: preview(c.intent) })),
    conflicts: limit(payload.conflicts).map((c) => ({ ...c, intent: preview(c.intent) })),
    handoff: payload.handoff && handoff(payload.handoff),
    handoffs: payload.handoffs.map(handoff),
    ...(payload.released_ids && { released_ids: limit(payload.released_ids), released_count: payload.released_ids.length }),
    ...(payload.warnings && { warnings: payload.warnings.map(preview) }),
  };
  return { status: payload.ok ? "ok" : "conflict", action: payload.action, truncated, data };
}

export function registerCollabToolPack(ctx: ToolPackContext): void {
  const { server, engine, mutating, authIdentity, runLogged } = ctx;

  server.registerTool(
    "vault_collab",
    {
      description:
        "Multi-agent coordination: atomic multi-file leases (claim/release/renew/claims/check_conflict) and commit-pinned handoffs. Claim retries extend one existing lease and return its active members; use expected_revs when revisions differ. Lease mutations are principal-bound; shared API-key agents are logical labels. Optional JSON output.",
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
        expected_rev: z.number().int().min(1).optional().describe("Expected revision of every affected claim, or the handoff revision when accepting."),
        expected_revs: z.array(z.object({ id: z.string().min(1), rev: z.number().int().min(1) })).max(300).optional().describe("Exact per-claim revisions for a heterogeneous lease; mutually exclusive with expected_rev."),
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
        release_claims: z.boolean().optional().describe(
          "Release sender claims in the handoff's project/repo. An explicit lease_id selects the lease, otherwise files select matching file claims. Omitting both releases all claims in scope.",
        ),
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

      const reply = (fields: Partial<CollabJsonPayload>, text: string): ToolTextResult => {
        const payload: CollabJsonPayload = {
          ok: true, action: args.action, lease_id: null, rev: null, commit_sha: null,
          claims: [], conflicts: [], handoff: null, handoffs: [], ...fields,
        };
        return {
          content: [{ type: "text", text: asJson ? JSON.stringify(payload) : text }],
          structuredContent: collabMetadata(payload),
        };
      };

      return runLogged("vault_collab", detail, () => {
        const isMutation = ["claim", "release", "renew", "handoff", "accept_handoff"].includes(args.action);
        if (isMutation && !authIdentity) throw new Error("Collaboration mutations require an authenticated MCP caller.");
        if (args.expected_revs && args.action === "accept_handoff") {
          throw new Error("accept_handoff uses expected_rev for the handoff revision, not expected_revs.");
        }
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
            expectedRevs: args.expected_revs,
            authIdentity: authIdentity ?? undefined,
            scopeKind: args.scope_kind,
            resources,
            intent: args.intent,
            ttlMinutes: args.ttl_minutes,
            force: args.force,
            secretPolicy: engine.config.secretPolicy,
          });

          const firstClaim = res.claims[0];
          const payload = {
            ok: res.ok,
            lease_id: res.leaseId,
            rev: commonClaimRev(res.claims),
            commit_sha: firstClaim ? firstClaim.commitSha : null,
            claims: res.claims,
            conflicts: res.conflicts,
            ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
          };

          if (!res.ok) {
            const lines = [
              `CONFLICT (${res.conflicts.length}) — claim rejected for agent_id=${args.agent_id.trim()}. Pass force=true to preempt.`,
              ...formatConflictLines(res.conflicts),
            ];
            return reply(payload, lines.join("\n"));
          }

          const head = [
            `CLAIMED ${res.claims.length} resource(s) for agent:${args.agent_id.trim()}`,
            res.leaseId ? `lease_id=${res.leaseId}` : "",
            payload.rev !== null ? `rev=${payload.rev}` : "revisions=per-claim",
            firstClaim?.commitSha ? `commit_sha=${firstClaim.commitSha}` : "",
          ]
            .filter(Boolean)
            .join(" ");

          const lines = [head, ...res.claims.map((c) => formatClaimLine(c, false))];
          if (res.warnings.length > 0) {
            lines.push(`WARN: ${res.warnings.join(" | ")}`);
          }
          return reply(payload, lines.join("\n"));
        }

        if (args.action === "release") {
          const res = releaseClaim(engine.vdb, engine.config.vaultRoot, {
            id: args.id,
            leaseId: args.lease_id,
            agentId: args.agent_id,
            resource: args.resource,
            resources: args.resources,
            project: args.project,
            repoRoot: args.repo_root,
            expectedRev: args.expected_rev,
            expectedRevs: args.expected_revs,
            authIdentity: authIdentity ?? undefined,
          });

          const primaryLease = args.lease_id?.trim() || res.leaseIds[0] || null;
          const payload = {
            lease_id: primaryLease,
            rev: res.rev,
            released_count: res.releasedCount,
            released_ids: res.ids,
          };

          const leaseTail = primaryLease ? ` lease_id=${primaryLease}` : "";
          const revTail = res.rev !== null ? ` rev=${res.rev}` : "";
          const idTail = res.ids.length > 0 ? ` [${res.ids.join(", ")}]` : "";
          return reply(payload, `RELEASED ${res.releasedCount} claim(s)${leaseTail}${revTail}${idTail}`);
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
            expectedRevs: args.expected_revs,
            authIdentity: authIdentity ?? undefined,
            ttlMinutes: args.ttl_minutes,
          });
          syncCollabMarkdown(engine.vdb.db, engine.config.vaultRoot);

          const payload = {
            lease_id: res.leaseId,
            rev: commonClaimRev(res.claims),
            commit_sha: res.commitSha,
            claims: res.claims,
          };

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
            return reply(payload, text);
          }

          const head = [
            `RENEWED ${res.claims.length} claim(s)`,
            res.leaseId ? `lease_id=${res.leaseId}` : "",
            payload.rev !== null ? `rev=${payload.rev}` : "revisions=per-claim",
            res.commitSha ? `commit_sha=${res.commitSha}` : "",
            `agent:${res.agentId}`,
          ]
            .filter(Boolean)
            .join(" ");
          const lines = [head, ...res.claims.map((c) => formatClaimLine(c, false))];
          return reply(payload, lines.join("\n"));
        }

        if (args.action === "claims") {
          const claims = listActiveClaims(engine.vdb.db, {
            project: args.project,
            agentId: args.agent_id,
            leaseId: args.lease_id,
            repoRoot: args.repo_root,
          });

          const payload = {
            lease_id: args.lease_id?.trim() || null,
            claims,
          };

          if (claims.length === 0) {
            return reply(payload, "CLAIMS 0 active");
          }
          const lines = [
            `CLAIMS ${claims.length} active`,
            ...claims.map((c) => formatClaimLine(c, true)),
          ];
          return reply(payload, lines.join("\n"));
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
            authIdentity: authIdentity ?? undefined,
            project: args.project,
            repoRoot: args.repo_root,
            scopeKind: args.scope_kind,
            resources,
          });

          const payload = {
            ok: !res.hasConflict,
            conflicts: res.conflicts,
            has_conflict: res.hasConflict,
          };

          if (res.hasConflict) {
            const lines = [
              `CONFLICT (${res.conflicts.length}) detected`,
              ...formatConflictLines(res.conflicts),
            ];
            return reply(payload, lines.join("\n"));
          }
          return reply(payload, `CLEAR 0 conflicts (${resources.join(", ")})`);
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
            authIdentity: authIdentity ?? undefined,
            expectedRev: args.expected_rev,
            expectedRevs: args.expected_revs,
            secretPolicy: engine.config.secretPolicy,
          });
          const h = res.handoff;

          const payload = {
            lease_id: args.lease_id?.trim() || null,
            rev: h.rev,
            commit_sha: h.commitSha,
            handoff: h,
            released_ids: res.releasedClaimIds,
            ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
          };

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
          return reply(payload, lines.join("\n"));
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
            authIdentity: authIdentity ?? undefined,
            expectedRev: args.expected_rev,
            expectedCommitSha: args.commit_sha,
            claimFiles: args.claim_files,
            ttlMinutes: args.ttl_minutes,
          });
          const h = res.handoff;

          const payload = {
            ok: res.ok,
            lease_id: res.leaseId,
            rev: h.rev,
            commit_sha: h.commitSha,
            claims: res.claims,
            conflicts: res.conflicts,
            handoff: h,
          };

          if (!res.ok) {
            const lines = [
              `CONFLICT (${res.conflicts.length}) — handoff [${h.id}] left open (rev=${h.rev}); auto-claim rejected for agent_id=${args.agent_id.trim()}.`,
              ...formatConflictLines(res.conflicts),
            ];
            return reply(payload, lines.join("\n"));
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
          return reply(payload, lines.join("\n"));
        }

        // action === "handoffs"
        const status = args.status ?? "open";
        const items = listHandoffs(engine.vdb.db, {
          project: args.project,
          repoRoot: args.repo_root,
          status,
          toAgent: args.to_agent,
        });

        const payload = {
          handoffs: items,
        };

        if (items.length === 0) {
          return reply(payload, `HANDOFFS 0 (${status})`);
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
        return reply(payload, lines.join("\n"));
      });
    },
  );
}
