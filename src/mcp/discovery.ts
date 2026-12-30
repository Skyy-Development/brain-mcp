import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { normalizeObjectSchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { ErrorCode, ListToolsRequestSchema, McpError, type Tool } from "@modelcontextprotocol/sdk/types.js";

const CORE_TOOLS = new Set([
  "vault_brief", "vault_search", "vault_read", "vault_write",
  "vault_patch", "vault_graph", "vault_maintain",
]);

// Order of the extension pages is stable across independent stateless HTTP
// requests. The first seven tools remain the original SDK schemas and order.
export const TOOL_CATEGORIES = [
  "discovery", "context", "memory", "graph", "code", "collaboration", "verification", "other",
] as const;
export type ToolCategory = (typeof TOOL_CATEGORIES)[number] | "core";
const ALL_CATEGORIES: readonly ToolCategory[] = ["core", ...TOOL_CATEGORIES];
const EXTENDED_CURSOR = "vault-extensions-v1"; // Accept old cursors; now starts the extension sequence.
const PAGE_PREFIX = "vault-extensions-v2";
const MAX_EXTENSION_TOOLS = 5;

type ToolHints = { category: ToolCategory; purpose: string; keywords: string };
const TOOL_HINTS: Readonly<Record<string, ToolHints>> = {
  vault_brief: { category: "core", purpose: "Hydrate a project: checkpoint, decisions, facts, pointers.", keywords: "start session resume overview hydrate checkpoint memory project context summary handoff" },
  vault_search: { category: "core", purpose: "Search indexed notes by topic, tags or text.", keywords: "find note recall memory search query documentation keyword fts semantic" },
  vault_read: { category: "core", purpose: "Read note metadata, summary or precise section; revision delta.", keywords: "read section paragraph lines note revision changed stale delta content" },
  vault_write: { category: "core", purpose: "Create a structured note; guard duplicates and secrets.", keywords: "save create write new note knowledge memory document" },
  vault_patch: { category: "core", purpose: "Revision-safe surgical note edits and fact updates.", keywords: "edit modify patch append update note section revision conflict" },
  vault_graph: { category: "core", purpose: "Inspect bounded links, backlinks and note neighborhoods.", keywords: "graph link backlink related node connect neighborhood" },
  vault_maintain: { category: "core", purpose: "Stats, lint, archive, compact and reindex vault.", keywords: "stats metrics performance telemetry cleanup archive lint verify reindex maintenance" },
  vault_tools: { category: "discovery", purpose: "Find the right tool by task or category; no schemas.", keywords: "tool discovery help route intent choose capabilities catalog list" },
  vault_tool_help: { category: "discovery", purpose: "Inspect one tool's exact arguments or input schema.", keywords: "help parameters arguments schema type required documentation tool usage" },
  vault_context: { category: "context", purpose: "Task-focused context bundle with a strict token budget.", keywords: "task prepare context bundle hydrate checkpoint facts notes relevant task prefetch" },
  vault_resolve: { category: "context", purpose: "Resolve exact project or note identity without guessing.", keywords: "resolve identity project note id title ambiguity lookup canonical" },
  vault_batch: { category: "context", purpose: "Combine bounded read-only lookups into one call.", keywords: "batch parallel read search facts tasks multiple roundtrip aggregate" },
  vault_delta: { category: "context", purpose: "Return changes since known note revisions.", keywords: "delta changed revision sync update since unchanged diff freshness" },
  vault_scratchpad: { category: "memory", purpose: "Share temporary working context across agents.", keywords: "scratchpad working temporary shared agent ram key value memo" },
  vault_fact: { category: "memory", purpose: "Record or recall facts with lifecycle/commit provenance.", keywords: "fact truth decision evidence knowledge information ledger supersede lifecycle" },
  vault_checkpoint: { category: "memory", purpose: "Capture a resumable session checkpoint.", keywords: "checkpoint session save handoff resume state progress" },
  vault_pin: { category: "memory", purpose: "Manage important pinned context.", keywords: "pin unpin important priority persistent always include" },
  vault_stash: { category: "memory", purpose: "Offload large logs or code into a compact artifact handle.", keywords: "stash snippet artifact log stack trace dump store code text reusable" },
  vault_timeline: { category: "memory", purpose: "Inspect recent note and fact changes.", keywords: "timeline history changes activity chronological recent versions" },
  vault_diff: { category: "memory", purpose: "Review note revision changes.", keywords: "diff revision compare change history restore rollback" },
  vault_path: { category: "graph", purpose: "Find a path between two notes.", keywords: "path chain connect two graph link relationship" },
  vault_related: { category: "graph", purpose: "Find related notes and optionally link them.", keywords: "related similar neighboring notes graph context recommendations link" },
  vault_projects: { category: "graph", purpose: "List projects, structure and scoped context.", keywords: "project list workspace tree map structure categories" },
  vault_merge: { category: "graph", purpose: "Preview or consolidate overlapping notes.", keywords: "merge consolidate dedup duplicate combine cleanup note" },
  vault_evolve: { category: "graph", purpose: "Inspect or evolve learned memory signals.", keywords: "learning synapses activation memory cognition decay retention reinforce" },
  vault_crawl: { category: "graph", purpose: "Traverse related memory with scoped depth and edge limits.", keywords: "crawl dfs bfs traverse multi hop graph discover explore" },
  vault_code: { category: "code", purpose: "Index and inspect commit-scoped code symbols, dependencies or history.", keywords: "code source repository github index commit sha ref branch grep dependency symbol history" },
  vault_workbench: { category: "code", purpose: "Inspect pinned source, share artifacts and media references.", keywords: "file read grep source commit repository github workbench artifact patch image media gif reference" },
  vault_trace: { category: "code", purpose: "Trace bounded code dependency paths.", keywords: "trace dependency import call graph transitive path source code" },
  vault_impact: { category: "code", purpose: "Inspect reverse dependencies, likely tests and change impact.", keywords: "impact dependency reverse change risk affected test source code" },
  vault_repo_summary: { category: "code", purpose: "Summarize indexed repo coverage and tree structure.", keywords: "repository repo overview summary map tree files indexed coverage commit" },
  vault_task: { category: "collaboration", purpose: "Manage project tasks and progress.", keywords: "task todo plan next progress done worker assignment" },
  vault_collab: { category: "collaboration", purpose: "Coordinate multi-agent leases, ownership and handoffs.", keywords: "swarm collaborate agent worker claim lease lock handoff conflict ownership atomic multifile fencing renew release" },
  vault_preflight: { category: "collaboration", purpose: "Check project and work scope before starting changes.", keywords: "preflight before edit conflict safety lease scope verify task" },
  vault_handoff_brief: { category: "collaboration", purpose: "Read compact coordination and handoff status.", keywords: "handoff agent worker progress resume transfer collaboration claims" },
  vault_verify: { category: "verification", purpose: "Audit freshness, drift and evidence-backed contradictions.", keywords: "verify audit stale freshness contradiction drift evidence review confidence" },
  vault_healthcheck: { category: "verification", purpose: "Inspect bounded vault health and readiness signals.", keywords: "health check diagnostic status readiness integrity stale audit" },
};

export interface ToolCatalogEntry {
  name: string;
  category: ToolCategory;
  purpose: string;
  description: string;
  readOnly: boolean;
  keywords: string;
}

function describeTool(name: string, tool: RegisteredTool): Tool {
  const input = normalizeObjectSchema(tool.inputSchema);
  const output = normalizeObjectSchema(tool.outputSchema);
  const definition: Tool = {
    name,
    title: tool.title,
    description: tool.description,
    inputSchema: input
      ? toJsonSchemaCompat(input, { strictUnions: true, pipeStrategy: "input" }) as Tool["inputSchema"]
      : { type: "object", properties: {} },
    annotations: tool.annotations,
    execution: tool.execution,
    _meta: tool._meta,
  };
  if (output) {
    definition.outputSchema = toJsonSchemaCompat(output, {
      strictUnions: true,
      pipeStrategy: "output",
    }) as Tool["outputSchema"];
  }
  return definition;
}

function catalogEntry(name: string, tool: RegisteredTool): ToolCatalogEntry {
  const hints = TOOL_HINTS[name];
  const description = tool.description ?? "";
  const firstLine = description.split("\n")[0] ?? "";
  return {
    name,
    category: CORE_TOOLS.has(name) ? "core" : hints?.category ?? "other",
    purpose: hints?.purpose ?? (firstLine.length > 100 ? `${firstLine.slice(0, 99)}…` : firstLine),
    description,
    readOnly: tool.annotations?.readOnlyHint === true,
    keywords: hints?.keywords ?? "",
  };
}

function pageId(category: ToolCategory, offset: number): string {
  return `${PAGE_PREFIX}:${category}:${offset}`;
}

const STOPWORDS = new Set([
  "a", "an", "the", "to", "from", "of", "for", "and", "or", "with", "i", "my", "me", "this", "that", "it", "is", "be", "on", "in", "into", "can", "how", "what", "which", "need", "please", "use", "do", "want", "get", "vault", "tool", "tools",
]);
function tokens(value: string): Set<string> {
  return new Set((value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((token) => !STOPWORDS.has(token))
    .map((token) => token.length > 4 && token.endsWith("s") ? token.slice(0, -1) : token));
}

/** High-specificity workflow phrases outweigh incidental shared words such
 * as "read", "code", or "stale". Keep these deterministic and scoped to
 * registered tools, not an unrestricted classifier or automatic execution. */
const INTENT_ROUTES: ReadonlyArray<{ tool: string; phrase: RegExp; score: number }> = [
  { tool: "vault_verify", phrase: /\b(?:contradict\w*|disprov\w*|false[ -]positive\w*|drifted (?:knowledge|notes?)|stale (?:facts?|knowledge|notes?)|evidence-backed (?:audit|verification))\b/i, score: 30 },
  { tool: "vault_verify", phrase: /\b(?:verify|audit|check)\b.{0,50}\b(?:truth|freshness|contradictions?|drift|stale (?:facts?|notes?))\b/i, score: 24 },
  { tool: "vault_trace", phrase: /\b(?:trace|follow|transitive|dependency path|import chain|call chain)\b.{0,55}\b(?:dependency|dependencies|imports?|importers?|code|path|chain|files?)\b/i, score: 23 },
  { tool: "vault_impact", phrase: /\b(?:impact|affected|reverse dependenc\w*|regression tests?|which tests?|test candidates?)\b.{0,45}\b(?:files?|code|change[ds]?|imports?|tests?|dependenc\w*)\b/i, score: 26 },
  { tool: "vault_batch", phrase: /\b(?:batch|combine|bundle|multiple|several)\b.{0,65}\b(?:reads?|lookups?|queries|search(?:es)?|tasks?|facts?|operations?)\b/i, score: 23 },
  { tool: "vault_batch", phrase: /\b(?:search|read|facts?|tasks?)\b.{0,65}\b(?:one (?:call|request|round.?trip)|single (?:call|request))\b/i, score: 23 },
  { tool: "vault_delta", phrase: /\b(?:changes?|updates?|changed|new|since|delta)\b.{0,45}\b(?:known revisions?|last read|previous check|since|unchanged notes?|cached revisions?)\b/i, score: 23 },
  { tool: "vault_delta", phrase: /\b(?:since (?:my |the )?(?:last|previous)|known revisions?)\b/i, score: 17 },
  { tool: "vault_preflight", phrase: /\b(?:preflight|before (?:editing|changing|starting)|check (?:coding|change) readiness)\b/i, score: 24 },
  { tool: "vault_context", phrase: /\b(?:task-focused|task context|context for (?:this|my|a) task|hydrate (?:a |my |the )?task)\b/i, score: 24 },
  { tool: "vault_handoff_brief", phrase: /\b(?:handoff (?:inbox|readiness|brief|status)|handoffs? (?:waiting|ready|assigned))\b/i, score: 24 },
];

// Both code tools support reverse traversal. These additional directional
// signals only apply to operational requests, not saved-knowledge retrieval.
const DIRECTION_ROUTES: typeof INTENT_ROUTES = [
  { tool: "vault_impact", phrase: /^\s*(?:(?:please|can you|could you|i want to|i need to)\s+)?(?:(?:find|list|show|identify|select|recommend|return|determine|what|which|give|suggest)\b.{0,90}\b)?(?:candidate\s+tests?|tests?\s+candidates?)\b/i, score: 48 },
  { tool: "vault_impact", phrase: /^\s*(?:(?:please|can you|could you)\s+)?(?:trace|follow)\b.{0,75}\b(?:and|then)\s+(?:list|find|identify|show|select|recommend|return)\s+(?:(?:the|all|relevant|likely)\s+){0,3}(?:candidate\s+tests?|tests?\s+candidates?)\b.{0,40}\b(?:chang\w*|modif\w*|edit\w*|patch|commit)\b/i, score: 58 },
  { tool: "vault_impact", phrase: /\b(?:direct|transitive|reverse|downstream)\s+(?:importers?|dependents?)\b.{0,60}\b(?:chang(?:e[sd]?|ing)|modif\w*|edit\w*|patch(?:es)?)\b/i, score: 40 },
  { tool: "vault_impact", phrase: /\b(?:chang(?:e[sd]?|ing)|modif\w*|edit\w*|patch(?:es)?)\b.{0,60}\b(?:direct|transitive|reverse|downstream)\s+(?:importers?|dependents?)\b/i, score: 40 },
  { tool: "vault_impact", phrase: /\b(?:imports?|depends?\s+on)\s+(?:(?:this|that|the|a|an)\s+)?(?:changed|modified|edited)\s+(?:files?|paths?|modules?|code|source)\b/i, score: 40 },
  { tool: "vault_impact", phrase: /\b(?:files?|modules?|tests?|importers?|dependents?)\b.{0,50}\b(?:affected|impacted)\b.{0,40}\b(?:chang\w*|commit|patch|edit\w*)\b/i, score: 40 },
  { tool: "vault_impact", phrase: /\b(?:affected|impacted)\s+(?:files?|modules?|tests?|importers?|dependents?)\b.{0,40}\b(?:chang\w*|commit|patch|edit\w*)\b/i, score: 40 },
  { tool: "vault_impact", phrase: /\b(?:chang(?:e[sd]?|ing)|modif\w*|edit\w*|commit|patch)\b.{0,50}\b(?:files?|modules?|tests?|importers?|dependents?)\b.{0,50}\b(?:affected|impacted)\b/i, score: 40 },
  { tool: "vault_impact", phrase: /\b(?:breaks?|fails?)\s+(?:if|when|after)\b.{0,45}\b(?:chang(?:e[sd]?|ing)|modif\w*|edit\w*)\b/i, score: 40 },
  { tool: "vault_trace", phrase: /\b(?:direct|transitive|reverse|downstream)\s+(?:importers?|dependents?)\b/i, score: 20 },
  { tool: "vault_trace", phrase: /\b(?:trace|follow)\b.{0,45}\b(?:direct|transitive|reverse|downstream)\s+(?:importers?|dependents?)\b/i, score: 44 },
  { tool: "vault_trace", phrase: /\b(?:trace|follow|find|show)\b.{0,70}\b(?:dependenc(?:y|ies)|imports?|calls?|code)\b.{0,30}\b(?:path|chain)\b.{0,60}\b(?:between|from)\b/i, score: 44 },
  { tool: "vault_trace", phrase: /\b(?:trace|follow|(?:find|show)(?=.{0,45}\b(?:path|chain)\b))\b(?=.{0,150}(?:\b(?:dependenc(?:y|ies)|imports?|importers?|call\s+(?:chain|graph|path)|code|modules?|symbols?|(?:source|test)\s+files?|between\s+(?:two|the two)\s+files?)\b|\.[cm]?[jt]sx?\b)).{0,75}\b(?:from\b.{1,65}\bto\b|between\b.{1,65}\band\b|between\s+(?:two|the two)\s+(?:source\s+|test\s+|code\s+)?(?:files?|modules?|symbols?))\b/i, score: 64 },
  { tool: "vault_path", phrase: /\b(?:path|chain)\s+(?:between|from)\b.{0,30}\bnotes?\b/i, score: 70 },
  { tool: "vault_impact", phrase: /\b(?:files?|modules?)\b.{0,30}\b(?:depends?\s+on|imports?)\b.{0,45}\b(?:changed|modified|edited)\b/i, score: 40 },
  { tool: "vault_impact", phrase: /\b(?:which|what|likely|relevant)\b.{0,35}\btests?\b.{0,40}\b(?:commit|patch|chang\w*|modif\w*|edit\w*)\b/i, score: 38 },
];

// A copied registered purpose/description is stronger evidence than shared
// terms. Normalize only whitespace, case and trailing sentence punctuation.
function normalizedIntentText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/gu, " ").replace(/[.!?]+$/u, "");
}
function describesToolExactly(entry: ToolCatalogEntry, normalized: string): boolean {
  if (!normalized) return false;
  const firstSentence = entry.description.split(/(?<=[.!?])\s+|\r?\n/u, 1)[0] ?? "";
  return [entry.purpose, entry.description, firstSentence].some((value) => normalizedIntentText(value) === normalized);
}

// A code-analysis term can also be the subject of explicit memory or text
// retrieval, verification or storage. In those cases preserve the prior
// lexical ranking; do not activate the new high-specificity code bonuses.
const TOPIC_LOOKUP = /^\s*(?:(?:please|can you|could you|i want to|i need to)\s+)?(?:search|find|read|look\s+up|query|list|review|inspect|verify|audit|check|show)\s+(?:(?:for|through|in|a|an|the|all|my|our|saved|existing|project|related|indexed|stale|current|written|documented|whether)\s+){0,6}(?:notes?|facts?|memory|knowledge|documentation|docs?|sections?)\b/i;
const TEXT_LOOKUP = /^\s*(?:(?:please|can you|could you)\s+)?(?:search|find|read|look\s+up|query)\b(?:.{0,80}\b(?:mentioned|documented|recorded|stored|written|listed|described|contained)\s+in\s+(?:\w+\s+){0,4}(?:notes?|facts?|memory|knowledge|documentation|docs?)\b|.{0,40}\b(?:indexed\s+|repository\s+|local\s+)?source\s+code\s+(?:for|mention\w*|contain\w*)\b)/i;
const SEARCH_LOCATION = /^\s*(?:(?:please|can you|could you)\s+)?(?:search|look\s+up|query)\b.{0,80}\bin\s+(?:\w+\s+){0,4}(?:notes?|facts?|memory|knowledge|documentation|docs?|source\s+code)\b/i;
const MEMORY_WRITE = /^\s*(?:(?:please|can you|could you|i want to)\s+)?(?:(?:stash|offload)\b|(?:save|write|create|append|store|update|patch|edit)\b.{0,90}\b(?:in|as|to|into)\s+(?:\w+\s+){0,4}(?:notes?|memory|knowledge|facts?)\b)/i;

/** Deterministic lexical intent ranking; never runs a tool, learns, or loads schemas. */
export function routeToolCatalog(entries: readonly ToolCatalogEntry[], opts: {
  intent?: string; category?: ToolCategory;
} = {}): ToolCatalogEntry[] {
  const scoped = entries.filter((entry) => !opts.category || entry.category === opts.category);
  const intent = opts.intent?.trim();
  if (!intent) return scoped;
  const exact = intent.toLowerCase();
  const query = tokens(intent);
  // "vault_tools" and its alias contain only stopwords. Exact registered
  // names must remain discoverable even when there are no lexical tokens.
  if (!query.size) return scoped.filter((entry) => exact === entry.name || `vault_${exact}` === entry.name);
  const normalized = normalizedIntentText(intent);
  const savedKnowledgeTopic = TOPIC_LOOKUP.test(intent) || TEXT_LOOKUP.test(intent)
    || SEARCH_LOCATION.test(intent) || MEMORY_WRITE.test(intent);
  const bonuses = new Map<string, number>();
  const routes = savedKnowledgeTopic ? INTENT_ROUTES : [...INTENT_ROUTES, ...DIRECTION_ROUTES];
  for (const route of routes) if (route.phrase.test(intent)) {
    bonuses.set(route.tool, Math.max(bonuses.get(route.tool) ?? 0, route.score));
  }
  const ranked = scoped.map((entry, order) => {
    const nameTokens = tokens(entry.name);
    const keywordTokens = tokens(entry.keywords);
    const descriptionTokens = tokens(`${entry.purpose} ${entry.description}`);
    let score = exact === entry.name || `vault_${exact}` === entry.name ? 1000
      : describesToolExactly(entry, normalized) ? 100 : (bonuses.get(entry.name) ?? 0);
    for (const word of query) {
      if (nameTokens.has(word)) score += 6;
      if (keywordTokens.has(word)) score += 3;
      if (descriptionTokens.has(word)) score += 1;
    }
    return { entry, score, order };
  });
  return ranked.filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .map((item) => item.entry);
}

/** Paginate discovery only. The SDK still validates and dispatches every tools/call. */
export class VaultMcpServer extends McpServer {
  private readonly catalog = new Map<string, RegisteredTool>();

  override registerTool: McpServer["registerTool"] = (name, config, callback) => {
    const tool = super.registerTool(name, config, callback);
    this.catalog.set(name, tool);
    return tool;
  };

  /** Cheap metadata only: do not convert every input schema for routing. */
  toolCatalog(): ToolCatalogEntry[] {
    const entries = Array.from(this.catalog, ([name, tool]) => tool.enabled ? catalogEntry(name, tool) : null)
      .filter((entry): entry is ToolCatalogEntry => entry !== null);
    // Keep catalog browsing deterministic and consistent with discovery groups.
    return entries.sort((a, b) => ALL_CATEGORIES.indexOf(a.category) - ALL_CATEGORIES.indexOf(b.category));
  }

  /** The tool owns its actual registered schema. Resolve one exact name only. */
  describeRegisteredTool(name: string): Tool | undefined {
    const tool = this.catalog.get(name);
    return tool?.enabled ? describeTool(name, tool) : undefined;
  }

  configureToolDiscovery(): void {
    // Clients without pagination support can use the SDK's original list handler.
    // Opt-in focused mode is for clients that can invoke tools by discovered
    // name rather than requiring every tool's schema in their initial list.
    // The full registered tool catalog and tools/call dispatch stay enabled.
    const profile = process.env.VAULT_TOOL_PROFILE;
    if (profile === "full") return;

    this.server.setRequestHandler(ListToolsRequestSchema, ({ params }) => {
      const cursor = params?.cursor;
      const catalog = this.toolCatalog();
      if (profile === "focused") {
        if (cursor !== undefined) throw new McpError(ErrorCode.InvalidParams, "Focused tool profile has no next page");
        return {
          tools: catalog.filter((entry) => entry.category === "core" || entry.category === "discovery")
            .flatMap((entry) => this.describeRegisteredTool(entry.name) ?? []),
        };
      }
      // Build only name pages up front. Converting schemas can be expensive;
      // convert only the seven core definitions or requested extension page.
      const pages = TOOL_CATEGORIES.flatMap((category) => {
        const names = catalog.filter((entry) => entry.category === category).map((entry) => entry.name);
        const groups = [] as Array<{ cursor: string; names: string[] }>;
        for (let offset = 0; offset < names.length; offset += MAX_EXTENSION_TOOLS) {
          groups.push({ cursor: pageId(category, offset), names: names.slice(offset, offset + MAX_EXTENSION_TOOLS) });
        }
        return groups;
      });
      if (cursor === undefined) {
        return {
          tools: catalog.filter((entry) => entry.category === "core")
            .flatMap((entry) => this.describeRegisteredTool(entry.name) ?? []),
          ...(pages.length ? { nextCursor: EXTENDED_CURSOR } : {}),
        };
      }
      const index = cursor === EXTENDED_CURSOR ? 0 : pages.findIndex((page) => page.cursor === cursor);
      if (index < 0 || !pages[index]) {
        throw new McpError(ErrorCode.InvalidParams, "Invalid tools/list cursor");
      }
      const next = pages[index + 1];
      return {
        tools: pages[index].names.flatMap((name) => this.describeRegisteredTool(name) ?? []),
        ...(next ? { nextCursor: next.cursor } : {}),
      };
    });
  }
}
