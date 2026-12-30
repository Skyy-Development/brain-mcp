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
          const topSynapses = st.topSynapses.slice(0, 8).map(
            ({ noteA, noteB, weight, coActivations, promoted }) => ({ noteA, noteB, weight, coActivations, promoted }),
          );
          if (topSynapses.length > 0) {
            lines.push("STRONGEST HEBBIAN SYNAPSES:");
            for (const s of topSynapses) {
              lines.push(
                `- [${s.noteA}] <-> [${s.noteB}] (w:${s.weight.toFixed(2)} ×${s.coActivations}${s.promoted ? " promoted" : ""})`,
              );
            }
          }
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            structuredContent: {
              truncated: topSynapses.length < st.topSynapses.length,
              data: {
                action: args.action, generation: st.generation, lastSleepAt: st.lastSleepAt,
                tiers: st.tiers, totalSynapses: st.totalSynapses, clusterCount: st.clusters.length, topSynapses,
              },
            },
          };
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
          const clusters = res.clusters.slice(0, 8).map(({ clusterId, noteIds, avgRetention }) => ({
            clusterId, count: noteIds.length, avgRetention,
          }));
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            structuredContent: {
              truncated: clusters.length < res.clusters.length || res.clusters.some((c) => c.noteIds.length > 4),
              data: {
                action: args.action, generation: res.generation, notesEvaluated: res.notesEvaluated,
                synapsesActive: res.synapsesActive, synapsesPruned: res.synapsesPruned,
                synapsesPromoted: res.synapsesPromoted, tiers: res.tiers, clusterCount: res.clustersFound, clusters,
              },
            },
          };
        }

        if (args.action === "clusters") {
          const st = engine.getEvolutionStatus();
          const initial = st.clusters.length ? null : engine.evolve({ trigger: "clusters_init" });
          const generation = initial?.generation ?? st.generation;
          const all = initial
            ? initial.clusters.map((c) => ({ clusterId: c.clusterId, count: c.noteIds.length }))
            : st.clusters;
          const clusters = all.slice(0, args.limit ?? 25);
          const lines = [
            `CLUSTERS (${all.length}) GEN:${generation}`,
            ...clusters.map((c) => `- ${c.clusterId}: ${c.count} notes`),
          ];
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            structuredContent: {
              status: all.length ? "ok" : "no_match",
              truncated: clusters.length < all.length,
              data: { action: args.action, generation, clusterCount: all.length, clusters },
            },
          };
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
        if (!seeds.length && !args.query?.trim()) {
          throw new Error(`vault_evolve(action="activate") requires id or query.`);
        }
        const limit = args.limit ?? 10;
        const hits = seeds.length ? engine.spreadActivate(seeds, {
          hops: args.hops === 1 ? 1 : 2,
          limit: limit + 1,
          project: args.project,
          allowCrossProject: args.allow_cross_project,
        }) : [];
        const shown = hits.slice(0, limit);
        const lines = shown.length ? [
          `ACTIVATION seeds:[${seeds.join(",")}] | activated:${shown.length}`,
          ...shown.map(
            (h, idx) =>
              `${idx + 1}. [${h.noteId}] ${h.title} (${h.tier}|act:${h.activation}|hop:${h.hop}|${h.via})\n   tldr: ${h.tldr}`,
          ),
        ] : [seeds.length
          ? `NO_MATCH | ACTIVATION seeds:[${seeds.join(",")}] | activated:0`
          : `NO_MATCH | ACTIVATION q="${args.query}" | 0 matching seed notes.`];
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: {
            status: shown.length ? "ok" : "no_match",
            truncated: shown.length < hits.length,
            data: {
              action: args.action, seedIds: seeds,
              hits: shown.map(({ noteId, activation, tier, hop, via }) => ({ noteId, activation, tier, hop, via })),
            },
          },
        };
      });
    },
  );
}
