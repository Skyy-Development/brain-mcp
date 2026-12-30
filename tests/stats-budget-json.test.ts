import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { estimateTokens } from "../src/core/tokens.js";
import { readNotes } from "../src/mcp/results.js";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { VaultEngine } from "../src/store/engine.js";

const tempDirs: string[] = [];

function makeTempVault(): { root: string; engine: VaultEngine } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-brain-sbj-"));
  tempDirs.push(root);
  const engine = new VaultEngine(root);
  engine.init();
  return { root, engine };
}

async function connectClient(engine: VaultEngine) {
  const server = createVaultMcpServer(engine);
  const client = new Client({ name: "sbj-tester", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function getText(res: Record<string, unknown>): string {
  const blocks = (res.content ?? []) as Array<{ type: string; text?: string }>;
  return blocks.find((b) => b.type === "text")?.text ?? "";
}

afterEach(() => {
  delete process.env.VAULT_DEFAULT_FORMAT;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows temp cleanup locks
    }
  }
});

describe("Project-Scoped Stats/Lint, Per-Note Rev Maps, Budget Stop Reasons & Compact JSON Mode", () => {
  it("scopes vault_maintain(action='stats') and lint strictly to the requested project with case-insensitive slug normalization", async () => {
    const { root, engine } = makeTempVault();
    const { client, close } = await connectClient(engine);

    try {
      // Disable master-index auto-linking so unlinked alpha/beta concepts stay true graph orphans
      engine.config.autoRegenIndex = false;

      // Project alpha: 4 active notes (1 archived later), 1 resolved edge + 1 dangling link, 1 orphan
      const a1 = engine.write({
        id: "con-alpha-one",
        title: "Alpha Core",
        type: "concept",
        project: "alpha",
        tldr: "Primary alpha architecture note.",
        body: "## Overview\nLinks to [[con-alpha-two]] and [[missing-alpha-target]].\n\n## Details\nAlpha details.",
        force: true,
      });
      engine.write({
        id: "con-alpha-two",
        title: "Alpha Secondary",
        type: "concept",
        project: "alpha",
        tldr: "Linked target in alpha.",
        body: "## Notes\nTarget content.",
        force: true,
      });
      const aArch = engine.write({
        id: "chk-alpha-old",
        title: "Alpha Archived Session",
        type: "checkpoint",
        project: "alpha",
        tldr: "Old alpha session.",
        body: "## Done\nCompleted alpha step.",
        force: true,
      });
      engine.archiveNote(aArch.id);

      const aStale = engine.write({
        id: "chk-alpha-stale",
        title: "Alpha Stale Checkpoint",
        type: "checkpoint",
        project: "alpha",
        tldr: "Stale alpha checkpoint.",
        body: "## State\nPending review.",
        force: true,
      });
      engine.write({
        id: "con-alpha-orphan",
        title: "Alpha Unlinked Concept",
        type: "concept",
        project: "alpha",
        tldr: "Standalone alpha concept with no wikilinks.",
        body: "## Standalone\nNo links.",
        force: true,
      });

      // Project beta: separate notes, edges, dangling links, orphan, stale checkpoint
      engine.write({
        id: "con-beta-one",
        title: "Beta Core",
        type: "concept",
        project: "beta",
        tldr: "Beta architecture note.",
        body: "## Beta Sec 1\nLinks to [[missing-beta-1]] and [[missing-beta-2]].\n\n## Beta Sec 2\nMore beta.\n\n## Beta Sec 3\nThird beta section.",
        force: true,
      });
      const bStale = engine.write({
        id: "chk-beta-stale",
        title: "Beta Stale Checkpoint",
        type: "checkpoint",
        project: "beta",
        tldr: "Stale beta checkpoint.",
        body: "## State\nBeta stale.",
        force: true,
      });

      // Backdate both stale checkpoints so lint detects them
      const oldIso = new Date(Date.now() - 30 * 86_400_000).toISOString();
      for (const note of [aStale, bStale]) {
        const abs = path.join(root, note.path);
        const raw = fs.readFileSync(abs, "utf8").replace(/updated: .+/g, `updated: ${oldIso}`);
        fs.writeFileSync(abs, raw, "utf8");
      }
      engine.reindex(true);

      // Verify global stats includes both projects and system notes
      const globalStats = engine.getStats();
      expect(globalStats.project).toBeNull();
      expect(globalStats.projects.map((p) => p.name).sort()).toEqual(["alpha", "beta"]);
      expect(globalStats.danglingLinkCount).toBe(3);

      // Verify project-scoped stats via MCP with uppercase slug ("Alpha")
      const alphaRes = await client.callTool({
        name: "vault_maintain",
        arguments: { action: "stats", project: "Alpha" },
      });
      expect(alphaRes.isError).not.toBe(true);
      const alphaText = getText(alphaRes);
      expect(alphaText).toContain("STATS proj:alpha | notes:4 active / 1 archived");
      expect(alphaText).toContain("PROJECTS: alpha(4)");
      expect(alphaText).not.toContain("beta");

      const alphaData = (alphaRes.structuredContent as { data: Record<string, unknown> }).data;
      expect(alphaData.project).toBe("alpha");
      expect(alphaData.activeNotes).toBe(4);
      expect(alphaData.archivedNotes).toBe(1);
      // Sections: con-alpha-one (2) + con-alpha-two (1) + chk-alpha-old (1) + chk-alpha-stale (1) + con-alpha-orphan (1) = 6
      expect(alphaData.sectionCount).toBe(6);
      // Edges from alpha: con-alpha-one -> con-alpha-two + con-alpha-one -> missing-alpha-target = 2
      expect(alphaData.edgeCount).toBe(2);
      expect(alphaData.danglingLinkCount).toBe(1);
      expect(alphaData.projects).toHaveLength(1);
      expect((alphaData.projects as Array<{ name: string; noteCount: number }>)[0]).toMatchObject({
        name: "alpha",
        noteCount: 4,
      });

      // Verify project-scoped lint excludes beta dangling links, orphans, and stale checkpoints
      const lintRes = await client.callTool({
        name: "vault_maintain",
        arguments: { action: "lint", project: "ALPHA" },
      });
      expect(lintRes.isError).not.toBe(true);
      const lintData = (lintRes.structuredContent as {
        data: {
          project: string;
          danglingLinks: Array<{ sourceId: string; targetRef: string }>;
          orphanNotes: string[];
          staleCheckpoints: string[];
        };
      }).data;
      expect(lintData.project).toBe("alpha");
      expect(lintData.danglingLinks).toEqual([
        expect.objectContaining({ sourceId: a1.id, targetRef: "missing-alpha-target" }),
      ]);
      expect(lintData.orphanNotes).toContain("con-alpha-orphan");
      expect(lintData.orphanNotes).not.toContain("con-beta-one");
      expect(lintData.orphanNotes).not.toContain("chk-beta-stale");
      expect(lintData.staleCheckpoints).toEqual(["chk-alpha-stale"]);
    } finally {
      await close();
      engine.close();
    }
  });

  it("handles per-note known_revs (304 exact, rev_mismatch on future rev, fresh ok on stale rev)", async () => {
    const { engine } = makeTempVault();
    const { client, close } = await connectClient(engine);

    try {
      const a = engine.write({
        id: "con-rev-a",
        title: "Rev Note A",
        type: "concept",
        project: "revs",
        tldr: "Note A v1.",
        body: "## Body\nInitial A.",
        force: true,
      });
      engine.patch({
        id: a.id,
        op: "append_section",
        target: "Body",
        content: "Patched A v2.",
      }); // rev = 2

      const b = engine.write({
        id: "con-rev-b",
        title: "Rev Note B",
        type: "concept",
        project: "revs",
        tldr: "Note B v1 content must be returned on future rev.",
        body: "## Body\nActual B rev 1 payload.",
        force: true,
      }); // rev = 1

      const c = engine.write({
        id: "con-rev-c",
        title: "Rev Note C",
        type: "concept",
        project: "revs",
        tldr: "Note C v1.",
        body: "## Body\nInitial C.",
        force: true,
      });
      engine.patch({
        id: c.id,
        op: "append_section",
        target: "Body",
        content: "Fresh C v2 content.",
      }); // rev = 2

      const res = await client.callTool({
        name: "vault_read",
        arguments: {
          ids: [a.id, b.id, c.id],
          level: "summary",
          known_revs: [
            { id: a.id, rev: 2 },
            { id: b.id, rev: 99 },
            { id: c.id, rev: 1 },
          ],
          learn: false,
        },
      });
      expect(res.isError).not.toBe(true);
      const text = getText(res);
      expect(text).toContain(`304 UNCHANGED [${a.id}] rev:2`);
      expect(text).toContain(`REV_MISMATCH [${b.id}] requested_rev:99 > actual_rev:1`);
      expect(text).toContain("Note B v1 content must be returned on future rev.");
      expect(text).not.toContain(`304 UNCHANGED [${b.id}]`);
      expect(text).toContain(`[${c.id}] Rev Note C`);
      expect(text).not.toContain(`304 UNCHANGED [${c.id}]`);

      const sc = res.structuredContent as {
        status: string;
        stopReason: string;
        items: Array<{ requestedId: string; requestedRev?: number; status: string; content?: string }>;
      };
      expect(sc.status).toBe("ok");
      expect(sc.stopReason).toBe("complete");
      expect(sc.items.find((i) => i.requestedId === a.id)).toMatchObject({
        status: "not_modified",
        requestedRev: 2,
      });
      expect(sc.items.find((i) => i.requestedId === b.id)).toMatchObject({
        status: "ok",
        revisionMismatch: true,
        requestedRev: 99,
      });
      expect(sc.items.find((i) => i.requestedId === c.id)).toMatchObject({
        status: "ok",
        requestedRev: 1,
      });

      // Library caller support: plain Record<string, number> + single-note revisionMismatch flag
      const libRes = readNotes(engine, [b.id], {
        level: "summary",
        knownRevs: { [b.id]: 99 },
        learn: false,
      });
      expect(libRes.structuredContent).toMatchObject({
        status: "ok",
        items: [{ requestedId: b.id, status: "ok", revisionMismatch: true, requestedRev: 99 }],
      });
    } finally {
      await close();
      engine.close();
    }
  });

  it("enforces strict batch vault_read token budgets and reports explicit stopReason and omittedIds", async () => {
    const { engine } = makeTempVault();
    const { client, close } = await connectClient(engine);

    try {
      const ids: string[] = [];
      const filler = Array.from(
        { length: 12 },
        (_, j) => `- Invariant ${j}: Detailed architecture verification rule for subsystem ${j} under heavy concurrency.`,
      ).join("\n");

      for (let i = 0; i < 8; i++) {
        const w = engine.write({
          id: `con-batch-${i}`,
          title: `Verbose Batch Specification ${i}`,
          type: "concept",
          project: "budget-test",
          tldr: `Comprehensive specification ${i} covering storage, indexing, retries, and observability contracts.`,
          summary: [
            `Specification ${i} enforces deterministic checkpoints.`,
            `Specification ${i} bounds memory and token footprints.`,
          ],
          body: `## Architecture ${i}\n${filler}\n\n## Verification ${i}\n${filler}`,
          force: true,
        });
        ids.push(w.id);
      }

      const res = await client.callTool({
        name: "vault_read",
        arguments: {
          ids,
          level: "summary",
          max_tokens: 240,
          learn: false,
        },
      });
      expect(res.isError).not.toBe(true);
      const text = getText(res);
      expect(estimateTokens(text)).toBeLessThanOrEqual(240);

      const sc = res.structuredContent as {
        status: string;
        stopReason: string;
        omittedIds: string[];
        budget: { requestedTokens: number; servedTokens: number; remainingTokens: number };
        items: Array<{ requestedId: string; status: string; stopReason?: string }>;
      };
      expect(sc.stopReason).toBe("token_budget_exhausted");
      expect(sc.omittedIds.length).toBeGreaterThan(0);
      expect(sc.budget.requestedTokens).toBe(240);
      expect(sc.budget.servedTokens).toBeLessThanOrEqual(240);
      expect(sc.budget.remainingTokens).toBe(240 - sc.budget.servedTokens);
      expect(sc.items.some((i) => i.status === "omitted" && i.stopReason === "token_budget_exhausted")).toBe(true);

      // JSON mode batch read with the same tight 240-token budget must also stay strictly <= 240 tokens
      const jsonRes = await client.callTool({
        name: "vault_read",
        arguments: {
          ids,
          level: "summary",
          max_tokens: 240,
          format: "json",
          learn: false,
        },
      });
      expect(jsonRes.isError).not.toBe(true);
      const jsonText = getText(jsonRes);
      expect(jsonText.includes("\n")).toBe(false);
      expect(estimateTokens(jsonText)).toBeLessThanOrEqual(240);
      const parsed = JSON.parse(jsonText) as {
        stopReason: string;
        omittedIds: string[];
        text?: string;
        budget: { requestedTokens: number; servedTokens: number };
      };
      expect(parsed.text).toBeUndefined();
      expect(parsed.stopReason).toBe("token_budget_exhausted");
      expect(parsed.omittedIds.length).toBeGreaterThan(0);
      expect(parsed.budget.servedTokens).toBeLessThanOrEqual(240);
    } finally {
      await close();
      engine.close();
    }
  });

  it("reports explicit stopReason, omittedIds, and budget on vault_brief and vault_search", async () => {
    const { engine } = makeTempVault();
    const { client, close } = await connectClient(engine);

    try {
      for (let i = 0; i < 6; i++) {
        engine.write({
          id: `dec-brief-${i}`,
          title: `Decision ${i}: Cache Coherence Protocol`,
          type: i === 0 ? "project" : "decision",
          project: "brief-budget",
          tldr: `Decision ${i} establishes versioned epoch invalidation and strict write ordering across worker pools.`,
          summary: [
            `Epoch counter increments atomically for shard ${i}.`,
            `Workers verify rev before committing patch ${i}.`,
          ],
          body: `## Context\nDetailed decision ${i} notes for cache coherence and retry safety.`,
          force: true,
        });
      }

      const briefRes = await client.callTool({
        name: "vault_brief",
        arguments: { project: "brief-budget", budget_tokens: 180, learn: false },
      });
      expect(briefRes.isError).not.toBe(true);
      expect(estimateTokens(getText(briefRes))).toBeLessThanOrEqual(180);

      const briefSc = briefRes.structuredContent as {
        stopReason: string;
        includedIds: string[];
        omittedIds: string[];
        budget: { requestedTokens: number; servedTokens: number };
      };
      expect(["token_budget_exhausted", "token_budget_truncated"]).toContain(briefSc.stopReason);
      expect(Array.isArray(briefSc.omittedIds)).toBe(true);
      expect(briefSc.omittedIds.length).toBeGreaterThan(0);
      expect(briefSc.stopReason).toBe("token_budget_exhausted");
      expect(briefSc.budget.requestedTokens).toBe(180);
      expect(briefSc.budget.servedTokens).toBeLessThanOrEqual(180);

      // Brief in format="json" includes compact structured fields + text strictly bounded by budget
      const briefJsonRes = await client.callTool({
        name: "vault_brief",
        arguments: { project: "brief-budget", budget_tokens: 180, format: "json", learn: false },
      });
      const briefJsonText = getText(briefJsonRes);
      expect(briefJsonText.includes("\n")).toBe(false);
      expect(estimateTokens(briefJsonText)).toBeLessThanOrEqual(180);
      const briefJson = JSON.parse(briefJsonText) as { text: string; stopReason: string; omittedIds: string[] };
      expect(typeof briefJson.text).toBe("string");
      expect(["token_budget_exhausted", "token_budget_truncated"]).toContain(briefJson.stopReason);

      // vault_search stopReason: limit_reached & no_match
      const searchLimited = await client.callTool({
        name: "vault_search",
        arguments: { query: "Cache Coherence", project: "brief-budget", limit: 2, learn: false },
      });
      const searchSc = searchLimited.structuredContent as {
        stopReason: string;
        hasMore: boolean;
        budget: { requestedTokens: number; servedTokens: number };
      };
      expect(searchSc.hasMore).toBe(true);
      expect(searchSc.stopReason).toBe("limit_reached");
      expect(searchSc.budget.servedTokens).toBeLessThanOrEqual(searchSc.budget.requestedTokens);

      const searchEmpty = await client.callTool({
        name: "vault_search",
        arguments: { query: "completely_unmatched_xyz_999", project: "brief-budget", learn: false },
      });
      expect((searchEmpty.structuredContent as { stopReason: string }).stopReason).toBe("no_match");
    } finally {
      await close();
      engine.close();
    }
  });

  it("supports compact single-line format='json' across all 7 core tools (+ errors & env default) with no prose/refresh wrapper and OpenAI-strict schemas", async () => {
    const { engine } = makeTempVault();
    const { client, close } = await connectClient(engine);

    try {
      // 1. Validate OpenAI-strict JSON Schema across ALL registered tools (following pagination)
      const allTools: Array<{ name: string; inputSchema: unknown }> = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        allTools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      expect(allTools.length).toBeGreaterThanOrEqual(25);
      const assertOpenAiStrict = (node: unknown) => {
        if (!node || typeof node !== "object") return;
        const obj = node as Record<string, unknown>;
        expect(Array.isArray(obj.items)).toBe(false);
        expect(Array.isArray(obj.type)).toBe(false);
        expect(obj.anyOf).toBeUndefined();
        expect(obj.oneOf).toBeUndefined();
        expect(obj.allOf).toBeUndefined();
        // Reject z.record()-style open maps where additionalProperties is a schema object
        expect(typeof obj.additionalProperties).not.toBe("object");
        for (const v of Object.values(obj)) assertOpenAiStrict(v);
      };
      for (const tool of allTools) {
        assertOpenAiStrict(tool.inputSchema);
      }

      const assertCompactJson = (res: Record<string, unknown>) => {
        const txt = getText(res);
        expect(txt.startsWith("{")).toBe(true);
        expect(txt.includes("\n")).toBe(false);
        expect(txt).not.toContain("[BRAIN_REFRESH_REQUEST]");
        return JSON.parse(txt) as Record<string, unknown>;
      };

      // 2. vault_write (format="json")
      const wRes = await client.callTool({
        name: "vault_write",
        arguments: {
          id: "con-json-demo",
          title: "JSON Mode Concept",
          type: "concept",
          project: "json-proj",
          tldr: "Compact JSON-only MCP output test note.",
          body: "## Details\nStructured payload test.",
          force: true,
          format: "json",
        },
      });
      expect(wRes.isError).not.toBe(true);
      const wJson = assertCompactJson(wRes);
      expect(wJson.status).toBe("ok");
      expect((wJson.data as { id: string }).id).toBe("con-json-demo");

      // Queue a pending refresh request to prove format="json" NEVER appends [BRAIN_REFRESH_REQUEST]
      await client.callTool({
        name: "vault_verify",
        arguments: {
          action: "request_refresh",
          id: "con-json-demo",
          reason: "Trigger refresh check for JSON suppression test",
        },
      });

      // 3. vault_brief (format="json")
      const bRes = await client.callTool({
        name: "vault_brief",
        arguments: { project: "json-proj", format: "json", learn: false },
      });
      expect(bRes.isError).not.toBe(true);
      const bJson = assertCompactJson(bRes);
      expect(bJson.status).toBe("ok");
      expect(typeof bJson.text).toBe("string");

      // 4. vault_search (format="json")
      const sRes = await client.callTool({
        name: "vault_search",
        arguments: { query: "Compact JSON", project: "json-proj", format: "json", learn: false },
      });
      expect(sRes.isError).not.toBe(true);
      const sJson = assertCompactJson(sRes);
      expect(sJson.status).toBe("ok");
      expect((sJson.hits as unknown[]).length).toBeGreaterThanOrEqual(1);

      // 5. vault_read (format="json")
      const rRes = await client.callTool({
        name: "vault_read",
        arguments: { id: "con-json-demo", level: "summary", format: "json", learn: false },
      });
      expect(rRes.isError).not.toBe(true);
      const rJson = assertCompactJson(rRes);
      expect(rJson.status).toBe("ok");
      expect((rJson.items as Array<{ requestedId: string }>)[0]?.requestedId).toBe("con-json-demo");

      // 6. vault_patch (format="json")
      const pRes = await client.callTool({
        name: "vault_patch",
        arguments: {
          id: "con-json-demo",
          op: "append_section",
          target: "Details",
          content: "Appended line.",
          format: "json",
        },
      });
      expect(pRes.isError).not.toBe(true);
      const pJson = assertCompactJson(pRes);
      expect(pJson.status).toBe("ok");
      expect((pJson.data as { rev: number }).rev).toBe(2);

      // 7. vault_graph (format="json")
      const gRes = await client.callTool({
        name: "vault_graph",
        arguments: { project: "json-proj", format: "json" },
      });
      expect(gRes.isError).not.toBe(true);
      const gJson = assertCompactJson(gRes);
      expect(gJson.status).toBe("ok");

      // 8. vault_maintain (format="json")
      const mRes = await client.callTool({
        name: "vault_maintain",
        arguments: { action: "stats", project: "json-proj", format: "json" },
      });
      expect(mRes.isError).not.toBe(true);
      const mJson = assertCompactJson(mRes);
      expect(mJson.status).toBe("ok");
      expect((mJson.data as { project: string }).project).toBe("json-proj");

      // 9. Thrown error in format="json" emits compact JSON with isError=true
      const errRes = await client.callTool({
        name: "vault_patch",
        arguments: {
          id: "does-not-exist-xyz",
          op: "append_section",
          target: "Details",
          content: "fail",
          format: "json",
        },
      });
      expect(errRes.isError).toBe(true);
      const errJson = assertCompactJson(errRes);
      expect(errJson.status).toBe("error");
      expect(errJson.stopReason).toBe("error");
      expect((errJson.error as { message: string }).message).toContain("does-not-exist-xyz");

      // 10. Env fallback VAULT_DEFAULT_FORMAT=json (and explicit format="text" override)
      process.env.VAULT_DEFAULT_FORMAT = "json";
      const envJsonRes = await client.callTool({
        name: "vault_maintain",
        arguments: { action: "stats", project: "json-proj" },
      });
      const envJson = assertCompactJson(envJsonRes);
      expect((envJson.data as { project: string }).project).toBe("json-proj");

      const explicitTextRes = await client.callTool({
        name: "vault_maintain",
        arguments: { action: "stats", project: "json-proj", format: "text" },
      });
      expect(getText(explicitTextRes)).toContain("STATS proj:json-proj |");
    } finally {
      await close();
      engine.close();
    }
  });
});
