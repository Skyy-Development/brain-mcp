import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { estimateTokens } from "../src/core/tokens.js";
import { fitJsonToBudget } from "../src/mcp/results.js";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { VaultEngine } from "../src/store/engine.js";

async function withClient(run: (engine: VaultEngine, client: Client) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brain-hard-budget-"));
  const engine = new VaultEngine(root);
  engine.init();
  const server = createVaultMcpServer(engine);
  const client = new Client({ name: "hard-budget-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(ct), server.connect(st)]);
    await run(engine, client);
  } finally {
    await client.close();
    await server.close();
    engine.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function jsonResult(result: unknown, budget: number): Record<string, any> {
  const res = result as { content?: unknown; structuredContent?: unknown };
  const text = (res.content as Array<{ text: string }>)[0]!.text;
  const parsed = JSON.parse(text);
  expect(text).not.toContain("\n");
  expect(parsed).toEqual(res.structuredContent);
  const tokens = estimateTokens(text);
  expect(tokens).toBeLessThanOrEqual(budget);
  expect(parsed.tokensServed).toBe(tokens);
  expect(parsed.budget).toEqual({ requestedTokens: budget, servedTokens: tokens, remainingTokens: budget - tokens });
  return parsed;
}

describe("Complete JSON envelope budget and selector status", () => {
  it("preserves checkpoint identity at 150 and 250 tokens even with verbose facts/omitted IDs", async () => {
    await withClient(async (engine, client) => {
      const project = "verseflow-contract-fixture";
      const fullSha = "6fced556236a0b704106c8a754a54374c374b186";
      const cp = engine.write({
        id: "chk-current-repository-and-release-checkpoint",
        title: "Current repository and release checkpoint",
        project, type: "checkpoint", force: true,
        tldr: `Main ${fullSha.slice(0, 7)} verified; worker published and native deployment unverified.`,
        body: `## Current\nlast_reviewed_main: ${fullSha}\n` + "pending deployment ".repeat(120),
      });
      for (let i = 0; i < 10; i++) {
        const note = engine.write({
          id: `con-verbose-project-memory-retrieval-integration-${i}`,
          title: `Project memory integration ${i}`,
          project, type: i === 0 ? "project" : "concept", force: true,
          body: "## Details\n" + `Versioned integration evidence ${i}. `.repeat(50),
        });
        engine.addFact({ project, entity: `Constraint ${i}`, fact: "Preserve deployment and QA evidence. " + i, sourceNote: note.id });
      }
      for (const budget of [150, 180, 250, 500, 1000]) {
        const res = await client.callTool({
          name: "vault_brief", arguments: { project, budget_tokens: budget, format: "json", learn: false },
        });
        const parsed = jsonResult(res, budget);
        expect(parsed.status).not.toBe("no_match");
        expect(parsed.checkpoint).toMatchObject({ id: cp.id, rev: 1, commitSha: fullSha });
        expect(parsed.includedIds).toContain(cp.id);
        expect(parsed.truncated).toBe(true);
        expect(parsed.omittedCount ?? parsed.omittedIds?.length ?? 0).toBeGreaterThan(0);
        const facts = (parsed.facts ?? []) as Array<{ id: string }>;
        for (const f of facts) expect(parsed.text).toContain(`[${f.id}]`);
      }
    });
  });

  it("keeps typed no-match and partial selector results even with an equal revision", async () => {
    await withClient(async (engine, client) => {
      const note = engine.write({
        title: "Selector fixture",
        body: "## Existing\nUseful evidence.\n\n## Second section\nMore evidence.",
      });
      for (const format of ["text", "json"] as const) {
        const missing = await client.callTool({
          name: "vault_read", arguments: {
            id: note.id, level: "section", sections: ["does not exist"],
            if_changed_since_rev: 1, format, max_tokens: 800, learn: false,
          },
        });
        const sc = format === "json" ? jsonResult(missing, 800) : missing.structuredContent;
        expect(missing.isError).not.toBe(true);
        expect(sc).toMatchObject({
          status: "not_found", stopReason: "no_match",
          items: [{ requestedId: note.id, status: "not_found", stopReason: "no_match", notFoundReason: "SECTION_NOT_FOUND", missingSections: ["does not exist"] }],
        });
        const mixed = await client.callTool({
          name: "vault_read", arguments: { id: note.id, sections: ["Existing", "absent"], format, max_tokens: 800, learn: false },
        });
        expect(mixed.structuredContent).toMatchObject({
          status: "partial", stopReason: "partial_no_match",
          items: [{ status: "partial", missingSections: ["absent"], content: expect.stringContaining("Useful evidence") }],
        });
        const outOfRange = await client.callTool({
          name: "vault_read", arguments: { id: note.id, line_range: [999, 1000], format, max_tokens: 600, learn: false },
        });
        expect(outOfRange.structuredContent).toMatchObject({
          status: "not_found", stopReason: "no_match",
          items: [{ status: "not_found", notFoundReason: "LINE_RANGE_NOT_FOUND" }],
        });
        const unchanged = await client.callTool({
          name: "vault_read", arguments: { id: note.id, sections: ["Existing"], if_changed_since_rev: 1, format, max_tokens: 600, learn: false },
        });
        expect(unchanged.structuredContent).toMatchObject({
          status: "not_modified", items: [{ status: "not_modified" }],
        });
      }
    });
  });

  it("never emits an oversized envelope when omitted ids and error messages alone exceed the budget", async () => {
    await withClient(async (engine, client) => {
      const note = engine.write({ title: "Small note", body: "## Existing\nShort evidence." });
      const ids = [note.id, ...Array.from({ length: 9 }, (_, i) => `no-match-${i}-` + "a".repeat(1500))];
      for (const budget of [100, 120, 240, 800]) {
        const mixed = await client.callTool({ name: "vault_read", arguments: { ids, max_tokens: budget, format: "json", learn: false } });
        const parsed = jsonResult(mixed, budget);
        expect(parsed.truncated).toBe(true);
        expect(parsed.omittedCount ?? parsed.omittedIds?.length ?? 0).toBeGreaterThan(0);
        // Long, caller-controlled error arguments must not bypass envelope fitting.
        const bad = await client.callTool({
          name: "vault_read", arguments: { id: "no-match-" + "missing ".repeat(600), format: "json", max_tokens: budget, learn: false },
        });
        expect(bad.isError).toBe(true);
        expect(jsonResult(bad, budget).status).toBe("error");
      }
      const search = await client.callTool({
        name: "vault_search", arguments: { query: "Small", max_tokens: 120, format: "json", learn: false },
      });
      jsonResult(search, 120);
    });
  });

  it("keeps serialized counters exact across small budgets with oversized metadata", () => {
    for (let budget = 100; budget <= 400; budget++) {
      const payload: Record<string, unknown> = {
        status: "ok", provenance: { tool: "vault_read" }, truncated: false, stopReason: "complete",
        items: [{ requestedId: "x".repeat(2000), content: "word".repeat(200), status: "ok" }],
        omittedIds: ["y".repeat(1000)],
      };
      const raw = fitJsonToBudget(payload, budget);
      const measured = estimateTokens(raw);
      expect(JSON.parse(raw)).toEqual(payload);
      expect(measured).toBeLessThanOrEqual(budget);
      expect(payload.tokensServed).toBe(measured);
    }
  });
  it("bounds mixed metadata payloads with escaped Unicode, long titles, and different result families", () => {
    for (let seed = 0; seed < 300; seed++) {
      const budget = 100 + (seed * 37) % 600;
      const ids = Array.from({ length: 1 + seed % 10 }, (_, i) =>
        `con-${i}-` + "X🧠\\".repeat((seed * 13 + i * 11) % 90));
      const checkpoint = { id: ids[0]!, rev: 1, commitSha: "ab".repeat(20) };
      const common = { status: "ok", truncated: false, stopReason: "complete" };
      const payload: Record<string, unknown> = seed % 3 === 0
        ? {
            ...common, provenance: { tool: "vault_brief" }, checkpoint,
            scope: "project:" + "x".repeat(seed % 300), includedIds: ids,
            omittedIds: ids.slice(4), facts: ids.map(id => ({ id, sourceNote: id, commitSha: null, stage: "general" })),
            text: ids.map(id => `[${id}] text ` + "b".repeat(seed % 900)).join("\n"),
          }
        : seed % 3 === 1
          ? {
              ...common, provenance: { tool: "vault_read" }, omittedIds: ids.slice(3),
              items: ids.map(requestedId => ({
                requestedId, status: "ok", content: "abc 🧠".repeat(seed % 400),
                provenance: { id: requestedId, rev: 1, path: "x".repeat(seed % 300), contentHash: "a".repeat(64) },
              })),
            }
          : {
              ...common, provenance: { tool: "vault_search" },
              hits: ids.map(id => ({
                id, path: "x".repeat(seed % 300), title: "y".repeat(seed % 300), snippet: "z".repeat(seed % 300),
              })), totalMatched: ids.length, hasMore: false,
            };
      const raw = fitJsonToBudget(payload, budget);
      const measured = estimateTokens(raw);
      expect(measured, `seed ${seed}, budget ${budget}`).toBeLessThanOrEqual(budget);
      expect(payload.tokensServed).toBe(measured);
      expect(payload).toEqual(JSON.parse(raw));
    }
  });

  it("reports actual displayed search ranks and typed status, excluding ids merely mentioned by snippets", async () => {
    await withClient(async (engine, client) => {
      const project = "count-fixture";
      for (let i = 0; i < 8; i++) {
        engine.write({
          id: `con-count-entry-${i}`, project, force: true, type: "concept",
          status: i === 7 ? "draft" : "active",
          title: `Coherence lookup entry ${i}`,
          tldr: `Coherence lookup ${i} references [con-count-entry-7] and documents the versioned cache. ` + "More explanation ".repeat(20),
          body: "## Details\nCoherence lookup cache details " + i,
        });
      }
      for (const mode of ["fts", "hybrid"] as const) {
        for (const budget of [120, 180, 300, 4000]) {
          const result = await client.callTool({
            name: "vault_search", arguments: { query: "Coherence lookup", project, mode, limit: 8, max_tokens: budget, learn: false, format: "text" },
          });
          const text = ((result as { content: Array<{ text: string }> }).content)[0]!.text;
          const sc = result.structuredContent as { hits: Array<{ id: string; type: string; status: string }>; totalMatched: number };
          const renderedIds = [...text.matchAll(/^\d+\. \[([^\]]+)\]/gm)].map(m => m[1]);
          const counts = text.match(/^HITS (\d+)\/(\d+)/);
          expect(counts).not.toBeNull();
          expect(Number(counts![1])).toBe(renderedIds.length);
          expect(Number(counts![2])).toBe(sc.totalMatched);
          expect(sc.hits.map(h => h.id)).toEqual(renderedIds);
          for (const hit of sc.hits) {
            expect(hit.type).toBe("concept");
            expect(hit.status).toBe(hit.id === "con-count-entry-7" ? "draft" : "active");
          }
          expect(estimateTokens(text)).toBeLessThanOrEqual(budget);
        }
      }
    });
  });

});
