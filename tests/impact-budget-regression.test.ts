import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { estimateTokens } from "../src/core/tokens.js";
import { sha256 } from "../src/core/fs-atomic.js";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { VaultEngine } from "../src/store/engine.js";
import { prioritizeImpactNodes, type DependencyNode } from "../src/store/code-assist.js";

const repo = "https://github.com/acme/impact-budget-fixture";
const head = "b".repeat(40);
const pin = { repo_root: repo, commit_sha: head };
const seed = "src/services/cinematic-director.js";
const renderer = "src/services/renderer.js";
const directTest = "tests/cinematic-director.test.js";
const missing = "src/services/not-indexed.js";

function fixtureFile(name: string, ...dependencies: string[]) {
  const content = dependencies.map(dep => `import ${JSON.stringify(dep)};`).join("\n") + "\nexport const value = 1;";
  return { path: name, content, sha256: sha256(content) };
}
const files = [
  fixtureFile(seed),
  fixtureFile(renderer, "./cinematic-director.js"),
  ...Array.from({ length: 12 }, (_, i) => fixtureFile(`src/services/consumer-${i.toString().padStart(2, "0")}.js`, "./renderer.js")),
  fixtureFile(directTest, "../src/services/cinematic-director.js"),
  ...Array.from({ length: 25 }, (_, i) => fixtureFile(`tests/render-integration-${i.toString().padStart(2, "0")}.test.js`, "../src/services/renderer.js")),
  fixtureFile("tests/unrelated.test.js"),
];
type Result = { structuredContent?: Record<string, any>; content: { text?: string }[]; isError?: boolean };
async function withClient(fn: (call: (name: string, args: Record<string, unknown>) => Promise<Result>, engine: VaultEngine) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brain-impact-budget-"));
  const engine = new VaultEngine(root);
  engine.init();
  const server = createVaultMcpServer(engine);
  const client = new Client({ name: "impact-budget-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st); await client.connect(ct);
  const call = async (name: string, args: Record<string, unknown>) => await client.callTool({ name, arguments: args }) as Result;
  try { await fn(call, engine); } finally {
    await client.close(); await server.close(); engine.close(); fs.rmSync(root, { force: true, recursive: true });
  }
}
function checkEnvelope(result: Result, budget: number): Record<string, any> {
  const raw = result.content[0]?.text ?? "";
  expect(result.isError, raw).not.toBe(true);
  expect(estimateTokens(raw)).toBeLessThanOrEqual(budget);
  const actual = JSON.parse(raw);
  expect(actual).toEqual(result.structuredContent);
  expect(actual.tokensServed).toBe(estimateTokens(raw));
  return actual;
}

describe("impact priority and output budgeting", () => {
  it("balances direct tests with direct importers and multiple changed origins before deeper nodes", () => {
    const n = (file: string, depth: number, origin: string, via = origin): DependencyNode => ({ file, depth, origin, via });
    const nodes = [
      { file: "alpha.ts", depth: 0, origin: "alpha.ts", via: null },
      { file: "beta.ts", depth: 0, origin: "beta.ts", via: null },
      n("aa.ts", 1, "alpha.ts"),
      n("ab.ts", 1, "alpha.ts"),
      n("ac.ts", 1, "alpha.ts"),
      n("tests/a.test.ts", 1, "alpha.ts"),
      n("ba.ts", 1, "beta.ts"),
      n("tests/b.test.ts", 1, "beta.ts"),
      n("tests/c.test.ts", 2, "alpha.ts", "aa.ts"),
      n("deep.ts", 2, "alpha.ts", "aa.ts"),
    ];
    expect(prioritizeImpactNodes(nodes).map(entry => [entry.category, entry.node.file])).toEqual([
      ["impacted", "aa.ts"],
      ["candidateTests", "tests/a.test.ts"],
      ["impacted", "ba.ts"],
      ["candidateTests", "tests/b.test.ts"],
      ["impacted", "ab.ts"],
      ["impacted", "ac.ts"],
      ["impacted", "deep.ts"],
      ["candidateTests", "tests/c.test.ts"],
    ]);
  });

  it("retains direct production impact and direct tests at 700 tokens; complete counts at every budget", async () => withClient(async (call, engine) => {
    expect((await call("vault_code", { action: "ingest_files", ...pin, replace_index: true, files })).isError).not.toBe(true);
    // Lookalike paths and tests from another repository must not leak into the graph.
    expect((await call("vault_code", { action: "ingest_files", repo_root: repo + "-other", commit_sha: head, replace_index: true,
      files: [fixtureFile(seed), fixtureFile("tests/wrong.test.js", "../src/services/cinematic-director.js")] })).isError).not.toBe(true);
    const before = engine.vdb.db.prepare("SELECT repo_root,rel_path,content_hash,commit_sha FROM code_files ORDER BY repo_root,rel_path").all();
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network forbidden"));
    try {
      const args = { ...pin, files: [seed], max_depth: 2, max_nodes: 40 };
      const large = checkEnvelope(await call("vault_impact", { ...args, max_tokens: 4000 }), 4000);
      expect(large.status).toBe("ok");
      expect(large.truncated).toBe(false);
      expect(large.data.delivered).toEqual({
        impacted: { returned: 13, total: 13 },
        candidateTests: { returned: 26, total: 26 },
        changedFiles: { returned: 1, total: 1 },
        missingIndexedFiles: { returned: 0, total: 0 },
      });
      expect(large.data.impactedFileCount).toBe(39);
      expect(large.data.candidateTestCount).toBe(26);
      expect(large.data.testEvidence).toContain("not executed coverage");
      for (const budget of [250, 300, 450, 700, 1000, 2000, 4000]) {
        const res = checkEnvelope(await call("vault_impact", { ...args, max_tokens: budget }), budget);
        const d = res.data;
        expect(d.scope).toMatchObject({ repoRoot: repo, commitSha: head, coverage: "indexed_subset", identity: "uploaded_claim" });
        expect(d.impactedFileCount).toBe(39);
        expect(d.candidateTestCount).toBe(26);
        // Extremely small envelopes may omit whole path lists, but always give
        // exact omission totals instead of implying successful enumeration.
        if (d.delivered) {
          expect(d.delivered.impacted).toEqual({ returned: d.impacted.length, total: 13 });
          expect(d.delivered.candidateTests).toEqual({ returned: d.candidateTests.length, total: 26 });
          expect(d.delivered.changedFiles).toEqual({ returned: d.changedFiles.length, total: 1 });
          expect(d.impacted).toEqual(large.data.impacted.slice(0, d.impacted.length));
          expect(d.candidateTests).toEqual(large.data.candidateTests.slice(0, d.candidateTests.length));
        } else {
          expect(d.omitted).toMatchObject({ impacted: 13, candidateTests: 26, changedFiles: 1 });
        }
        if (budget >= 700) {
          expect(d.changedFiles).toEqual([seed]);
          expect(d.impacted[0]).toEqual({ file: renderer, depth: 1, via: seed, changedOrigin: seed });
          expect(d.candidateTests[0]).toEqual({ file: directTest, depth: 1, via: seed, changedOrigin: seed });
          expect(Math.abs(d.impacted.length - d.candidateTests.length)).toBeLessThanOrEqual(Math.max(1, d.candidateTests.length - 13));
          expect(d.testEvidence).toContain("not executed coverage");
        }
        if (budget === 700) {
          expect(res.status).toBe("partial");
          expect(res.truncated).toBe(true);
          expect(res.stopReason).toBe("token_budget_exhausted");
          expect(d.traversalTruncated).toBe(false);
          expect(d.outputTruncated).toBe(true);
          process.stdout.write(`IMPACT_BUDGET budget=700 production=${d.impacted.length}/13 tests=${d.candidateTests.length}/26 tokens=${res.tokensServed}\n`);
        }
      }
      const repeat = checkEnvelope(await call("vault_impact", { ...args, max_tokens: 700 }), 700);
      expect(repeat).toEqual(checkEnvelope(await call("vault_impact", { ...args, max_tokens: 700 }), 700));
      const bounded = checkEnvelope(await call("vault_impact", { ...args, files: [seed, missing], max_depth: 1, max_tokens: 700 }), 700);
      expect(bounded.data).toMatchObject({
        changedFiles: [seed], missingIndexedFiles: [missing], traversalTruncated: true, stopReasons: ["depth_limit"],
        impacted: [{ file: renderer, depth: 1, via: seed, changedOrigin: seed }],
        candidateTests: [{ file: directTest, depth: 1, via: seed, changedOrigin: seed }],
        delivered: { impacted: { returned: 1, total: 1 }, candidateTests: { returned: 1, total: 1 } },
      });
      expect(bounded.status).toBe("partial");
      expect(bounded.stopReason).toBe("limit_reached");
      const absent = checkEnvelope(await call("vault_impact", { ...args, files: [missing], max_tokens: 700 }), 700);
      expect(absent.status).toBe("not_found");
      expect(absent.data).toMatchObject({ missingIndexedFiles: [missing], impactedFileCount: 0, candidateTestCount: 0, delivered: { missingIndexedFiles: { returned: 1, total: 1 } } });
      expect(fetch).not.toHaveBeenCalled();
      expect(engine.vdb.db.prepare("SELECT repo_root,rel_path,content_hash,commit_sha FROM code_files ORDER BY repo_root,rel_path").all()).toEqual(before);
    } finally { fetch.mockRestore(); }
  }));
});
