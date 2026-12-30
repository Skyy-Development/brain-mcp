import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parseGitHubRepo } from "./github.js";

/** Cached source only. No filesystem reads, ref resolution, indexing or network here. */
export interface IndexedCodeScope {
  repoRoot: string;
  coverage: "indexed_subset";
  /** Commit of all indexed rows, null for a mixed/working-tree inventory. */
  commitSha: string | null;
  indexedHeadSha: string | null;
  identity: "github_verified_index" | "local_git_index" | "uploaded_claim" | "unverified_index" | "mixed_index";
  indexedAt: string | null;
  fileCount: number;
  mismatchedFiles: number;
}

class CodeAssistError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function exactRepoKey(db: DatabaseSync, raw: string): string {
  const value = raw.trim();
  if (!value || /[\0\r\n]/.test(value)) throw new CodeAssistError("INVALID_REPO_ROOT", "Provide an explicit indexed repository root.");
  // An exact locally ingested name takes precedence over GitHub shorthand.
  // Only interpret owner/repo as GitHub if a corresponding index exists.
  const exact = db.prepare("SELECT repo_root FROM code_files WHERE repo_root = ? LIMIT 1").get(value);
  const exactRoot = exact as { repo_root: string } | undefined;
  const shorthand = !exactRoot && /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(value)
    ? parseGitHubRepo(`https://github.com/${value}`) : null;
  const gh = parseGitHubRepo(value) ?? shorthand;
  if (gh) {
    // Do not silently drop a branch (even main) or a file URL. These tools
    // deliberately never resolve an external ref; pass the indexed SHA instead.
    const normalized = /^(?:www\.)?github\.com\//i.test(value) ? `https://${value}` : value;
    if (gh.branchFromUrl || /^github:[^@]+@/i.test(value) || /^(?:https?|ssh):\/\//i.test(normalized) && (() => {
      const url = new URL(normalized);
      return url.pathname.split("/").filter(Boolean).length !== 2 || Boolean(url.search || url.hash);
    })()) {
      throw new CodeAssistError("EXPLICIT_REF_REQUIRED", "Use the repository root URL plus commit_sha, not a branch or file URL.");
    }
    const canonical = db.prepare("SELECT repo_root FROM code_files WHERE repo_root = ? LIMIT 1").get(gh.canonicalUrl);
    if (canonical) return gh.canonicalUrl;
    // GitHub owner/repo names are case insensitive. Refuse ambiguous stored keys.
    const rows = db.prepare("SELECT DISTINCT repo_root FROM code_files WHERE LOWER(repo_root) = LOWER(?) LIMIT 2").all(gh.canonicalUrl) as { repo_root: string }[];
    if (rows.length === 1) return rows[0]!.repo_root;
    if (rows.length > 1) throw new CodeAssistError("AMBIGUOUS_REPOSITORY", "More than one indexed repository key matches. Pass the exact stored root.");
    if (!shorthand) return gh.canonicalUrl;
  }
  if (exactRoot) return exactRoot.repo_root;
  return path.resolve(value);
}

/** Returns the provenance of the existing index; never assumes the index is live HEAD. */
export function resolveIndexedCodeScope(db: DatabaseSync, opts: { repoRoot: string; commitSha?: string; branch?: string }): IndexedCodeScope {
  if (opts.branch !== undefined) throw new CodeAssistError("EXPLICIT_REF_REQUIRED", "Branch resolution is unavailable for cached dependency tools. Pass the exact indexed commit_sha.");
  const repoRoot = exactRepoKey(db, opts.repoRoot);
  const meta = db.prepare("SELECT value FROM meta WHERE key = ?");
  const readMeta = (kind: string) => (meta.get(`${kind}:${repoRoot}`) as { value: string } | undefined)?.value ?? null;
  const indexedHeadSha = readMeta("code_head")?.trim().toLowerCase() || null;
  const record = db.prepare(`SELECT COUNT(*) AS n, MAX(indexed_at) AS indexedAt,
    SUM(CASE WHEN commit_sha IS NULL OR LOWER(commit_sha) != ? THEN 1 ELSE 0 END) AS mismatched
    FROM code_files WHERE repo_root = ?`).get(indexedHeadSha ?? "", repoRoot) as { n: number; indexedAt: string | null; mismatched: number | null };
  if (!record.n) throw new CodeAssistError("REPOSITORY_NOT_INDEXED", "No indexed source for this repository. Index it explicitly with vault_code before using cached graph tools.");
  const mismatchedFiles = record.mismatched ?? record.n;
  const commitSha = indexedHeadSha && /^[a-f0-9]{7,40}$/.test(indexedHeadSha) && mismatchedFiles === 0 ? indexedHeadSha : null;
  if (opts.commitSha !== undefined) {
    const requested = opts.commitSha.trim().toLowerCase();
    if (!/^[a-f0-9]{40}$/.test(requested)) throw new CodeAssistError("FULL_COMMIT_SHA_REQUIRED", "Pass the exact 40-character commit SHA, not a moving or abbreviated ref.");
    if (requested !== commitSha) throw new CodeAssistError("INDEX_REF_UNAVAILABLE", `Requested SHA does not match the coherent cached index (indexed head: ${indexedHeadSha ?? "unknown"}; mismatched files: ${mismatchedFiles}). Historical graph snapshots require an explicit index refresh or separate source inspection.`);
  }
  const policy = readMeta("code_policy");
  const owner = readMeta("code_owner");
  const identity = commitSha === null ? "mixed_index"
    : policy && parseGitHubRepo(repoRoot) ? "github_verified_index"
    : owner ? "uploaded_claim"
    : path.isAbsolute(repoRoot) ? "local_git_index" : "unverified_index";
  return { repoRoot, coverage: "indexed_subset", commitSha, indexedHeadSha, identity, indexedAt: record.indexedAt, fileCount: record.n, mismatchedFiles };
}

/** A synchronous collection of SELECTs shares one SQLite snapshot, even with other connections writing. */
export function withCodeAssistSnapshot<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("SAVEPOINT code_assist_read");
  try { const result = fn(); db.exec("RELEASE code_assist_read"); return result; }
  catch (error) { db.exec("ROLLBACK TO code_assist_read; RELEASE code_assist_read"); throw error; }
}

function cleanFile(raw: string): string {
  const rel = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!rel || rel.startsWith("/") || /^[a-zA-Z]:/.test(rel) || /[\0\r\n]/.test(rel) || rel.split("/").some(s => !s || s === "." || s === "..")) {
    throw new CodeAssistError("INVALID_RELATIVE_PATH", "Pass an exact repository-relative file or directory path.");
  }
  return rel;
}

export class IndexedDependencyGraph {
  readonly scope: IndexedCodeScope;
  private readonly exists: ReturnType<DatabaseSync["prepare"]>;
  private readonly dependencies: ReturnType<DatabaseSync["prepare"]>;
  private readonly importers: ReturnType<DatabaseSync["prepare"]>;
  constructor(db: DatabaseSync, scope: IndexedCodeScope) {
    this.scope = scope;
    this.exists = db.prepare("SELECT 1 FROM code_files WHERE repo_root=? AND rel_path=?");
    // JOIN ensures an orphaned dependency row can't fabricate a file node.
    this.dependencies = db.prepare(`SELECT DISTINCT d.resolved_path AS file FROM code_deps d
      JOIN code_files f ON f.repo_root=d.repo_root AND f.rel_path=d.resolved_path
      WHERE d.repo_root=? AND d.source_path=? ORDER BY file LIMIT ?`);
    this.importers = db.prepare(`SELECT DISTINCT d.source_path AS file FROM code_deps d
      JOIN code_files f ON f.repo_root=d.repo_root AND f.rel_path=d.source_path
      WHERE d.repo_root=? AND d.resolved_path=? ORDER BY file LIMIT ?`);
  }
  file(raw: string): { file: string; indexed: boolean } {
    const file = cleanFile(raw);
    return { file, indexed: Boolean(this.exists.get(this.scope.repoRoot, file)) };
  }
  neighbors(file: string, direction: Direction, limit: number): string[] {
    return ((direction === "imports" ? this.dependencies : this.importers).all(this.scope.repoRoot, file, limit) as { file: string }[]).map(r => r.file);
  }
}

export type Direction = "imports" | "importers";
export interface GraphLimits { maxDepth: number; maxNodes: number; maxEdges: number }
export interface DependencyNode { file: string; depth: number; via: string | null; origin: string }
export type GraphStop = "complete" | "target_found" | "node_limit" | "edge_limit" | "depth_limit";
export interface DependencyWalk {
  nodes: DependencyNode[];
  edgesExamined: number;
  stopReasons: GraphStop[];
  traversalTruncated: boolean;
  targetFound: boolean;
  path: string[] | null;
}

/** Deterministic bounded BFS over static resolved imports; a found path is exact
 * edge evidence. It is shortest within the explored subset (caps may omit alternatives). */
export function walkIndexedDependencies(graph: IndexedDependencyGraph, seeds: string[], direction: Direction, limits: GraphLimits, target?: string): DependencyWalk {
  const nodes = new Map<string, DependencyNode>();
  const queue: DependencyNode[] = [];
  const reasons = new Set<GraphStop>();
  let edgesExamined = 0;
  let targetFound = false;
  for (const file of [...new Set(seeds)].sort()) {
    if (nodes.size >= limits.maxNodes) { reasons.add("node_limit"); break; }
    const node: DependencyNode = { file, depth: 0, via: null, origin: file };
    nodes.set(file, node); queue.push(node);
    if (file === target) { targetFound = true; break; }
  }
  for (let cursor = 0; cursor < queue.length && !targetFound; cursor++) {
    const node = queue[cursor]!;
    // Account depth-boundary edge probes against the *same* edge cap. One
    // lookahead row detects more work, never traverses or counts as examined.
    const remaining = limits.maxEdges - edgesExamined;
    const neighbors = graph.neighbors(node.file, direction, remaining + 1);
    const isDepthBoundary = node.depth >= limits.maxDepth;
    for (const neighbor of neighbors) {
      if (edgesExamined >= limits.maxEdges) { reasons.add("edge_limit"); break; }
      edgesExamined++;
      if (nodes.has(neighbor)) continue;
      if (isDepthBoundary) { reasons.add("depth_limit"); continue; }
      if (nodes.size >= limits.maxNodes) { reasons.add("node_limit"); continue; }
      const next = { file: neighbor, depth: node.depth + 1, via: node.file, origin: node.origin };
      nodes.set(neighbor, next); queue.push(next);
      if (neighbor === target) { targetFound = true; break; }
    }
    if (reasons.has("edge_limit")) break;
  }
  let chain: string[] | null = null;
  if (targetFound && target) {
    chain = [];
    let next: string | null = target;
    while (next !== null) { chain.push(next); next = nodes.get(next)?.via ?? null; }
    chain.reverse();
  }
  const traversalTruncated = reasons.size > 0;
  return { nodes: [...nodes.values()], edgesExamined, stopReasons: reasons.size ? [...reasons] : [targetFound ? "target_found" : "complete"], traversalTruncated, targetFound, path: chain };
}

/** Test-path heuristic only; not a claim about a test runner or behavioral coverage. */
export function looksLikeTestFile(file: string): boolean {
  const lower = file.toLowerCase();
  const basename = path.posix.basename(lower);
  if (/(?:\.test|\.spec|_test)\.[^.]+$/.test(basename) || /^test_.*\.py$/.test(basename) || /(?:test|tests)\.java$/.test(basename)) return true;
  return /(?:^|\/)(?:test|tests|__tests__|spec|specs)(?:\/|$)/.test(lower) &&
    /\.(?:[mc]?[jt]sx?|py|rs|go|java|kt|c|cc|cpp)$/.test(basename);
}

export type ImpactCategory = "impacted" | "candidateTests";
export interface ImpactNode { category: ImpactCategory; node: DependencyNode }

/**
 * A deterministic output priority for impact reports, independent of graph
 * traversal limits. Preserve BFS depth, then alternate production/test nodes
 * at each depth. Within a category visit changed origins round-robin so one
 * prolific seed cannot crowd out every other seed at the same distance.
 */
export function prioritizeImpactNodes(nodes: DependencyNode[]): ImpactNode[] {
  const depths = new Map<number, Record<ImpactCategory, Map<string, DependencyNode[]>>>();
  for (const node of nodes) {
    const isTest = looksLikeTestFile(node.file);
    if (!isTest && node.depth === 0) continue;
    const category = isTest ? "candidateTests" : "impacted";
    let level = depths.get(node.depth);
    if (!level) {
      level = { impacted: new Map(), candidateTests: new Map() };
      depths.set(node.depth, level);
    }
    const group = level[category];
    const queue = group.get(node.origin);
    if (queue) queue.push(node);
    else group.set(node.origin, [node]);
  }
  function alternateOrigins(groups: Map<string, DependencyNode[]>): DependencyNode[] {
    const queues = [...groups.values()];
    const count = queues.reduce((sum, q) => sum + q.length, 0);
    const result: DependencyNode[] = [];
    for (let i = 0; result.length < count; i++) {
      for (const queue of queues) if (queue[i]) result.push(queue[i]!);
    }
    return result;
  }
  const result: ImpactNode[] = [];
  for (const depth of [...depths.keys()].sort((a, b) => a - b)) {
    const level = depths.get(depth)!;
    const impacted = alternateOrigins(level.impacted);
    const tests = alternateOrigins(level.candidateTests);
    for (let i = 0; i < Math.max(impacted.length, tests.length); i++) {
      if (impacted[i]) result.push({ category: "impacted", node: impacted[i]! });
      if (tests[i]) result.push({ category: "candidateTests", node: tests[i]! });
    }
  }
  return result;
}

export interface RepoMapRow { path: string; files: number; lines: number }
export interface RepoLanguageRow { language: string; files: number; lines: number }
export interface RepoSummary {
  prefix: string;
  indexedFiles: number;
  indexedLines: number;
  modules: RepoMapRow[];
  moduleCount: number;
  languages: RepoLanguageRow[];
  languageCount: number;
  symbols: number;
  resolvedImports: number;
  unresolvedImports: number;
}

/** Compact module/language map via aggregate queries, not content reads. */
export function summarizeIndexedRepository(db: DatabaseSync, scope: IndexedCodeScope, opts: { prefix?: string; maxGroups: number }): RepoSummary {
  const prefix = opts.prefix ? cleanFile(opts.prefix.replace(/\/$/, "")) + "/" : "";
  // Use SUBSTR rather than LIKE so '%' and '_' in actual paths remain literal.
  const predicate = "repo_root=? AND substr(rel_path, 1, length(?))=?";
  const params = [scope.repoRoot, prefix, prefix];
  const totals = db.prepare(`SELECT COUNT(*) AS files, COALESCE(SUM(line_count),0) AS lines FROM code_files WHERE ${predicate}`).get(...params) as { files: number; lines: number };
  const moduleExpr = "CASE WHEN instr(rem,'/')>0 THEN substr(rem,1,instr(rem,'/')-1)||'/' ELSE '.' END";
  const cte = `WITH scoped AS (SELECT substr(rel_path,length(?)+1) AS rem, line_count FROM code_files WHERE ${predicate})`;
  const modules = db.prepare(`${cte} SELECT ${moduleExpr} AS path, COUNT(*) AS files, SUM(line_count) AS lines FROM scoped GROUP BY 1 ORDER BY files DESC, path LIMIT ?`).all(prefix, ...params, opts.maxGroups) as unknown as RepoMapRow[];
  const moduleCount = (db.prepare(`${cte} SELECT COUNT(DISTINCT ${moduleExpr}) AS n FROM scoped`).get(prefix, ...params) as { n: number }).n;
  const languages = db.prepare(`SELECT language, COUNT(*) AS files, SUM(line_count) AS lines FROM code_files WHERE ${predicate} GROUP BY language ORDER BY files DESC, language LIMIT ?`).all(...params, opts.maxGroups) as unknown as RepoLanguageRow[];
  const languageCount = (db.prepare(`SELECT COUNT(DISTINCT language) AS n FROM code_files WHERE ${predicate}`).get(...params) as { n: number }).n;
  const symbols = (db.prepare(`SELECT COUNT(*) AS n FROM code_symbols WHERE ${predicate}`).get(...params) as { n: number }).n;
  const imports = db.prepare(`SELECT COALESCE(SUM(CASE WHEN resolved_path IS NULL THEN 0 ELSE 1 END),0) AS resolved,
    COALESCE(SUM(CASE WHEN resolved_path IS NULL THEN 1 ELSE 0 END),0) AS unresolved FROM code_deps
    WHERE repo_root=? AND substr(source_path,1,length(?))=?`).get(...params) as { resolved: number; unresolved: number };
  return { prefix, indexedFiles: totals.files, indexedLines: totals.lines, modules, moduleCount, languages, languageCount, symbols, resolvedImports: imports.resolved, unresolvedImports: imports.unresolved };
}
