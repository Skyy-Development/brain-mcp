import { z } from "zod";
import { estimateTokens } from "../../core/tokens.js";
import {
  IndexedDependencyGraph,
  prioritizeImpactNodes,
  resolveIndexedCodeScope,
  summarizeIndexedRepository,
  walkIndexedDependencies,
  withCodeAssistSnapshot,
  type DependencyNode,
  type DependencyWalk,
  type IndexedCodeScope,
  type ImpactCategory,
  type ImpactNode,
} from "../../store/code-assist.js";
import type { ToolPackContext, ToolTextResult } from "./shared.js";

const scopeSchema = {
  repo_root: z.string().trim().min(1).max(768).describe("Exact indexed repository root; no implicit selection."),
  commit_sha: z.string().trim().optional().describe("Optional exact cached 40-character SHA. No remote resolution."),
  branch: z.string().optional().describe("Moving refs are rejected; use commit_sha."),
  max_tokens: z.number().int().min(250).max(4000).optional().describe("Whole JSON response estimate (default 1000)."),
};
const traversalSchema = {
  max_depth: z.number().int().min(0).max(12).optional(),
  max_nodes: z.number().int().min(1).max(256).optional(),
  max_edges: z.number().int().min(1).max(2500).optional(),
};
const relFile = z.string().trim().min(1).max(768);
type ScopeArgs = { repo_root: string; commit_sha?: string; branch?: string };
type TraversalArgs = { max_depth?: number; max_nodes?: number; max_edges?: number };
const limits = (args: TraversalArgs, maxNodes = 64) => ({ maxDepth: args.max_depth ?? 4, maxNodes: args.max_nodes ?? maxNodes, maxEdges: args.max_edges ?? 500 });
const scopeArgs = (args: ScopeArgs) => ({ repoRoot: args.repo_root, commitSha: args.commit_sha, branch: args.branch });
function compactScope(scope: IndexedCodeScope) {
  return {
    repoRoot: scope.repoRoot, commitSha: scope.commitSha, coverage: scope.coverage, identity: scope.identity,
    indexedFiles: scope.fileCount, indexedAt: scope.indexedAt,
    ...(scope.commitSha === null ? { indexedHeadSha: scope.indexedHeadSha, mismatchedFiles: scope.mismatchedFiles } : {}),
  };
}
function compactNode(node: DependencyNode) { return { file: node.file, depth: node.depth, ...(node.via ? { via: node.via } : {}) }; }
function traversalData(walk: DependencyWalk, bounded: ReturnType<typeof limits>) {
  return {
    visitedFiles: walk.nodes.length,
    edgesExamined: walk.edgesExamined,
    traversalTruncated: walk.traversalTruncated,
    stopReasons: walk.stopReasons,
    limits: bounded,
  };
}

interface BudgetList { key: string; total: number; atomic?: boolean }
/** Retain identity, counts and graph edge/path integrity under the envelope budget.
 * Lists are ordered from lowest to highest priority for dropping; paths are all-or-none.
 * runLogged still applies its exact final JSON estimator. */
function compactResponse(tool: string, data: Record<string, unknown>, budget: number, status: string, lists: BudgetList[], initiallyTruncated = false): ToolTextResult {
  let outputTruncated = false;
  const deliveredCounts = () => Object.fromEntries(lists.map(({ key, total }) => [key, { returned: Array.isArray(data[key]) ? (data[key] as unknown[]).length : 0, total }]));
  const payload = () => ({
    status: outputTruncated && status === "ok" ? "partial" : status,
    provenance: { tool },
    truncated: initiallyTruncated || outputTruncated,
    ...(outputTruncated ? { stopReason: "token_budget_exhausted" } : initiallyTruncated ? { stopReason: "limit_reached" } : {}),
    data: { ...data, ...(lists.length ? { delivered: deliveredCounts() } : {}), ...(outputTruncated ? { outputTruncated: true } : {}) },
  });
  const fitsEnvelope = (envelope: object) => estimateTokens(JSON.stringify({ ...envelope, tokensServed: budget, budget: { requestedTokens: budget, servedTokens: budget, remainingTokens: budget } })) <= budget;
  const fits = () => fitsEnvelope(payload());
  if (!fits()) {
    for (const list of lists) {
      if (fits()) break;
      if (!Array.isArray(data[list.key]) || (data[list.key] as unknown[]).length === 0) continue;
      const entries = data[list.key] as unknown[];
      outputTruncated = true;
      // Binary search the maximum retained prefix, bounding serialization work.
      if (list.atomic) {
        data[list.key] = null;
      } else {
        let lo = 0, hi = entries.length;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          data[list.key] = entries.slice(0, mid);
          if (fits()) lo = mid; else hi = mid - 1;
        }
        data[list.key] = entries.slice(0, lo);
      }
    }
  }
  if (!fits()) {
    // At very small budgets prioritize repository + revision and whether a
    // path existed. Omit whole records, never approximate or chop identities.
    const scope = data.scope as ReturnType<typeof compactScope>;
    const minimalData: Record<string, unknown> = {
      scope: { repoRoot: scope.repoRoot, commitSha: scope.commitSha, coverage: scope.coverage, identity: scope.identity },
      outputTruncated: true,
      ...(data.pathFound !== undefined ? { pathFound: data.pathFound, path: null, distance: data.distance } : {}),
      ...(data.visitedFiles !== undefined ? { visitedFiles: data.visitedFiles, traversalTruncated: data.traversalTruncated } : {}),
      ...(data.candidateTestCount !== undefined ? { candidateTestCount: data.candidateTestCount } : {}),
      ...(data.indexedFiles !== undefined ? { indexedFiles: data.indexedFiles } : {}),
      ...(status === "not_found" ? { reason: "Path absent from indexed subset." } : {}),
    };
    const minimal = { status: status === "not_found" || status === "no_match" ? status : "partial", provenance: { tool }, truncated: true, stopReason: "token_budget_exhausted", data: minimalData };
    if (fitsEnvelope(minimal)) return { content: [{ type: "text", text: "" }], structuredContent: minimal };
    // Exceptionally long root names may exceed even the minimal envelope.
    return { content: [{ type: "text", text: "Budget insufficient for graph metadata; raise max_tokens." }], structuredContent: { status: "partial", provenance: { tool }, truncated: true, stopReason: "token_budget_exhausted", data: { outputTruncated: true, hint: "Increase max_tokens to preserve scope and results." } } };
  }
  return { content: [{ type: "text", text: "" }], structuredContent: payload() };
}

/**
 * Impact has two equally important, cross-cutting result categories. Do not
 * apply the generic compactor's category-by-category shedding: a long test
 * list would otherwise erase every directly impacted production file.
 */
function impactResponse(
  base: { scope: ReturnType<typeof compactScope>; changedFiles: string[]; missingIndexedFiles: string[]; testEvidence: string },
  walk: DependencyWalk | undefined,
  bounded: ReturnType<typeof limits>,
  budget: number,
): ToolTextResult {
  const priority: ImpactNode[] = walk ? prioritizeImpactNodes(walk.nodes) : [];
  const counts = {
    impacted: priority.filter(entry => entry.category === "impacted").length,
    candidateTests: priority.filter(entry => entry.category === "candidateTests").length,
    changedFiles: base.changedFiles.length,
    missingIndexedFiles: base.missingIndexedFiles.length,
  };
  const status = !walk ? "not_found" : walk.traversalTruncated || counts.missingIndexedFiles ? "partial" : "ok";
  const evidence = "Static import reachability and test-path heuristic; not executed coverage.";
  const totals = {
    impactedFileCount: walk?.nodes.filter(n => n.depth > 0).length ?? 0,
    candidateTestCount: counts.candidateTests,
  };
  const scope = base.scope;
  const fullMeta = {
    scope, testEvidence: base.testEvidence,
    ...(walk ? traversalData(walk, bounded) : { reason: "No changed path in the indexed subset." }),
    ...totals,
  };
  // Compact metadata only when the full metadata envelope cannot fit. Keep
  // the exact repository and revision, graph-vs-output truncation distinction,
  // and per-category counts, even if no individual result fits.
  const leanMeta = {
    scope: { repoRoot: scope.repoRoot, commitSha: scope.commitSha, coverage: scope.coverage, identity: scope.identity, indexedFiles: scope.indexedFiles,
      ...(scope.commitSha === null ? { indexedHeadSha: scope.indexedHeadSha, mismatchedFiles: scope.mismatchedFiles } : {}) },
    testEvidence: evidence,
    ...(walk ? { traversalTruncated: walk.traversalTruncated, stopReasons: walk.stopReasons, visitedFiles: walk.nodes.length, edgesExamined: walk.edgesExamined } : {}),
    ...totals,
    metadataOmitted: true,
  };
  type Meta = Record<string, unknown>;
  function payload(meta: Meta, retained: number, changed: string[], missing: string[], outputTruncated: boolean) {
    const lists: Record<ImpactCategory, (ReturnType<typeof compactNode> & { changedOrigin: string })[]> = { impacted: [], candidateTests: [] };
    for (let i = 0; i < retained; i++) {
      const { category, node } = priority[i]!;
      lists[category].push({ ...compactNode(node), changedOrigin: node.origin });
    }
    return {
      status: outputTruncated && status === "ok" ? "partial" : status,
      provenance: { tool: "vault_impact" },
      truncated: Boolean(walk?.traversalTruncated) || outputTruncated,
      ...(outputTruncated ? { stopReason: "token_budget_exhausted" } : walk?.traversalTruncated ? { stopReason: "limit_reached" } : {}),
      data: {
        ...meta, changedFiles: changed, missingIndexedFiles: missing, ...lists,
        delivered: {
          impacted: { returned: lists.impacted.length, total: counts.impacted },
          candidateTests: { returned: lists.candidateTests.length, total: counts.candidateTests },
          missingIndexedFiles: { returned: missing.length, total: counts.missingIndexedFiles },
          changedFiles: { returned: changed.length, total: counts.changedFiles },
        },
        ...(outputTruncated ? { outputTruncated: true } : {}),
      },
    };
  }
  const fits = (value: object) => estimateTokens(JSON.stringify({ ...value, tokensServed: budget, budget: { requestedTokens: budget, servedTokens: budget, remainingTokens: budget } })) <= budget;
  const wrap = (value: Record<string, unknown>): ToolTextResult => ({ content: [{ type: "text", text: "" }], structuredContent: value });
  const complete = payload(fullMeta, priority.length, base.changedFiles, base.missingIndexedFiles, false);
  if (fits(complete)) return wrap(complete);

  // The number of result rows is bounded by the walk, so a binary search
  // finds the maximum fitting combined prefix in O(log max_nodes) encodes.
  // Keep the user's explicitly requested paths ahead of graph result rows.
  let best: { value: ReturnType<typeof payload>; retained: number } | undefined;
  for (const meta of [fullMeta, leanMeta]) {
    const make = (n: number) => payload(meta, n, base.changedFiles, base.missingIndexedFiles, true);
    if (!fits(make(0))) continue;
    let lo = 0, hi = priority.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(make(mid))) lo = mid; else hi = mid - 1;
    }
    // More exact result paths beat optional metadata; equal-length prefixes
    // retain the full metadata. This also avoids losing rows as budgets grow.
    if (!best || lo > best.retained) best = { value: make(lo), retained: lo };
  }
  if (best) return wrap(best.value);

  // At the minimum budget, metadata and seed paths can themselves exceed the
  // envelope (up to 16 explicitly requested paths). Keep counts and disclose
  // every omitted category; never emit shortened/fabricated path names.
  const { stopReasons: _reasons, visitedFiles: _visited, edgesExamined: _edges, ...minimalMeta } = leanMeta;
  for (const meta of [leanMeta, minimalMeta]) {
    let changed = base.changedFiles.slice(), missing = base.missingIndexedFiles.slice();
    while (true) {
      const value = payload(meta, 0, changed, missing, true);
      if (fits(value)) return wrap(value);
      if (changed.length === 0 && missing.length === 0) break;
      if (changed.length >= missing.length) changed.pop(); else missing.pop();
    }
  }
  const insufficient = {
    status: !walk ? "not_found" : "partial", provenance: { tool: "vault_impact" },
    truncated: true, stopReason: "token_budget_exhausted",
    data: { scope: leanMeta.scope, ...totals, omitted: counts, traversalTruncated: walk?.traversalTruncated ?? false,
      testEvidence: evidence, outputTruncated: true, hint: "Increase max_tokens; no result paths fit." },
  };
  if (fits(insufficient)) return wrap(insufficient);
  // A pathological repository name can consume even the scope-only budget.
  return wrap({ ...insufficient, data: { ...totals, omitted: counts, testEvidence: evidence, outputTruncated: true,
    hint: "Increase max_tokens; repository scope and result paths omitted." } });
}

/** Additional opt-in tools using only the indexed dependency graph. */
export function registerCodeAssistToolPack(ctx: ToolPackContext): void {
  const { server, engine, readOnly, runLogged } = ctx;
  const db = engine.vdb.db;

  server.registerTool("vault_trace", {
    description: "Trace transitive imports/importers or a path between indexed files. Exact cached SHA; no downloads. Static import evidence only.",
    inputSchema: { ...scopeSchema, from_file: relFile, to_file: relFile.optional(), direction: z.enum(["imports", "importers"]).optional(), ...traversalSchema },
    annotations: readOnly,
  }, async args => {
    const budget = args.max_tokens ?? 1000;
    return runLogged("vault_trace", "indexed dependency trace", () => withCodeAssistSnapshot(db, () => {
      const scope = resolveIndexedCodeScope(db, scopeArgs(args));
      const graph = new IndexedDependencyGraph(db, scope);
      const from = graph.file(args.from_file);
      const to = args.to_file === undefined ? undefined : graph.file(args.to_file);
      const direction = args.direction ?? "imports";
      const base = { scope: compactScope(scope), direction, from: from.file, ...(to ? { to: to.file } : {}) };
      if (!from.indexed || (to && !to.indexed)) return compactResponse("vault_trace", {
        ...base, missingIndexedFiles: [from, to].filter((r): r is typeof from => Boolean(r && !r.indexed)).map(r => r.file),
        reason: "Path not present in the indexed subset; absence in the actual repository is unknown.",
      }, budget, "not_found", []);
      const bounded = limits(args);
      const walk = walkIndexedDependencies(graph, [from.file], direction, bounded, to?.file);
      const info = { ...base, ...traversalData(walk, bounded) };
      if (to) {
        const status = walk.targetFound ? "ok" : walk.traversalTruncated ? "partial" : "no_match";
        const data = { ...info, pathFound: walk.targetFound, path: walk.path, distance: walk.path ? walk.path.length - 1 : null,
          ...(walk.path ? { pathEvidence: direction === "imports" ? "each file imports the next" : "each next file imports the previous" } : { reason: "No path found in the explored indexed subset." }) };
        return compactResponse("vault_trace", data, budget, status, [{ key: "path", total: walk.path?.length ?? 0, atomic: true }], walk.traversalTruncated);
      }
      return compactResponse("vault_trace", { ...info, nodes: walk.nodes.map(compactNode) }, budget, walk.traversalTruncated ? "partial" : "ok", [{ key: "nodes", total: walk.nodes.length }], walk.traversalTruncated);
    }), { jsonOnly: true, budget });
  });

  server.registerTool("vault_impact", {
    description: "Find transitive importers and candidate test files for changed paths. Static indexed graph; no test execution or network.",
    inputSchema: { ...scopeSchema, files: z.array(relFile).min(1).max(16), ...traversalSchema },
    annotations: readOnly,
  }, async args => {
    const budget = args.max_tokens ?? 1000;
    return runLogged("vault_impact", "indexed reverse dependency impact", () => withCodeAssistSnapshot(db, () => {
      const scope = resolveIndexedCodeScope(db, scopeArgs(args));
      const graph = new IndexedDependencyGraph(db, scope);
      const paths = args.files.map(file => graph.file(file));
      const seeds = [...new Set(paths.filter(r => r.indexed).map(r => r.file))].sort();
      const missing = [...new Set(paths.filter(r => !r.indexed).map(r => r.file))].sort();
      const base = { scope: compactScope(scope), changedFiles: seeds, missingIndexedFiles: missing, testEvidence: "Path naming heuristic and indexed import reachability; not executed coverage." };
      const bounded = limits(args, 96);
      if (seeds.length === 0) return impactResponse(base, undefined, bounded, budget);
      // Every explicitly changed path must fit before proceeding. No silent skipping.
      if (bounded.maxNodes < seeds.length) throw Object.assign(new Error("max_nodes must accommodate all indexed changed files."), { code: "NODE_LIMIT_BELOW_SEEDS" });
      const walk = walkIndexedDependencies(graph, seeds, "importers", bounded);
      return impactResponse(base, walk, bounded, budget);
    }), { jsonOnly: true, budget });
  });

  server.registerTool("vault_repo_summary", {
    description: "Compact map of indexed repository modules, languages, symbols and static imports. Optional directory prefix; no content scan or network.",
    inputSchema: { ...scopeSchema, prefix: relFile.optional(), max_groups: z.number().int().min(1).max(32).optional() },
    annotations: readOnly,
  }, async args => {
    const budget = args.max_tokens ?? 1000;
    return runLogged("vault_repo_summary", "indexed repository map", () => withCodeAssistSnapshot(db, () => {
      const scope = resolveIndexedCodeScope(db, scopeArgs(args));
      const summary = summarizeIndexedRepository(db, scope, { prefix: args.prefix, maxGroups: args.max_groups ?? 12 });
      const limited = summary.modules.length < summary.moduleCount || summary.languages.length < summary.languageCount;
      return compactResponse("vault_repo_summary", { scope: compactScope(scope), ...summary }, budget, summary.indexedFiles === 0 ? "not_found" : "ok", [
        { key: "languages", total: summary.languageCount }, { key: "modules", total: summary.moduleCount },
      ], limited);
    }), { jsonOnly: true, budget });
  });
}
