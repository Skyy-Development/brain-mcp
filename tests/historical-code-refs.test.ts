import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { sha256 } from "../src/core/fs-atomic.js";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { VaultEngine } from "../src/store/engine.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempVault(): { root: string; engine: VaultEngine } {
  const root = makeTempDir("ai-brain-hist-vault-");
  const engine = new VaultEngine(root);
  engine.init();
  return { root, engine };
}

function git(cwd: string, args: string[], envExtra?: Record<string, string>): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Test Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
      ...envExtra,
    },
  }).trim();
}

function buildTarGz(prefix: string, entries: Array<{ rel: string; content: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.content, "utf8");
    const header = Buffer.alloc(512, 0);
    const fullName = `${prefix}/${e.rel}`;
    header.write(fullName, 0, Math.min(100, fullName.length), "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let chksum = 0;
    for (let i = 0; i < 512; i++) chksum += header[i]!;
    header.write(`${chksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header);
    blocks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function toolText(res: Awaited<ReturnType<Client["callTool"]>>): string {
  return (res.content as Array<{ text?: string }>)[0]?.text ?? "";
}

function structuredData<T = Record<string, unknown>>(
  res: Awaited<ReturnType<Client["callTool"]>>,
): T {
  return (res.structuredContent as { data: T }).data;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("Historical commit-aware grep_files, search_symbols, deps, find_commits, and blame_fix", () => {
  it("local Git repo: isolates commit 1 vs commit 2 vs dirty edits and rejects nonexistent branches", async () => {
    const repoDir = makeTempDir("ai-brain-hist-git-");
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });

    git(repoDir, ["init"]);
    git(repoDir, ["config", "user.name", "Test Dev"]);
    git(repoDir, ["config", "user.email", "dev@example.com"]);

    // Commit 1
    fs.writeFileSync(
      path.join(repoDir, "src", "legacy-util.ts"),
      'export function legacyFormat(v: string): string {\n  return `legacy:${v}`;\n}\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, "src", "auth.ts"),
      [
        'import { legacyFormat } from "./legacy-util.js";',
        'export const RELEASE_MARKER = "LEGACY_V1_MARKER";',
        'const secretProbe = "ghp_1234567890abcdefghij1234567890abcdef"; // LEGACY_SECRET_LINE',
        "export function legacyVerifyAuth(token: string): string {",
        "  return legacyFormat(token) + secretProbe;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, "src", "consumer.ts"),
      [
        'import { legacyVerifyAuth } from "./auth.js";',
        "export function runLegacyConsumer(t: string): string {",
        "  return legacyVerifyAuth(t);",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "fix: legacy auth v1 token check"], {
      GIT_AUTHOR_DATE: "2026-12-01T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-01T10:00:00Z",
    });
    const sha1 = git(repoDir, ["rev-parse", "HEAD"]).toLowerCase();

    // Commit 2
    fs.writeFileSync(
      path.join(repoDir, "src", "modern-util.ts"),
      'export function modernFormat(v: string): string {\n  return `modern:${v}`;\n}\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, "src", "auth.ts"),
      [
        'import { modernFormat } from "./modern-util.js";',
        'export const RELEASE_MARKER = "MODERN_V2_MARKER";',
        "export function modernVerifyAuth(token: string): string {",
        "  return modernFormat(token);",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, "src", "consumer.ts"),
      [
        'import { modernVerifyAuth } from "./auth.js";',
        "export function runModernConsumer(t: string): string {",
        "  return modernVerifyAuth(t);",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "fix: modern auth v2 token check"], {
      GIT_AUTHOR_DATE: "2026-12-10T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-10T10:00:00Z",
    });
    const sha2 = git(repoDir, ["rev-parse", "HEAD"]).toLowerCase();

    // Dirty uncommitted working-tree edit after Commit 2
    fs.writeFileSync(
      path.join(repoDir, "src", "dirty-dep.ts"),
      'export const DIRTY_DEP_CONST = "DIRTY_UNTRACKED_MARKER";\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, "src", "auth.ts"),
      [
        'import { modernFormat } from "./modern-util.js";',
        'import { DIRTY_DEP_CONST } from "./dirty-dep.js";',
        'export const RELEASE_MARKER = "MODERN_V2_MARKER_AND_DIRTY_WORKTREE_MARKER";',
        "export function modernVerifyAuth(token: string): string {",
        "  return modernFormat(token) + DIRTY_DEP_CONST;",
        "}",
        "export function dirtyUncommittedFn(): string {",
        '  return "DIRTY_WORKTREE_MARKER";',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const { engine } = makeTempVault();
    const server = createVaultMcpServer(engine);
    const client = new Client({ name: "hist-git-tester", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const idx = await client.callTool({
        name: "vault_code",
        arguments: { action: "index_repo", repo_root: repoDir },
      });
      expect(idx.isError).not.toBe(true);

      // 1. grep_files at sha1 (full & short) returns ONLY commit-1 markers
      const grepV1 = await client.callTool({
        name: "vault_workbench",
        arguments: {
          action: "grep_files",
          repo_root: repoDir,
          commit_sha: sha1.slice(0, 7),
          query: "RELEASE_MARKER",
          prefix: "src/",
        },
      });
      expect(grepV1.isError).not.toBe(true);
      expect(toolText(grepV1)).toContain("LEGACY_V1_MARKER");
      expect(toolText(grepV1)).toContain(`sha:${sha1}`);
      expect(toolText(grepV1)).not.toContain("MODERN_V2_MARKER");
      expect(toolText(grepV1)).not.toContain("DIRTY_WORKTREE_MARKER");
      const grepV1Data = structuredData<{ commitSha: string; ref: string; source: string; count: number }>(grepV1);
      expect(grepV1Data.commitSha).toBe(sha1);
      expect(grepV1Data.ref).toBe(sha1.slice(0, 7));
      expect(grepV1Data.source).toBe("git");
      expect(grepV1Data.count).toBe(1);

      const grepV2AtSha1 = await client.callTool({
        name: "vault_workbench",
        arguments: {
          action: "grep_files",
          repo_root: repoDir,
          commit_sha: sha1,
          query: "MODERN_V2_MARKER",
        },
      });
      expect(grepV2AtSha1.isError).not.toBe(true);
      expect(structuredData<{ count: number; commitSha: string }>(grepV2AtSha1).count).toBe(0);
      expect(structuredData<{ commitSha: string }>(grepV2AtSha1).commitSha).toBe(sha1);

      const grepDirtyAtSha1 = await client.callTool({
        name: "vault_workbench",
        arguments: {
          action: "grep_files",
          repo_root: repoDir,
          commit_sha: sha1,
          query: "DIRTY_WORKTREE_MARKER",
        },
      });
      expect(structuredData<{ count: number }>(grepDirtyAtSha1).count).toBe(0);

      // Even at sha2, explicit commit_sha ignores dirty working-tree edits!
      const grepDirtyAtSha2 = await client.callTool({
        name: "vault_workbench",
        arguments: {
          action: "grep_files",
          repo_root: repoDir,
          commit_sha: sha2,
          query: "DIRTY_WORKTREE_MARKER",
        },
      });
      expect(structuredData<{ count: number; commitSha: string }>(grepDirtyAtSha2).count).toBe(0);
      expect(structuredData<{ commitSha: string }>(grepDirtyAtSha2).commitSha).toBe(sha2);

      const grepSecretLocal = await client.callTool({
        name: "vault_workbench",
        arguments: {
          action: "grep_files",
          repo_root: repoDir,
          commit_sha: sha1,
          query: "LEGACY_SECRET_LINE",
        },
      });
      expect(grepSecretLocal.isError).not.toBe(true);
      expect(toolText(grepSecretLocal)).toContain("[REDACTED:GITHUB_TOKEN]");
      expect(toolText(grepSecretLocal)).not.toContain("ghp_1234567890");

      // 2. search_symbols at sha1 returns ONLY commit-1 symbols
      const symV1 = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "search_symbols",
          repo_root: repoDir,
          commit_sha: sha1,
          query: "VerifyAuth",
        },
      });
      expect(symV1.isError).not.toBe(true);
      expect(toolText(symV1)).toContain("legacyVerifyAuth");
      expect(toolText(symV1)).toContain(`sha:${sha1}`);
      expect(toolText(symV1)).not.toContain("modernVerifyAuth");
      expect(structuredData<{ commitSha: string; items: Array<{ name: string }> }>(symV1).commitSha).toBe(sha1);
      expect(structuredData<{ items: Array<{ name: string }> }>(symV1).items.map((i) => i.name)).toEqual([
        "legacyVerifyAuth",
      ]);

      const symDirtyAtSha2 = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "search_symbols",
          repo_root: repoDir,
          commit_sha: sha2,
          query: "dirtyUncommittedFn",
        },
      });
      expect(structuredData<{ count: number; commitSha: string }>(symDirtyAtSha2).count).toBe(0);
      expect(structuredData<{ commitSha: string }>(symDirtyAtSha2).commitSha).toBe(sha2);

      // 3. deps at sha1 returns ONLY commit-1 import graph
      const depsV1 = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "deps",
          repo_root: repoDir,
          commit_sha: sha1,
          file: "src/auth.ts",
        },
      });
      expect(depsV1.isError).not.toBe(true);
      expect(toolText(depsV1)).toContain("src/legacy-util.ts");
      expect(toolText(depsV1)).toContain("src/consumer.ts");
      expect(toolText(depsV1)).toContain(`sha:${sha1}`);
      expect(toolText(depsV1)).not.toContain("modern-util");
      expect(toolText(depsV1)).not.toContain("dirty-dep");
      const depsV1Data = structuredData<{
        commitSha: string;
        imports: Array<{ targetSpec: string; resolvedPath: string | null }>;
        importedBy: string[];
      }>(depsV1);
      expect(depsV1Data.commitSha).toBe(sha1);
      expect(depsV1Data.imports).toEqual([{ targetSpec: "./legacy-util.js", resolvedPath: "src/legacy-util.ts" }]);
      expect(depsV1Data.importedBy).toEqual(["src/consumer.ts"]);

      // 4. find_commits at sha1 returns ONLY commit 1 (never commit 2)
      const commitsV1 = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "find_commits",
          repo_root: repoDir,
          commit_sha: sha1,
          query: "auth",
        },
      });
      expect(commitsV1.isError).not.toBe(true);
      expect(toolText(commitsV1)).toContain("legacy auth v1 token check");
      expect(toolText(commitsV1)).toContain(`sha:${sha1}`);
      expect(toolText(commitsV1)).not.toContain("modern auth v2 token check");
      const commitsV1Data = structuredData<{ commitSha: string; items: Array<{ sha: string }> }>(commitsV1);
      expect(commitsV1Data.commitSha).toBe(sha1);
      expect(commitsV1Data.items.map((c) => c.sha)).toEqual([sha1]);

      // 5. blame_fix at sha1 returns ONLY commit 1 and commit-1 symbols
      const blameV1 = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "blame_fix",
          repo_root: repoDir,
          commit_sha: sha1,
          query: "auth",
        },
      });
      expect(blameV1.isError).not.toBe(true);
      expect(toolText(blameV1)).toContain("legacy auth v1 token check");
      expect(toolText(blameV1)).toContain("legacyVerifyAuth");
      expect(toolText(blameV1)).toContain(`sha:${sha1}`);
      expect(toolText(blameV1)).not.toContain("modern auth v2 token check");
      expect(toolText(blameV1)).not.toContain("modernVerifyAuth");
      expect(toolText(blameV1)).not.toContain("dirtyUncommittedFn");
      const blameV1Data = structuredData<{
        commitSha: string;
        commits: Array<{ sha: string }>;
        symbols: Array<{ name: string }>;
      }>(blameV1);
      expect(blameV1Data.commitSha).toBe(sha1);
      expect(blameV1Data.commits.map((c) => c.sha)).toEqual([sha1]);
      expect(blameV1Data.symbols.some((s) => s.name === "legacyVerifyAuth")).toBe(true);
      expect(blameV1Data.symbols.some((s) => s.name === "modernVerifyAuth" || s.name === "dirtyUncommittedFn")).toBe(
        false,
      );

      // 6. All 5 actions reject nonexistent branch with isError: true
      const badCalls = await Promise.all([
        client.callTool({
          name: "vault_workbench",
          arguments: { action: "grep_files", repo_root: repoDir, branch: "nonexistent-branch", query: "auth" },
        }),
        client.callTool({
          name: "vault_code",
          arguments: { action: "search_symbols", repo_root: repoDir, branch: "nonexistent-branch", query: "auth" },
        }),
        client.callTool({
          name: "vault_code",
          arguments: { action: "deps", repo_root: repoDir, branch: "nonexistent-branch", file: "src/auth.ts" },
        }),
        client.callTool({
          name: "vault_code",
          arguments: { action: "find_commits", repo_root: repoDir, branch: "nonexistent-branch", query: "auth" },
        }),
        client.callTool({
          name: "vault_code",
          arguments: { action: "blame_fix", repo_root: repoDir, branch: "nonexistent-branch", query: "auth" },
        }),
      ]);
      for (const res of badCalls) {
        expect(res.isError).toBe(true);
        expect(toolText(res)).toContain("nonexistent-branch");
      }

      // 7. Default (no ref) still returns indexed HEAD/working-tree code
      const defGrep = await client.callTool({
        name: "vault_workbench",
        arguments: { action: "grep_files", repo_root: repoDir, query: "DIRTY_WORKTREE_MARKER" },
      });
      expect(defGrep.isError).not.toBe(true);
      expect(toolText(defGrep)).toContain("DIRTY_WORKTREE_MARKER");

      const defSym = await client.callTool({
        name: "vault_code",
        arguments: { action: "search_symbols", repo_root: repoDir, query: "modernVerifyAuth" },
      });
      expect(defSym.isError).not.toBe(true);
      expect(toolText(defSym)).toContain("modernVerifyAuth");

      const defCommits = await client.callTool({
        name: "vault_code",
        arguments: { action: "find_commits", repo_root: repoDir, query: "modern auth v2" },
      });
      expect(defCommits.isError).not.toBe(true);
      expect(toolText(defCommits)).toContain("modern auth v2 token check");
    } finally {
      await client.close();
      await server.close();
      engine.close();
    }
  });

  it("GitHub repo: isolates historical SHA tarball & commits, caches LRU snapshot, and rejects nonexistent refs/URLs", async () => {
    const shaOld = "1111111111111111111111111111111111111111";
    const shaMain = "2222222222222222222222222222222222222222";
    const repoUrl = "https://github.com/acme/history-repo";
    const badTreeUrl = "https://github.com/acme/history-repo/tree/nonexistent-branch";

    let oldTarballDownloads = 0;

    const mockGh = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname === "/repos/acme/history-repo") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ default_branch: "main", private: true }));
        return;
      }
      if (
        u.pathname === "/repos/acme/history-repo/commits/main" ||
        u.pathname === `/repos/acme/history-repo/commits/${shaMain}`
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            sha: shaMain,
            files: [{ filename: "src/pipeline.ts" }, { filename: "src/main-stage.ts" }],
          }),
        );
        return;
      }
      if (
        u.pathname === `/repos/acme/history-repo/commits/${shaOld}` ||
        u.pathname === `/repos/acme/history-repo/commits/${shaOld.slice(0, 7)}`
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            sha: shaOld,
            files: [{ filename: "src/pipeline.ts" }, { filename: "src/legacy-stage.ts" }],
          }),
        );
        return;
      }
      if (u.pathname === "/repos/acme/history-repo/commits/nonexistent-branch") {
        res.writeHead(422, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "No commit found for SHA: nonexistent-branch" }));
        return;
      }
      if (u.pathname === "/repos/acme/history-repo/commits") {
        const shaParam = u.searchParams.get("sha");
        if (shaParam === shaOld) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify([
              {
                sha: shaOld,
                commit: {
                  message: "fix: old pipeline v1 crash",
                  author: { name: "Alice", date: "2026-12-01T10:00:00Z" },
                },
              },
            ]),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              sha: shaMain,
              commit: {
                message: "fix: main pipeline v2 rewrite",
                author: { name: "Bob", date: "2026-12-20T10:00:00Z" },
              },
            },
            {
              sha: shaOld,
              commit: {
                message: "fix: old pipeline v1 crash",
                author: { name: "Alice", date: "2026-12-01T10:00:00Z" },
              },
            },
          ]),
        );
        return;
      }
      if (u.pathname === `/repos/acme/history-repo/tarball/${shaMain}`) {
        const gz = buildTarGz(`acme-history-repo-${shaMain.slice(0, 7)}`, [
          {
            rel: "src/main-stage.ts",
            content: 'export function runMainStage(): string {\n  return "MAIN_STAGE";\n}\n',
          },
          {
            rel: "src/pipeline.ts",
            content: [
              'import { runMainStage } from "./main-stage.js";',
              'export const PIPE_BANNER = "MAIN_GH_MARKER";',
              "export function mainPipelineRun(): string {",
              "  return runMainStage();",
              "}",
              "",
            ].join("\n"),
          },
          {
            rel: "src/entry.ts",
            content: 'import { mainPipelineRun } from "./pipeline.js";\nexport const OUT = mainPipelineRun();\n',
          },
        ]);
        res.writeHead(200, { "content-type": "application/gzip", "content-length": String(gz.length) });
        res.end(gz);
        return;
      }
      if (u.pathname === `/repos/acme/history-repo/tarball/${shaOld}`) {
        oldTarballDownloads++;
        const gz = buildTarGz(`acme-history-repo-${shaOld.slice(0, 7)}`, [
          {
            rel: "src/legacy-stage.ts",
            content: 'export function runLegacyStage(): string {\n  return "OLD_STAGE";\n}\n',
          },
          {
            rel: "src/pipeline.ts",
            content: [
              'import { runLegacyStage } from "./legacy-stage.js";',
              'export const PIPE_BANNER = "OLD_GH_MARKER";',
              'const leaked = "ghp_1234567890abcdefghij1234567890abcdef"; // OLD_GH_SECRET_LINE',
              "export function oldPipelineRun(): string {",
              "  return runLegacyStage() + leaked;",
              "}",
              "",
            ].join("\n"),
          },
          {
            rel: "src/entry.ts",
            content: 'import { oldPipelineRun } from "./pipeline.js";\nexport const OUT = oldPipelineRun();\n',
          },
        ]);
        res.writeHead(200, { "content-type": "application/gzip", "content-length": String(gz.length) });
        res.end(gz);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => mockGh.listen(0, "127.0.0.1", () => resolve()));
    const port = (mockGh.address() as { port: number }).port;
    const prevApi = process.env.GITHUB_API_URL;
    const prevTok = process.env.GITHUB_TOKEN;
    process.env.GITHUB_API_URL = `http://127.0.0.1:${port}`;
    process.env.GITHUB_TOKEN = "test-pat-hist";

    const { engine } = makeTempVault();
    const server = createVaultMcpServer(engine);
    const client = new Client({ name: "hist-gh-tester", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const idx = await client.callTool({
        name: "vault_code",
        arguments: { action: "index_repo", repo_root: repoUrl },
      });
      expect(idx.isError).not.toBe(true);

      // 1. grep_files at short shaOld -> ONLY shaOld code + secret redaction
      const grepOld = await client.callTool({
        name: "vault_workbench",
        arguments: {
          action: "grep_files",
          repo_root: repoUrl,
          commit_sha: shaOld.slice(0, 7),
          query: "PIPE_BANNER",
          prefix: "src/",
        },
      });
      expect(grepOld.isError).not.toBe(true);
      expect(toolText(grepOld)).toContain("OLD_GH_MARKER");
      expect(toolText(grepOld)).toContain(`sha:${shaOld}`);
      expect(toolText(grepOld)).not.toContain("MAIN_GH_MARKER");
      const grepOldData = structuredData<{ commitSha: string; ref: string; source: string }>(grepOld);
      expect(grepOldData.commitSha).toBe(shaOld);
      expect(grepOldData.ref).toBe(shaOld.slice(0, 7));
      expect(grepOldData.source).toBe("github");

      // Secret redaction in historical GitHub grep
      const grepSecret = await client.callTool({
        name: "vault_workbench",
        arguments: {
          action: "grep_files",
          repo_root: repoUrl,
          commit_sha: shaOld,
          query: "OLD_GH_SECRET_LINE",
        },
      });
      expect(toolText(grepSecret)).toContain("[REDACTED:GITHUB_TOKEN]");
      expect(toolText(grepSecret)).not.toContain("ghp_1234567890");

      // 2. search_symbols at shaOld -> ONLY oldPipelineRun (and kind filter works)
      const symOld = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "search_symbols",
          repo_root: repoUrl,
          commit_sha: shaOld.slice(0, 7),
          query: "PipelineRun",
          kind: "function",
        },
      });
      expect(symOld.isError).not.toBe(true);
      expect(toolText(symOld)).toContain("oldPipelineRun");
      expect(toolText(symOld)).toContain(`sha:${shaOld}`);
      expect(toolText(symOld)).not.toContain("mainPipelineRun");
      expect(structuredData<{ commitSha: string; items: Array<{ name: string }> }>(symOld).commitSha).toBe(shaOld);
      expect(structuredData<{ items: Array<{ name: string }> }>(symOld).items.map((i) => i.name)).toEqual([
        "oldPipelineRun",
      ]);

      // 3. deps at shaOld -> ONLY legacy-stage.ts (never main-stage.ts)
      const depsOld = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "deps",
          repo_root: repoUrl,
          commit_sha: shaOld,
          file: "src/pipeline.ts",
        },
      });
      expect(depsOld.isError).not.toBe(true);
      expect(toolText(depsOld)).toContain("src/legacy-stage.ts");
      expect(toolText(depsOld)).toContain("src/entry.ts");
      expect(toolText(depsOld)).toContain(`sha:${shaOld}`);
      expect(toolText(depsOld)).not.toContain("main-stage");
      const depsOldData = structuredData<{
        commitSha: string;
        imports: Array<{ targetSpec: string; resolvedPath: string | null }>;
        importedBy: string[];
      }>(depsOld);
      expect(depsOldData.commitSha).toBe(shaOld);
      expect(depsOldData.imports).toEqual([
        { targetSpec: "./legacy-stage.js", resolvedPath: "src/legacy-stage.ts" },
      ]);
      expect(depsOldData.importedBy).toEqual(["src/entry.ts"]);

      // 4. find_commits at shaOld -> ONLY shaOld commit (never shaMain)
      const commitsOld = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "find_commits",
          repo_root: repoUrl,
          commit_sha: shaOld,
          query: "pipeline",
        },
      });
      expect(commitsOld.isError).not.toBe(true);
      expect(toolText(commitsOld)).toContain("old pipeline v1 crash");
      expect(toolText(commitsOld)).toContain(`sha:${shaOld}`);
      expect(toolText(commitsOld)).not.toContain("main pipeline v2 rewrite");
      const commitsOldData = structuredData<{ commitSha: string; items: Array<{ sha: string }> }>(commitsOld);
      expect(commitsOldData.commitSha).toBe(shaOld);
      expect(commitsOldData.items.map((c) => c.sha)).toEqual([shaOld]);

      // 5. blame_fix at shaOld -> ONLY shaOld commit + oldPipelineRun symbol
      const blameOld = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "blame_fix",
          repo_root: repoUrl,
          commit_sha: shaOld.slice(0, 7),
          query: "pipeline",
        },
      });
      expect(blameOld.isError).not.toBe(true);
      expect(toolText(blameOld)).toContain("old pipeline v1 crash");
      expect(toolText(blameOld)).toContain("oldPipelineRun");
      expect(toolText(blameOld)).toContain(`sha:${shaOld}`);
      expect(toolText(blameOld)).not.toContain("main pipeline v2 rewrite");
      expect(toolText(blameOld)).not.toContain("mainPipelineRun");

      // Bounded LRU cache avoided re-downloading the historical tarball
      expect(oldTarballDownloads).toBe(1);

      // 6. Reject BOTH branch="nonexistent-branch" AND /tree/nonexistent-branch URL across all 5 actions
      const badBranchCalls = await Promise.all([
        client.callTool({
          name: "vault_workbench",
          arguments: { action: "grep_files", repo_root: repoUrl, branch: "nonexistent-branch", query: "PIPE_BANNER" },
        }),
        client.callTool({
          name: "vault_code",
          arguments: { action: "search_symbols", repo_root: repoUrl, branch: "nonexistent-branch", query: "Pipeline" },
        }),
        client.callTool({
          name: "vault_code",
          arguments: { action: "deps", repo_root: repoUrl, branch: "nonexistent-branch", file: "src/pipeline.ts" },
        }),
        client.callTool({
          name: "vault_code",
          arguments: { action: "find_commits", repo_root: repoUrl, branch: "nonexistent-branch", query: "pipeline" },
        }),
        client.callTool({
          name: "vault_code",
          arguments: { action: "blame_fix", repo_root: repoUrl, branch: "nonexistent-branch", query: "pipeline" },
        }),
        // URL /tree/nonexistent-branch without explicit branch/commit_sha param
        client.callTool({
          name: "vault_workbench",
          arguments: { action: "grep_files", repo_root: badTreeUrl, query: "PIPE_BANNER" },
        }),
        client.callTool({
          name: "vault_code",
          arguments: { action: "search_symbols", repo_root: badTreeUrl, query: "Pipeline" },
        }),
        client.callTool({
          name: "vault_code",
          arguments: { action: "deps", repo_root: badTreeUrl, file: "src/pipeline.ts" },
        }),
        client.callTool({
          name: "vault_code",
          arguments: { action: "find_commits", repo_root: badTreeUrl, query: "pipeline" },
        }),
        client.callTool({
          name: "vault_code",
          arguments: { action: "blame_fix", repo_root: badTreeUrl, query: "pipeline" },
        }),
      ]);
      for (const res of badBranchCalls) {
        expect(res.isError).toBe(true);
        expect(toolText(res)).toContain("nonexistent-branch");
      }

      // 7. Default (no ref) still returns main HEAD
      const defGrep = await client.callTool({
        name: "vault_workbench",
        arguments: { action: "grep_files", repo_root: repoUrl, query: "PIPE_BANNER" },
      });
      expect(toolText(defGrep)).toContain("MAIN_GH_MARKER");
      expect(toolText(defGrep)).toContain(`sha:${shaMain}`);

      const defSym = await client.callTool({
        name: "vault_code",
        arguments: { action: "search_symbols", repo_root: repoUrl, query: "PipelineRun" },
      });
      expect(toolText(defSym)).toContain("mainPipelineRun");
    } finally {
      if (prevApi === undefined) delete process.env.GITHUB_API_URL;
      else process.env.GITHUB_API_URL = prevApi;
      if (prevTok === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevTok;
      await client.close();
      await server.close();
      engine.close();
      await new Promise<void>((resolve) => mockGh.close(() => resolve()));
    }
  });

  it("remotely ingested repo: serves historical code_file_revs cleanly and rejects unknown refs", async () => {
    const sha1 = "3333333333333333333333333333333333333333";
    const sha2 = "4444444444444444444444444444444444444444";
    const repoKey = "acme/pushed-repo";

    const v1Util = 'export function oldHelper(): number { return 1; }\n';
    const v1Main = 'import { oldHelper } from "./old-util.js";\nexport function remoteV1Entry(): number { return oldHelper(); }\n';
    const v2Util = 'export function newHelper(): number { return 2; }\n';
    const v2Main = 'import { newHelper } from "./new-util.js";\nexport function remoteV2Entry(): number { return newHelper(); }\n';

    const { engine } = makeTempVault();
    const server = createVaultMcpServer(engine, { authIdentity: "agent:ci" });
    const client = new Client({ name: "hist-remote-tester", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const r1 = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "ingest_files",
          repo_root: repoKey,
          commit_sha: sha1,
          replace_index: true,
          files: [
            { path: "src/old-util.ts", content: v1Util, sha256: sha256(v1Util) },
            { path: "src/main.ts", content: v1Main, sha256: sha256(v1Main) },
          ],
          commits: [{ sha: sha1, committed_at: "2026-12-01T00:00:00Z", subject: "fix: remote v1 entry", files: ["src/main.ts"] }],
        },
      });
      expect(r1.isError).not.toBe(true);

      const r2 = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "ingest_files",
          repo_root: repoKey,
          commit_sha: sha2,
          replace_index: true,
          files: [
            { path: "src/new-util.ts", content: v2Util, sha256: sha256(v2Util) },
            { path: "src/main.ts", content: v2Main, sha256: sha256(v2Main) },
          ],
          commits: [{ sha: sha2, committed_at: "2026-12-10T00:00:00Z", subject: "fix: remote v2 entry", files: ["src/main.ts"] }],
        },
      });
      expect(r2.isError).not.toBe(true);

      // Historical short SHA prefix resolves strictly against code_file_revs (never mixes HEAD)
      const g1 = await client.callTool({
        name: "vault_workbench",
        arguments: { action: "grep_files", repo_root: repoKey, commit_sha: sha1.slice(0, 7), query: "remoteV1Entry" },
      });
      expect(g1.isError).not.toBe(true);
      expect(toolText(g1)).toContain("remoteV1Entry");
      expect(toolText(g1)).toContain(`sha:${sha1}`);

      const s1 = await client.callTool({
        name: "vault_code",
        arguments: { action: "search_symbols", repo_root: repoKey, commit_sha: sha1.slice(0, 7), query: "remoteV" },
      });
      expect(s1.isError).not.toBe(true);
      expect(toolText(s1)).toContain("remoteV1Entry");
      expect(toolText(s1)).not.toContain("remoteV2Entry");

      const d1 = await client.callTool({
        name: "vault_code",
        arguments: { action: "deps", repo_root: repoKey, commit_sha: sha1.slice(0, 7), file: "src/main.ts" },
      });
      expect(d1.isError).not.toBe(true);
      expect(toolText(d1)).toContain("src/old-util.ts");
      expect(toolText(d1)).not.toContain("new-util");

      // Unknown ref throws cleanly
      const bad = await client.callTool({
        name: "vault_code",
        arguments: { action: "search_symbols", repo_root: repoKey, commit_sha: "deadbeef", query: "remote" },
      });
      expect(bad.isError).toBe(true);
      expect(toolText(bad)).toContain("deadbeef");
    } finally {
      await client.close();
      await server.close();
      engine.close();
    }
  });
});
