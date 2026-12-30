import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { estimateTokens } from "../src/core/tokens.js";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { VaultEngine } from "../src/store/engine.js";
import { getNoteByIdOrPath } from "../src/store/search.js";
import { addTask } from "../src/store/workspace.js";

async function withClient(run: (engine: VaultEngine, client: Client, root: string) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brain-batch-delta-"));
  const engine = new VaultEngine(root);
  engine.init();
  const server = createVaultMcpServer(engine);
  const client = new Client({ name: "batch-delta-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(ct), server.connect(st)]);
    await run(engine, client, root);
  } finally {
    await client.close();
    await server.close();
    engine.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

type Result = { structuredContent?: unknown; content?: Array<{ type: string; text?: string }>; isError?: boolean };
function json(result: unknown, budget: number): Record<string, any> {
  const r = result as Result;
  const sc = r.structuredContent as Record<string, any>;
  expect(sc).toBeTruthy();
  const raw = JSON.stringify(sc);
  const estimated = estimateTokens(raw);
  expect(estimated).toBeLessThanOrEqual(budget);
  expect(sc.tokensServed).toBe(estimated);
  expect(sc.budget).toEqual({ requestedTokens: budget, servedTokens: estimated, remainingTokens: budget - estimated });
  const text = r.content?.find(b => b.type === "text")?.text;
  if (text) expect(JSON.parse(text)).toEqual(sc);
  return sc;
}

const sha = "6fced556236a0b704106c8a754a54374c374b186";
const project = "batch-fixture";
const snapshot = (engine: VaultEngine) => ({
  notes: engine.vdb.db.prepare("SELECT id,rev,content_hash FROM notes ORDER BY id").all(),
  facts: engine.vdb.db.prepare("SELECT id,updated_at,valid_until FROM facts ORDER BY id").all(),
  tasks: engine.vdb.db.prepare("SELECT * FROM tasks ORDER BY id").all(),
  memory: engine.vdb.db.prepare("SELECT * FROM memory_state ORDER BY note_id").all(),
  synapses: engine.vdb.db.prepare("SELECT * FROM synapses ORDER BY note_a,note_b").all(),
});

function seed(engine: VaultEngine, root: string) {
  const note = engine.write({
    id: "n-render", project, title: "Render optimization alpha",
    body: "## Details\nWorker recovery preserves verified frames.\n## Safety\nNever overwrite an accepted frame.",
    force: true
  });
  const cp = engine.write({
    id: "chk-current", project, type: "checkpoint", title: "Current checkpoint",
    body: `## Current\nlast_reviewed_main: ${sha}\nRelease remains unverified on hardware.`, force: true,
  });
  const outside = engine.write({ id: "n-outside", project: "other-project", title: "Private other-project note", body: "Render optimization alpha. Outside secret fixture.", force: true });
  engine.addFact({ project, entity: "render", fact: "Cache alpha frame checksum.", sourceNote: note.id });
  addTask(engine.vdb, root, { project, title: "Review render queue", linkedNote: note.id, notes: "Use the accepted frames.", status: "in_progress" });
  return { note, cp, outside };
}

describe("vault_batch and vault_delta", () => {
  it("retrieves a heterogeneous read-only batch with strict project scope and typed per-item failures", async () => {
    await withClient(async (engine, client, root) => {
      const { note, outside } = seed(engine, root);
      engine.addFact({ entity: "global", fact: "Cache alpha global context." });
      engine.addFact({ project: "other-project", entity: "other", fact: "Cache alpha other context." });
      addTask(engine.vdb, root, { project: "other-project", title: "Outside task" });
      // Allow queued automatic sleep/activation from fixture writes to finish.
      await new Promise<void>(resolve => setImmediate(resolve));
      const before = snapshot(engine);
      const operations = [
        { op: "search", query: "render optimization alpha", depth: "snippets", limit: 3 },
        { op: "read", id: note.id, level: "summary", include_toc: true },
        { op: "facts", query: "Cache alpha", limit: 4 },
        { op: "tasks", status: "in_progress", include_notes: true },
        { op: "read", id: outside.id, level: "full" },
        { op: "read", id: "not-present", level: "full" },
        { op: "read", id: note.id, sections: ["does not exist"] },
        { op: "read", id: note.id, line_range: [50, 1] },
      ];
      const result = await client.callTool({ name: "vault_batch", arguments: { project: "Batch-Fixture", operations, budget_tokens: 3000 } });
      const payload = json(result, 3000);
      expect(payload.status).toBe("partial");
      expect(payload.omittedIndices).toEqual([]);
      const items = payload.items;
      expect(items).toHaveLength(8);
      expect(items[0].records).toEqual([expect.objectContaining({ id: note.id })]);
      expect(items[1]).toMatchObject({ status: "ok", id: note.id, toc: ["Details", "Safety"] });
      expect(items[2].records).toEqual([expect.objectContaining({ fact: "Cache alpha frame checksum." })]);
      expect(items[3].records).toEqual([expect.objectContaining({ title: "Review render queue", notes: "Use the accepted frames." })]);
      expect(items[4]).toMatchObject({ status: "not_found", reason: "NOTE_NOT_IN_SCOPE" });
      expect(items[5]).toMatchObject({ status: "not_found", reason: "NOTE_NOT_IN_SCOPE" });
      expect(items[6]).toMatchObject({ status: "not_found", reason: "SECTION_NOT_FOUND" });
      expect(items[7]).toMatchObject({ status: "error", reason: "INVALID_RANGE" });
      const raw = JSON.stringify(payload);
      expect(raw).not.toContain("Outside secret fixture");
      expect(raw).not.toContain("global context");
      expect(raw).not.toContain("Outside task");
      expect(snapshot(engine)).toEqual(before);
    });
  });

  it("rejects arbitrary tool dispatch, disguised writes, and nested project overrides", async () => {
    await withClient(async (engine, client, root) => {
      seed(engine, root);
      const before = snapshot(engine);
      for (const operations of [
        [{ op: "write", id: "forbidden", body: "not allowed" }],
        [{ op: "tasks", action: "delete", id: "forbidden" }],
        [{ op: "search", query: "alpha", project: "other-project" }],
        [{ op: "search", query: "alpha", mode: "semantic" }],
      ]) {
        try {
          const result = await client.callTool({ name: "vault_batch", arguments: { project, operations } });
          expect(result.isError).toBe(true);
        } catch (e) {
          expect(String(e)).toMatch(/invalid|argument|schema|params|enum|recognized/i);
        }
      }
      expect(snapshot(engine)).toEqual(before);
    });
  });

  it("keeps budgets and omission metadata exact, including structured-only transport", async () => {
    await withClient(async (engine, client, root) => {
      const { note } = seed(engine, root);
      for (let i = 0; i < 10; i++) engine.write({
        id: `n-long-${i}`, project, force: true, title: `Render alpha ${i} ` + "長\"🌊 ".repeat(120),
        body: "## Data\n" + "A long reading fixture with Unicode and escaping \"🌊\n".repeat(90)
      });
      const operations = Array.from({ length: 12 }, (_, i) => i % 2 === 0
        ? { op: "search", query: "render alpha", limit: 10 }
        : { op: "read", id: `n-long-${i % 10}`, level: "full" });
      for (const budget of [180, 250, 400, 800, 1400, 4000]) {
        const res = await client.callTool({ name: "vault_batch", arguments: { project, operations, budget_tokens: budget, format: "structured" } });
        const payload = json(res, budget);
        expect((res as Result).content).toEqual([]);
        expect(payload.truncated).toBe(true);
        const handled = [...payload.items.map((v: any) => v.index), ...payload.omittedIndices].sort((a, b) => a - b);
        expect(handled).toEqual(Array.from({ length: operations.length }, (_, i) => i));
      }
      const cached = await client.callTool({ name: "vault_batch", arguments: {
        project, operations: [{ op: "read", id: note.id, known_rev: note.rev }], budget_tokens: 500,
      }});
      expect(json(cached, 500)).toMatchObject({ status: "not_modified", items: [{ status: "not_modified", id: note.id, rev: note.rev }] });
    });
  });

  it("redistributes spare tokens across heterogeneous operations instead of stranding them", async () => {
    await withClient(async (engine, client, root) => {
      const fixtureIds: string[] = [];
      for (let i = 0; i < 5; i++) fixtureIds.push(engine.write({
        id: `n-work-conserving-${i}`, project, force: true,
        title: `Unique allocation fixture ${i}`,
        tldr: `Allocation item ${i}. ` + "Each archived benchmark confirms this measured rendering optimization. ".repeat(5),
        body: "## Details\n" + "Allocation information. ".repeat(12),
      }).id);
      await new Promise<void>(resolve => setImmediate(resolve));
      const first = getNoteByIdOrPath(engine.vdb.db, fixtureIds[0]!)!;
      const operations = [
        { op: "search", query: "Unique allocation fixture", limit: 5, depth: "snippets" },
        { op: "read", id: first.id, known_rev: first.rev },
        { op: "facts", entity: "missing-entity" },
        { op: "tasks", status: "done" },
      ];
      const before = snapshot(engine);
      const measured = json(await client.callTool({ name: "vault_batch", arguments: { project, operations, budget_tokens: 1200 } }), 1200);
      console.log(JSON.stringify({ workConservingBatch: { served: measured.tokensServed, remaining: measured.budget.remainingTokens, hits: measured.items[0]?.records?.length, requestedHits: 5 } }));
      expect(measured.items[0]).toMatchObject({ status: "ok", totalMatched: 5, hasMore: false });
      expect(measured.items[0].records).toHaveLength(5);
      expect(measured.items[0].truncated).toBeUndefined();
      expect(measured.items[0].records.map((r: any) => r.id).sort()).toEqual(fixtureIds.sort());
      expect(measured.omittedIndices).toEqual([]);
      expect(measured.items.map((item: any) => item.index)).toEqual([0, 1, 2, 3]);
      expect(snapshot(engine)).toEqual(before);
    });
  });

  it("reuses prepared reads, preserves duplicate-ID operations, and respects hard per-item caps", async () => {
    await withClient(async (engine, client, root) => {
      const fixture = engine.write({
        id: "n-allocation-large", project, force: true, title: "Long allocation fixture",
        tldr: "A large reading fixture.",
        body: "## First\n" + "long measured content with whitespace, escaping and wave 🌊 \" \n".repeat(900) +
          "\n## Last\nA requested short section remains independent.",
      });
      const { note } = seed(engine, root);
      await new Promise<void>(resolve => setImmediate(resolve));
      const operations = [
        { op: "read", id: fixture.id, level: "full", max_tokens: 300 },
        { op: "read", id: fixture.id, sections: ["Last"], max_tokens: 450 },
        { op: "read", id: note.id, known_rev: note.rev },
        { op: "facts", entity: "missing-entity" },
        { op: "tasks", status: "done" },
        { op: "read", id: fixture.id, known_rev: fixture.rev },
      ];
      const before = snapshot(engine);
      const readSpy = vi.spyOn(engine, "read");
      try {
        const measured = json(await client.callTool({ name: "vault_batch", arguments: { project, operations, budget_tokens: 1200, format: "structured" } }), 1200);
        expect(measured.omittedIndices).toEqual([]);
        expect(measured.items.map((item: any) => item.index)).toEqual([0, 1, 2, 3, 4, 5]);
        expect(measured.items[0]).toMatchObject({ id: fixture.id, status: "ok", truncated: true });
        expect(estimateTokens(JSON.stringify(measured.items[0]))).toBeLessThanOrEqual(300);
        expect(estimateTokens(JSON.stringify(measured.items[0]))).toBeGreaterThan(220);
        expect(measured.items[1]).toMatchObject({ id: fixture.id, status: "ok" });
        expect(measured.items[1].content).toContain("A requested short section remains independent.");
        expect(measured.items[5]).toMatchObject({ id: fixture.id, status: "not_modified" });
        // Only the two actual file/section reads, never one more on rebudgeting;
        // conditional revision lookups use compact note metadata.
        expect(readSpy).toHaveBeenCalledTimes(2);
        expect(snapshot(engine)).toEqual(before);
      } finally {
        readSpy.mockRestore();
      }

      // Tiny envelopes may omit whole operations but may never silently lose
      // indices, reorder duplicate IDs, or claim a clipped result is complete.
      for (const budget of [180, 230, 450]) {
        const measured = json(await client.callTool({ name: "vault_batch", arguments: { project, operations, budget_tokens: budget, format: "structured" } }), budget);
        const returned = measured.items.map((item: any) => item.index);
        console.log(JSON.stringify({ lowBudgetBatch: { budget, served: measured.tokensServed, omitted: measured.omittedIndices, returned } }));
        expect(returned).toEqual([...returned].sort((a, b) => a - b));
        expect(measured.omittedIndices).toEqual([...measured.omittedIndices].sort((a, b) => a - b));
        expect([...returned, ...measured.omittedIndices].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
        expect(measured.truncated).toBe(true);
        if (budget === 450) {
          expect(measured.omittedIndices).toEqual([]);
          expect(measured.budget.remainingTokens).toBeLessThanOrEqual(6);
        }
        expect(snapshot(engine)).toEqual(before);
      }
    });
  });

  it("returns exact deltas, separates unknown cached IDs, and preserves checkpoint under a tiny budget", async () => {
    await withClient(async (engine, client, root) => {
      const { note, cp, outside } = seed(engine, root);
      const moved = engine.write({ id: "n-moved", title: "Moved note", project, body: "A fixture.", force: true });
      const sameHash = engine.write({ id: "n-hash", title: "Hash revision check", project, body: "Stable fixture.", force: true });
      const future = engine.write({ id: "n-future", title: "Reset revision check", project, body: "Stable fixture.", force: true });
      engine.patch({ id: note.id, expectedRev: note.rev, op: "append_section", target: "Details", content: "Local update." });
      engine.patch({ id: moved.id, expectedRev: moved.rev, op: "update_meta", meta: { project: "outside" } });
      const uncached = engine.write({ id: "n-uncached", title: "Uncached note", project, body: "Just cache this.", force: true });
      const known_revs = [
        { id: note.id, rev: 1 }, { id: cp.id, rev: 1 },
        { id: outside.id, rev: 1 }, { id: moved.id, rev: 1 },
        { id: "n-missing", rev: 1 }, { id: sameHash.id, rev: 1, hash: "0".repeat(64) },
        { id: future.id, rev: 8 },
      ];
      const result = await client.callTool({ name: "vault_delta", arguments: { project, known_revs, budget_tokens: 2000 } });
      const payload = json(result, 2000);
      expect(payload.counts).toEqual({ active: 5, known: 7, unchanged: 1, changed: 3, unavailable: 3, uncached: 1 });
      expect(payload.checkpoint).toMatchObject({ id: cp.id, rev: 1, recordedCommitSha: sha });
      expect(payload.records).toHaveLength(7);
      expect(payload.remaining).toBe(0);
      expect(payload.records.find((r: any) => r.id === note.id)).toMatchObject({ state: "changed", rev: 2, previous_rev: 1, reason: "revision_changed" });
      expect(payload.records.find((r: any) => r.id === sameHash.id)).toMatchObject({ state: "changed", reason: "hash_mismatch" });
      expect(payload.records.find((r: any) => r.id === future.id)).toMatchObject({ state: "changed", reason: "revision_mismatch" });
      expect(payload.records.find((r: any) => r.id === uncached.id)).toMatchObject({ state: "uncached" });
      for (const missing of [outside.id, moved.id, "n-missing"]) {
        expect(payload.records.find((r: any) => r.id === missing)).toEqual({
          id: missing, state: "unavailable", reason: "NOTE_NOT_IN_SCOPE", previous_rev: 1,
        });
      }
      for (const budget of [180, 250, 350]) {
        const limited = await client.callTool({ name: "vault_delta", arguments: { project, known_revs, budget_tokens: budget, limit: 2 } });
        const compact = json(limited, budget);
        expect(compact.checkpoint).toMatchObject({ id: cp.id, rev: 1, recordedCommitSha: sha });
        expect(compact.hasMore).toBe(true);
        expect(compact.remaining + compact.records.length).toBe(7);
      }
      const refreshedKnown = [cp.id, note.id, sameHash.id, uncached.id, future.id].map(id => {
        const n = getNoteByIdOrPath(engine.vdb.db, id)!;
        return { id, rev: n.rev, hash: n.contentHash };
      });
      const noChanges = await client.callTool({ name: "vault_delta", arguments: { project, known_revs: refreshedKnown, budget_tokens: 500, format: "structured" } });
      expect(json(noChanges, 500)).toMatchObject({
        status: "not_modified", records: [], remaining: 0, counts: { unchanged: 5, changed: 0, unavailable: 0, uncached: 0 },
      });
    });
  });

  it("measures equivalent retrieval call and payload reduction without claiming billing savings", async () => {
    await withClient(async (engine, client, root) => {
      const { note } = seed(engine, root);
      const requests = [
        { name: "vault_search", arguments: { project, query: "render optimization alpha", depth: "index", limit: 1, format: "json", max_tokens: 800, learn: false } },
        { name: "vault_read", arguments: { id: note.id, level: "summary", format: "json", max_tokens: 800, learn: false } },
        { name: "vault_fact", arguments: { project, action: "list", limit: 1 } },
        { name: "vault_task", arguments: { project, action: "list", limit: 1 } },
      ];
      const separate = [];
      for (const request of requests) separate.push(await client.callTool(request));
      const batch = await client.callTool({ name: "vault_batch", arguments: {
        project, budget_tokens: 2400,
        operations: [
          { op: "search", query: "render optimization alpha", depth: "index", limit: 1 },
          { op: "read", id: note.id, level: "summary", include_toc: true },
          { op: "facts", limit: 1 }, { op: "tasks", include_notes: true, limit: 1 },
        ]
      }});
      const p = json(batch, 2400);
      expect(p.omittedIndices).toEqual([]);
      expect(p.items).toHaveLength(4);
      expect(p.items[0].records[0].id).toBe(note.id);
      expect(p.items[1].id).toBe(note.id);
      expect(p.items[2].records[0].fact).toBe("Cache alpha frame checksum.");
      expect(p.items[3].records[0].title).toBe("Review render queue");
      const payloadBytes = (r: unknown) => Buffer.byteLength(JSON.stringify(r));
      const separateBytes = separate.reduce((sum, r) => sum + payloadBytes(r), 0);
      const batchBytes = payloadBytes(batch);
      const structuredBatch = await client.callTool({ name: "vault_batch", arguments: {
        project, budget_tokens: 2400, format: "structured",
        operations: [{ op: "search", query: "render optimization alpha", depth: "index", limit: 1 }, { op: "read", id: note.id, level: "summary", include_toc: true }, { op: "facts", limit: 1 }, { op: "tasks", include_notes: true, limit: 1 }],
      }});
      const compactBytes = payloadBytes(structuredBatch);
      console.log(JSON.stringify({ batchBenchmark: { separateCalls: 4, batchedCalls: 1, separateBytes, batchBytes, structuredBatchBytes: compactBytes } }));
      expect(batchBytes).toBeLessThan(separateBytes);
      expect(compactBytes).toBeLessThan(batchBytes);
    });
  });
});
