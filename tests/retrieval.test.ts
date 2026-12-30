import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { estimateTokens, truncateToTokenBudget } from "../src/core/tokens.js";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { VaultEngine } from "../src/store/engine.js";
import { inferDeliveryStage } from "../src/store/facts.js";
import { getGitHubConfig } from "../src/store/github.js";

it("honors estimated token ceilings on dense lines and tiny budgets without splitting Unicode pairs", () => {
  for (const text of ["x ".repeat(600), "😀".repeat(900), "a\n".repeat(300), "!!! ".repeat(800)]) {
    for (const budget of [0, 1, 8, 24, 100, 150]) {
      const result = truncateToTokenBudget(text, budget, "read the next section");
      expect(result.truncated).toBe(true);
      expect(result.keptTokens).toBe(estimateTokens(result.text));
      expect(result.keptTokens).toBeLessThanOrEqual(budget);
      expect(result.text).not.toMatch(/[\uD800-\uDFFF]/u);
    }
  }
});

it("uses GITHUB_TOKEN when Compose leaves the vault-specific override empty", () => {
  vi.stubEnv("VAULT_GITHUB_TOKEN", " ");
  vi.stubEnv("GITHUB_TOKEN", "fixture");
  vi.stubEnv("GITHUB_API_URL", "");
  try {
    expect(getGitHubConfig()).toEqual({ token: "fixture", apiBase: "https://api.github.com" });
    expect(getGitHubConfig({ token: "" }).token).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("does not claim local commits were pushed or failed releases were deployed", () => {
  expect(inferDeliveryStage("Committed code locally.")).not.toBe("pushed");
  expect(inferDeliveryStage("Tests passed. Not deployed to production.")).toBe("tested");
  expect(inferDeliveryStage("Pushed to main.")).toBe("pushed");
});

describe("Retrieval and output limits", () => {
  let engine: VaultEngine;
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-retrieval-"));
    vi.stubEnv("VAULT_EMBEDDINGS", "none");
    engine = new VaultEngine(root);
    engine.config.autoRegenIndex = false;
    engine.config.secretPolicy = "block";
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    engine.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("counts all matches, supports 50 hits and excludes IDs before limiting and prefix fallback", () => {
    for (let i = 0; i < 55; i++) {
      fs.writeFileSync(path.join(root, "row-" + i + ".md"), "# Chronicle " + i);
    }
    fs.writeFileSync(path.join(root, "more.md"), "# ChroniclesExtra");
    engine.reindex();
    const res = engine.search({ query: "chronicle", limit: 50 });
    expect(res.totalMatched).toBe(55);
    expect(res.hits).toHaveLength(50);
    const excludeIds = Array.from({ length: 55 }, (_, i) => "row-" + i);
    const fallback = engine.search({ query: "chronicle", excludeIds });
    expect(fallback.hits.map((hit) => hit.note.id)).toEqual(["more"]);
  });

  it("retrieves Unicode text and trims hash-prefixed tags consistently", () => {
    const { id } = engine.write({ title: "Тестирование", tags: ["topic"], body: "東京" });
    expect(engine.search({ query: "東京" }).hits[0]?.note.id).toBe(id);
    expect(engine.search({ query: "Тестирование", tags: ["  #Topic  "] }).hits[0]?.note.id).toBe(id);
    expect(engine.search({ query: "", tags: [" #TOPIC "] }).hits[0]?.note.id).toBe(id);
  });

  it("filters before applying fact limits and includes facts even without project notes", () => {
    const project = "bird";
    engine.addFact({ project, entity: "tern", fact: "Wingspan recorded" });
    engine.addFact({ project, entity: "gull", fact: "Newer observation" });
    engine.vdb.db.prepare("UPDATE facts SET updated_at = '2020-01-01' WHERE entity = 'tern'").run();
    const facts = engine.listFacts({ project, query: "wingspan", limit: 1 });
    expect(facts.map((f) => f.entity)).toEqual(["tern"]);
    expect(engine.brief({ project, topic: "wingspan" }).text).toContain("Wingspan recorded");
  });

  it("applies the vault secret policy before recording direct facts", () => {
    const sample = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    expect(() => engine.addFact({ entity: "test", fact: sample })).toThrow(/secret/i);
    expect(engine.listFacts()).toHaveLength(0);
    engine.config.secretPolicy = "redact";
    const res = engine.addFact({ entity: sample, fact: sample });
    expect(res.record.entity).toContain("[REDACTED:");
    expect(fs.readFileSync(path.join(root, "00_INDEX", "FACTS.md"), "utf8")).not.toContain(sample);
  });

  it("applies line slices and revision checks to each batch item and caps the combined MCP output", async () => {
    const ids = ["first", "second"].map((title) => engine.write({
      title, body: "## Contents\n" + "dense data ".repeat(500), force: true,
    }).id);
    const server = createVaultMcpServer(engine);
    const client = new Client({ name: "batch-test", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    const read = async (args: object) => {
      const result = await client.callTool({ name: "vault_read", arguments: { ids, ...args } });
      expect(result.isError).not.toBe(true);
      return (result.content as Array<{ text: string }>)[0]!.text;
    };
    try {
      expect((await read({ line_range: [1, 2] })).match(/LINES 1-2:/g)).toHaveLength(2);
      expect((await read({ if_changed_since_rev: 1 })).match(/304 UNCHANGED/g)).toHaveLength(2);
      expect(estimateTokens(await read({ level: "full", max_tokens: 100 }))).toBeLessThanOrEqual(100);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("keeps the latest checkpoint and scoped commit evidence visible under a tight budget", () => {
    const project = "flight";
    engine.write({ title: "First checkpoint", type: "checkpoint", project, body: "old" });
    const checkpoint = engine.write({
      title: "Release checkpoint", type: "checkpoint", project, force: true,
      tldr: "Updated at 1234abcd", body: "## Handoff\n" + "pending ".repeat(600),
    });
    engine.addFact({ project, entity: "release", fact: "Tested new service", commitSha: "abc1234" });
    for (let i = 0; i < 12; i++) {
      engine.addFact({ project, entity: "other", fact: "Unrelated detail " + i + " text".repeat(40) });
    }
    engine.addFact({ entity: "global", fact: "Other release", commitSha: "ffaabbb" });
    const result = engine.brief({ project, topic: "detail", budgetTokens: 150 });
    expect(result.tokensServed).toBeLessThanOrEqual(150);
    expect(result.text).toContain("1234abcd");
    expect(result.text).toContain("@abc1234");
    expect(result.includedIds).toEqual([checkpoint.id]);
    expect(result.includedFacts[0]?.commitSha).toBe("abc1234");
    expect(result.truncated).toBe(true);
    for (const id of result.includedIds) expect(result.text).toContain("[" + id + "]");
  });

  it("reports mixed successes, misses and revision equality per item with machine-readable provenance", async () => {
    const older = engine.write({ title: "First", body: "Original version" });
    const newer = engine.write({ title: "Second", body: "## Details\nInitial" });
    engine.patch({ id: newer.id, op: "append_section", target: "Details", content: "Version two" });
    const server = createVaultMcpServer(engine);
    const client = new Client({ name: "result-test", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const mixed = await client.callTool({
        name: "vault_read",
        arguments: { ids: [older.id, "absent", newer.path], if_changed_since_rev: 1, level: "full" },
      });
      expect(mixed.structuredContent).toMatchObject({
        status: "partial", truncated: false, provenance: { tool: "vault_read" },
        items: [
          { status: "not_modified", provenance: { id: older.id, rev: 1 } },
          { status: "error", requestedId: "absent", error: { code: "NOTE_NOT_FOUND" } },
          { status: "ok", provenance: { id: newer.id, path: newer.path, rev: 2 },
            content: expect.stringContaining("Version two") },
        ],
      });
      const brief = await client.callTool({ name: "vault_brief", arguments: { budget_tokens: 400 } });
      expect(brief.structuredContent).toMatchObject({
        status: "ok",
        notes: expect.arrayContaining([expect.objectContaining({ id: newer.id, path: newer.path, rev: 2 })]),
      });
      const future = await client.callTool({
        name: "vault_read", arguments: { id: older.id, level: "full", if_changed_since_rev: 9 },
      });
      expect(future.structuredContent).toMatchObject({ status: "ok", items: [
        { status: "ok", provenance: { rev: 1 }, content: expect.stringContaining("Original version") },
      ] });
      const small = await client.callTool({
        name: "vault_read",
        arguments: { ids: [older.id, ...Array(9).fill("unknown".repeat(100))], max_tokens: 100 },
      });
      expect(small.structuredContent).toMatchObject({ status: "partial", truncated: true });
      expect(estimateTokens((small.content as { text: string }[])[0]!.text)).toBeLessThanOrEqual(100);
      expect((small.structuredContent as { items?: unknown[] })?.items).toHaveLength(10);

      const search = await client.callTool({
        name: "vault_search", arguments: { query: "version", exclude_ids: [older.id], mode: "fts" },
      });
      expect(search.structuredContent).toMatchObject({
        status: "ok", hits: [{ id: newer.id, rev: 2, matchSource: "fts" }],
        retrieval: { vectors: false }, totalMatched: 1,
      });
      const empty = await client.callTool({ name: "vault_search", arguments: { query: "unmatched", mode: "fts" } });
      expect(empty.structuredContent).toMatchObject({ status: "no_match", hits: [] });
      expect(() => engine.search({ query: "version", mode: "semantic" })).toThrow(/searchHybrid/);
      const disabled = await client.callTool({ name: "vault_search", arguments: { query: "original", mode: "semantic" } });
      expect(disabled.isError).toBe(true);
      expect(disabled.structuredContent).toMatchObject({ status: "error", error: { code: "EMBEDDINGS_DISABLED" } });
    } finally {
      await client.close();
      await server.close();
    }
  });
});
