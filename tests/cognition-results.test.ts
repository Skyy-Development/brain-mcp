import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { VaultEngine } from "../src/store/engine.js";

it("returns bounded crawl and activation data alongside the human-readable result", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "vault-cognition-"));
  const engine = new VaultEngine(root);
  engine.init();
  const server = createVaultMcpServer(engine);
  const client = new Client({ name: "test-cognition", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(ct), server.connect(st)]);
    const targets = Array.from({ length: 5 }, (_, i) =>
      engine.write({ title: `Target ${i}`, body: "Verbose details ".repeat(20), force: true }).id,
    );
    const { id } = engine.write({ title: "Start", body: "Follow these notes", links: targets });
    const crawl = await client.callTool({
      name: "vault_crawl", arguments: { seed_id: id, budget_tokens: 200, learn: false },
    });
    expect(crawl.structuredContent).toMatchObject({
      status: "ok", truncated: true, provenance: { tool: "vault_crawl" },
      data: { seedIds: [id], visitedIds: expect.arrayContaining(targets) },
    });
    expect(JSON.stringify(crawl.structuredContent)).not.toContain("Verbose details");
    expect(crawl).not.toHaveProperty("_crawl");

    const evolve = async (action: string, args = {}) =>
      (await client.callTool({ name: "vault_evolve", arguments: { action, ...args } })).structuredContent;
    expect(await evolve("activate", { id, limit: 1 })).toMatchObject({
      status: "ok", truncated: true,
      data: { seedIds: [id], hits: [{ noteId: expect.any(String), activation: expect.any(Number) }] },
    });
    expect(await evolve("activate", { query: "unmatchedxyzyyy" })).toMatchObject({
      status: "no_match", truncated: false, data: { seedIds: [], hits: [] },
    });
    expect(await evolve("consolidate")).toMatchObject({ data: { generation: 1, notesEvaluated: expect.any(Number) } });
    expect(await evolve("status")).toMatchObject({ data: { generation: 1, tiers: expect.any(Object) } });
    expect(await evolve("clusters")).toMatchObject({ data: { generation: 1, clusters: expect.any(Array) } });
  } finally {
    await client.close();
    await server.close();
    engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});
