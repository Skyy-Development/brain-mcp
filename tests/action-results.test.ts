import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { estimateTokens } from "../src/core/tokens.js";
import { sha256 } from "../src/core/fs-atomic.js";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { VaultEngine } from "../src/store/engine.js";

describe("Structured collaboration, code and workbench results", () => {
  let root: string;
  let engine: VaultEngine;
  let client: Client;
  let server: ReturnType<typeof createVaultMcpServer>;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-results-"));
    engine = new VaultEngine(root);
    engine.init();
    server = createVaultMcpServer(engine, { authIdentity: "test-agent" });
    client = new Client({ name: "test-agent", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
    engine.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function invoke(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ provenance: { tool: name }, action: args.action });
    return result;
  }

  it("preserves JSON and text output with machine-readable lease conflicts and partial releases", async () => {
    const request = { action: "claim", resources: ["a.ts", "b.ts"], commit_sha: "abcdef1" };
    const claim = await invoke("vault_collab", { ...request, agent_id: "a", format: "json" });
    const json = JSON.parse((claim.content as { text: string }[])[0]!.text);
    expect(json.claims).toHaveLength(2);
    expect(claim.structuredContent).toMatchObject({ status: "ok", truncated: false, data: json });
    const rejected = await invoke("vault_collab", { ...request, agent_id: "b" });
    expect(rejected.content).toMatchObject([{ text: expect.stringContaining("CONFLICT") }]);
    expect(rejected.structuredContent).toMatchObject({
      status: "conflict", data: { ok: false, conflictCount: 2, claims: [] },
    });
    const released = await invoke("vault_collab", {
      action: "release", lease_id: json.lease_id, resources: ["a.ts"],
    });
    expect(released.structuredContent).toMatchObject({ data: { released_ids: [json.claims[0].id] } });
  });

  it("retains repository, commit and line references without duplicating source text", async () => {
    const repo_root = "example/results";
    const commit_sha = "1234567890abcdef1234567890abcdef12345678";
    const content = "export function example() {}\n" + "// private fixture\n".repeat(100);
    const ingest = await invoke("vault_code", {
      action: "ingest_files", repo_root, commit_sha,
      files: [{ path: "entry.ts", content, sha256: sha256(content) }],
    });
    expect(ingest.structuredContent).toMatchObject({
      data: { repoRoot: repo_root, commitSha: commit_sha, filesUpdated: 1 },
    });
    const symbols = await invoke("vault_code", { action: "search_symbols", repo_root, query: "example" });
    expect(symbols.structuredContent).toMatchObject({
      data: { items: [{ name: "example", relPath: "entry.ts", startLine: 1 }] },
    });
    const read = await invoke("vault_workbench", {
      action: "read_file", file: "entry.ts", repo_root, commit_sha, max_tokens: 150,
    });
    expect(estimateTokens((read.content as { text: string }[])[0]!.text)).toBeLessThanOrEqual(150);
    expect(read.structuredContent).toMatchObject({
      truncated: true, data: { file: "entry.ts", startLine: 1, source: "cache", commitSha: commit_sha },
    });
    expect(JSON.stringify(read.structuredContent)).not.toContain("private fixture");
    const matches = await invoke("vault_workbench", { action: "grep_files", repo_root, query: "fixture", limit: 1 });
    expect(matches.structuredContent).toMatchObject({
      truncated: true, data: { count: 1, items: [{ file: "entry.ts", line: 2, commitSha: commit_sha }] },
    });
  });

  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

  it("keeps identical workbench images independent across projects when deleting a copy", async () => {
    const request = { action: "attach_media", name: "logo", base64: png };
    const first = await invoke("vault_workbench", { ...request, project: "one" });
    const second = await invoke("vault_workbench", { ...request, project: "two" });
    const firstId = (first.structuredContent as { data: { id: string } }).data.id;
    const secondId = (second.structuredContent as { data: { id: string } }).data.id;
    expect(firstId).not.toBe(secondId);
    await invoke("vault_workbench", { action: "delete_media", id: secondId });
    const copy = await invoke("vault_workbench", { action: "get_media", id: firstId });
    expect(copy.content).toMatchObject([{ type: "text" }, { type: "image", data: png }]);
  });

  it("exposes compact artifact references and reports a skipped note link as partial", async () => {
    const content = "example contents\n".repeat(200);
    const publish = await invoke("vault_workbench", { action: "publish", name: "example", content });
    expect(publish.structuredContent).toMatchObject({
      status: "ok", data: { id: "wb-example", rev: 1, contentHash: sha256(content) },
    });
    expect(JSON.stringify(publish.structuredContent)).not.toContain("example contents");
    const media = await invoke("vault_workbench", {
      action: "attach_media", note_id: "missing", name: "image",
      base64: png,
    });
    expect(media.structuredContent).toMatchObject({
      status: "partial", data: { mimeType: "image/png", errors: [{ id: "missing", code: "NOTE_LINK_SKIPPED" }] },
    });
  });
});
