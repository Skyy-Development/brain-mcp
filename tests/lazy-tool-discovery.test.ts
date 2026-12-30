import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { estimateTokens } from "../src/core/tokens.js";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { startHttpMcpServer } from "../src/mcp/http.js";
import { VaultMcpServer } from "../src/mcp/discovery.js";
import { VaultEngine } from "../src/store/engine.js";

function tempEngine() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-lazy-tools-"));
  const engine = new VaultEngine(root);
  engine.init();
  return { engine, cleanup: () => { engine.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

async function connect(engine: VaultEngine) {
  const server = createVaultMcpServer(engine) as VaultMcpServer;
  const client = new Client({ name: "tool-router-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { client, server, close: async () => { await client.close(); await server.close(); } };
}

function jsonResult(result: unknown, budget: number): Record<string, unknown> {
  expect(result).not.toBeNull();
  const r = result as { isError?: boolean; content?: Array<{ type: string; text?: string }>; structuredContent?: Record<string, unknown> };
  expect(r.isError).not.toBe(true);
  expect(r.content).toHaveLength(1);
  const raw = r.content?.[0]?.text ?? "";
  expect(estimateTokens(raw)).toBeLessThanOrEqual(budget);
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  expect(r.structuredContent).toEqual(parsed);
  expect(parsed.tokensServed).toBe(estimateTokens(raw));
  return parsed;
}

async function allPages(client: Client) {
  const pages = [] as Array<{ tools: Tool[]; nextCursor?: string }>;
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    pages.push(page);
    cursor = page.nextCursor;
    if (cursor) {
      expect(cursors.has(cursor)).toBe(false);
      cursors.add(cursor);
    }
  } while (cursor);
  return pages;
}

describe("compact, category-aware tool discovery", () => {
  it("retains the seven original tools, uses bounded category pages and accepts the legacy portable cursor", async () => {
    vi.stubEnv("VAULT_TOOL_PROFILE", "");
    const { engine, cleanup } = tempEngine();
    const { client, server, close } = await connect(engine);
    const second = await connect(engine);
    try {
      const spy = vi.spyOn(server, "describeRegisteredTool");
      const first = await client.listTools();
      expect(first.tools.map((tool) => tool.name)).toEqual([
        "vault_brief", "vault_search", "vault_read", "vault_write", "vault_patch", "vault_graph", "vault_maintain",
      ]);
      expect(spy).toHaveBeenCalledTimes(7);
      expect(first.nextCursor).toBe("vault-extensions-v1");
      const routerPage = await second.client.listTools({ cursor: first.nextCursor });
      expect(routerPage.tools.map((tool) => tool.name)).toEqual(["vault_tools", "vault_tool_help"]);
      expect(await client.listTools({ cursor: first.nextCursor })).toEqual(routerPage);
      await expect(client.listTools({ cursor: "vault-extensions-v2:code:1" })).rejects.toMatchObject({ code: -32602 });
      await expect(second.client.listTools({ cursor: "vault-extensions-v2:unknown:0" })).rejects.toMatchObject({ code: -32602 });

      const pages = await allPages(client);
      const tools = pages.flatMap((page) => page.tools);
      expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length);
      expect(tools.length).toBe(server.toolCatalog().length);
      for (const page of pages.slice(1)) {
        expect(page.tools.length).toBeGreaterThan(0);
        expect(page.tools.length).toBeLessThanOrEqual(5);
        const cats = new Set(page.tools.map((tool) => server.toolCatalog().find((entry) => entry.name === tool.name)?.category));
        expect(cats.size).toBe(1);
      }
      const metrics = pages.map((p, index) => {
        const raw = JSON.stringify(p.tools);
        return { page: index + 1, tools: p.tools.length, bytes: Buffer.byteLength(raw), estimatedTokens: estimateTokens(raw) };
      });
      console.log("TOOL_DISCOVERY_PAGES " + JSON.stringify(metrics));
      const allRaw = JSON.stringify(tools);
      console.log("TOOL_DISCOVERY_ALL " + JSON.stringify({ tools: tools.length, bytes: Buffer.byteLength(allRaw), estimatedTokens: estimateTokens(allRaw) }));
    } finally { await second.close(); await close(); cleanup(); vi.unstubAllEnvs(); }
  });

  it("offers an opt-in focused advertisement while keeping every named extension callable", async () => {
    vi.stubEnv("VAULT_TOOL_PROFILE", "focused");
    const { engine, cleanup } = tempEngine();
    const { client, server, close } = await connect(engine);
    try {
      const focused = await client.listTools();
      const names = focused.tools.map((tool) => tool.name);
      expect(names).toEqual([
        "vault_brief", "vault_search", "vault_read", "vault_write", "vault_patch", "vault_graph", "vault_maintain",
        "vault_tools", "vault_tool_help",
      ]);
      expect(focused.nextCursor).toBeUndefined();
      await expect(client.listTools({ cursor: "vault-extensions-v1" })).rejects.toMatchObject({ code: -32602 });
      expect(server.toolCatalog().length).toBeGreaterThan(names.length);
      // A raw MCP client may call an extension by name without seeing its schema in tools/list.
      const route = jsonResult(await client.callTool({ name: "vault_tools", arguments: { intent: "vault_task", max_tokens: 300 } }), 300);
      expect((route.items as Array<{ name: string }>)[0]?.name).toBe("vault_task");
      const help = jsonResult(await client.callTool({ name: "vault_tool_help", arguments: { name: "vault_task", argument: "action", max_tokens: 400 } }), 400);
      expect(help).toMatchObject({ status: "ok", argument: "action" });
      const hidden = await client.callTool({ name: "vault_task", arguments: { action: "next" } });
      expect(hidden.isError).not.toBe(true);
      expect(hidden.content).toMatchObject([{ type: "text", text: expect.stringContaining("NEXT_TASKS") }]);
      const all = server.toolCatalog().flatMap(({ name }) => server.describeRegisteredTool(name) ?? []);
      const focusedRaw = JSON.stringify(focused.tools), allRaw = JSON.stringify(all);
      expect(Buffer.byteLength(focusedRaw)).toBeLessThan(Buffer.byteLength(allRaw));
      console.log("TOOL_DISCOVERY_FOCUSED " + JSON.stringify({
        focused: { tools: focused.tools.length, bytes: Buffer.byteLength(focusedRaw), estimatedTokens: estimateTokens(focusedRaw) },
        full: { tools: all.length, bytes: Buffer.byteLength(allRaw), estimatedTokens: estimateTokens(allRaw) },
      }));
    } finally { await close(); cleanup(); vi.unstubAllEnvs(); }
  });

  it("routes intent or category without loading any tool schema, distinguishes no matches, and budgets whole list entries", async () => {
    const { engine, cleanup } = tempEngine();
    const { client, server, close } = await connect(engine);
    try {
      const spy = vi.spyOn(server, "describeRegisteredTool");
      const route = jsonResult(await client.callTool({ name: "vault_tools", arguments: { intent: "find historical repository source file commit SHA", category: "code", limit: 3, max_tokens: 350 } }), 350);
      const suggestions = route.items as Array<{ name: string; category: string }>;
      expect(suggestions.length).toBeGreaterThan(0);
      expect(suggestions.every((item) => item.category === "code")).toBe(true);
      expect(suggestions.map((item) => item.name)).toContain("vault_workbench");
      expect(spy).not.toHaveBeenCalled();
      const exact = jsonResult(await client.callTool({ name: "vault_tools", arguments: { intent: "vault_collab", max_tokens: 350 } }), 350);
      expect(exact.items).toMatchObject([{ name: "vault_collab" }]);
      const empty = jsonResult(await client.callTool({ name: "vault_tools", arguments: { intent: "zzxqvague123nomatch", max_tokens: 150 } }), 150);
      expect(empty).toMatchObject({ status: "no_match", total: 0, items: [], truncated: false });
      const intentFixtures = [
        ["attach a GIF reference image to a note", "vault_workbench"],
        ["claim atomic multifile lease and handoff", "vault_collab"],
        ["verify stale evidence contradiction", "vault_verify"],
        ["trace transitive dependency paths", "vault_trace"],
        ["impact reverse dependencies affected tests", "vault_impact"],
        ["task-focused context bundle strict token budget", "vault_context"],
        ["detect contradictions and stale facts in memory before changing project notes", "vault_verify"],
        ["trace the transitive import chain between two source files", "vault_trace"],
        ["find which regression tests are affected by changed files", "vault_impact"],
        ["combine search, read, facts and tasks in one request", "vault_batch"],
        ["return changed notes since my last read and known revisions", "vault_delta"],
        ["handoff inbox and readiness for an agent", "vault_handoff_brief"],
      ] as const;
      let correctFirst = 0;
      const intentResults: Array<{ target: string; first: string | undefined }> = [];
      for (const [intent, target] of intentFixtures) {
        expect(server.toolCatalog().some((entry) => entry.name === target)).toBe(true);
        const routed = jsonResult(await client.callTool({ name: "vault_tools", arguments: { intent, limit: 3, max_tokens: 400 } }), 400);
        const routedNames = (routed.items as Array<{ name: string }>).map((item) => item.name);
        expect(routedNames).toContain(target);
        if (routedNames[0] === target) correctFirst++;
        intentResults.push({ target, first: routedNames[0] });
      }
      console.log("TOOL_INTENT_FIXTURES " + JSON.stringify({ top1: correctFirst, tested: intentFixtures.length, results: intentResults }));
      expect(correctFirst).toBe(intentFixtures.length);
      const categories = jsonResult(await client.callTool({ name: "vault_tools", arguments: { max_tokens: 600 } }), 600);
      expect(categories).toMatchObject({ mode: "categories", availableTools: server.toolCatalog().length });
      expect((categories.items as Array<{ category: string }>).map((item) => item.category)).toContain("discovery");
      let offset = 0;
      const names = new Set<string>();
      for (let i = 0; i < 10; i++) {
        const page = jsonResult(await client.callTool({ name: "vault_tools", arguments: { category: "memory", limit: 2, offset, max_tokens: 250 } }), 250);
        for (const item of page.items as Array<{ name: string }>) { expect(names.has(item.name)).toBe(false); names.add(item.name); }
        if (typeof page.nextOffset !== "number") break;
        expect(page.nextOffset).toBeGreaterThan(offset);
        offset = page.nextOffset;
      }
      expect(names.size).toBe(server.toolCatalog().filter((item) => item.category === "memory").length);
      // Tiny budgets must not overrun or leave a non-advancing continuation.
      const tiny = jsonResult(await client.callTool({ name: "vault_tools", arguments: { category: "core", max_tokens: 150 } }), 150);
      if (typeof tiny.nextOffset === "number") expect(tiny.nextOffset).toBeGreaterThan(0);
      console.log("TOOL_INTENT_ROUTE " + JSON.stringify({ bytes: Buffer.byteLength(JSON.stringify(route)), estimatedTokens: estimateTokens(JSON.stringify(route)), returned: route.returned }));
    } finally { await close(); cleanup(); }
  });

  it("separates reverse traversal, change impact, candidate tests and note paths at the live discovery budget", async () => {
    const { engine, cleanup } = tempEngine();
    const { client, close } = await connect(engine);
    try {
      const fixtures = [
        ["Find transitive importers and candidate test files for changed paths", "vault_impact"],
        ["Find candidate tests for changed modules", "vault_impact"],
        ["Show test candidates for a patch", "vault_impact"],
        ["List reverse dependents of changed files", "vault_impact"],
        ["Find transitive importers of modified source files", "vault_impact"],
        ["Find dependencies that import this changed module", "vault_impact"],
        ["What breaks if I change a renderer module?", "vault_impact"],
        ["Given changed paths, which files and tests are impacted?", "vault_impact"],
        ["Which files and tests are affected by my patch?", "vault_impact"],
        ["Search notes mentioning candidate tests", "vault_search"],
        ["Verify stale facts concerning candidate tests", "vault_verify"],
        ["Read the note about reverse dependents of changed files", "vault_read"],
        ["Search my notes for candidate tests", "vault_search"],
        ["Read the note about candidate test files", "vault_read"],
        ["Search documented notes about what breaks if I edit render.js", "vault_search"],
        ["Save my candidate tests in a new note", "vault_write"],
        ["Verify whether our note about candidate tests is stale", "vault_verify"],
        ["Search project notes for reverse importers of an edited path", "vault_search"],
        ["Stash a list of candidate tests", "vault_stash"],
        ["Search for candidate tests in documentation", "vault_search"],
        ["Trace candidate test file imports between two files", "vault_trace"],
        ["Trace a path from one candidate test file to another", "vault_trace"],
        ["Trace dependencies from src/foo.js to candidate test files", "vault_trace"],
        ["Trace the path from renderer.js to timing.js and include candidate tests if known", "vault_trace"],
        ["Trace transitive importers and list candidate tests for changed files", "vault_impact"],
        ["Trace transitive importers, no candidate tests", "vault_trace"],
        ["Find candidate tests mentioned in a note", "vault_search"],
        ["Find a note about candidate tests", "vault_search"],
        ["Read the section describing candidate test files", "vault_read"],
        ["Trace dependencies from renderer to cinematic-director and note candidate tests", "vault_trace"],
        ["Trace the history of note changes from revision one to revision two", "vault_diff"],
        ["Follow a handoff from agent A to agent B", "vault_handoff_brief"],
        ["Trace a verification problem from stale fact to note", "vault_verify"],
        ["Trace a stack trace from the log to an artifact and stash it", "vault_stash"],
        ["Read recorded candidate tests in a note", "vault_read"],
        ["Verify the claim that these candidate tests are relevant", "vault_verify"],
        ["Read the project overview and candidate tests in one call", "vault_batch"],
        ["Batch search notes, candidate tests, and facts", "vault_batch"],
        ["Create a note describing candidate tests", "vault_write"],
        ["Update the candidate tests section of a note", "vault_patch"],
        ["Find a path from renderer.js to timing.js and include candidate tests", "vault_trace"],
        ["Show a path from renderer.js to timing.js and include candidate tests", "vault_trace"],
        ["What files depend on the files I changed?", "vault_impact"],
        ["Which tests are relevant to this patch?", "vault_impact"],
        ["Trace reverse dependencies chain from src/a.ts to tests/x.ts", "vault_trace"],
        ["Which tests should I rerun after editing the renderer?", "vault_impact"],
        ["Trace transitive importers of src/services/renderer.js", "vault_trace"],
        ["Trace dependencies of a changed file", "vault_trace"],
        ["Trace transitive imports from renderer to cinematic-director", "vault_trace"],
        ["Trace a dependency path from renderer to the AI timing implementation", "vault_trace"],
        ["Trace the transitive import chain between two source files", "vault_trace"],
        ["Trace a path between project notes", "vault_path"],
        ["Find a path between two notes about rendering", "vault_path"],
        ["vault_tools", "vault_tools"],
        ["TOOLS", "vault_tools"],
      ] as const;
      const results: Array<{ intent: string; expected: string; actual: string | undefined }> = [];
      for (const [intent, expected] of fixtures) {
        const route = jsonResult(await client.callTool({ name: "vault_tools", arguments: { intent, limit: 3, max_tokens: 250 } }), 250);
        const actual = (route.items as Array<{ name: string }>)[0]?.name;
        results.push({ intent, expected, actual });
      }
      console.log("TOOL_DIRECTIONAL_INTENT_FIXTURES " + JSON.stringify({ top1: results.filter((r) => r.actual === r.expected).length, tested: results.length, results }));
      expect(results.filter((r) => r.actual !== r.expected)).toEqual([]);
      // Direction alone is an ambiguous trace/impact request, but must surface
      // a code-analysis tool rather than unrelated note/project browsing.
      const reverse = jsonResult(await client.callTool({ name: "vault_tools", arguments: { intent: "List downstream importers of src/services/renderer.js", limit: 3, max_tokens: 250 } }), 250);
      expect(["vault_trace", "vault_impact"]).toContain((reverse.items as Array<{ name: string }>)[0]?.name);
      const scopedAlias = jsonResult(await client.callTool({ name: "vault_tools", arguments: { intent: "vault_tools", category: "code", limit: 3, max_tokens: 250 } }), 250);
      expect(scopedAlias).toMatchObject({ status: "no_match", total: 0 });
      const ambiguous = jsonResult(await client.callTool({ name: "vault_tools", arguments: { intent: "and or the", limit: 3, max_tokens: 250 } }), 250);
      expect(ambiguous).toMatchObject({ status: "no_match", total: 0 });
    } finally { await close(); cleanup(); }
  });

  it("routes every exact registered name, purpose and first-sentence description before incidental terms", async () => {
    const { engine, cleanup } = tempEngine();
    const { client, server, close } = await connect(engine);
    try {
      const catalog = server.toolCatalog();
      const fixtures = catalog.flatMap((entry) => [entry.name, entry.purpose, entry.description.split(/(?<=[.!?])\s+|\r?\n/u, 1)[0] ?? ""].map((intent) => ({ intent, expected: entry.name })));
      const results: Array<{ intent: string; expected: string; actual: string | undefined }> = [];
      for (const { intent, expected } of fixtures) {
        expect(intent.length).toBeGreaterThan(0);
        expect(intent.length).toBeLessThanOrEqual(400);
        const route = jsonResult(await client.callTool({ name: "vault_tools", arguments: { intent: ` ${intent.toUpperCase()} `, limit: 3, max_tokens: 250 } }), 250);
        const actual = (route.items as Array<{ name: string }>)[0]?.name;
        results.push({ intent, expected, actual });
      }
      console.log("TOOL_REGISTERED_INTENT_FIXTURES " + JSON.stringify({ top1: results.filter((r) => r.actual === r.expected).length, tested: results.length }));
      expect(results.filter((r) => r.actual !== r.expected)).toEqual([]);
    } finally { await close(); cleanup(); }
  });

  it("returns exact registered schema for one tool and one nested argument; never presents a partial schema", async () => {
    const { engine, cleanup } = tempEngine();
    const { client, server, close } = await connect(engine);
    try {
      const spy = vi.spyOn(server, "describeRegisteredTool");
      const args = jsonResult(await client.callTool({ name: "vault_tool_help", arguments: { name: "workbench", limit: 6, max_tokens: 300 } }), 300);
      expect(args).toMatchObject({ tool: "vault_workbench", mode: "args" });
      expect((args.items as unknown[])[0]).toMatchObject({ name: "action", required: true });
      expect(spy).toHaveBeenCalledTimes(1);
      const full = jsonResult(await client.callTool({ name: "vault_tool_help", arguments: { name: "vault_read", mode: "schema", max_tokens: 3000 } }), 3000);
      expect(full).toMatchObject({ status: "ok", truncated: false, tool: "vault_read", schema: server.describeRegisteredTool("vault_read")!.inputSchema });
      const param = jsonResult(await client.callTool({ name: "vault_tool_help", arguments: { name: "vault_read", argument: "known_revs", max_tokens: 900 } }), 900);
      expect(param).toMatchObject({ required: false, argument: "known_revs", schema: server.describeRegisteredTool("vault_read")!.inputSchema.properties?.known_revs });
      const tooSmall = jsonResult(await client.callTool({ name: "vault_tool_help", arguments: { name: "vault_workbench", mode: "schema", max_tokens: 150 } }), 150);
      expect(tooSmall).toMatchObject({ truncated: true, status: "partial", stopReason: "token_budget_exhausted" });
      expect(tooSmall).not.toHaveProperty("schema");
      const noArg = jsonResult(await client.callTool({ name: "vault_tool_help", arguments: { name: "vault_code", argument: "__proto__", max_tokens: 150 } }), 150);
      expect(noArg).toMatchObject({ status: "not_found" });
      const missing = jsonResult(await client.callTool({ name: "vault_tool_help", arguments: { name: "vault_no_such_tool", max_tokens: 150 } }), 150);
      expect(missing).toMatchObject({ status: "not_found" });
      console.log("TOOL_TARGETED_HELP " + JSON.stringify({ bytes: Buffer.byteLength(JSON.stringify(full)), estimatedTokens: estimateTokens(JSON.stringify(full)) }));
      const extension = jsonResult(await client.callTool({ name: "vault_tool_help", arguments: { name: "vault_workbench", mode: "schema", max_tokens: 3000 } }), 3000);
      expect(extension).toMatchObject({ status: "ok", schema: server.describeRegisteredTool("vault_workbench")!.inputSchema });
      console.log("TOOL_EXTENSION_HELP " + JSON.stringify({ bytes: Buffer.byteLength(JSON.stringify(extension)), estimatedTokens: estimateTokens(JSON.stringify(extension)) }));
    } finally { await close(); cleanup(); }
  });

  it("uses the same deterministic cursor across separate stateless HTTP client requests", async () => {
    vi.stubEnv("VAULT_TOOL_PROFILE", "");
    const { engine, cleanup } = tempEngine();
    const handle = await startHttpMcpServer(engine, { host: "127.0.0.1", port: 0, watch: false, auth: { apiKey: "fixture-tool-key" } });
    const a = new Client({ name: "cursor-a", version: "1" });
    const b = new Client({ name: "cursor-b", version: "1" });
    try {
      for (const client of [a, b]) await client.connect(new StreamableHTTPClientTransport(new URL(handle.url), { requestInit: { headers: { Authorization: "Bearer fixture-tool-key" } } }));
      const first = await a.listTools();
      const next = await b.listTools({ cursor: first.nextCursor });
      expect(next.tools.map((tool) => tool.name)).toEqual(["vault_tools", "vault_tool_help"]);
      expect(await a.listTools({ cursor: next.nextCursor })).toEqual(await b.listTools({ cursor: next.nextCursor }));
      const route = jsonResult(await b.callTool({ name: "vault_tools", arguments: { category: "discovery", max_tokens: 250 } }), 250);
      expect(route.items).toMatchObject([{ name: "vault_tools" }, { name: "vault_tool_help" }]);
    } finally { await a.close(); await b.close(); await handle.close(); cleanup(); vi.unstubAllEnvs(); }
  });
});
