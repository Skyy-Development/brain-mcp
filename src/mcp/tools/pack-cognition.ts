import { z } from "zod";
import { searchVaultNotes } from "../../store/search.js";
import type { ToolPackContext } from "./shared.js";

/**
 * Registers the 20th MCP tool: `vault_evolve` — cognitive brain status,
 * sleep consolidation (forgetting curves, synaptic pruning, cortical clustering),
 * and 2-hop associative spreading activation across explicit + Hebbian pathways.
 */
export function registerCognitionToolPack(ctx: ToolPackContext): void {
  const { server, engine, mutating, runLogged } = ctx;

  server.registerTool(
    "vault_evolve",
    {
      description:
        "Cognitive brain evolution: status (tiers/synapses/gen), consolidate (sleep cycle: decay, prune, cluster, promote links), activate (2-hop spreading recall), or clusters.",
      inputSchema: {
        action: z.enum(["status", "consolidate", "activate", "clusters"]),
        id: z.string().optional(),
        query: z.string().optional(),
        project: z.string().optional(),
        allow_cross_project: z.boolean().optional(),
        hops: z.number().int().min(1).max(2).optional(),
        limit: z.number().int().min(1).max(25).optional(),
        promote_links: z.boolean().optional(),
      },
      annotations: mutating,
    },
    async (args) => {
      const detail = [
        `action=${args.action}`,
        args.id ? `id=${args.id}` : "",
        args.query ? `q="${args.query}"` : "",
        args.promote_links ? "promote_links=true" : "",
      ]
        .filter(Boolean)
        .join(" ");

      return runLogged("vault_evolve", detail, () => {
        if (args.action === "status") {
          const st = engine.getEvolutionStatus();
          const lines = [
            `BRAIN GEN:${st.generation} | synapses:${st.totalSynapses} | clusters:${st.clusters.length} | last_sleep:${st.lastSleepAt ?? "never"}`,
            `TIERS long_term:${st.tiers.long_term} short_term:${st.tiers.short_term} working:${st.tiers.working} sensory:${st.tiers.sensory} dormant:${st.tiers.dormant}`,
          ];
          if (st.topSynapses.length > 0) {
            lines.push("STRONGEST HEBBIAN SYNAPSES:");
            for (const s of st.topSynapses.slice(0, 8)) {
              lines.push(
                `- [${s.noteA}] <-> [${s.noteB}] (w:${s.weight.toFixed(2)} ×${s.coActivations}${s.promoted ? " promoted" : ""})`,
              );
            }
          }
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        if (args.action === "consolidate") {
          const res = engine.evolve({
            trigger: "mcp:vault_evolve",
            promoteLinks: Boolean(args.promote_links),
          });
          const lines = [
            `SLEEP_CYCLE GEN:${res.generation} (${res.durationMs}ms) | evaluated:${res.notesEvaluated} | synapses:${res.synapsesActive} (pruned:${res.synapsesPruned}, promoted:${res.synapsesPromoted}) | clusters:${res.clustersFound}`,
            `TIERS long_term:${res.tiers.long_term} short_term:${res.tiers.short_term} working:${res.tiers.working} sensory:${res.tiers.sensory} dormant:${res.tiers.dormant}`,
            ...res.clusters.slice(0, 8).map(
              (c) => `- cluster:${c.label} (${c.noteIds.length} notes, avg_ret:${Math.round(c.avgRetention * 100)}%) [${c.noteIds.slice(0, 4).join(", ")}]`,
            ),
          ];
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        if (args.action === "clusters") {
          const st = engine.getEvolutionStatus();
          if (st.clusters.length === 0) {
            const res = engine.evolve({ trigger: "clusters_init" });
            const lines = [
              `CLUSTERS (${res.clusters.length}) GEN:${res.generation}`,
              ...res.clusters.map(
                (c) => `- ${c.label} (${c.noteIds.length} notes, ret:${Math.round(c.avgRetention * 100)}%): ${c.noteIds.map((id) => `[${id}]`).join(" ")}`,
              ),
            ];
            return { content: [{ type: "text", text: lines.join("\n") }] };
          }
          const lines = [
            `CLUSTERS (${st.clusters.length}) GEN:${st.generation}`,
            ...st.clusters.map((c) => `- ${c.clusterId}: ${c.count} notes`),
          ];
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        // action === "activate": 2-hop associative spreading activation
        let seeds: string[] = [];
        if (args.id) seeds.push(args.id);
        if (args.query?.trim()) {
          const found = searchVaultNotes(engine.vdb.db, {
            query: args.query,
            project: args.project,
            limit: 3,
          });
          seeds.push(...found.hits.map((h) => h.note.id));
        }
        seeds = Array.from(new Set(seeds));
        if (seeds.length === 0) {
          if (args.query?.trim()) {
            return {
              content: [{ type: "text", text: `NO_MATCH | ACTIVATION q="${args.query}" | 0 matching seed notes.` }],
            };
          }
          throw new Error(`vault_evolve(action="activate") requires id or query.`);
        }
        const hits = engine.spreadActivate(seeds, {
          hops: args.hops === 1 ? 1 : 2,
          limit: args.limit ?? 10,
          project: args.project,
          allowCrossProject: args.allow_cross_project,
        });
        if (hits.length === 0) {
          return {
            content: [{ type: "text", text: `NO_MATCH | ACTIVATION seeds:[${seeds.join(",")}] | activated:0` }],
          };
        }
        const lines = [
          `ACTIVATION seeds:[${seeds.join(",")}] | activated:${hits.length}`,
          ...hits.map(
            (h, idx) =>
              `${idx + 1}. [${h.noteId}] ${h.title} (${h.tier}|act:${h.activation}|hop:${h.hop}|${h.via})\n   tldr: ${h.tldr}`,
          ),
        ];
        return { content: [{ type: "text", text: lines.join("\n") }] };
      });
    },
  );
}
