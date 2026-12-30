import { VaultMcpServer } from "./discovery.js";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { applySecretPolicy } from "../core/security.js";
import { estimateTokens, truncateToTokenBudget } from "../core/tokens.js";
import { errorInfo, fitJsonToBudget, noteSource, readNotes, type StopReason } from "./results.js";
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
import { registerCodeAssistToolPack } from "./tools/pack-code-assist.js";
import { registerBatchToolPack } from "./tools/pack-batch.js";
import { registerContextToolPack } from "./tools/pack-context.js";
import { registerCognitionToolPack } from "./tools/pack-cognition.js";
import { registerCollabToolPack } from "./tools/pack-collab.js";
import { registerCrawlToolPack } from "./tools/pack-crawl.js";
import { registerDiscoveryToolPack } from "./tools/pack-discovery.js";
import { registerGraphToolPack } from "./tools/pack-graph.js";
import { registerIntelToolPack } from "./tools/pack-intel.js";
import { registerMemoryToolPack } from "./tools/pack-memory.js";
import { registerVerifyToolPack } from "./tools/pack-verify.js";
import { registerWorkbenchToolPack } from "./tools/pack-workbench.js";
import { registerWorkflowToolPack } from "./tools/pack-workflow.js";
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

function isJsonFormat(format?: "text" | "json"): boolean {
  const effective = format ?? (process.env.VAULT_DEFAULT_FORMAT?.trim().toLowerCase() === "json" ? "json" : "text");
  return effective === "json";
}

/** MCP requires content alongside structuredContent. Opt in only for clients
 * known to consume structuredContent, to avoid duplicating the full JSON on
 * the wire. The default retains the compatible JSON text fallback. */
function jsonResponseText(jsonText: string): string {
  return process.env.VAULT_JSON_WIRE_MODE?.trim().toLowerCase() === "compact"
    ? "Structured result available."
    : jsonText;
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

export function buildVaultConnectInstructions(engine: VaultEngine): string | undefined {
  syncIndexedRepoHeads(engine);
  // Some MCP hosts duplicate initialize instructions into every tool's
  // description. Retain a short, stable routing hint by default; clients
  // with their own Agent Kit instructions may opt out entirely.
  if (process.env.VAULT_CONNECT_GUIDANCE?.trim().toLowerCase() === "off") return undefined;
  const pending = collectRefreshRequests(engine.vdb.db, { limit: 4 });
  const base =
    "AI Brain Refresh Protocol: vault_context or vault_brief; vault_tools for discovery; vault_tool_help for arguments; vault_verify(report) for refresh issues.";
  if (pending.length === 0) {
    return base;
  }
  // The actual evidence and suggested action remain available through report
  // and scoped reads; do not copy long, untrusted reason strings into each
  // tool's discovery description.
  const targets = pending.map(i => `${i.targetType}:${i.targetId.slice(0, 100)}`).join(", ");
  return `${base}\n[BRAIN_REFRESH_REQUEST] Review ${targets} via vault_verify(report).`;
}

/**
 * Builds the token-efficient MCP server exposing core and extended tools,
 * 4 vault:// resources, 3 prompts, and proactive agent data-refresh requests.
 */
export function createVaultMcpServer(
  engine: VaultEngine,
  opts?: { onActivity?: (ev: VaultActivityEvent) => void; authIdentity?: string | null; includeConnectInstructions?: boolean; requestToolName?: string; skipExtensionPacks?: boolean },
): McpServer {
  // Stateless HTTP creates a server per request. Only an initialize request
  // can consume connect instructions; keep the throttled head check on every
  // request but avoid rescanning the entire refresh queue on ordinary calls.
  if (opts?.includeConnectInstructions === false) syncIndexedRepoHeads(engine);
  const emit = (ev: Omit<VaultActivityEvent, "ts">) => {
    opts?.onActivity?.({
      ts: new Date().toISOString(),
      ...ev,
      detail: applySecretPolicy(ev.detail, "redact").content,
      result: ev.result && applySecretPolicy(ev.result, "redact").content,
    });
  };

  function firstTextBlock(res: ToolTextResult): string {
    const blk = res.content.find((c): c is { type: "text"; text: string } => c.type === "text");
    return blk?.text ?? "";
  }

  function maybeAttachRefreshRequest(action: string, res: ToolTextResult, project?: string): ToolTextResult {
    // Graph/crawl can infer a scope from the seed (including global/null).
    // Unrelated refresh hints must not escape that boundary or the crawl cap.
    if (res.isError || action === "vault_verify" || action === "vault_graph" || action === "vault_crawl") return res;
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

    const pending = collectRefreshRequests(engine.vdb.db, { project, limit: 3 });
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

  async function runLogged(
    action: string,
    detail: string,
    fn: () => Promise<ToolTextResult> | ToolTextResult,
    budgetOrOpts?: number | { budget?: number; jsonOnly?: boolean; project?: string },
  ): Promise<ToolTextResult> {
    const optsObj = typeof budgetOrOpts === "number" ? { budget: budgetOrOpts } : (budgetOrOpts ?? {});
    const budget = optsObj.budget;
    const jsonOnly = optsObj.jsonOnly ?? false;
    const project = optsObj.project;
    const t0 = performance.now();
    try {
      const { _crawl: crawlTrace, ...cleanRes } = await fn();
      if (jsonOnly) {
        const structuredPayload: Record<string, unknown> = {
          status: cleanRes.isError ? "error" : "ok",
          provenance: { tool: action },
          truncated: false,
          ...cleanRes.structuredContent,
        };
        const jsonText = budget !== undefined
          ? fitJsonToBudget(structuredPayload, budget)
          : JSON.stringify(structuredPayload);
        emit({
          kind: "tool",
          action,
          detail,
          latencyMs: performance.now() - t0,
          ok: !cleanRes.isError,
          result: summarizeFirstLine(jsonText),
          touchedIds: crawlTrace ? crawlTrace.visitedIds.slice(0, 12) : extractIdsFromText(`${detail}\n${jsonText}`),
          crawl: crawlTrace,
        });
        return {
          ...cleanRes,
          content: [{ type: "text", text: jsonResponseText(jsonText) }],
          structuredContent: structuredPayload,
        };
      }

      const withRefresh = maybeAttachRefreshRequest(action, cleanRes, project);
      const res = budget !== undefined && estimateTokens(firstTextBlock(withRefresh)) > budget
        ? cleanRes : withRefresh;
      const text = firstTextBlock(res);
      const bounded = budget === undefined ? undefined : truncateToTokenBudget(text, budget);
      const fullText = bounded?.text ?? text;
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
      const served = budget !== undefined ? estimateTokens(fullText) : undefined;
      const structuredContent: Record<string, unknown> = {
        status: res.isError ? "error" : "ok",
        provenance: { tool: action },
        truncated: false,
        ...res.structuredContent,
        ...(bounded?.truncated && { truncated: true, stopReason: "token_budget_truncated" }),
        ...(served !== undefined ? { tokensServed: served } : {}),
      };
      if (served !== undefined && structuredContent.budget && typeof structuredContent.budget === "object") {
        const b = structuredContent.budget as { requestedTokens?: number };
        if (typeof b.requestedTokens === "number") {
          structuredContent.budget = {
            requestedTokens: b.requestedTokens,
            servedTokens: served,
            remainingTokens: Math.max(0, b.requestedTokens - served),
          };
        }
      }
      return {
        ...res,
        ...(bounded?.truncated && { content: [{ type: "text" as const, text: fullText }] }),
        structuredContent,
      };
    } catch (err) {
      const failure = toToolError(err);
      const message = truncateToTokenBudget(firstTextBlock(failure), budget ?? 1200);
      const errStructured: Record<string, unknown> = {
        status: "error",
        stopReason: "error" satisfies StopReason,
        provenance: { tool: action },
        error: errorInfo(err),
        truncated: !jsonOnly && message.truncated,
      };
      const errRes: ToolTextResult = jsonOnly
        ? {
            isError: true,
            content: [{ type: "text", text: jsonResponseText(budget !== undefined
              ? fitJsonToBudget(errStructured, budget)
              : JSON.stringify(errStructured)) }],
            structuredContent: errStructured,
          }
        : {
            ...failure,
            content: [{ type: "text", text: message.text }],
            structuredContent: errStructured,
          };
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

  const server = new VaultMcpServer(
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
      instructions: opts?.includeConnectInstructions === false ? undefined : buildVaultConnectInstructions(engine),
    },
  );

  const readOnly = { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false };
  const mutating = { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false };
  const formatSchema = z.enum(["text", "json"]).optional();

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
        format: formatSchema,
      },
      annotations: readOnly,
    },
    async (args) => {
      const jsonOnly = isJsonFormat(args.format);
      const budget = args.budget_tokens ?? engine.config.defaultBriefTokens;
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
        return {
          content: [{ type: "text", text: res.text }],
          structuredContent: {
            scope: res.scope,
            status: res.includedIds.length || res.includedFacts.length ? "ok" : "no_match",
            stopReason: res.stopReason,
            includedIds: res.includedIds,
            omittedIds: res.omittedIds,
            ...(res.checkpoint ? { checkpoint: res.checkpoint } : {}),
            budget: {
              requestedTokens: res.budgetTokens,
              servedTokens: res.tokensServed,
              remainingTokens: Math.max(0, res.budgetTokens - res.tokensServed),
            },
            notes: res.includedNotes,
            facts: res.includedFacts.map(({ id, entity, fact, sourceNote, commitSha, stage }) => ({
              id, entity, sourceNote, commitSha, stage,
              ...(res.text.includes(fact) ? { fact } : { truncated: true }),
            })),
            truncated: res.truncated,
            ...(jsonOnly ? { text: res.text } : {}),
          },
        };
      }, { budget, jsonOnly, project: args.project });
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
        exclude_ids: z.array(z.string()).optional(),
        learn: z.boolean().optional(),
        format: formatSchema,
      },
      annotations: readOnly,
    },
    async (args) => {
      const jsonOnly = isJsonFormat(args.format);
      const budget = args.max_tokens ?? engine.config.defaultSearchTokens;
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
          excludeIds: args.exclude_ids,
          learn: args.learn,
        });
        const displayedIds = new Set(res.displayedHitIds);
        const displayedSnippets = new Set(res.displayedSnippetIds);
        const hits = res.hits
          .filter(({ note }) => displayedIds.has(note.id))
          .map(({ note, matchSource, score, snippet }) => ({
            ...noteSource(note), title: note.title, type: note.type, status: note.status, score,
            matchSource: matchSource ?? (res.retrieval.mode === "tags" ? "tags" : "fts"),
            ...(args.depth !== "index" && displayedSnippets.has(note.id) ? { snippet } : {}),
          }));
        const stopReason: StopReason = !res.totalMatched
          ? "no_match"
          : res.truncated
            ? hits.length === 0 ? "token_budget_exhausted" : "token_budget_truncated"
            : hits.length < res.totalMatched
              ? "limit_reached"
              : "complete";
        return {
          content: [{ type: "text", text: res.text }],
          structuredContent: {
            status: res.totalMatched ? "ok" : "no_match",
            stopReason,
            budget: {
              requestedTokens: budget,
              servedTokens: res.tokensServed,
              remainingTokens: Math.max(0, budget - res.tokensServed),
            },
            hits, totalMatched: res.totalMatched, retrieval: res.retrieval,
            truncated: res.truncated, hasMore: hits.length < res.totalMatched,
          },
        };
      }, { budget, jsonOnly, project: args.project });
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
        known_revs: z.array(z.object({ id: z.string(), rev: z.number().int().min(1) })).max(10).optional(),
        learn: z.boolean().optional(),
        format: formatSchema,
      },
      annotations: readOnly,
    },
    async (args) => {
      const jsonOnly = isJsonFormat(args.format);
      const targets = args.ids && args.ids.length > 0 ? args.ids : args.id ? [args.id] : [];
      const budget = args.max_tokens ?? (targets.length > 1 ? 1400 : engine.config.defaultReadTokens);
      const knownRevs = args.known_revs?.length
        ? new Map(args.known_revs.map((entry) => [entry.id, entry.rev]))
        : undefined;
      const detail = [
        targets.length > 1 ? `ids=[${targets.join(",")}]` : `id=${targets[0] ?? "?"}`,
        `lvl=${args.level ?? (args.sections || args.line_range ? "section" : "summary")}`,
        args.sections?.length ? `sec=[${args.sections.join(",")}]` : "",
        args.if_changed_since_rev ? `since_rev=${args.if_changed_since_rev}` : "",
        args.known_revs?.length ? `known_revs=${args.known_revs.length}` : "",
      ].filter(Boolean).join(" ");
      return runLogged("vault_read", detail, () => readNotes(engine, targets, {
        level: args.level,
        sections: args.sections,
        lineRange: args.line_range ? [args.line_range[0]!, args.line_range[1]!] : undefined,
        maxTokens: args.max_tokens,
        ifChangedSinceRev: args.if_changed_since_rev,
        knownRevs,
        learn: args.learn,
      }), { budget, jsonOnly });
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
        format: formatSchema,
      },
      annotations: mutating,
    },
    async (args) => {
      const jsonOnly = isJsonFormat(args.format);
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
        return { content: [{ type: "text", text: formatWriteReceipt(res) }], structuredContent: { data: res } };
      }, { jsonOnly, project: args.project });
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
        format: formatSchema,
      },
      annotations: mutating,
    },
    async (args) => {
      const jsonOnly = isJsonFormat(args.format);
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
            structuredContent: { data: r },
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
            structuredContent: { status: ok ? "ok" : "not_found", id: args.id, invalidated: ok },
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
        return { content: [{ type: "text", text: formatWriteReceipt(res, res.op) }], structuredContent: { data: res } };
      }, { jsonOnly });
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
        max_edges_visited: z.number().int().min(1).max(2000).optional(),
        allow_cross_project: z.boolean().optional(),
        format: formatSchema,
      },
      annotations: readOnly,
    },
    async (args) => {
      const jsonOnly = isJsonFormat(args.format);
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
          maxEdgesVisited: args.max_edges_visited,
          allowCrossProject: args.allow_cross_project,
        });
        return {
          content: [{ type: "text", text: formatGraphCompact(g) }],
          structuredContent: {
            status: g.nodes.length ? "ok" : "no_match",
            truncated: g.truncated,
            stopReason: g.stopReason,
            stopReasons: g.stopReasons,
            data: { ...g, nodes: g.nodes.map((n) => ({ ...noteSource(n), title: n.title, type: n.type, status: n.status })) },
          },
        };
      }, { jsonOnly, project: args.project });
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
        format: formatSchema,
      },
      annotations: mutating,
    },
    async (args) => {
      const jsonOnly = isJsonFormat(args.format);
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
        const { dbPath, vaultRoot, ...data } = res;
        return { content: [{ type: "text", text: formatMaintainCompact(res) }], structuredContent: { data } };
      }, { jsonOnly, project: args.project });
    },
  );

  // ── Extensions. A stateless HTTP request for one known tool needs only
  // that tool's pack. Discovery, multi-message batches and unknown names
  // retain the full catalog, and Stdio retains the full persistent server.
  const authIdentity = opts?.authIdentity === undefined ? "local:stdio" : opts.authIdentity;
  const packCtx: ToolPackContext = { server, engine, readOnly, mutating, authIdentity, runLogged };
  const packs: Array<{ names: readonly string[]; register: (ctx: ToolPackContext) => void }> = [
    { names: ["vault_scratchpad", "vault_task", "vault_fact", "vault_checkpoint"], register: registerMemoryToolPack },
    { names: ["vault_pin", "vault_stash", "vault_timeline", "vault_diff"], register: registerIntelToolPack },
    { names: ["vault_path", "vault_related", "vault_projects", "vault_merge"], register: registerGraphToolPack },
    { names: ["vault_evolve"], register: registerCognitionToolPack },
    { names: ["vault_code"], register: registerCodeToolPack },
    { names: ["vault_trace", "vault_impact", "vault_repo_summary"], register: registerCodeAssistToolPack },
    { names: ["vault_verify"], register: registerVerifyToolPack },
    { names: ["vault_collab"], register: registerCollabToolPack },
    { names: ["vault_crawl"], register: registerCrawlToolPack },
    { names: ["vault_workbench"], register: registerWorkbenchToolPack },
    { names: ["vault_tools", "vault_tool_help"], register: registerDiscoveryToolPack },
    { names: ["vault_batch", "vault_delta"], register: registerBatchToolPack },
    { names: ["vault_context", "vault_resolve"], register: registerContextToolPack },
    { names: ["vault_preflight", "vault_handoff_brief"], register: registerWorkflowToolPack },
  ];
  const coreNames = ["vault_brief", "vault_search", "vault_read", "vault_write", "vault_patch", "vault_graph", "vault_maintain"];
  const requested = opts?.requestToolName;
  if (!opts?.skipExtensionPacks && !(requested && coreNames.includes(requested))) {
    const selected = requested && !["vault_tools", "vault_tool_help"].includes(requested)
      ? packs.find(pack => pack.names.includes(requested)) : undefined;
    for (const pack of selected ? [selected] : packs) pack.register(packCtx);
  }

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

  server.configureToolDiscovery();
  return server;
}
