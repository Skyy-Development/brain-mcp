import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { sha256 } from "../src/core/fs-atomic.js";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { VaultEngine } from "../src/store/engine.js";

type Data = Record<string, any>;

async function withClient(run: (call: (name: string, args: Data) => Promise<Data>, engine: VaultEngine) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brain-provenance-vault-"));
  const engine = new VaultEngine(root);
  engine.init();
  const server = createVaultMcpServer(engine, { authIdentity: "agent:ci" });
  const client = new Client({ name: "code-provenance-test", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(st), client.connect(ct)]);
    const call = async (name: string, args: Data): Promise<Data> => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      return (result.structuredContent as { data: Data }).data;
    };
    await run(call, engine);
  } finally {
    await client.close();
    await server.close();
    engine.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function tar(sha: string, files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [file, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(`fixture-${sha.slice(0, 7)}/${file}`, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return zlib.gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

describe("source provenance and incomplete-cache regressions", () => {
  it("uses the immutable local Git tree when an indexed working tree omits a deleted file, and resolves JSON imports", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "brain-provenance-git-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    try {
      git("init", "-q");
      fs.mkdirSync(path.join(repo, "src"));
      fs.writeFileSync(path.join(repo, "src", "config.json"), '{"marker":"JSON_PROBE"}');
      fs.writeFileSync(path.join(repo, "src", "app.ts"), 'import config from "./config.json";\nexport function committedProbe() { return config.marker; }\n');
      fs.writeFileSync(path.join(repo, "src", "removed.ts"), "export function deletedOnDisk() { return 1; }\n");
      git("add", ".");
      git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base");
      const sha = git("rev-parse", "HEAD");
      await withClient(async (call, engine) => {
        await call("vault_code", { action: "index_repo", repo_root: repo });
        let result = await call("vault_code", { action: "deps", repo_root: repo, file: "src/app.ts" });
        expect(result.imports).toContainEqual({ targetSpec: "./config.json", resolvedPath: "src/config.json" });
        fs.unlinkSync(path.join(repo, "src", "removed.ts"));
        fs.unlinkSync(path.join(repo, "src", "config.json"));
        await call("vault_code", { action: "index_repo", repo_root: repo });
        const before = engine.vdb.db.prepare("SELECT rel_path, commit_sha, content_hash FROM code_files ORDER BY rel_path").all();
        const pinned = { repo_root: repo, commit_sha: sha };
        result = await call("vault_code", { action: "search_symbols", ...pinned, query: "deletedOnDisk" });
        expect(result.commitSha).toBe(sha);
        expect(result.items.map((item: Data) => item.name)).toEqual(["deletedOnDisk"]);
        expect(result.coverage).toBe("bounded_snapshot");
        result = await call("vault_code", { action: "deps", ...pinned, file: "src/app.ts" });
        expect(result.imports).toContainEqual({ targetSpec: "./config.json", resolvedPath: "src/config.json" });
        result = await call("vault_code", { action: "deps", ...pinned, file: "src/config.json" });
        expect(result.fileFound).toBe(true);
        expect(result.importedBy).toContain("src/app.ts");
        result = await call("vault_code", { action: "deps", ...pinned, file: "src/never.ts" });
        expect(result.fileFound).toBe(false);
        result = await call("vault_workbench", { action: "grep_files", ...pinned, prefix: "src/conf", query: "JSON_PROBE" });
        expect(result.items.map((item: Data) => item.file)).toEqual(["src/config.json"]);
        expect(result.coverage).toBe("git_tree");
        expect(engine.vdb.db.prepare("SELECT rel_path, commit_sha, content_hash FROM code_files ORDER BY rel_path").all()).toEqual(before);
      });
    } finally { fs.rmSync(repo, { recursive: true, force: true }); }
  });

  it("does not relabel mixed remote-ingest revisions, even after an anchored delta", async () => {
    const repo = "test/provenance-remote";
    const sha1 = "a".repeat(40), sha2 = "b".repeat(40), sha3 = "c".repeat(40);
    const file = (name: string, content: string) => ({ path: name, content, sha256: sha256(content) });
    await withClient(async (call) => {
      await call("vault_code", { action: "ingest_files", repo_root: repo, commit_sha: sha1, replace_index: true,
        files: [file("src/old.ts", "export function oldBranchProbe() {}"), file("src/unchanged.ts", "export function reusedProbe() {}")],
        commits: [{ sha: sha1, subject: "old unrelated branch probe", committed_at: "2020-01-01T00:00:00Z" }] });
      await call("vault_code", { action: "ingest_files", repo_root: repo, commit_sha: sha2,
        files: [file("src/new.ts", "export function newBranchProbe() {}"), file("src/unchanged.ts", "export function reusedProbe() {}")],
        commits: [{ sha: sha2, subject: "new branch probe", committed_at: "2021-01-01T00:00:00Z" }] });
      const pin = { repo_root: repo, commit_sha: sha2 };
      let result = await call("vault_code", { action: "search_symbols", ...pin, query: "oldBranchProbe" });
      expect(result.count).toBe(0);
      expect(result.coverage).toBe("revision_cache");
      result = await call("vault_code", { action: "deps", ...pin, file: "src/old.ts" });
      expect(result.fileFound).toBe(false);
      result = await call("vault_workbench", { action: "list_files", ...pin, prefix: "src/" });
      expect(result.files.map((entry: Data) => entry.path)).toEqual(["src/new.ts", "src/unchanged.ts"]);
      result = await call("vault_workbench", { action: "list_files", repo_root: repo, commit_sha: sha1.slice(0, 7), prefix: "src/nope" });
      expect(result.commitSha).toBe(sha1);
      expect(result.files).toEqual([]);
      result = await call("vault_workbench", { action: "read_file", repo_root: repo, commit_sha: sha2.slice(0, 7), file: "src/unchanged.ts" });
      expect(result.commitSha).toBe(sha2);
      result = await call("vault_code", { action: "find_commits", ...pin });
      expect(result.historyScope).toBe("exact_cached_commit");
      expect(result.items.map((entry: Data) => entry.sha)).toEqual([sha2]);
      await call("vault_code", { action: "ingest_files", repo_root: repo, commit_sha: sha3, base_sha: sha2, files: [file("src/final.ts", "export function thirdBranchProbe() {}")] });
      result = await call("vault_code", { action: "search_symbols", repo_root: repo, commit_sha: sha3, query: "oldBranchProbe" });
      expect(result.count).toBe(0);
      result = await call("vault_workbench", { action: "list_files", repo_root: repo, commit_sha: sha3 });
      expect(result.files.map((entry: Data) => entry.path)).toEqual(["src/final.ts"]);
      result = await call("vault_workbench", { action: "grep_files", repo_root: repo, commit_sha: sha3, query: "oldBranchProbe" });
      expect(result.count).toBe(0);
    });
  });

  it("explicit GitHub head queries bypass sparse indexes and coalesce concurrent snapshot reads without mutating index rows", async () => {
    const main = "d".repeat(40), old = "e".repeat(40);
    const repo = "https://github.com/acme/provenance-regression";
    const snapshots = new Map<string, Record<string, string>>([
      [main, { "src/a.ts": "export function indexedProbe() {}", "src/config.json": '{"value":"CURRENT_JSON"}', "src/z.ts": 'import config from "./config.json";\nexport function unindexedProbe() { return config.value; }\n', "README.md": "CURRENT_README" }],
      [old, { "src/old.ts": "export function historicalProbe() {}", "src/config.json": '{"value":"OLD_JSON"}' }],
    ]);
    const downloads = new Map<string, number>();
    const mock = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      const p = u.pathname.replace("/repos/acme/provenance-regression", "");
      const json = (body: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (!p) return json({ default_branch: "main", private: true });
      if (p === "/commits") return json([{ sha: main, commit: { message: "head", author: { name: "test", date: "2026-01-01T00:00:00Z" } } }]);
      if (p.startsWith("/commits/")) {
        const ref = p.slice("/commits/".length);
        const sha = ref === "main" ? main : ref;
        if (!snapshots.has(sha)) return json({ message: "not found" }, 422);
        return json({ sha, files: [] });
      }
      if (p.startsWith("/tarball/")) {
        const sha = p.slice("/tarball/".length), files = snapshots.get(sha);
        if (!files) return json({ message: "not found" }, 404);
        downloads.set(sha, (downloads.get(sha) ?? 0) + 1);
        res.writeHead(200, { "content-type": "application/gzip" });
        return res.end(tar(sha, files));
      }
      if (p.startsWith("/git/trees/")) {
        const sha = p.slice("/git/trees/".length), files = snapshots.get(sha);
        return files ? json({ truncated: false, tree: Object.keys(files).map((file) => ({ path: file, type: "blob" })) }) : json({}, 404);
      }
      if (p.startsWith("/contents/")) {
        const file = p.slice("/contents/".length);
        const content = snapshots.get(u.searchParams.get("ref") ?? "")?.[file];
        if (typeof content !== "string") return json({}, 404);
        res.writeHead(200, { "content-type": "text/plain" }); return res.end(content);
      }
      return json({}, 404);
    });
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", resolve));
    const previousApi = process.env.GITHUB_API_URL, previousToken = process.env.VAULT_GITHUB_TOKEN;
    process.env.GITHUB_API_URL = `http://127.0.0.1:${(mock.address() as { port: number }).port}`;
    process.env.VAULT_GITHUB_TOKEN = "test-token";
    try {
      await withClient(async (call, engine) => {
        await call("vault_code", { action: "index_repo", repo_root: repo, max_files: 1, max_commits: 1 });
        const indexRows = () => engine.vdb.db.prepare("SELECT rel_path, commit_sha, content_hash FROM code_files ORDER BY rel_path").all();
        const before = indexRows();
        expect(before).toHaveLength(1);
        await call("vault_workbench", { action: "read_file", repo_root: repo, file: "src/z.ts" });
        expect(indexRows()).toEqual(before);
        const pin = { repo_root: repo, commit_sha: main };
        const beforeTar = downloads.get(main) ?? 0;
        const [syms, deps, grep, listing] = await Promise.all([
          call("vault_code", { action: "search_symbols", ...pin, query: "unindexedProbe" }),
          call("vault_code", { action: "deps", ...pin, file: "src/z.ts" }),
          call("vault_workbench", { action: "grep_files", ...pin, prefix: "README", query: "CURRENT_README" }),
          call("vault_workbench", { action: "list_files", ...pin, limit: 1 }),
        ]);
        expect(syms.items.map((item: Data) => item.name)).toEqual(["unindexedProbe"]);
        expect(syms.coverage).toBe("bounded_snapshot");
        expect(deps.imports).toContainEqual({ targetSpec: "./config.json", resolvedPath: "src/config.json" });
        expect(grep.items.map((item: Data) => item.file)).toEqual(["README.md"]);
        expect(listing.total).toBe(4);
        expect(listing.truncated).toBe(true);
        expect(downloads.get(main)).toBe(beforeTar + 1);
        const historical = await call("vault_code", { action: "search_symbols", repo_root: repo, commit_sha: old, query: "historicalProbe" });
        expect(historical.commitSha).toBe(old);
        expect(historical.items.map((item: Data) => item.name)).toEqual(["historicalProbe"]);
        const absent = await call("vault_workbench", { action: "grep_files", repo_root: repo, commit_sha: old, query: "CURRENT_JSON" });
        expect(absent.count).toBe(0);
        expect(indexRows()).toEqual(before);
        const refreshed = await call("vault_code", { action: "index_repo", repo_root: repo, max_files: 10, max_commits: 1 });
        expect(refreshed.headSha).toBe(main);
        expect(refreshed.syncMode).toBe("tarball");
        expect(indexRows()).toHaveLength(3);
        const indexedDeps = await call("vault_code", { action: "deps", repo_root: repo, file: "src/z.ts" });
        expect(indexedDeps.imports).toContainEqual({ targetSpec: "./config.json", resolvedPath: "src/config.json" });
      });
    } finally {
      if (previousApi === undefined) delete process.env.GITHUB_API_URL; else process.env.GITHUB_API_URL = previousApi;
      if (previousToken === undefined) delete process.env.VAULT_GITHUB_TOKEN; else process.env.VAULT_GITHUB_TOKEN = previousToken;
      await new Promise<void>((resolve) => mock.close(() => resolve()));
    }
  });
});
