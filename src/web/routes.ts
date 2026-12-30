import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { NOTE_STATUSES, NOTE_TYPES } from "../core/types.js";
import { PayloadTooLargeError, readRawBody } from "../mcp/http-body.js";
import type { McpAuthController } from "../mcp/auth.js";
import type { VaultActivityEvent } from "../mcp/server.js";
import { getMemoryStateMap } from "../store/cognition.js";
import { getCodeIndexStats } from "../store/code-memory.js";
import { getCollabSummary } from "../store/collab.js";
import { crawlVaultBrain } from "../store/crawler.js";
import type { VaultEngine } from "../store/engine.js";
import { getMediaAsset, listMediaAssets } from "../store/media.js";
import { getNoteByIdOrPath, getNoteSections, listAllNotes } from "../store/search.js";
import {
  auditVaultKnowledge,
  collectRefreshRequests,
  getVerificationSummary,
  requestRefresh,
  verifyNote,
} from "../store/verifier.js";
import { getWorkbenchSummary } from "../store/workbench.js";
import { STUDIO_HTML } from "./studio.js";

const MAX_RECENT_EVENTS = 60;

export interface LiveEventPayload extends VaultActivityEvent {
  touchedIds: string[];
}

export class VaultEventHub {
  private readonly clients = new Set<ServerResponse>();
  private readonly recent: LiveEventPayload[] = [];

  broadcast(ev: VaultActivityEvent): void {
    const touchedIds = Array.from(new Set([...(ev.touchedIds ?? []), ...extractTouchedIds(ev)])).slice(0, 12);
    const payload: LiveEventPayload = { ...ev, touchedIds };
    this.recent.unshift(payload);
    if (this.recent.length > MAX_RECENT_EVENTS) this.recent.pop();

    const frame = `event: activity\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.clients) {
      try {
        res.write(frame);
      } catch {
        this.clients.delete(res);
      }
    }
  }

  getRecent(): LiveEventPayload[] {
    return this.recent;
  }

  subscribe(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ connected: true })}\n\n`);
    this.clients.add(res);

    const heartbeat = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        clearInterval(heartbeat);
        this.clients.delete(res);
      }
    }, 20_000);

    req.on("close", () => {
      clearInterval(heartbeat);
      this.clients.delete(res);
    });
  }

  closeAll(): void {
    for (const res of this.clients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
  }
}

function extractTouchedIds(ev: VaultActivityEvent): string[] {
  const ids = new Set<string>();
  const hay = `${ev.detail} ${ev.result ?? ""}`;
  for (const m of hay.matchAll(/\[([a-z]{2,4}-[a-z0-9-]+)\]/gi)) {
    if (m[1]) ids.add(m[1]);
  }
  for (const m of hay.matchAll(/\b(?:id|root|note|from|to|source|target)=([a-z0-9_-]+)/gi)) {
    if (m[1]) ids.add(m[1]);
  }
  for (const m of hay.matchAll(/\bids=\[([^\]]+)\]/gi)) {
    if (m[1]) {
      for (const piece of m[1].split(",")) {
        const clean = piece.trim();
        if (clean) ids.add(clean);
      }
    }
  }
  return Array.from(ids);
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const raw = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(raw),
    "cache-control": "no-store",
  });
  res.end(raw);
}

function checkWebAuth(req: IncomingMessage, url: URL, auth: McpAuthController): boolean {
  if (!auth.authRequired) return true;
  if (auth.verifyRequestAuth(req)) return true;
  // Support ?token=... for EventSource SSE streams (which cannot set custom headers)
  const qToken = url.searchParams.get("token");
  if (qToken) {
    const fakeReq = { headers: { authorization: `Bearer ${qToken}` } } as IncomingMessage;
    return auth.verifyRequestAuth(fakeReq);
  }
  return false;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readRawBody(req, 1024 * 1024)).trim();
  const data = raw ? JSON.parse(raw) : {};
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Expected a JSON object");
  return data;
}

function sendInputError(res: ServerResponse, err: unknown): void {
  sendJson(res, err instanceof PayloadTooLargeError ? 413 : 400, {
    error: err instanceof Error ? err.message : String(err),
  });
}

const noteInput = z.object({
  title: z.string().trim().min(1),
  body: z.string().trim().min(1),
  type: z.enum(NOTE_TYPES).default("note"),
  project: z.string().trim().optional(),
  tags: z.array(z.string()).optional(),
  tldr: z.string().trim().optional(),
  force: z.boolean().optional(),
});

const notePatchInput = z.object({
  title: z.string().trim().min(1),
  body: z.string().trim().min(1),
  type: z.enum(NOTE_TYPES).optional(),
  status: z.enum(NOTE_STATUSES).optional(),
  project: z.string().trim().optional(),
  tags: z.array(z.string()).optional(),
  tldr: z.string().trim().optional(),
  expectedRev: z.number().int().min(1).optional(),
});

const verifyNoteInput = z.object({
  id: z.string().trim().min(1),
  autoDowngrade: z.boolean().optional(),
});

const ISSUE_SEVERITY_RANK: Record<string, number> = {
  stale: 1,
  refresh_requested: 2,
  disputed: 3,
  drifted: 4,
  contradicted: 5,
};

/**
 * Handles the built-in 3D Brain Studio Web UI (/) and its JSON/SSE API (/api/*).
 * Returns true if the request was handled.
 */
export async function handleWebStudioRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: {
    engine: VaultEngine;
    auth: McpAuthController;
    hub: VaultEventHub;
    onActivity: (ev: VaultActivityEvent) => void;
  },
): Promise<boolean> {
  const { engine, auth, hub, onActivity } = ctx;

  if ((url.pathname === "/" || url.pathname === "/ui") && req.method === "GET") {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(STUDIO_HTML),
      "cache-control": "no-cache",
    });
    res.end(STUDIO_HTML);
    return true;
  }

  if (!url.pathname.startsWith("/api/")) return false;

  const retrySec = auth.isRateLimited(req);
  if (retrySec > 0) {
    auth.sendTooManyRequests(res, retrySec);
    return true;
  }

  if (!checkWebAuth(req, url, auth)) {
    auth.recordAuthFailure(req);
    sendJson(res, 401, {
      error: "unauthorized",
      authMode: auth.oauthEnabled ? "oauth2.1+bearer" : "bearer",
    });
    return true;
  }
  auth.clearAuthFailures(req);

  if (url.pathname === "/api/events" && req.method === "GET") {
    hub.subscribe(req, res);
    return true;
  }

  if (url.pathname === "/api/overview" && req.method === "GET") {
    const includeArchived = url.searchParams.get("archived") === "true";
    const stats = engine.getStats();
    const notes = listAllNotes(engine.vdb.db, { includeArchived });
    const noteIds = new Set(notes.map((n) => n.id));
    const graph = engine.graph({ maxNodes: 100 });
    const edges = graph.edges.filter(
      (e) => noteIds.has(e.sourceId) && e.targetId && noteIds.has(e.targetId),
    );

    const degree = new Map<string, number>();
    for (const e of edges) {
      degree.set(e.sourceId, (degree.get(e.sourceId) ?? 0) + 1);
      if (e.targetId) degree.set(e.targetId, (degree.get(e.targetId) ?? 0) + 1);
    }

    const facts = engine.listFacts({ limit: 40 });
    const memMap = getMemoryStateMap(engine.vdb.db);
    const synapses = engine
      .getSynapses(0.18, 120)
      .filter((s) => noteIds.has(s.noteA) && noteIds.has(s.noteB));
    const evolution = engine.getEvolutionStatus();
    const codeStats = getCodeIndexStats(engine.vdb.db);
    const verification = getVerificationSummary(engine.vdb.db, 15);
    const collab = getCollabSummary(engine.vdb.db);
    const workbench = getWorkbenchSummary(engine.vdb.db, 15);
    const media = listMediaAssets(engine.vdb.db, { limit: 15 });
    const refreshRequests = collectRefreshRequests(engine.vdb.db, { limit: 12 });

    const taskRows = engine.vdb.db
      .prepare(
        `SELECT id, project, title, status, priority, notes, linked_note, updated_at
         FROM tasks
         ORDER BY CASE status WHEN 'done' THEN 2 WHEN 'blocked' THEN 0 ELSE 1 END,
                  priority ASC,
                  updated_at DESC
         LIMIT 30`,
      )
      .all() as Array<{
      id: string;
      project: string | null;
      title: string;
      status: string;
      priority: number;
      notes: string;
      linked_note: string | null;
      updated_at: string;
    }>;
    const tasks = taskRows.map((t) => ({
      id: t.id,
      project: t.project,
      title: t.title,
      status: t.status,
      priority: t.priority,
      notes: t.notes,
      linkedNote: t.linked_note,
      updatedAt: t.updated_at,
    }));

    const issuesByNote: Record<string, string> = {};
    const recordNoteIssue = (noteId: string, status: string) => {
      const rank = ISSUE_SEVERITY_RANK[status] ?? 0;
      if (!rank) return;
      const prev = issuesByNote[noteId];
      if (!prev || rank > (ISSUE_SEVERITY_RANK[prev] ?? 0)) {
        issuesByNote[noteId] = status;
      }
    };
    for (const issue of verification.recentIssues) {
      if (issue.targetType === "note") {
        recordNoteIssue(issue.targetId, issue.status);
      }
    }
    for (const reqItem of refreshRequests) {
      if (reqItem.targetType === "note") {
        recordNoteIssue(reqItem.targetId, "refresh_requested");
      }
    }

    sendJson(res, 200, {
      vaultRoot: engine.config.vaultRoot,
      authMode: auth.oauthEnabled ? "oauth2.1+bearer" : auth.cfg.apiKey ? "bearer" : "loopback-open",
      embeddings: engine.embeddings.enabled ? engine.config.embeddingModel : "zero-ai-fts5-graph",
      stats,
      evolution,
      codeStats,
      verification,
      collab,
      workbench,
      media,
      refreshRequests,
      tasks,
      issuesByNote,
      nodes: notes.map((n) => {
        const mem = memMap.get(n.id);
        return {
          id: n.id,
          title: n.title,
          type: n.type,
          status: n.status,
          project: n.project,
          tags: n.tags,
          tldr: n.tldr,
          tokenCount: n.tokenCount,
          rev: n.rev,
          updatedAt: n.updatedAt,
          isArchived: n.isArchived,
          degree: degree.get(n.id) ?? 0,
          memoryTier: mem?.memoryTier ?? (n.type === "project" ? "long_term" : "working"),
          retention: mem?.retention ?? 1.0,
          accessCount: mem?.accessCount ?? 1,
          stabilityDays: mem?.stabilityDays ?? 7,
          clusterId: mem?.clusterId ?? n.project ?? "general",
        };
      }),
      edges: edges.map((e) => ({
        source: e.sourceId,
        target: e.targetId,
        relation: e.relation,
      })),
      synapses: synapses.map((s) => ({
        source: s.noteA,
        target: s.noteB,
        weight: s.weight,
        coActivations: s.coActivations,
        promoted: s.promoted,
      })),
      facts,
      recentActivity: hub.getRecent(),
    });
    return true;
  }

  if (url.pathname === "/api/evolve" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const t0 = performance.now();
      const resEv = engine.evolve({
        trigger: "web-ui:sleep",
        promoteLinks: Boolean(body.promoteLinks),
      });
      onActivity({
        ts: new Date().toISOString(),
        kind: "tool",
        action: "vault_evolve",
        detail: `sleep consolidation gen=${resEv.generation}`,
        latencyMs: performance.now() - t0,
        ok: true,
        result: resEv.summary,
      });
      sendJson(res, 200, resEv);
    } catch (err) {
      sendInputError(res, err);
    }
    return true;
  }

  if (url.pathname === "/api/refresh-request" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const targetId = String(body.targetId ?? "").trim();
      const targetType =
        body.targetType === "fact" || body.targetType === "repo" ? body.targetType : "note";
      const reason = String(body.reason ?? "User requested refresh from Studio UI").trim();
      if (!targetId) {
        sendJson(res, 400, { error: "targetId is required" });
        return true;
      }
      const finding = requestRefresh(engine.vdb, { targetType, targetId, reason });
      onActivity({
        ts: new Date().toISOString(),
        kind: "sync",
        action: "refresh_request",
        detail: `${targetType}:${targetId} — ${reason}`,
        ok: true,
        result: "queued for next connecting/talking agent",
        touchedIds: targetType === "note" ? [targetId] : [],
      });
      sendJson(res, 201, finding);
    } catch (err) {
      sendInputError(res, err);
    }
    return true;
  }

  if (url.pathname === "/api/verify" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const t0 = performance.now();
      const resAud = auditVaultKnowledge(engine.vdb, {
        vaultRoot: engine.config.vaultRoot,
        project: typeof body.project === "string" && body.project.trim() ? body.project.trim() : undefined,
        autoDowngrade: Boolean(body.autoDowngrade),
      });
      onActivity({
        ts: new Date().toISOString(),
        kind: "tool",
        action: "vault_verify",
        detail: `audit notes=${resAud.notesChecked} facts=${resAud.factsChecked}`,
        latencyMs: performance.now() - t0,
        ok: true,
        result: `drifted:${resAud.driftedCount} stale:${resAud.staleCount} contradicted:${resAud.contradictedCount}`,
      });
      sendJson(res, 200, resAud);
    } catch (err) {
      sendInputError(res, err);
    }
    return true;
  }

  if (url.pathname === "/api/verify-note" && req.method === "POST") {
    try {
      const body = verifyNoteInput.parse(await readJson(req));
      const existing = getNoteByIdOrPath(engine.vdb.db, body.id);
      if (!existing) {
        sendJson(res, 404, { error: `Note not found: ${body.id}` });
        return true;
      }
      const t0 = performance.now();
      const resVer = verifyNote(engine.vdb, body.id, {
        vaultRoot: engine.config.vaultRoot,
        record: true,
        autoDowngrade: Boolean(body.autoDowngrade),
      });
      onActivity({
        ts: new Date().toISOString(),
        kind: "tool",
        action: "vault_verify",
        detail: `note=${resVer.noteId} status=${resVer.status}`,
        latencyMs: performance.now() - t0,
        ok: true,
        result: `${resVer.status} findings:${resVer.findings.length}`,
        touchedIds: [resVer.noteId],
      });
      sendJson(res, 200, resVer);
    } catch (err) {
      sendInputError(res, err);
    }
    return true;
  }

  if (url.pathname === "/api/crawl" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const t0 = performance.now();
      const strategy =
        body.strategy === "bfs" || body.strategy === "dfs" ? body.strategy : "best_first";
      const crawlRes = crawlVaultBrain(engine, {
        seedId: typeof body.seedId === "string" && body.seedId.trim() ? body.seedId.trim() : undefined,
        query: typeof body.query === "string" && body.query.trim() ? body.query.trim() : undefined,
        project: typeof body.project === "string" && body.project.trim() ? body.project.trim() : undefined,
        strategy,
        maxDepth: typeof body.maxDepth === "number" ? body.maxDepth : 3,
        maxNodes: typeof body.maxNodes === "number" ? body.maxNodes : 12,
        maxEdgesVisited: typeof body.maxEdgesVisited === "number" ? body.maxEdgesVisited : undefined,
        budgetTokens: typeof body.budgetTokens === "number" ? body.budgetTokens : undefined,
        includeSynapses: typeof body.includeSynapses === "boolean" ? body.includeSynapses : undefined,
        includeImplicit: typeof body.includeImplicit === "boolean" ? body.includeImplicit : undefined,
        allowCrossProject: body.allowCrossProject === true,
        learn: body.learn !== false,
        agentId: typeof body.agentId === "string" && body.agentId.trim() ? body.agentId.trim() : "studio-crawler",
      });
      onActivity({
        ts: new Date().toISOString(),
        kind: "tool",
        action: "vault_crawl",
        detail: [
          crawlRes.seedIds[0] ? `seed=${crawlRes.seedIds[0]}` : "",
          crawlRes.goal ? `q="${crawlRes.goal}"` : "",
          `strat=${crawlRes.strategy}`,
        ]
          .filter(Boolean)
          .join(" "),
        latencyMs: performance.now() - t0,
        ok: true,
        result: `visited:${crawlRes.visited.length} frontier:${crawlRes.frontier.length}`,
        touchedIds: crawlRes.trace.visitedIds.slice(0, 12),
        crawl: crawlRes.trace,
      });
      sendJson(res, 200, crawlRes);
    } catch (err) {
      sendInputError(res, err);
    }
    return true;
  }

  if (url.pathname.startsWith("/api/media/") && req.method === "GET") {
    const id = decodeURIComponent(url.pathname.slice("/api/media/".length));
    try {
      const { asset, bytes } = getMediaAsset(engine.vdb.db, engine.config.vaultRoot, {
        id,
        includeBytes: true,
      });
      if (!bytes) {
        sendJson(res, 404, { error: "Media file not found" });
        return true;
      }
      const etag = `"${asset.sha256.slice(0, 16)}"`;
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, { etag });
        res.end();
        return true;
      }
      res.writeHead(200, {
        "content-type": asset.mimeType,
        "content-length": bytes.length,
        "cache-control": "private, max-age=86400",
        etag,
        "content-security-policy": "default-src 'none'; sandbox",
        "x-content-type-options": "nosniff",
      });
      res.end(bytes);
    } catch (err) {
      sendJson(res, 404, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (url.pathname.startsWith("/api/note/") && req.method === "PATCH") {
    try {
      const id = decodeURIComponent(url.pathname.slice("/api/note/".length));
      const body = notePatchInput.parse(await readJson(req));
      const existing = getNoteByIdOrPath(engine.vdb.db, id);
      if (!existing) {
        sendJson(res, 404, { error: `Note not found: ${id}` });
        return true;
      }
      if (body.expectedRev !== undefined && existing.rev !== body.expectedRev) {
        sendJson(res, 409, { error: "Revision conflict", currentRev: existing.rev });
        return true;
      }
      const t0 = performance.now();
      const written = engine.write({
        id: existing.id,
        title: body.title,
        type: body.type ?? existing.type,
        status: body.status ?? existing.status,
        project: body.project !== undefined ? (body.project || null) : existing.project,
        tags: body.tags ?? existing.tags,
        tldr: body.tldr || undefined,
        body: body.body,
        author: "human:web-ui",
        force: true,
      });
      onActivity({
        ts: new Date().toISOString(),
        kind: "tool",
        action: "web_patch",
        detail: `id=${written.id} title="${body.title}"`,
        latencyMs: performance.now() - t0,
        ok: true,
        result: `UPDATED [${written.id}] rev:${written.rev} ~${written.tokenCount}t`,
        touchedIds: [written.id],
      });
      sendJson(res, 200, written);
    } catch (err) {
      sendInputError(res, err);
    }
    return true;
  }

  if (url.pathname.startsWith("/api/note/") && req.method === "GET") {
    const id = decodeURIComponent(url.pathname.slice("/api/note/".length));
    const note = getNoteByIdOrPath(engine.vdb.db, id);
    if (!note) {
      sendJson(res, 404, { error: `Note not found: ${id}` });
      return true;
    }
    const full = engine.read({ id: note.id, level: "full", maxTokens: 12000, agent: "web-ui" });
    const sections = getNoteSections(engine.vdb.db, note.id);
    const mem = getMemoryStateMap(engine.vdb.db).get(note.id) ?? null;
    const noteSynapses = engine
      .getSynapses(0.18, 120)
      .filter((s) => s.noteA === note.id || s.noteB === note.id)
      .map((s) => ({
        otherId: s.noteA === note.id ? s.noteB : s.noteA,
        weight: s.weight,
        coActivations: s.coActivations,
      }));
    const media = listMediaAssets(engine.vdb.db, { noteId: note.id, limit: 20 });
    sendJson(res, 200, {
      note,
      memory: mem,
      synapses: noteSynapses,
      sections,
      media,
      body: full.content,
      linksOut: full.linksOut,
      linksIn: full.linksIn,
    });
    return true;
  }

  if (url.pathname === "/api/search" && req.method === "GET") {
    const q = url.searchParams.get("q") ?? "";
    const project = url.searchParams.get("project") || undefined;
    const resSearch = engine.search({ query: q, project, limit: 25, agent: "web-ui" });
    sendJson(res, 200, {
      total: resSearch.totalMatched,
      hits: resSearch.hits.map((h) => ({
        id: h.note.id,
        title: h.note.title,
        type: h.note.type,
        score: h.score,
        snippet: h.snippet,
      })),
    });
    return true;
  }

  if (url.pathname === "/api/note" && req.method === "POST") {
    try {
      const body = noteInput.parse(await readJson(req));
      const t0 = performance.now();
      const written = engine.write({ ...body, author: "human:web-ui" });
      onActivity({
        ts: new Date().toISOString(),
        kind: "tool",
        action: "web_write",
        detail: `title="${body.title}" proj=${body.project || "*"}`,
        latencyMs: performance.now() - t0,
        ok: true,
        result: `CREATED [${written.id}] rev:${written.rev} ~${written.tokenCount}t`,
      });
      sendJson(res, 201, written);
    } catch (err) {
      sendInputError(res, err);
    }
    return true;
  }

  if (url.pathname === "/api/fact" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const entity = String(body.entity ?? "").trim();
      const fact = String(body.fact ?? "").trim();
      if (!entity || !fact) {
        sendJson(res, 400, { error: "entity and fact are required" });
        return true;
      }
      const resFact = engine.addFact({
        entity,
        fact,
        project: typeof body.project === "string" && body.project.trim() ? body.project.trim() : null,
      });
      onActivity({
        ts: new Date().toISOString(),
        kind: "tool",
        action: "web_fact",
        detail: `${entity}: ${fact.slice(0, 60)}`,
        ok: true,
        result: `FACT [${resFact.record.id}]`,
      });
      sendJson(res, 201, resFact);
    } catch (err) {
      sendInputError(res, err);
    }
    return true;
  }

  sendJson(res, 404, { error: "Unknown /api endpoint" });
  return true;
}
