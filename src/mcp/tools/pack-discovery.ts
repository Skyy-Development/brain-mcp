import { z } from "zod";
import { estimateTokens } from "../../core/tokens.js";
import { TOOL_CATEGORIES, VaultMcpServer, routeToolCatalog, type ToolCategory } from "../discovery.js";
import type { ToolPackContext, ToolTextResult } from "./shared.js";

type JsonRecord = Record<string, unknown>;
const categories = ["core", ...TOOL_CATEGORIES] as const;

function payloadFits(payload: JsonRecord, budget: number): boolean {
  // Reserve the largest possible budget counters. runLogged will reconcile
  // the exact serialized-envelope estimate; no item or schema is cut in half.
  return estimateTokens(JSON.stringify({
    ...payload,
    tokensServed: budget,
    budget: { requestedTokens: budget, servedTokens: budget, remainingTokens: budget },
  })) <= budget;
}

function reply(payload: JsonRecord): ToolTextResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
}

interface PageOptions {
  offset: number;
  limit: number;
  budget: number;
}

/** Incrementally fit whole entries, with a portable next offset and explicit reason. */
function compactPage(base: JsonRecord, items: JsonRecord[], opts: PageOptions): JsonRecord {
  const { offset, limit, budget } = opts;
  const total = items.length;
  const start = Math.min(total, offset);
  const page = items.slice(start, start + limit);
  const create = (count: number, reason: "complete" | "limit_reached" | "token_budget_exhausted") => {
    const next = start + count;
    const more = next < total;
    return {
      ...base,
      status: total === 0 || start === total ? "no_match" : count === 0 && more ? "partial" : "ok",
      total,
      returned: count,
      items: page.slice(0, count),
      truncated: more,
      stopReason: total === 0 || start === total ? "no_match" : reason,
      ...(more && count > 0 ? { nextOffset: next } : more ? { retryOffset: start, next: "Raise max_tokens." } : {}),
    };
  };
  // Single whole-item trimming loop; count small by schema bound.
  for (let count = page.length; count >= 0; count--) {
    const hasMore = start + count < total;
    const reason = count < page.length ? "token_budget_exhausted" : hasMore ? "limit_reached" : "complete";
    const value = create(count, reason);
    if (payloadFits(value, budget)) return value;
  }
  // Keep the essentials even if optional header metadata is too large.
  return create(0, "token_budget_exhausted");
}

function shortType(schema: JsonRecord): string {
  if (schema.type === "array") {
    const element = schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)
      ? schema.items as JsonRecord : undefined;
    return element ? `${typeof element.type === "string" ? element.type : "value"}[]` : "array";
  }
  return typeof schema.type === "string" ? schema.type : "value";
}

function summarizeArgument(name: string, schema: JsonRecord, required: Set<string>): JsonRecord {
  const enums = Array.isArray(schema.enum) ? schema.enum : undefined;
  return {
    name,
    type: shortType(schema),
    required: required.has(name),
    ...(enums && JSON.stringify(enums).length <= 120 ? { enum: enums } : enums ? { enumCount: enums.length } : {}),
  };
}

// A property schema can reuse another part of its registered root through a
// local JSON Schema pointer. Preserve the exact property and provide those
// referenced definitions, without dereferencing any external URL.
function localReferences(root: unknown, selected: unknown): JsonRecord | undefined {
  const pending: unknown[] = [selected];
  const refs = new Set<string>();
  const definitions: JsonRecord = Object.create(null) as JsonRecord;
  const unresolved: string[] = [];
  const getPointer = (ptr: string): unknown => {
    if (ptr === "#") return root;
    if (!ptr.startsWith("#/")) return undefined;
    let target: unknown = root;
    try {
      for (const step of decodeURIComponent(ptr.slice(2)).split("/")) {
        const key = step.replace(/~1/g, "/").replace(/~0/g, "~");
        if (!target || typeof target !== "object" || !Object.hasOwn(target, key)) return undefined;
        target = (target as JsonRecord)[key];
      }
      return target;
    } catch { return undefined; }
  };
  let visited = 0;
  while (pending.length && visited < 5000 && refs.size < 24) {
    const value = pending.pop();
    visited++;
    if (!value || typeof value !== "object") continue;
    const record = value as JsonRecord;
    const ref = record.$ref;
    if (typeof ref === "string" && !refs.has(ref)) {
      refs.add(ref);
      const target = getPointer(ref);
      if (target === undefined) unresolved.push(ref);
      else {
        definitions[ref] = target;
        pending.push(target);
      }
    }
    pending.push(...Object.values(record));
  }
  if (!refs.size && !pending.length) return undefined;
  return {
    referenceRoot: "registered inputSchema",
    schemaReferences: definitions,
    ...(unresolved.length ? { unresolvedReferences: unresolved } : {}),
    ...(pending.length ? { referencesTruncated: true } : {}),
  };
}

/** Tool discovery does no vault scanning, code lookup, learning, or dispatch. */
export function registerDiscoveryToolPack(ctx: ToolPackContext): void {
  const { server, readOnly, runLogged } = ctx;
  if (!(server instanceof VaultMcpServer)) {
    throw new Error("Discovery tools require VaultMcpServer's registered-tool catalog.");
  }

  server.registerTool(
    "vault_tools",
    {
      description: "Find the right Brain tool by intent or category. Compact names/purposes only; use vault_tool_help for exact arguments. No tool execution.",
      inputSchema: {
        intent: z.string().trim().min(1).max(400).optional(),
        category: z.enum(categories).optional(),
        offset: z.number().int().min(0).max(1000).optional(),
        limit: z.number().int().min(1).max(20).optional(),
        max_tokens: z.number().int().min(150).max(2000).optional(),
      },
      annotations: readOnly,
    },
    async (args) => {
      const budget = args.max_tokens ?? 450;
      return runLogged("vault_tools", args.category ? `category=${args.category}` : args.intent ? "route intent" : "catalog categories", () => {
        const entries = server.toolCatalog();
        const base = { provenance: { tool: "vault_tools" } };
        if (!args.intent && !args.category) {
          const counts = new Map<ToolCategory, number>();
          for (const entry of entries) counts.set(entry.category, (counts.get(entry.category) ?? 0) + 1);
          const items = categories.flatMap((category) => {
            const count = counts.get(category);
            return count ? [{ category, count }] : [];
          });
          return reply(compactPage({ ...base, mode: "categories", availableTools: entries.length }, items,
            { offset: args.offset ?? 0, limit: args.limit ?? 12, budget }));
        }
        const matches = routeToolCatalog(entries, { intent: args.intent, category: args.category });
        const items = matches.map(({ name, category, purpose, readOnly }) => ({ name, category, purpose, readOnly }));
        return reply(compactPage({ ...base, mode: "tools", ...(args.category ? { category: args.category } : {}) }, items,
          { offset: args.offset ?? 0, limit: args.limit ?? 6, budget }));
      }, { budget, jsonOnly: true });
    },
  );

  server.registerTool(
    "vault_tool_help",
    {
      description: "Inspect one registered tool: compact argument list, exact full input schema, or exact schema of a single argument. Budgeted; never invokes the tool.",
      inputSchema: {
        name: z.string().trim().min(1).max(100),
        mode: z.enum(["args", "schema"]).optional(),
        argument: z.string().trim().min(1).max(100).optional(),
        offset: z.number().int().min(0).max(1000).optional(),
        limit: z.number().int().min(1).max(80).optional(),
        max_tokens: z.number().int().min(150).max(6000).optional(),
      },
      annotations: readOnly,
    },
    async (args) => {
      const budget = args.max_tokens ?? 700;
      return runLogged("vault_tool_help", "registered schema lookup", () => {
        const normalized = args.name.toLowerCase();
        const name = normalized.startsWith("vault_") ? normalized : `vault_${normalized}`;
        const base = { provenance: { tool: "vault_tool_help" }, tool: name };
        const definition = server.describeRegisteredTool(name);
        if (!definition) return reply({ ...base, status: "not_found", stopReason: "no_match", truncated: false });
        const required = new Set(definition.inputSchema.required ?? []);
        const properties = definition.inputSchema.properties ?? {};
        const entry = server.toolCatalog().find((item) => item.name === name);
        const metadata = { ...base, category: entry?.category ?? "other", readOnly: entry?.readOnly ?? false };

        if (args.argument || args.mode === "schema") {
          const selected = args.argument ? properties[args.argument] : definition.inputSchema;
          if (selected === undefined || (args.argument && !Object.hasOwn(properties, args.argument))) {
            return reply({ ...base, argument: args.argument, status: "not_found", stopReason: "no_match", truncated: false });
          }
          const references = args.argument ? localReferences(definition.inputSchema, selected) : undefined;
          const incompleteReferences = Boolean(references?.referencesTruncated || references?.unresolvedReferences);
          const exact = {
            ...metadata,
            mode: args.argument ? "argument" : "schema",
            ...(args.argument ? { argument: args.argument, required: required.has(args.argument) } : {}),
            schema: selected,
            ...references,
            status: incompleteReferences ? "partial" : "ok",
            truncated: incompleteReferences,
            stopReason: incompleteReferences ? "incomplete_references" : "complete",
          };
          if (payloadFits(exact, budget)) return reply(exact);
          // Never emit an incomplete JSON Schema as though it were complete.
          const schemaTokens = estimateTokens(JSON.stringify({ ...exact, tokensServed: budget,
            budget: { requestedTokens: budget, servedTokens: budget, remainingTokens: budget } }));
          return reply({
            ...base,
            mode: args.argument ? "argument" : "schema",
            ...(args.argument ? { argument: args.argument } : {}),
            status: "partial", truncated: true, stopReason: "token_budget_exhausted",
            estimatedSchemaTokens: schemaTokens,
            next: args.argument ? "Raise max_tokens." : "Use mode=args or select argument.",
          });
        }

        // Required fields first. Summaries are only a guide; exact schemas for
        // nested constraints are retrievable via the argument selector.
        const argsList = Object.entries(properties)
          .sort(([a], [b]) => Number(required.has(b)) - Number(required.has(a)))
          .map(([name, schema]) => summarizeArgument(name, schema && typeof schema === "object" ? schema as JsonRecord : {}, required));
        return reply(compactPage({ ...metadata, mode: "args" }, argsList,
          { offset: args.offset ?? 0, limit: args.limit ?? 24, budget }));
      }, { budget, jsonOnly: true });
    },
  );
}
