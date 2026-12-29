import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { estimateTokens } from "../src/core/tokens.js";
import { startHttpMcpServer } from "../src/mcp/http.js";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { crawlVaultBrain, type CrawlOptions } from "../src/store/crawler.js";
import { VaultEngine } from "../src/store/engine.js";

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "vault-crawl-regression-"));
  const engine = new VaultEngine(root);
  engine.init();
  return {
    engine,
    close() {
      engine.close();
      rmSync(root, { force: true, recursive: true });
    },
  };
}

function note(engine: VaultEngine, id: string, links: string[] = [], project?: string, tag?: string) {
  engine.write({
    id,
    title: `Crawl fixture ${id}`,
    type: "concept",
    project,
    tags: tag ? [tag] : [],
    tldr: `Deterministic fixture ${id} for graph path validation.`,
    body: `Test note ${id}; explicit graph references below.`,
    links,
    force: true,
  });
  return id;
}

const strict: CrawlOptions = {
  includeImplicit: false,
  includeSynapses: false,
  budgetTokens: 4000,
  maxEdgesVisited: 2000,
  learn: false,
};

function cognitiveState(engine: VaultEngine) {
  return JSON.stringify({
    memory: engine.vdb.db.prepare("SELECT * FROM memory_state ORDER BY note_id").all(),
    synapses: engine.vdb.db.prepare("SELECT * FROM synapses ORDER BY note_a, note_b").all(),
  });
}

function expectResolvedInducedGraph(g: ReturnType<VaultEngine["graph"]>) {
  const ids = new Set(g.nodes.map((n) => n.id));
  for (const edge of g.edges) {
    expect(ids.has(edge.sourceId)).toBe(true);
    expect(edge.targetId).not.toBeNull();
    expect(ids.has(edge.targetId!)).toBe(true);
  }
  expect(g.edgesEvaluated).toBeLessThanOrEqual(g.limits.maxEdgesVisited);
}

describe("bounded crawl provenance", () => {
  it("repairs depth, link type, parent and score at the exact DFS node cap without changing first-visit animation", () => {
    const { engine, close } = fixture();
    try {
      const project = "crawl-depth";
      const tail = note(engine, "con-crawl-tail", [], project);
      const short = note(engine, "con-crawl-z-short", [tail], project);
      const second = note(engine, "con-crawl-b-detour", [short], project);
      const first = note(engine, "con-crawl-a-detour", [second], project);
      const seed = note(engine, "con-crawl-seed", [first, short], project);

      // DFS deliberately enters the detour before its already-observed direct
      // shortcut. At the fourth visit, the old loop stopped before repairing
      // shortest provenance and expanding the shortcut's tail.
      const capped = crawlVaultBrain(engine, { ...strict, seedId: seed, strategy: "dfs", maxNodes: 4, maxDepth: 3 });
      const reference = crawlVaultBrain(engine, { ...strict, seedId: seed, strategy: "bfs", maxNodes: 5, maxDepth: 3 });

      expect(capped.trace.visitedIds).toEqual([seed, first, second, short]);
      expect(capped.trace.steps.find((s) => s.to === short)).toMatchObject({ from: second, depth: 3 });
      const bfs = reference.visited.find((v) => v.id === short)!;
      expect(capped.visited.find((v) => v.id === short)).toMatchObject({
        fromId: seed, depth: 1, via: bfs.via, score: bfs.score,
      });
      expect(capped.steps.find((s) => s.toId === short)).toMatchObject({
        fromId: seed, depth: 1, via: bfs.via, score: bfs.score, edgeLabel: "references",
      });
      expect(capped.frontier).toContainEqual(expect.objectContaining({ id: tail, fromId: short, depth: 2 }));
      expect(capped.frontierCount).toBe(1);
      expect(capped.truncated).toBe(true);
      expect(capped.stopReasons).toContain("node_limit_reached");
      expect(capped.traversalTruncated).toBe(true);
      expect(capped.outputTruncated).toBe(false);

      for (const strategy of ["dfs", "bfs", "best_first"] as const) {
        const full = crawlVaultBrain(engine, { ...strict, seedId: seed, strategy, maxNodes: 5, maxDepth: 3 });
        expect(new Set(full.trace.visitedIds)).toEqual(new Set([seed, first, second, short, tail]));
        expect(full.visited.find((v) => v.id === tail)).toMatchObject({ fromId: short, depth: 2 });
        expect(full.traversalTruncated).toBe(false);
        expect(full.stopReason).toBe("complete");
        expect(full.frontierCount).toBe(0);
        const firstVisited = new Set<string>();
        for (const step of full.trace.steps) {
          if (step.from) expect(firstVisited.has(step.from)).toBe(true);
          firstVisited.add(step.to);
        }
      }
    } finally { close(); }
  });

  it("distinguishes real node/edge omissions from exact-cap completion and text truncation", () => {
    const { engine, close } = fixture();
    try {
      const project = "crawl-star";
      const peers = Array.from({ length: 14 }, (_, i) =>
        note(engine, `con-crawl-star-peer-${String(i).padStart(2, "0")}`, [], project),
      );
      const seed = note(engine, "con-crawl-star-seed", peers, project);
      const edges = crawlVaultBrain(engine, { ...strict, seedId: seed, maxNodes: 40, maxDepth: 1, maxEdgesVisited: 10 });
      expect(edges.edgesEvaluated).toBe(10);
      expect(edges.visited).toHaveLength(11);
      expect(edges.truncated).toBe(true);
      expect(edges.stopReasons).toEqual(["edge_limit_reached"]);
      expect(edges.outputTruncated).toBe(false);

      const nodes = crawlVaultBrain(engine, { ...strict, seedId: seed, maxNodes: 1, maxDepth: 1 });
      expect(nodes.visited).toHaveLength(1);
      expect(nodes.frontierCount).toBe(14);
      expect(nodes.frontier).toHaveLength(6);
      expect(nodes.stopReasons).toEqual(["node_limit_reached"]);

      const exact = crawlVaultBrain(engine, { ...strict, seedId: seed, maxNodes: 15, maxDepth: 1, maxEdgesVisited: 14 });
      expect(exact.edgesEvaluated).toBe(14);
      expect(exact.visited).toHaveLength(15);
      expect(exact.stopReason).toBe("complete");
      expect(exact.truncated).toBe(false);

      const smallest = crawlVaultBrain(engine, { ...strict, seedId: seed, maxNodes: 15, maxDepth: 1, maxEdgesVisited: 14, budgetTokens: 200 });
      expect(smallest.visited).toHaveLength(15);
      expect(smallest.stopReasons).toEqual(["token_budget_truncated"]);
      expect(smallest.traversalTruncated).toBe(false);
      expect(smallest.outputTruncated).toBe(true);
      expect(estimateTokens(smallest.text)).toBeLessThanOrEqual(200);
      expect(smallest.tokensServed).toBe(estimateTokens(smallest.text));
    } finally { close(); }
  });
});

describe("graph and crawl boundaries", () => {
  it("does not spend implicit tag-bridge quota on out-of-scope peers", () => {
    const { engine, close } = fixture();
    try {
      const peer = note(engine, "con-tagbridge-internal", [], "tag-project", "shared");
      const seed = note(engine, "con-tagbridge-uniqueprobe", [], "tag-project", "shared");
      const outsiders = Array.from({ length: 5 }, (_, i) =>
        note(engine, `con-tagbridge-external-${i}`, [], "outside-project", "shared"),
      );
      const scoped = crawlVaultBrain(engine, { ...strict, query: "uniqueprobe", includeImplicit: true });
      expect(scoped.trace.visitedIds).toContain(peer);
      expect(scoped.visited.find((v) => v.id === peer)).toMatchObject({ fromId: seed, via: "tag" });
      for (const id of outsiders) expect(scoped.trace.visitedIds).not.toContain(id);
    } finally { close(); }
  });

  it("infers project scope from a root, keeps global seeds global, and requires explicit cross-project traversal", () => {
    const { engine, close } = fixture();
    try {
      const external = note(engine, "con-crawl-external", [], "other-project", "shared");
      const internal = note(engine, "con-crawl-internal", [], "graph-project", "shared");
      const seed = note(engine, "con-crawl-uniqueprojectrootprobe", [internal, external], "graph-project", "shared");
      const neutral = note(engine, "con-crawl-global", [external]);

      for (const opts of [{ seedId: seed }, { seedId: seed, project: " Graph Project " }, { query: "uniqueprojectrootprobe" }]) {
        const res = crawlVaultBrain(engine, { ...strict, ...opts, includeImplicit: true });
        expect(res.trace.visitedIds).toContain(seed);
        expect(res.trace.visitedIds).toContain(internal);
        expect(res.trace.visitedIds).not.toContain(external);
        expect(res.trace.visitedIds).not.toContain(neutral);
      }
      expect(crawlVaultBrain(engine, { ...strict, seedId: neutral }).trace.visitedIds).toEqual([neutral]);
      expect(crawlVaultBrain(engine, { ...strict, seedId: neutral, allowCrossProject: true }).trace.visitedIds).toContain(external);
      expect(crawlVaultBrain(engine, { ...strict, seedId: external, project: "graph-project" }).stopReason).toBe("no_match");
      expect(crawlVaultBrain(engine, { ...strict, seedId: seed, allowCrossProject: true }).trace.visitedIds).toContain(external);

      const implicit = engine.graph({ id: seed, hops: 2 });
      expect(implicit.nodes.map((n) => n.id)).toEqual([seed, internal]);
      expectResolvedInducedGraph(implicit);
      expect(engine.graph({ id: neutral }).nodes.map((n) => n.id)).toEqual([neutral]);
      const crossed = engine.graph({ id: seed, allowCrossProject: true });
      expect(crossed.nodes.map((n) => n.id)).toContain(external);
      expectResolvedInducedGraph(crossed);
      const projectOverview = engine.graph({ project: "Graph Project", allowCrossProject: true, maxNodes: 10 });
      expect(projectOverview.nodes.map((n) => n.id)).toContain(external);
      expectResolvedInducedGraph(projectOverview);
      expect(engine.graph({ id: external, project: "graph-project" })).toMatchObject({
        nodes: [], edges: [], stopReason: "no_match",
      });

      engine.archiveNote(external);
      expect(crawlVaultBrain(engine, { ...strict, seedId: external }).stopReason).toBe("no_match");
    } finally { close(); }
  });

  it("keeps all returned graph edges induced, exposes genuine caps, and preserves diagnostics for lint", () => {
    const { engine, close } = fixture();
    try {
      const project = "graph-caps";
      const left = note(engine, "con-graph-cap-left", [], project);
      const right = note(engine, "con-graph-cap-right", [], project);
      const seed = note(engine, "con-graph-cap-seed", [left, right, "con-nonexistent-dangling"], project);

      const nodes = engine.graph({ id: seed, maxNodes: 1, hops: 2 });
      expect(nodes.nodes.map((n) => n.id)).toEqual([seed]);
      expect(nodes.edges).toEqual([]);
      expect(nodes.stopReasons).toEqual(["node_limit_reached"]);
      expect(nodes.truncated).toBe(true);
      expect(nodes.danglingLinks).toContainEqual(expect.objectContaining({ sourceId: seed, targetRef: "con-nonexistent-dangling" }));

      const cappedEdges = engine.graph({ id: seed, maxEdgesVisited: 1, direction: "out" });
      expect(cappedEdges.edgesEvaluated).toBe(1);
      expect(cappedEdges.edges).toHaveLength(1);
      expect(cappedEdges.stopReasons).toEqual(["edge_limit_reached"]);
      expectResolvedInducedGraph(cappedEdges);

      const exact = engine.graph({ id: seed, maxNodes: 3, maxEdgesVisited: 2, direction: "out" });
      expect(exact.nodes).toHaveLength(3);
      expect(exact.edges).toHaveLength(2);
      expect(exact.edgesEvaluated).toBe(2);
      expect(exact.stopReason).toBe("complete");
      expect(exact.truncated).toBe(false);
      expectResolvedInducedGraph(exact);

      const overview = engine.graph({ project, maxNodes: 1 });
      expect(overview.stopReason).toBe("node_limit_reached");
      expectResolvedInducedGraph(overview);
      expect(engine.maintain({ action: "lint", project }).danglingLinks)
        .toContainEqual(expect.objectContaining({ sourceId: seed, targetRef: "con-nonexistent-dangling" }));
    } finally { close(); }
  });
});

describe("actual MCP and Studio crawl entry points", () => {
  it("returns structured stop metadata for both tools and leaves learned state unchanged", async () => {
    const { engine, close } = fixture();
    const server = createVaultMcpServer(engine);
    const client = new Client({ name: "test-crawl-bounded", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(ct), server.connect(st)]);
      const project = "mcp-crawl";
      const left = note(engine, "con-mcp-crawl-left", [], project);
      const right = note(engine, "con-mcp-crawl-right", [], project);
      const seed = note(engine, "con-mcp-crawl-seed", [left, right], project);
      const before = cognitiveState(engine);
      const crawl = await client.callTool({ name: "vault_crawl", arguments: {
        seed_id: seed, max_nodes: 1, max_edges_visited: 10, max_depth: 1, budget_tokens: 200,
        include_synapses: false, include_implicit: false, learn: false,
      } });
      expect(crawl.isError).not.toBe(true);
      expect(crawl.structuredContent).toMatchObject({
        status: "ok", truncated: true, stopReason: "node_limit_reached", traversalTruncated: true,
        data: { visitedIds: [seed], frontierCount: 2, edgesEvaluated: 2, provenanceScope: "evaluated_edges" },
      });
      const text = (crawl.content as Array<{ text: string }>)[0]!.text;
      expect(estimateTokens(text)).toBeLessThanOrEqual(200);
      expect(cognitiveState(engine)).toBe(before);

      const graph = await client.callTool({ name: "vault_graph", arguments: {
        id: seed, max_nodes: 1, max_edges_visited: 1, direction: "out",
      } });
      expect(graph.isError).not.toBe(true);
      expect(graph.structuredContent).toMatchObject({
        status: "ok", truncated: true,
        stopReasons: ["node_limit_reached", "edge_limit_reached"],
        data: { edges: [], edgesEvaluated: 1, limits: { maxNodes: 1, maxEdgesVisited: 1 } },
      });
    } finally {
      await client.close();
      await server.close();
      close();
    }
  });

  it("honors bounded and non-learning crawl options from the Studio HTTP endpoint", async () => {
    const { engine, close } = fixture();
    const handle = await startHttpMcpServer(engine, { host: "127.0.0.1", port: 0, watch: false });
    try {
      const project = "studio-crawl";
      const left = note(engine, "con-studio-crawl-left", [], project);
      const right = note(engine, "con-studio-crawl-right", [], project);
      const seed = note(engine, "con-studio-crawl-seed", [left, right], project);
      const before = cognitiveState(engine);
      const response = await fetch(new URL("/api/crawl", handle.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          seedId: seed, maxDepth: 1, maxNodes: 20, budgetTokens: 200, maxEdgesVisited: 1,
          includeSynapses: false, includeImplicit: false, learn: false,
        }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        edgesEvaluated: 1,
        truncated: true,
        stopReasons: expect.arrayContaining(["edge_limit_reached"]),
        limits: { maxEdgesVisited: 1, budgetTokens: 200 },
      });
      expect(cognitiveState(engine)).toBe(before);
    } finally {
      await handle.close();
      close();
    }
  });
});
