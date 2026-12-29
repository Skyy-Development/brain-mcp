import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { startHttpMcpServer } from "../src/mcp/http.js";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { VaultEngine } from "../src/store/engine.js";

const tempDirs: string[] = [];

function makeTempVault(): { root: string; engine: VaultEngine } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-brain-p0p2-"));
  tempDirs.push(root);
  const engine = new VaultEngine(root);
  engine.init();
  return { root, engine };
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

// Valid minimal 1x1 PNG and 1x1 GIF89a binaries
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
const TINY_GIF_B64 =
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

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

describe("P0–P2 Audit Priority Fixes & Media Reference Support", () => {
  it("P0: keys source cache by repo + resolved commit SHA + path, rejects nonexistent branches, and returns exact SHA", async () => {
    const shaOld = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const shaMain = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    const mockGh = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname === "/repos/acme/emotes") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ default_branch: "main", private: true }));
        return;
      }
      if (u.pathname === "/repos/acme/emotes/commits/main" || u.pathname === `/repos/acme/emotes/commits/${shaMain}`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ sha: shaMain }));
        return;
      }
      if (u.pathname === `/repos/acme/emotes/commits/${shaOld}` || u.pathname === "/repos/acme/emotes/commits/aaaaaaa") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ sha: shaOld }));
        return;
      }
      if (u.pathname === "/repos/acme/emotes/commits/nonexistent-branch") {
        res.writeHead(422, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "No commit found for SHA: nonexistent-branch" }));
        return;
      }
      if (u.pathname === "/repos/acme/emotes/commits") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            { sha: shaMain, commit: { message: "feat: v2 emotes", author: { name: "Dev", date: "2026-12-29T10:00:00Z" } } },
          ]),
        );
        return;
      }
      if (u.pathname === `/repos/acme/emotes/commits/${shaMain}`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ files: [{ filename: "src/emote-names.ts" }] }));
        return;
      }
      if (u.pathname === `/repos/acme/emotes/tarball/${shaMain}`) {
        const gz = buildTarGz(`acme-emotes-${shaMain.slice(0, 7)}`, [
          { rel: "src/emote-names.ts", content: 'export const EMOTES = ["v2_main_emote"];\n' },
        ]);
        res.writeHead(200, { "content-type": "application/gzip", "content-length": String(gz.length) });
        res.end(gz);
        return;
      }
      if (u.pathname === "/repos/acme/emotes/contents/src/emote-names.ts") {
        const ref = u.searchParams.get("ref");
        if (ref === shaOld) {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end('export const EMOTES = ["v1_older_sha_emote"];\n');
          return;
        }
        if (ref === shaMain) {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end('export const EMOTES = ["v2_main_emote"];\n');
          return;
        }
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => mockGh.listen(0, "127.0.0.1", () => resolve()));
    const port = (mockGh.address() as { port: number }).port;
    const prevApi = process.env.GITHUB_API_URL;
    const prevTok = process.env.GITHUB_TOKEN;
    process.env.GITHUB_API_URL = `http://127.0.0.1:${port}`;
    process.env.GITHUB_TOKEN = "test-pat-p0";

    const { engine } = makeTempVault();
    const server = createVaultMcpServer(engine);
    const client = new Client({ name: "p0-tester", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const idx = await client.callTool({
        name: "vault_code",
        arguments: { action: "index_repo", repo_root: "https://github.com/acme/emotes" },
      });
      expect(idx.isError).not.toBe(true);

      // Default read -> main SHA (v2)
      const mainRead = await client.callTool({
        name: "vault_workbench",
        arguments: { action: "read_file", repo_root: "https://github.com/acme/emotes", file: "src/emote-names.ts" },
      });
      const mainText = (mainRead.content as Array<{ text: string }>)[0]!.text;
      expect(mainText).toContain("v2_main_emote");
      expect(mainText).toContain(`sha:${shaMain}`);

      // Older short SHA -> MUST return v1 and exact shaOld, NOT cached main!
      const oldRead = await client.callTool({
        name: "vault_workbench",
        arguments: {
          action: "read_file",
          repo_root: "https://github.com/acme/emotes",
          file: "src/emote-names.ts",
          commit_sha: "aaaaaaa",
        },
      });
      const oldText = (oldRead.content as Array<{ text: string }>)[0]!.text;
      expect(oldText).toContain("v1_older_sha_emote");
      expect(oldText).toContain(`sha:${shaOld}`);
      expect(oldText).not.toContain("v2_main_emote");

      // Second read of shaOld comes from commit-keyed cache!
      const oldReadCached = await client.callTool({
        name: "vault_workbench",
        arguments: {
          action: "read_file",
          repo_root: "https://github.com/acme/emotes",
          file: "src/emote-names.ts",
          commit_sha: shaOld,
        },
      });
      expect((oldReadCached.content as Array<{ text: string }>)[0]!.text).toContain("source:cache");
      expect((oldReadCached.content as Array<{ text: string }>)[0]!.text).toContain("v1_older_sha_emote");

      // Nonexistent branch -> MUST error, NEVER return cached main!
      const badBranch = await client.callTool({
        name: "vault_workbench",
        arguments: {
          action: "read_file",
          repo_root: "https://github.com/acme/emotes",
          file: "src/emote-names.ts",
          branch: "nonexistent-branch",
        },
      });
      expect(badBranch.isError).toBe(true);
      expect((badBranch.content as Array<{ text: string }>)[0]!.text).toContain("nonexistent-branch");

      // Main cache MUST remain intact (uncorrupted by older SHA read)
      const mainAgain = await client.callTool({
        name: "vault_workbench",
        arguments: { action: "read_file", repo_root: "https://github.com/acme/emotes", file: "src/emote-names.ts" },
      });
      expect((mainAgain.content as Array<{ text: string }>)[0]!.text).toContain("v2_main_emote");
      expect((mainAgain.content as Array<{ text: string }>)[0]!.text).toContain(`sha:${shaMain}`);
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

  it("P1 + P2: enforces delivery-stage truth, post-expansion retrieval filters, strict graph/DFS boundaries, learn:false, and image/GIF references", async () => {
    const { engine } = makeTempVault();
    const httpHandle = await startHttpMcpServer(engine, {
      host: "127.0.0.1",
      port: 0,
      watch: false,
      auth: { apiKey: "media-test-key" },
    });
    const client = new Client({ name: "p1p2-tester", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(httpHandle.url), {
        requestInit: { headers: { Authorization: "Bearer media-test-key" } },
      }),
    );

    try {
      // ── P1 Memory Truth & Freshness ───────────────────────────────────────
      await client.callTool({
        name: "vault_write",
        arguments: {
          id: "sum-worker-old",
          title: "Worker Release Summary",
          type: "summary",
          status: "active",
          project: "VerseFlow",
          tldr: "Worker #275 image is still unpublished and unreleased.",
          body: "## Status\nWorker #275 remains unpublished.",
          force: true,
        },
      });
      await client.callTool({
        name: "vault_fact",
        arguments: {
          action: "add",
          project: "verseflow",
          entity: "worker",
          fact: "Worker #275 published to registry",
          commit_sha: "6fced55",
          stage: "published",
        },
      });
      await client.callTool({
        name: "vault_fact",
        arguments: {
          action: "add",
          project: "verseflow",
          entity: "worker",
          fact: "Live P40 deployment unverified (not deployed yet)",
          commit_sha: "6fced55",
          stage: "deployed",
        },
      });

      const contra = await client.callTool({
        name: "vault_verify",
        arguments: { action: "detect_contradictions", project: "VerseFlow" },
      });
      const contraText = (contra.content as Array<{ text: string }>)[0]!.text;
      // Detects stale summary claiming unpublished vs published fact
      expect(contraText).toContain("summary_fact_conflict");
      expect(contraText).toContain("sum-worker-old");
      // Does NOT falsely treat published vs not-deployed as a fact-vs-fact lifecycle conflict
      expect(contraText).not.toContain("lifecycle_conflict");

      const brief = await client.callTool({
        name: "vault_brief",
        arguments: { project: "VerseFlow", budget_tokens: 1200, learn: false },
      });
      const briefText = (brief.content as Array<{ text: string }>)[0]!.text;
      expect(briefText).toContain("DELIVERY TRUTH");
      expect(briefText).toContain("@6fced55");
      expect(briefText).toContain("STALE_SUMMARY_CONFLICT");

      // ── P1 Retrieval Quality (active filter blocks linked draft note + query relevance wins)
      await client.callTool({
        name: "vault_write",
        arguments: {
          id: "con-shader-parity",
          title: "Shader Seek Parity",
          type: "concept",
          status: "active",
          project: "verseflow",
          tldr: "Deterministic GPU seek parity across workers.",
          body: "## Notes\nSee [[con-draft-leak]] for unfinished draft notes.",
          force: true,
        },
      });
      await client.callTool({
        name: "vault_write",
        arguments: {
          id: "con-draft-leak",
          title: "Draft Shader Experiment",
          type: "concept",
          status: "draft",
          project: "verseflow",
          tldr: "Unfinished draft experiment.",
          body: "## Draft\nNot ready.",
          force: true,
        },
      });

      const hybridActive = await client.callTool({
        name: "vault_search",
        arguments: {
          queries: ["Shader Seek Parity", "deterministic gpu"],
          mode: "hybrid",
          project: "VerseFlow",
          status: "active",
          learn: false,
        },
      });
      const hybridText = (hybridActive.content as Array<{ text: string }>)[0]!.text;
      expect(hybridText).toContain("1. [con-shader-parity]");
      expect(hybridText).not.toContain("con-draft-leak");

      const noMatchSearch = await client.callTool({
        name: "vault_search",
        arguments: { query: "totally_nonexistent_token_99999", project: "verseflow" },
      });
      expect((noMatchSearch.content as Array<{ text: string }>)[0]!.text).toContain("NO_MATCH");

      // ── P1 Graph Boundaries & DFS min-depth completeness ──────────────────
      // Build diamond+tail: seed -> node-b -> node-c -> node-d (depth 3)
      // AND seed -> node-x -> node-y -> node-b (hits node-b at depth 3 first if popped last!)
      // PLUS cross-project link from seed -> other-proj-note
      await client.callTool({
        name: "vault_write",
        arguments: {
          id: "con-other-proj",
          title: "Unrelated Other Project Note",
          type: "concept",
          project: "other-proj",
          tldr: "Should never leak into verseflow graph.",
          body: "## Isolation\nSeparate project.",
          force: true,
        },
      });
      await client.callTool({
        name: "vault_write",
        arguments: {
          id: "con-dfs-seed",
          title: "DFS Seed Hub",
          type: "concept",
          project: "graph-proj",
          tldr: "Root node for DFS vs BFS depth test.",
          body: "Links [[con-dfs-b]], [[con-dfs-x]], and [[con-other-proj]].",
          force: true,
        },
      });
      await client.callTool({
        name: "vault_write",
        arguments: {
          id: "con-dfs-x",
          title: "DFS Detour X",
          type: "concept",
          project: "graph-proj",
          tldr: "Longer detour branch 1.",
          body: "Links [[con-dfs-y]].",
          force: true,
        },
      });
      await client.callTool({
        name: "vault_write",
        arguments: {
          id: "con-dfs-y",
          title: "DFS Detour Y",
          type: "concept",
          project: "graph-proj",
          tldr: "Longer detour branch 2 back to B.",
          body: "Links [[con-dfs-b]].",
          force: true,
        },
      });
      await client.callTool({
        name: "vault_write",
        arguments: {
          id: "con-dfs-b",
          title: "DFS Mid B",
          type: "concept",
          project: "graph-proj",
          tldr: "Reachable at depth 1 and depth 3.",
          body: "Links [[con-dfs-c]].",
          force: true,
        },
      });
      await client.callTool({
        name: "vault_write",
        arguments: {
          id: "con-dfs-c",
          title: "DFS Tail C",
          type: "concept",
          project: "graph-proj",
          tldr: "Reachable at depth 2 via seed->b->c.",
          body: "Links [[con-dfs-d]].",
          force: true,
        },
      });
      await client.callTool({
        name: "vault_write",
        arguments: {
          id: "con-dfs-d",
          title: "DFS Deep Target D",
          type: "concept",
          project: "graph-proj",
          tldr: "Reachable at depth 3 via seed->b->c->d.",
          body: "Leaf.",
          force: true,
        },
      });

      const scopedGraph = await client.callTool({
        name: "vault_graph",
        arguments: { project: "Graph-Proj", hops: 2 },
      });
      const scopedGraphText = (scopedGraph.content as Array<{ text: string }>)[0]!.text;
      expect(scopedGraphText).toContain("con-dfs-seed");
      expect(scopedGraphText).not.toContain("con-other-proj");

      const dfsCrawl = await client.callTool({
        name: "vault_crawl",
        arguments: {
          seed_id: "con-dfs-seed",
          project: "Graph-Proj",
          strategy: "dfs",
          max_depth: 3,
          max_nodes: 15,
          learn: false,
        },
      });
      const dfsText = (dfsCrawl.content as Array<{ text: string }>)[0]!.text;
      expect(dfsText).toContain("con-dfs-d");
      expect(dfsText).not.toContain("con-other-proj");

      const crossCrawl = await client.callTool({
        name: "vault_crawl",
        arguments: {
          seed_id: "con-dfs-seed",
          project: "Graph-Proj",
          strategy: "bfs",
          max_depth: 2,
          allow_cross_project: true,
          learn: false,
        },
      });
      expect((crossCrawl.content as Array<{ text: string }>)[0]!.text).toContain("con-other-proj");

      const noMatchCrawl = await client.callTool({
        name: "vault_crawl",
        arguments: { query: "nonexistent_zzyzx_999", project: "graph-proj", learn: false },
      });
      expect((noMatchCrawl.content as Array<{ text: string }>)[0]!.text).toContain("NO_MATCH");

      // ── P2 Learning: learn:false causes 0 synapse inflation; learn:true stays normalized
      const synBefore = engine.getSynapses(0.01, 200).length;
      for (let i = 0; i < 6; i++) {
        await client.callTool({ name: "vault_read", arguments: { id: "con-shader-parity", level: "summary", learn: false } });
        await client.callTool({ name: "vault_read", arguments: { id: "sum-worker-old", level: "summary", learn: false } });
      }
      expect(engine.getSynapses(0.01, 200).length).toBe(synBefore);

      // ── Visual Media / GIF Reference Support ──────────────────────────────
      const attGif = await client.callTool({
        name: "vault_workbench",
        arguments: {
          action: "attach_media",
          name: "Tide Beat Drop Preview",
          project: "verseflow",
          note_id: "con-shader-parity",
          mime_type: "image/gif",
          base64: TINY_GIF_B64,
          commit_sha: "6fced55",
          summary: "1x1 verified GIF89a preview",
        },
      });
      expect(attGif.isError).not.toBe(true);
      const gifText = (attGif.content as Array<{ text: string }>)[0]!.text;
      expect(gifText).toContain("MEDIA_ATTACHED [med-");
      expect(gifText).toContain("linked:[con-shader-parity]");
      const gifId = gifText.match(/\[(med-[^\]]+)\]/)![1]!;

      // Reject spoofed SVG/HTML disguised as PNG
      const fakePng = await client.callTool({
        name: "vault_workbench",
        arguments: {
          action: "attach_media",
          name: "Bad SVG",
          mime_type: "image/png",
          base64: Buffer.from("<svg><script>alert(1)</script></svg>").toString("base64"),
        },
      });
      expect(fakePng.isError).toBe(true);

      // Multimodal MCP image return
      const getGif = await client.callTool({
        name: "vault_workbench",
        arguments: { action: "get_media", id: gifId, include_image: true },
      });
      const blocks = getGif.content as Array<{ type: string; mimeType?: string; data?: string; text?: string }>;
      expect(blocks.some((b) => b.type === "image" && b.mimeType === "image/gif" && b.data === TINY_GIF_B64)).toBe(true);

      // Authenticated HTTP serving + ETag/304 + CSP sandbox
      const mediaHttp = await fetch(`http://127.0.0.1:${httpHandle.port}/api/media/${gifId}`, {
        headers: { Authorization: "Bearer media-test-key" },
      });
      expect(mediaHttp.status).toBe(200);
      expect(mediaHttp.headers.get("content-type")).toBe("image/gif");
      expect(mediaHttp.headers.get("content-security-policy")).toContain("sandbox");
      const etag = mediaHttp.headers.get("etag")!;
      const media304 = await fetch(`http://127.0.0.1:${httpHandle.port}/api/media/${gifId}`, {
        headers: { Authorization: "Bearer media-test-key", "if-none-match": etag },
      });
      expect(media304.status).toBe(304);

      // Attach PNG too & verify note API includes media references
      await client.callTool({
        name: "vault_workbench",
        arguments: {
          action: "attach_media",
          name: "Parity Frame PNG",
          project: "verseflow",
          note_id: "con-shader-parity",
          base64: `data:image/png;base64,${TINY_PNG_B64}`,
        },
      });
      const noteApi = (await (
        await fetch(`http://127.0.0.1:${httpHandle.port}/api/note/con-shader-parity`, {
          headers: { Authorization: "Bearer media-test-key" },
        })
      ).json()) as { media: Array<{ id: string }> };
      expect(noteApi.media.length).toBe(2);
    } finally {
      await client.close();
      await httpHandle.close();
      engine.close();
    }
  });

  it("P2: survives an isolated 20-agent concurrent write/lease/handoff stress test and full server restart recovery", async () => {
    const { root, engine: engine1 } = makeTempVault();
    const handle1 = await startHttpMcpServer(engine1, {
      host: "127.0.0.1",
      port: 0,
      watch: false,
      auth: { apiKey: "swarm-20-key" },
    });

    let winningLeaseId = "";
    let winningHandoffAgent = "";
    let handoffId = "";

    try {
      // Seed one commit-pinned handoff for the 20-agent race
      const seedClient = new Client({ name: "coordinator", version: "1.0.0" });
      await seedClient.connect(
        new StreamableHTTPClientTransport(new URL(handle1.url), {
          requestInit: { headers: { Authorization: "Bearer swarm-20-key" } },
        }),
      );
      const hoCreate = await seedClient.callTool({
        name: "vault_collab",
        arguments: {
          action: "handoff",
          agent_id: "coordinator",
          project: "verseflow",
          repo_root: "https://github.com/VerseFlowBot/live-lyrics-wallpaper",
          commit_sha: "6fced55",
          summary: "Verify P40 worker parity on 6fced55",
          files: ["src/worker.ts", "src/parity.ts"],
          format: "json",
        },
      });
      const hoJson = JSON.parse((hoCreate.content as Array<{ text: string }>)[0]!.text) as {
        ok: boolean;
        handoff: { id: string; commitSha: string; rev: number };
      };
      expect(hoJson.ok).toBe(true);
      expect(hoJson.handoff.commitSha).toBe("6fced55");
      expect(hoJson.handoff.rev).toBe(1);
      handoffId = hoJson.handoff.id;
      await seedClient.close();

      // Launch 20 concurrent agents:
      // - Each writes a unique note
      // - All 20 race to claim the same 2-file atomic lease (ONLY 1 may win!)
      // - All 20 race to accept the same commit-pinned handoff with expected_rev=1 (ONLY 1 may win!)
      const results = await Promise.all(
        Array.from({ length: 20 }, async (_, idx) => {
          const agentId = `ultra-agent-${idx}`;
          const client = new Client({ name: agentId, version: "1.0.0" });
          await client.connect(
            new StreamableHTTPClientTransport(new URL(handle1.url), {
              requestInit: { headers: { Authorization: "Bearer swarm-20-key" } },
            }),
          );
          try {
            const w = await client.callTool({
              name: "vault_write",
              arguments: {
                title: `Swarm20 Finding ${idx}`,
                type: "checkpoint",
                project: "swarm20",
                tldr: `Agent ${idx} verified shard ${idx}.`,
                body: `## Shard ${idx}\nCommitted under 20-agent concurrency.`,
                author: agentId,
                force: true,
              },
            });
            expect(w.isError).not.toBe(true);

            const claim = await client.callTool({
              name: "vault_collab",
              arguments: {
                action: "claim",
                agent_id: agentId,
                project: "swarm20",
                repo_root: "acme/swarm20",
                commit_sha: "6fced55",
                resources: ["src/shared-a.ts", "src/shared-b.ts"],
                intent: `Atomic 2-file lease by ${agentId}`,
                format: "json",
              },
            });
            const claimJson = JSON.parse((claim.content as Array<{ text: string }>)[0]!.text) as {
              ok: boolean;
              lease_id: string | null;
              claims: unknown[];
            };

            const accept = await client.callTool({
              name: "vault_collab",
              arguments: {
                action: "accept_handoff",
                id: handoffId,
                agent_id: agentId,
                expected_rev: 1,
                commit_sha: "6fced55",
                format: "json",
              },
            });
            const acceptedOk = !accept.isError;
            return { agentId, claimOk: claimJson.ok, leaseId: claimJson.lease_id, claimCount: claimJson.claims.length, acceptedOk };
          } finally {
            await client.close();
          }
        }),
      );

      const leaseWinners = results.filter((r) => r.claimOk);
      expect(leaseWinners.length).toBe(1);
      expect(leaseWinners[0]!.claimCount).toBe(2);
      winningLeaseId = leaseWinners[0]!.leaseId!;
      expect(winningLeaseId).toMatch(/^lse-/);

      const handoffWinners = results.filter((r) => r.acceptedOk);
      expect(handoffWinners.length).toBe(1);
      winningHandoffAgent = handoffWinners[0]!.agentId;
    } finally {
      await handle1.close();
      engine1.close();
    }

    // ── Simulated Full Restart Recovery from Disk ───────────────────────────
    const engine2 = new VaultEngine(root);
    engine2.init();
    const handle2 = await startHttpMcpServer(engine2, {
      host: "127.0.0.1",
      port: 0,
      watch: false,
      auth: { apiKey: "swarm-20-key" },
    });

    try {
      const statsAfter = engine2.getStats();
      const s20 = statsAfter.projects.find((p) => p.name === "swarm20");
      expect(s20?.noteCount).toBe(20);

      const recoveryClient = new Client({ name: "post-restart", version: "1.0.0" });
      await recoveryClient.connect(
        new StreamableHTTPClientTransport(new URL(handle2.url), {
          requestInit: { headers: { Authorization: "Bearer swarm-20-key" } },
        }),
      );
      try {
        // Lease survived restart and still blocks conflicting claim!
        const blocked = await recoveryClient.callTool({
          name: "vault_collab",
          arguments: {
            action: "claim",
            agent_id: "newcomer",
            project: "swarm20",
            repo_root: "acme/swarm20",
            resources: ["src/shared-b.ts"],
            format: "json",
          },
        });
        const blockedJson = JSON.parse((blocked.content as Array<{ text: string }>)[0]!.text) as {
          ok: boolean;
          conflicts: Array<{ leaseId: string | null }>;
        };
        expect(blockedJson.ok).toBe(false);
        expect(blockedJson.conflicts[0]?.leaseId).toBe(winningLeaseId);

        // Accepted commit-pinned handoff survived restart at rev:2 with winning agent!
        const hoList = await recoveryClient.callTool({
          name: "vault_collab",
          arguments: { action: "handoffs", project: "verseflow", status: "accepted", format: "json" },
        });
        const hoListJson = JSON.parse((hoList.content as Array<{ text: string }>)[0]!.text) as {
          handoffs: Array<{ id: string; toAgent: string; rev: number; commitSha: string }>;
        };
        const recovered = hoListJson.handoffs.find((h) => h.id === handoffId);
        expect(recovered?.toAgent).toBe(winningHandoffAgent);
        expect(recovered?.rev).toBe(2);
        expect(recovered?.commitSha).toBe("6fced55");
      } finally {
        await recoveryClient.close();
      }
    } finally {
      await handle2.close();
      engine2.close();
    }
  });
});
