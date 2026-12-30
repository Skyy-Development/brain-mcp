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

const repo = "https://github.com/acme/assist-fixture";
const head = "a".repeat(40);
const pin = { repo_root: repo, commit_sha: head };
const f = (name: string, content: string) => ({ path: name, content, sha256: sha256(content) });
let code = 0;
const module = (...imports: string[]) => `${imports.map(value => `import ${JSON.stringify(value)};`).join("\n")}\nexport function probe${++code}() { return 1; }`;
const files = () => [
  f("src/app.ts", module("./bridge.js", "external-lib")),
  f("src/bridge.ts", module("./core.js")),
  f("src/core.ts", module("./bridge.js")),
  f("src/consumer.ts", module("./app.js")),
  f("src/nested/util.ts", module()),
  f("tests/direct.test.ts", module("../src/app.js")),
  f("tests/integration.spec.ts", module("../src/consumer.js")),
  f("tests/unrelated.test.ts", module()),
  f("root.ts", module()),
];
type Result = { content: { type: string; text?: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
const data = (result: Result) => result.structuredContent?.data as Record<string, any>;
const status = (result: Result) => result.structuredContent?.status;
const text = (result: Result) => result.content[0]?.text ?? "";

async function withClient(fn: (call: (name: string, args: Record<string, unknown>) => Promise<Result>, engine: VaultEngine) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brain-code-assist-"));
  const engine = new VaultEngine(root);
  engine.init();
  const server = createVaultMcpServer(engine);
  const client = new Client({ name: "code-assist-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st); await client.connect(ct);
  const call = async (name: string, args: Record<string, unknown>) => await client.callTool({ name, arguments: args }) as Result;
  try { await fn(call, engine); } finally {
    await client.close(); await server.close(); engine.close(); fs.rmSync(root, { force: true, recursive: true });
  }
}

describe("cached code assist tools", () => {
  it("returns exact bounded import paths, cycles, deterministic tree and explicit traversal limits", async () => withClient(async (call, engine) => {
    const seed = await call("vault_code", { action: "ingest_files", ...pin, replace_index: true, files: files() });
    expect(seed.isError).not.toBe(true);
    // Same paths in another repo may never affect this graph.
    await call("vault_code", { action: "ingest_files", repo_root: "https://github.com/acme/other", commit_sha: head, replace_index: true,
      files: [f("src/core.ts", module()), f("tests/wrong.test.ts", module("../src/core.js"))] });
    const before = engine.vdb.db.prepare("SELECT repo_root,rel_path,content_hash,commit_sha FROM code_files ORDER BY repo_root,rel_path").all();
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network forbidden in cached tools"));
    try {
      let res = await call("vault_trace", { ...pin, from_file: "src/app.ts", to_file: "src/core.ts" });
      expect(res.isError, text(res)).not.toBe(true);
      expect(data(res)).toMatchObject({ scope: { repoRoot: repo, commitSha: head, coverage: "indexed_subset", identity: "uploaded_claim" }, pathFound: true, path: ["src/app.ts", "src/bridge.ts", "src/core.ts"], distance: 2 });
      res = await call("vault_trace", { ...pin, from_file: "src/core.ts", to_file: "src/app.ts", direction: "importers" });
      expect(data(res).path).toEqual(["src/core.ts", "src/bridge.ts", "src/app.ts"]);
      res = await call("vault_trace", { ...pin, from_file: "src/core.ts", max_depth: 12 });
      expect(data(res).nodes).toEqual([{ file: "src/core.ts", depth: 0 }, { file: "src/bridge.ts", depth: 1, via: "src/core.ts" }]);
      expect(data(res).traversalTruncated).toBe(false);
      res = await call("vault_trace", { ...pin, from_file: "src/app.ts", to_file: "src/core.ts", max_nodes: 2 });
      expect(status(res)).toBe("partial"); expect(data(res).pathFound).toBe(false); expect(data(res).stopReasons).toContain("node_limit");
      res = await call("vault_trace", { ...pin, from_file: "src/app.ts", to_file: "src/core.ts", max_edges: 1 });
      expect(data(res).edgesExamined).toBe(1); expect(data(res).stopReasons).toContain("edge_limit"); expect(data(res).path).toBeNull();
      res = await call("vault_trace", { ...pin, from_file: "src/app.ts", to_file: "src/core.ts", max_depth: 0 });
      expect(data(res).stopReasons).toContain("depth_limit");
      res = await call("vault_trace", { ...pin, from_file: "src/app.ts", to_file: "tests/unrelated.test.ts", max_depth: 12 });
      expect(status(res)).toBe("no_match"); expect(data(res).traversalTruncated).toBe(false);
      res = await call("vault_trace", { ...pin, from_file: "core.ts" });
      expect(status(res)).toBe("not_found"); expect(data(res).missingIndexedFiles).toEqual(["core.ts"]);
      expect(fetch).not.toHaveBeenCalled();
      expect(engine.vdb.db.prepare("SELECT repo_root,rel_path,content_hash,commit_sha FROM code_files ORDER BY repo_root,rel_path").all()).toEqual(before);
    } finally { fetch.mockRestore(); }
  }));

  it("finds reverse-dependent tests as candidates, distinguishes missing seeds and maps directory scopes", async () => withClient(async call => {
    expect((await call("vault_code", { action: "ingest_files", ...pin, replace_index: true, files: files() })).isError).not.toBe(true);
    let res = await call("vault_impact", { ...pin, files: ["src/core.ts", "src/not-indexed.ts"], max_depth: 8, max_tokens: 2000 });
    expect(status(res)).toBe("partial"); expect(data(res).missingIndexedFiles).toEqual(["src/not-indexed.ts"]);
    expect(data(res).candidateTests.map((x: any) => x.file)).toEqual(["tests/direct.test.ts", "tests/integration.spec.ts"]);
    expect(data(res).candidateTests[0]).toMatchObject({ changedOrigin: "src/core.ts", via: "src/app.ts", depth: 3 });
    expect(data(res).impacted.map((x: any) => x.file)).toEqual(["src/bridge.ts", "src/app.ts", "src/consumer.ts"]);
    res = await call("vault_impact", { ...pin, files: ["src/core.ts", "src/bridge.ts"], max_nodes: 1 });
    expect(res.isError).toBe(true); expect(res.structuredContent?.error).toMatchObject({ code: "NODE_LIMIT_BELOW_SEEDS" });
    res = await call("vault_repo_summary", { ...pin, max_tokens: 2000 });
    expect(data(res)).toMatchObject({ indexedFiles: 9, moduleCount: 3, languageCount: 1, modules: [
      expect.objectContaining({ path: "src/", files: 5 }), expect.objectContaining({ path: "tests/", files: 3 }), expect.objectContaining({ path: ".", files: 1 })],
      resolvedImports: 6, unresolvedImports: 1 });
    res = await call("vault_repo_summary", { ...pin, prefix: "src/", max_tokens: 2000 });
    expect(data(res)).toMatchObject({ prefix: "src/", indexedFiles: 5, modules: [expect.objectContaining({ path: ".", files: 4 }), expect.objectContaining({ path: "nested/", files: 1 })] });
    res = await call("vault_repo_summary", { ...pin, prefix: "src/not-indexed" });
    expect(status(res)).toBe("not_found");
    res = await call("vault_repo_summary", { repo_root: "acme/assist-fixture", commit_sha: head, max_tokens: 2000 });
    expect(data(res).scope).toMatchObject({ repoRoot: repo, commitSha: head });
  }));

  it("rejects historical, branch and mixed scopes instead of resolving or guessing main", async () => withClient(async call => {
    await call("vault_code", { action: "ingest_files", ...pin, replace_index: true, files: files() });
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network"));
    try {
      for (const [name,args] of [
        ["vault_trace", { ...pin, commit_sha: "b".repeat(40), from_file: "src/app.ts" }],
        ["vault_impact", { ...pin, commit_sha: "b".repeat(40), files: ["src/core.ts"] }],
        ["vault_repo_summary", { ...pin, commit_sha: "b".repeat(40) }],
      ] as const) {
        const res = await call(name, { ...args });
        expect(res.isError).toBe(true); expect(res.structuredContent?.error).toMatchObject({ code: "INDEX_REF_UNAVAILABLE" });
      }
      expect((await call("vault_repo_summary", { repo_root: repo + "/tree/old" })).structuredContent?.error).toMatchObject({ code: "EXPLICIT_REF_REQUIRED" });
      expect((await call("vault_repo_summary", { ...pin, branch: "main" })).structuredContent?.error).toMatchObject({ code: "EXPLICIT_REF_REQUIRED" });
      expect((await call("vault_repo_summary", { ...pin, commit_sha: head.slice(0,7) })).structuredContent?.error).toMatchObject({ code: "FULL_COMMIT_SHA_REQUIRED" });
      expect((await call("vault_repo_summary", { repo_root: "https://github.com/acme/unindexed" })).structuredContent?.error).toMatchObject({ code: "REPOSITORY_NOT_INDEXED" });
      expect((await call("vault_trace", { ...pin, from_file: "../private.ts" })).structuredContent?.error).toMatchObject({ code: "INVALID_RELATIVE_PATH" });
      const newer = "c".repeat(40);
      await call("vault_code", { action: "ingest_files", repo_root: repo, commit_sha: newer, files: [f("src/new.ts", module())] });
      expect((await call("vault_repo_summary", { repo_root: repo, commit_sha: newer })).structuredContent?.error).toMatchObject({ code: "INDEX_REF_UNAVAILABLE" });
      const mixed = await call("vault_repo_summary", { repo_root: repo });
      expect(data(mixed).scope).toMatchObject({ commitSha: null, indexedHeadSha: newer, identity: "mixed_index" });
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  }));

  it("preserves response budgets and avoids repeated dependency calls for a 12-hop path", async () => withClient(async call => {
    const chain = Array.from({ length: 13 }, (_, i) => f(`long/step-${i}.ts`, module(...(i < 12 ? [`./step-${i+1}.js`] : []))));
    await call("vault_code", { action: "ingest_files", ...pin, replace_index: true, files: chain });
    const start = performance.now();
    let previousTokens = 0;
    for (let i=0; i<12; i++) {
      const res = await call("vault_code", { action: "deps", repo_root: repo, file: `long/step-${i}.ts` });
      expect(data(res).imports).toContainEqual({ targetSpec: `./step-${i+1}.js`, resolvedPath: `long/step-${i+1}.ts` });
      previousTokens += estimateTokens(text(res));
    }
    const oldMs = performance.now() - start;
    const t0 = performance.now();
    const res = await call("vault_trace", { ...pin, from_file: "long/step-0.ts", to_file: "long/step-12.ts", max_depth: 12, max_tokens: 1500 });
    const newMs = performance.now() - t0;
    expect(data(res).path).toEqual(Array.from({ length: 13 }, (_, i) => `long/step-${i}.ts`));
    expect(data(res).distance).toBe(12);
    const newTokens = estimateTokens(text(res));
    process.stdout.write(`TRACE_WORKFLOW calls=12->1 text_estimate_tokens=${previousTokens}->${newTokens} roundtrip_ms=${oldMs.toFixed(2)}->${newMs.toFixed(2)}\n`);
    expect(newTokens).toBeLessThan(previousTokens);
    for (const budget of [250, 300, 450, 700]) {
      const bounded = await call("vault_trace", { ...pin, from_file: "long/step-0.ts", to_file: "long/step-12.ts", max_depth: 12, max_tokens: budget });
      expect(estimateTokens(text(bounded))).toBeLessThanOrEqual(budget);
      expect(data(bounded).scope).toMatchObject({ repoRoot: repo, commitSha: head });
      if (data(bounded)?.path) expect(data(bounded).path).toHaveLength(13);
      else expect(bounded.structuredContent?.truncated).toBe(true);
    }
  }));
});
