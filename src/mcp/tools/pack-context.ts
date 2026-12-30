import { z } from "zod";
import { buildTaskContext, resolveVaultIdentity } from "../../store/task-context.js";
import type { ToolPackContext } from "./shared.js";

/** Compact, project-isolated workflows. No global memory traversal or learning;
 * no network calls or inferred code refs. One machine-readable envelope. */
export function registerContextToolPack(ctx: ToolPackContext): void {
  const { server, engine, readOnly, runLogged } = ctx;
  server.registerTool("vault_context", {
    description: "One-call task context: exact project checkpoint, task-relevant active facts, ranked current sections (history when requested) and explicitly requested cached code symbols at the checkpoint SHA prioritized within budget. Never learns or fetches remotely.",
    inputSchema: {
      project: z.string().trim().min(1).max(128),
      task: z.string().trim().min(1).max(1024),
      budget_tokens: z.number().int().min(150).max(4000).optional(),
      max_notes: z.number().int().min(1).max(8).optional(),
      max_facts: z.number().int().min(0).max(10).optional(),
      include_drafts: z.boolean().optional(),
      include_slices: z.boolean().optional(),
      repo_root: z.string().trim().min(1).max(512).optional(),
      symbols: z.array(z.string().trim().min(1).max(128)).max(8).optional(),
      learn: z.literal(false).optional(),
    },
    annotations: readOnly,
  }, async args => {
    const budget = args.budget_tokens ?? 800;
    return runLogged("vault_context", `project=${args.project} budget=${budget}t`, () => {
      const payload = buildTaskContext(engine, {
        project: args.project, task: args.task, budgetTokens: budget,
        maxNotes: args.max_notes, maxFacts: args.max_facts, includeDrafts: args.include_drafts,
        includeSlices: args.include_slices, repoRoot: args.repo_root, symbols: args.symbols,
      });
      return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
    }, { budget, jsonOnly: true, project: args.project });
  });
  server.registerTool("vault_resolve", {
    description: "Resolve an exact project slug or note ID/path/title. Returns bounded identities, revision and explicit ambiguity; never silently guesses a match.",
    inputSchema: {
      kind: z.enum(["project", "note"]),
      ref: z.string().trim().min(1).max(512),
      project: z.string().trim().min(1).max(128).optional(),
      include_inactive: z.boolean().optional(),
      budget_tokens: z.number().int().min(150).max(1200).optional(),
    },
    annotations: readOnly,
  }, async args => {
    const budget = args.budget_tokens ?? 400;
    return runLogged("vault_resolve", `kind=${args.kind} project=${args.project ?? "*"}`, () => {
      const payload = resolveVaultIdentity(engine.vdb.db, {
        kind: args.kind, ref: args.ref, project: args.project, includeInactive: args.include_inactive, budgetTokens: budget,
      });
      return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
    }, { budget, jsonOnly: true, project: args.project });
  });
}
