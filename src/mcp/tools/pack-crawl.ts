import { z } from "zod";
import { crawlVaultBrain } from "../../store/crawler.js";
import type { ToolPackContext } from "./shared.js";

/**
 * Registers `vault_crawl` — multi-hop goal-directed graph crawler across wikilinks,
 * backlinks, Hebbian synapses, and implicit bridges, streaming an ordered hop trace
 * for live 3D traversal visualization in the Spatial Vault UI.
 */
export function registerCrawlToolPack(ctx: ToolPackContext): void {
  const { server, engine, readOnly, runLogged } = ctx;

  server.registerTool(
    "vault_crawl",
    {
      description:
        "Crawl across the brain graph multi-hop (wikilinks, backlinks, Hebbian synapses) from seed_id/query using best_first, bfs, or dfs; streams live 3D crawl path.",
      inputSchema: {
        seed_id: z.string().optional(),
        query: z.string().optional(),
        project: z.string().optional(),
        strategy: z.enum(["best_first", "bfs", "dfs"]).optional(),
        max_depth: z.number().int().min(1).max(6).optional(),
        max_nodes: z.number().int().min(1).max(40).optional(),
        include_synapses: z.boolean().optional(),
        include_implicit: z.boolean().optional(),
        allow_cross_project: z.boolean().optional(),
        learn: z.boolean().optional(),
        max_edges_visited: z.number().int().min(10).max(2000).optional(),
        budget_tokens: z.number().int().min(200).max(4000).optional(),
        agent_id: z.string().optional(),
      },
      annotations: readOnly,
    },
    async (args) => {
      const detail = [
        args.seed_id ? `seed=${args.seed_id}` : "",
        args.query ? `q="${args.query}"` : "",
        args.project ? `proj=${args.project}` : "",
        args.strategy ? `strat=${args.strategy}` : "",
        args.agent_id ? `agent=${args.agent_id}` : "",
      ]
        .filter(Boolean)
        .join(" ") || "vault=*";

      return runLogged("vault_crawl", detail, () => {
        const res = crawlVaultBrain(engine, {
          seedId: args.seed_id,
          query: args.query,
          project: args.project,
          strategy: args.strategy,
          maxDepth: args.max_depth,
          maxNodes: args.max_nodes,
          includeSynapses: args.include_synapses,
          includeImplicit: args.include_implicit,
          allowCrossProject: args.allow_cross_project,
          learn: args.learn,
          maxEdgesVisited: args.max_edges_visited,
          budgetTokens: args.budget_tokens,
          agentId: args.agent_id,
        });
        return {
          content: [{ type: "text", text: res.text }],
          structuredContent: {
            status: res.visited.length ? "ok" : "no_match",
            truncated: res.truncated,
            stopReason: res.stopReason,
            stopReasons: res.stopReasons,
            traversalTruncated: res.traversalTruncated,
            outputTruncated: res.outputTruncated,
            tokensServed: res.tokensServed,
            data: {
              strategy: res.strategy,
              seedIds: res.seedIds,
              visitedIds: res.trace.visitedIds,
              frontierIds: res.trace.frontierIds,
              edgesEvaluated: res.edgesEvaluated,
              frontierCount: res.frontierCount,
              limits: res.limits,
              provenanceScope: "evaluated_edges",
            },
          },
          _crawl: res.trace,
        };
      }, { budget: args.budget_tokens ?? 1200, project: args.project });
    },
  );
}
