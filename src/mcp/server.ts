import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { DELIVERY_STAGES, NOTE_STATUSES, NOTE_TYPES } from "../core/types.js";
import { checkRepoHeadChanged } from "../store/code-memory.js";
import type { CrawlTrace } from "../store/crawler.js";
import type { VaultEngine } from "../store/engine.js";
import { checkGitHubHeadChanged, parseGitHubRepo } from "../store/github.js";
import { listAllNotes } from "../store/search.js";
import {
  collectRefreshRequests,
  requestRefresh,
  type RefreshRequestItem,
} from "../store/verifier.js";
import {
  formatGraphCompact,
  formatMaintainCompact,
  formatWriteReceipt,
} from "./formatter.js";
import { registerCodeToolPack } from "./tools/pack-code.js";
import { registerCognitionToolPack } from "./tools/pack-cognition.js";
import { registerCollabToolPack } from "./tools/pack-collab.js";
import { registerCrawlToolPack } from "./tools/pack-crawl.js";
import { registerGraphToolPack } from "./tools/pack-graph.js";
import { registerIntelToolPack } from "./tools/pack-intel.js";
import { registerMemoryToolPack } from "./tools/pack-memory.js";
import { registerVerifyToolPack } from "./tools/pack-verify.js";
import { registerWorkbenchToolPack } from "./tools/pack-workbench.js";
import type { ToolPackContext, ToolTextResult } from "./tools/shared.js";

export interface VaultActivityEvent {
  ts: string;
  kind: "tool" | "resource" | "prompt" | "sync" | "auth";
  action: string;
  detail: string;
  latencyMs?: number;
  ok: boolean;
  result?: string;
  touchedIds?: string[];
  crawl?: CrawlTrace;
}

function extractIdsFromText(text: string): string[] {
  const ids = new Set<string>();
  for (const m of text.matchAll(/\[([a-z]{2,4}-[a-z0-9-]+)\]/gi)) {
    if (m[1]) ids.add(m[1]);
  }
  for (const m of text.matchAll(/\b(?:id|root|note|from|to|source|target)=([a-z0-9_-]+)/gi)) {
    if (m[1]) ids.add(m[1]);
  }
  for (const m of text.matchAll(/\bids=\[([^\]]+)\]/gi)) {
    if (m[1]) {
      for (const piece of m[1].split(",")) {
        const clean = piece.trim();
        if (clean) ids.add(clean);
      }
    }
  }
  return Array.from(ids).slice(0, 12);
}

export function formatActivityLog(ev: VaultActivityEvent): string {
  const time = ev.ts.slice(11, 19);
  const tag = ev.action.toUpperCase().padEnd(14, " ");
  const status = ev.ok ? "OK " : "ERR";
  const ms = ev.latencyMs !== undefined ? `${ev.latencyMs.toFixed(1).padStart(5)}ms` : "     -";
  const tail = ev.result ? ` -> ${ev.result}` : "";
  return `[${time}] ${status} ${tag} ${ms} | ${ev.detail}${tail}`;
}

function summarizeFirstLine(text: string, maxLen = 96): string {
  const first = (text.split("\n")[0] ?? "").trim();
  return first.length > maxLen ? `${first.slice(0, maxLen - 1)}…` : first;
}

function toToolError(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: `ERROR: ${msg}` }],
  };
}

const REFRESH_PING_COOLDOWN_MS = 30_000;
const REPO_HEAD_CHECK_COOLDOWN_MS = 30_000;
const GITHUB_HEAD_CHECK_COOLDOWN_MS = 5 * 60_000;
const lastRefreshPing = new WeakMap<VaultEngine, { ts: number; fingerprint: string }>();
const lastRepoHeadCheck = new WeakMap<VaultEngine, number>();
const lastGitHubHeadCheck = new WeakMap<VaultEngine, number>();

function flagRepoHeadDrift(engine: VaultEngine, repoRoot: string, indexedHead: string | null, currentHead: string): void {
  const latest = engine.vdb.db
    .prepare(
      `SELECT status, detail FROM verifications
       WHERE target_type = 'repo' AND target_id = ?
       ORDER BY checked_at DESC, id DESC LIMIT 1`,
    )
    .get(repoRoot) as { status?: string; detail?: string } | undefined;
  const shortCur = currentHead.slice(0, 7);
  const shortIdx = indexedHead ? indexedHead.slice(0, 7) : "none";
  const reason = `Git HEAD advanced (${shortIdx} -> ${shortCur})`;
  if (latest?.status !== "refresh_requested" || latest.detail !== reason) {
    requestRefresh(engine.vdb, {
      targetType: "repo",
      targetId: repoRoot,
      reason,
      evidencePath: repoRoot,
    });
  }
}

function syncIndexedRepoHeads(engine: VaultEngine): void {
  const now = Date.now();
  const prev = lastRepoHeadCheck.get(engine) ?? 0;
  if (now - prev < REPO_HEAD_CHECK_COOLDOWN_MS) return;
  lastRepoHeadCheck.set(engine, now);

  try {
    const repos = engine.vdb.db
      .prepare("SELECT DISTINCT repo_root FROM code_files LIMIT 10")
      .all() as Array<{ repo_root: string }>;

    const ghRepos: string[] = [];
    for (const r of repos) {
      if (parseGitHubRepo(r.repo_root)) {
        ghRepos.push(r.repo_root);
        continue;
      }
      const head = checkRepoHeadChanged(engine.vdb.db, r.repo_root);
      if (head.changed && head.currentHead) {
        flagRepoHeadDrift(engine, r.repo_root, head.indexedHead, head.currentHead);
      }
    }

    // Non-blocking background check for GitHub repos (5-min cooldown, zero latency added to initialize)
    if (ghRepos.length > 0 && now - (lastGitHubHeadCheck.get(engine) ?? 0) >= GITHUB_HEAD_CHECK_COOLDOWN_MS) {
      lastGitHubHeadCheck.set(engine, now);
      void Promise.all(
        ghRepos.map(async (repoRoot) => {
          try {
            const stored = engine.vdb.db
              .prepare("SELECT value FROM meta WHERE key = ? LIMIT 1")
              .get(`code_head:${repoRoot}`) as { value?: string } | undefined;
            const head = await checkGitHubHeadChanged(repoRoot, stored?.value ?? null);
            if (head.changed && head.currentHead) {
              flagRepoHeadDrift(engine, repoRoot, head.indexedHead, head.currentHead);
            }
          } catch {
            // non-fatal background check
          }
        }),
      );
    }
  } catch {
    // non-fatal git head check
  }
}

export function formatRefreshRequestBlock(items: RefreshRequestItem[]): string {
  const lines = items.map(
    (i) =>
      `- [${i.priority.toUpperCase()}] ${i.targetType}:${i.targetId} — ${i.reason} -> ${i.suggestedAction}`,
  );
  return `[BRAIN_REFRESH_REQUEST] Refresh stale/drifted vault data:\n${lines.join("\n")}`;
}

export function buildVaultConnectInstructions(engine: VaultEngine): string {
  syncIndexedRepoHeads(engine);
  const pending = collectRefreshRequests(engine.vdb.db, { limit: 4 });
  const base =
    "AI Brain Refresh Protocol: On connect or when workspace/code/git state changes, proactively refresh outdated vault memory with vault_patch, vault_code(action=\"index_repo\"), or vault_verify(action=\"audit\").";
  if (pending.length === 0) {
    return `${base}\nACTIVE CHECK: Start with vault_brief() and update any notes/facts that lag behind your current workspace.`;
  }
  return `${base}\n${formatRefreshRequestBlock(pending)}`;
}

/**
 * Builds the token-efficient MCP server exposing 23 tools,
 * 4 vault:// resources, 3 prompts, and proactive agent data-refresh requests.
 */
export function createVaultMcpServer(
  engine: VaultEngine,
  opts?: { onActivity?: (ev: VaultActivityEvent) => void; authIdentity?: string | null },
): McpServer {
  const emit = (ev: Omit<VaultActivityEvent, "ts">) => {
    opts?.onActivity?.({ ts: new Date().toISOString(), ...ev });
  };

  function firstTextBlock(res: ToolTextResult): string {
    const blk = res.content.find((c): c is { type: "text"; text: string } => c.type === "text");
    return blk?.text ?? "";
  }

  function maybeAttachRefreshRequest(action: string, res: ToolTextResult): ToolTextResult {
    if (res.isError || action === "vault_verify") return res;
    const textIdx = res.content.findIndex((c) => c.type === "text");
    const text = textIdx >= 0 ? (res.content[textIdx] as { type: "text"; text: string }).text : "";
    const trimmed = text.trim();
    if (
      text.startsWith("304 UNCHANGED") ||
      trimmed.startsWith("{") ||
      trimmed.startsWith("[")
    ) {
      return res;
    }

    const pending = collectRefreshRequests(engine.vdb.db, { limit: 3 });
    if (pending.length === 0) return res;

    const fingerprint = pending.map((i) => `${i.targetType}:${i.targetId}:${i.priority}`).join("|");
    const now = Date.now();
    const prev = lastRefreshPing.get(engine);
    const shouldPing =
      action === "vault_brief" ||
      !prev ||
      prev.fingerprint !== fingerprint ||
      now - prev.ts >= REFRESH_PING_COOLDOWN_MS;
    if (!shouldPing) return res;

    lastRefreshPing.set(engine, { ts: now, fingerprint });
    const touchedIds = pending.filter((i) => i.targetType === "note").map((i) => i.targetId);
    emit({
      kind: "sync",
      action: "refresh_request",
      detail: `requested refresh of ${pending.length} item(s) via ${action}`,
      ok: true,
      result: pending.map((i) => `${i.targetType}:${i.targetId}`).join(", "),
      touchedIds,
    });

    if (
      textIdx < 0 ||
      text.includes("REFRESH_REQUESTED (") ||
      text.includes("[BRAIN_REFRESH_REQUEST]")
    ) {
      return res;
    }
    const nextContent = [...res.content];
    nextContent[textIdx] = {
      type: "text",
      text: `${text}\n\n${formatRefreshRequestBlock(pending)}`,
    };
    return {
      ...res,
      content: nextContent,
    };
  }

  async function runLogged<T extends ToolTextResult>(
    action: string,
    detail: string,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    const t0 = performance.now();
    try {
      const rawRes = await fn();
      const crawlTrace = rawRes._crawl;
      const cleanRes =
        crawlTrace !== undefined
          ? ({ isError: rawRes.isError, content: rawRes.content } as T)
          : rawRes;
      const res = maybeAttachRefreshRequest(action, cleanRes) as T;
      const fullText = firstTextBlock(res);
      emit({
        kind: "tool",
        action,
        detail,
        latencyMs: performance.now() - t0,
        ok: !res.isError,
        result: summarizeFirstLine(fullText),
        touchedIds: crawlTrace ? crawlTrace.visitedIds.slice(0, 12) : extractIdsFromText(`${detail}\n${fullText}`),
        crawl: crawlTrace,
      });
      return res;
    } catch (err) {
      const errRes = toToolError(err) as T;
      emit({
        kind: "tool",
        action,
        detail,
        latencyMs: performance.now() - t0,
        ok: false,
        result: summarizeFirstLine(firstTextBlock(errRes)),
        touchedIds: extractIdsFromText(detail),
      });
      return errRes;
    }
  }

  const server = new McpServer(
    {
      name: "ai-brain-vault",
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
      instructions: buildVaultConnectInstructions(engine),
    },
  );

  const readOnly = { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false };
  const mutating = { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false };

  // ── 1. vault_brief ─────────────────────────────────────────────────────────
  server.registerTool(
    "vault_brief",
    {
      description: "1-call hydrator: active atomic facts, project overview, latest checkpoint & top pointers within budget_tokens.",
      inputSchema: {
        project: z.string().optional(),
        topic: z.string().optional(),
        budget_tokens: z.number().int().min(150).max(4000).optional(),
        exclude_ids: z.array(z.string()).optional(),
        learn: z.boolean().optional(),
      },
      annotations: readOnly,
    },
    async (args) => {
      const detail = [
        args.project ? `proj=${args.project}` : "proj=*",
        args.topic ? `topic="${args.topic}"` : "",
        args.budget_tokens ? `budget=${args.budget_tokens}t` : "",
      ].filter(Boolean).join(" ");
      return runLogged("vault_brief", detail, async () => {
        const res = await engine.briefAsync({
          project: args.project,
          topic: args.topic,
          budgetTokens: args.budget_tokens,
          excludeIds: args.exclude_ids,
          learn: args.learn,
        });
        return { content: [{ type: "text", text: res.text }] };
      });
    },
  );

  // ── 2. vault_search ────────────────────────────────────────────────────────
  server.registerTool(
    "vault_search",
    {
      description: "Ranked FTS5/multi-query/hybrid+graph search returning L0 index or L1 snippets within max_tokens. Pass queries[] for synonym recall.",
      inputSchema: {
        query: z.string().optional(),
        queries: z.array(z.string()).max(5).optional(),
        mode: z.enum(["fts", "hybrid", "semantic", "tags"]).optional(),
        project: z.string().optional(),
        type: z.enum(NOTE_TYPES).optional(),
        status: z.enum(NOTE_STATUSES).optional(),
        tags: z.array(z.string()).optional(),
        depth: z.enum(["index", "snippets"]).optional(),
        limit: z.number().int().min(1).max(30).optional(),
        max_tokens: z.number().int().min(120).max(4000).optional(),
        include_archived: z.boolean().optional(),
        learn: z.boolean().optional(),
      },
      annotations: readOnly,
    },
    async (args) => {
      const qStr = args.queries?.length ? `[${args.queries.join(" | ")}]` : `"${args.query ?? ""}"`;
      const detail = [
        `q=${qStr}`,
        args.project ? `proj=${args.project}` : "",
        args.mode ? `mode=${args.mode}` : "",
      ].filter(Boolean).join(" ");
      return runLogged("vault_search", detail, async () => {
        const res = await engine.searchHybrid({
          query: args.query,
          queries: args.queries,
          mode: args.mode,
          project: args.project,
          type: args.type,
          status: args.status,
          tags: args.tags,
          depth: args.depth,
          limit: args.limit,
          maxTokens: args.max_tokens,
          includeArchived: args.include_archived,
          learn: args.learn,
        });
        return { content: [{ type: "text", text: res.text }] };
      });
    },
  );

  // ── 3. vault_read ──────────────────────────────────────────────────────────
  server.registerTool(
    "vault_read",
    {
      description: "Progressive reader: L0 meta, L1 summary+TOC, L2 section/line slice, L3 full. Supports batch ids[] & 304 delta rev.",
      inputSchema: {
        id: z.string().optional(),
        ids: z.array(z.string()).max(10).optional(),
        level: z.enum(["meta", "summary", "section", "full"]).optional(),
        sections: z.array(z.string()).optional(),
        line_range: z.array(z.number().int().min(1)).min(2).max(2).optional(),
        max_tokens: z.number().int().min(100).max(8000).optional(),
        if_changed_since_rev: z.number().int().min(1).optional(),
        learn: z.boolean().optional(),
      },
      annotations: readOnly,
    },
    async (args) => {
      const targets = args.ids && args.ids.length > 0 ? args.ids : args.id ? [args.id] : [];
      const detail = [
        targets.length > 1 ? `ids=[${targets.join(",")}]` : `id=${targets[0] ?? "?"}`,
        `lvl=${args.level ?? (args.sections ? "section" : "summary")}`,
        args.sections?.length ? `sec=[${args.sections.join(",")}]` : "",
        args.if_changed_since_rev ? `since_rev=${args.if_changed_since_rev}` : "",
      ].filter(Boolean).join(" ");
      return runLogged("vault_read", detail, () => {
        if (targets.length === 0) {
          throw new Error("Provide id or ids[] to vault_read.");
        }
        if (targets.length === 1) {
          const lineRange: [number, number] | undefined =
            args.line_range && args.line_range.length >= 2
              ? [args.line_range[0]!, args.line_range[1]!]
              : undefined;
          const res = engine.read({
            id: targets[0]!,
            level: args.level,
            sections: args.sections,
            lineRange,
            maxTokens: args.max_tokens,
            ifChangedSinceRev: args.if_changed_since_rev,
            learn: args.learn,
          });
          return { content: [{ type: "text", text: res.content }] };
        }
        const perNoteBudget = Math.max(120, Math.floor((args.max_tokens ?? 1400) / targets.length));
        const blocks = targets.map((noteId) => {
          try {
            return engine.read({
              id: noteId,
              level: args.level ?? "summary",
              sections: args.sections,
              maxTokens: perNoteBudget,
              learn: args.learn,
            }).content;
          } catch (e) {
            return `[${noteId}] ERROR: ${e instanceof Error ? e.message : String(e)}`;
          }
        });
        return { content: [{ type: "text", text: blocks.join("\n\n---\n\n") }] };
      });
    },
  );

  // ── 4. vault_write ─────────────────────────────────────────────────────────
  server.registerTool(
    "vault_write",
    {
      description: "Create/upsert structured note + optional atomic facts[] (auto-derives tldr if omitted, dedupe & secret guard).",
      inputSchema: {
        id: z.string().optional(),
        title: z.string().min(1),
        type: z.enum(NOTE_TYPES).optional(),
        status: z.enum(NOTE_STATUSES).optional(),
        project: z.string().optional(),
        tags: z.array(z.string()).optional(),
        tldr: z.string().max(200).optional(),
        summary: z.array(z.string()).optional(),
        body: z.string(),
        links: z.array(z.string()).optional(),
        facts: z.array(z.string()).max(12).optional(),
        author: z.string().optional(),
        force: z.boolean().optional(),
      },
      annotations: mutating,
    },
    async (args) => {
      const detail = [
        `title="${args.title}"`,
        `type=${args.type ?? "note"}`,
        args.project ? `proj=${args.project}` : "",
        args.facts?.length ? `facts=${args.facts.length}` : "",
        args.author ? `by=${args.author}` : "",
      ].filter(Boolean).join(" ");
      return runLogged("vault_write", detail, () => {
        const res = engine.write({
          id: args.id,
          title: args.title,
          type: args.type,
          status: args.status,
          project: args.project,
          tags: args.tags,
          tldr: args.tldr,
          summary: args.summary,
          body: args.body,
          links: args.links,
          facts: args.facts,
          author: args.author,
          force: args.force,
        });
        return { content: [{ type: "text", text: formatWriteReceipt(res) }] };
      });
    },
  );

  // ── 5. vault_patch ─────────────────────────────────────────────────────────
  server.registerTool(
    "vault_patch",
    {
      description: "Surgical edit: upsert_section, append_section, replace_block, update_meta, supersede, add_fact, or invalidate_fact.",
      inputSchema: {
        id: z.string(),
        op: z.enum([
          "upsert_section",
          "append_section",
          "replace_block",
          "update_meta",
          "supersede",
          "add_fact",
          "invalidate_fact",
        ]),
        expected_rev: z.number().int().min(1).optional(),
        target: z.string().optional(),
        content: z.string().optional(),
        meta: z
          .object({
            title: z.string().optional(),
            status: z.enum(NOTE_STATUSES).optional(),
            project: z.string().optional(),
            tags: z.array(z.string()).optional(),
            tldr: z.string().max(200).optional(),
          })
          .optional(),
        superseded_by: z.string().optional(),
        commit_sha: z.string().optional(),
        stage: z.enum(DELIVERY_STAGES).optional(),
        author: z.string().optional(),
      },
      annotations: mutating,
    },
    async (args) => {
      const detail = [
        `id=${args.id}`,
        `op=${args.op}`,
        args.target ? `target="${args.target}"` : "",
        args.superseded_by ? `by=${args.superseded_by}` : "",
      ].filter(Boolean).join(" ");
      return runLogged("vault_patch", detail, () => {
        if (args.op === "add_fact") {
          const r = engine.addFact({
            entity: args.target ?? args.id,
            fact: args.content ?? "",
            project: args.meta?.project ?? (args.id !== "global" ? args.id : null),
            commitSha: args.commit_sha ?? null,
            stage: args.stage,
            supersedesId: args.superseded_by,
          });
          return {
            content: [
              {
                type: "text",
                text: `${r.created ? "FACT_ADDED" : "FACT_EXISTS"} [${r.record.id}] ${r.record.entity}: ${r.record.fact}`,
              },
            ],
          };
        }
        if (args.op === "invalidate_fact") {
          const ok = engine.invalidateFact(args.id, args.superseded_by);
          return {
            content: [{ type: "text", text: ok ? `FACT_INVALIDATED [${args.id}]` : `FACT_NOT_FOUND [${args.id}]` }],
          };
        }
        const normalizedMeta = args.meta
          ? {
              ...args.meta,
              project:
                args.meta.project !== undefined
                  ? args.meta.project.trim() || null
                  : undefined,
            }
          : undefined;
        const res = engine.patch({
          id: args.id,
          op: args.op,
          expectedRev: args.expected_rev,
          target: args.target,
          content: args.content,
          meta: normalizedMeta,
          supersededBy: args.superseded_by,
          author: args.author,
        });
        return { content: [{ type: "text", text: formatWriteReceipt(res, res.op) }] };
      });
    },
  );

  // ── 6. vault_graph ─────────────────────────────────────────────────────────
  server.registerTool(
    "vault_graph",
    {
      description: "1-hop or 2-hop wikilink graph, backlinks, supersedes chains, and orphans.",
      inputSchema: {
        id: z.string().optional(),
        project: z.string().optional(),
        hops: z.number().int().min(1).max(2).optional(),
        direction: z.enum(["both", "in", "out"]).optional(),
        max_nodes: z.number().int().min(1).max(60).optional(),
        allow_cross_project: z.boolean().optional(),
      },
      annotations: readOnly,
    },
    async (args) => {
      const detail = [
        args.id ? `root=${args.id}` : args.project ? `proj=${args.project}` : "vault=*",
        `hops=${args.hops ?? 1}`,
      ].join(" ");
      return runLogged("vault_graph", detail, () => {
        const g = engine.graph({
          id: args.id,
          project: args.project,
          hops: args.hops === 2 ? 2 : 1,
          direction: args.direction,
          maxNodes: args.max_nodes,
          allowCrossProject: args.allow_cross_project,
        });
        return { content: [{ type: "text", text: formatGraphCompact(g) }] };
      });
    },
  );

  // ── 7. vault_maintain ──────────────────────────────────────────────────────
  server.registerTool(
    "vault_maintain",
    {
      description: "Lifecycle: stats, compact_sessions, archive, reindex, or lint.",
      inputSchema: {
        action: z.enum(["stats", "compact_sessions", "archive", "reindex", "lint"]),
        project: z.string().optional(),
        note_id: z.string().optional(),
        older_than_days: z.number().int().min(0).optional(),
        dry_run: z.boolean().optional(),
      },
      annotations: mutating,
    },
    async (args) => {
      const detail = [
        `action=${args.action}`,
        args.project ? `proj=${args.project}` : "",
        args.note_id ? `note=${args.note_id}` : "",
        args.dry_run ? "dry_run=true" : "",
      ].filter(Boolean).join(" ");
      return runLogged("vault_maintain", detail, () => {
        const res = engine.maintain({
          action: args.action,
          project: args.project,
          noteId: args.note_id,
          olderThanDays: args.older_than_days,
          dryRun: args.dry_run,
        });
        return { content: [{ type: "text", text: formatMaintainCompact(res) }] };
      });
    },
  );

  // ── 8–25. Extended Power, Cognitive, Code, Verification, Swarm, Crawl & Workbench
  const authIdentity = opts?.authIdentity === undefined ? "local:stdio" : opts.authIdentity;
  const packCtx: ToolPackContext = { server, engine, readOnly, mutating, authIdentity, runLogged };
  registerMemoryToolPack(packCtx);
  registerIntelToolPack(packCtx);
  registerGraphToolPack(packCtx);
  registerCognitionToolPack(packCtx);
  registerCodeToolPack(packCtx);
  registerVerifyToolPack(packCtx);
  registerCollabToolPack(packCtx);
  registerCrawlToolPack(packCtx);
  registerWorkbenchToolPack(packCtx);

  // ── MCP RESOURCES (vault://) ───────────────────────────────────────────────
  server.registerResource(
    "vault-index",
    "vault://index",
    {
      title: "AI Brain Master Index",
      description: "Compact L0 overview of active projects, decisions, and recent checkpoints.",
      mimeType: "text/markdown",
    },
    async () => {
      const brief = engine.brief({ budgetTokens: 1200, agent: "resource:index" });
      return {
        contents: [
          {
            uri: "vault://index",
            mimeType: "text/markdown",
            text: brief.text,
          },
        ],
      };
    },
  );

  server.registerResource(
    "vault-stats",
    "vault://stats",
    {
      title: "Vault Health & Token Savings Stats",
      description: "Live JSON counts, index size, and cumulative token-savings metrics.",
      mimeType: "application/json",
    },
    async () => ({
      contents: [
        {
          uri: "vault://stats",
          mimeType: "application/json",
          text: JSON.stringify(engine.getStats(), null, 2),
        },
      ],
    }),
  );

  server.registerResource(
    "vault-project-brief",
    new ResourceTemplate("vault://project/{slug}/brief", {
      list: async () => {
        const stats = engine.getStats();
        return {
          resources: stats.projects.map((p) => ({
            uri: `vault://project/${p.name}/brief`,
            name: `Project Brief: ${p.name}`,
            mimeType: "text/markdown",
          })),
        };
      },
    }),
    {
      title: "Project Context Brief",
      description: "Token-budgeted L1 brief for a project.",
      mimeType: "text/markdown",
    },
    async (uri, vars) => {
      const slug = String(vars.slug ?? "");
      const res = engine.brief({ project: slug, budgetTokens: 1000, agent: "resource:project" });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: res.text,
          },
        ],
      };
    },
  );

  server.registerResource(
    "vault-note",
    new ResourceTemplate("vault://note/{id}", {
      list: async () => {
        const notes = listAllNotes(engine.vdb.db, { includeArchived: false }).slice(0, 50);
        return {
          resources: notes.map((n) => ({
            uri: `vault://note/${n.id}`,
            name: `[${n.id}] ${n.title}`,
            description: n.tldr,
            mimeType: "text/markdown",
          })),
        };
      },
    }),
    {
      title: "Vault Note",
      description: "Canonical Markdown note by ID.",
      mimeType: "text/markdown",
    },
    async (uri, vars) => {
      const id = String(vars.id ?? "");
      const res = engine.read({ id, level: "full", maxTokens: 6000, agent: "resource:note" });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: res.content,
          },
        ],
      };
    },
  );

  // ── MCP PROMPTS ────────────────────────────────────────────────────────────
  server.registerPrompt(
    "hydrate-context",
    {
      title: "Hydrate Project Context",
      description: "Bootstrap an agent session with minimal tokens using vault_brief.",
      argsSchema: {
        project: z.string().optional().describe("Project slug"),
        topic: z.string().optional().describe("Current task focus"),
      },
    },
    async ({ project, topic }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Hydrate working context efficiently using the AI Brain MCP Vault:`,
              `1. Call vault_brief(${[project ? `project="${project}"` : "", topic ? `topic="${topic}"` : "", "budget_tokens=800"].filter(Boolean).join(", ")}).`,
              `2. Only read L1 summaries (vault_read level="summary") or targeted L2 sections (level="section") for notes directly relevant to the task.`,
              `3. Avoid L3 full reads unless editing or performing a deep audit.`,
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "checkpoint-session",
    {
      title: "Save Session Checkpoint",
      description: "Distill the current session into a token-dense checkpoint note before compaction or exit.",
      argsSchema: {
        project: z.string().optional().describe("Project slug"),
      },
    },
    async ({ project }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Save a compact session handoff to the AI Brain Vault using vault_write:`,
              `- type: "checkpoint"${project ? `, project: "${project}"` : ""}`,
              `- tldr: <=160 chars capturing current state & next milestone`,
              `- summary: 3-5 crisp bullets`,
              `- body sections: ## Completed, ## Key Decisions, ## Open Blockers, ## Next 3 Steps, ## File Pointers`,
              `- Keep total checkpoint under ~350 tokens so future hydration stays ultra-fast.`,
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "distill-knowledge",
    {
      title: "Distill Evergreen Knowledge",
      description: "Extract reusable architectural insights or bug fixes into an atomic concept note.",
      argsSchema: {
        topic: z.string().describe("Concept or pattern name"),
        project: z.string().optional().describe("Originating project"),
      },
    },
    async ({ topic, project }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Distill "${topic}" into an atomic evergreen note in the AI Brain Vault:`,
              `1. First run vault_search(query="${topic}", depth="index") to check if a note already exists.`,
              `2. If it exists, use vault_patch(op="upsert_section" or "append_section") to enrich it.`,
              `3. Otherwise call vault_write(type="concept", status="evergreen"${project ? `, project="${project}"` : ""}) with a 1-line tldr, ## Executive Summary, ## Pattern, ## Pitfalls, and [[wikilinks]].`,
            ].join("\n"),
          },
        },
      ],
    }),
  );

  return server;
}
