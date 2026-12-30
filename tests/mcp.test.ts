import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { estimateTokens } from "../src/core/tokens.js";
import { startHttpMcpServer } from "../src/mcp/http.js";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { VaultEngine } from "../src/store/engine.js";
import { startVaultWatcher } from "../src/store/watcher.js";

const tempDirs: string[] = [];

function makeTempVault(): VaultEngine {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-brain-mcp-"));
  tempDirs.push(root);
  const engine = new VaultEngine(root);
  engine.init();
  return engine;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

async function discoverTools(client: Client) {
  const first = await client.listTools();
  expect(first.tools.map((tool) => tool.name)).toEqual([
    "vault_brief", "vault_search", "vault_read", "vault_write",
    "vault_patch", "vault_graph", "vault_maintain",
  ]);
  expect(first.nextCursor).toBeTruthy();

  // An extended tool must still work before its schema has been requested.
  const direct = await client.callTool({ name: "vault_task", arguments: { action: "next" } });
  expect(direct.isError).not.toBe(true);
  expect(direct.content).toMatchObject([{ type: "text", text: expect.stringContaining("NEXT_TASKS") }]);

  const tools = [...first.tools];
  const cursors = new Set<string>();
  let cursor = first.nextCursor;
  while (cursor) {
    expect(cursors.has(cursor)).toBe(false);
    cursors.add(cursor);
    const next = await client.listTools({ cursor });
    expect(next.tools.length).toBeGreaterThan(0);
    expect(next.tools.length).toBeLessThanOrEqual(5);
    tools.push(...next.tools);
    cursor = next.nextCursor;
  }
  expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length);
  return tools;
}

describe("MCP Protocol Surface (Tools, Resources, Prompts)", () => {
  it("pages the original 7 core and categorized extension tools, preserves legacy schemas, and completes the MCP loop", async () => {
    vi.stubEnv("VAULT_TOOL_PROFILE", undefined);
    const engine = makeTempVault();
    const server = createVaultMcpServer(engine);
    const client = new Client({ name: "test-agent", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const tools = await discoverTools(client);
      await expect(client.listTools({ cursor: "unknown" })).rejects.toMatchObject({ code: -32602 });
      const invalid = await client.callTool({ name: "vault_task", arguments: { action: "invalid" } });
      expect(invalid.isError).toBe(true);
      const legacyNames = [
        "vault_brief", "vault_checkpoint", "vault_code", "vault_collab", "vault_crawl",
        "vault_diff", "vault_evolve", "vault_fact", "vault_graph", "vault_maintain",
        "vault_merge", "vault_patch", "vault_path", "vault_pin", "vault_projects",
        "vault_read", "vault_related", "vault_scratchpad", "vault_search", "vault_stash",
        "vault_task", "vault_timeline", "vault_verify", "vault_workbench", "vault_write",
      ];
      expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining([...legacyNames, "vault_tools", "vault_tool_help"]));
      const legacy = tools.filter((t) => legacyNames.includes(t.name));
      // Preserve the established schema cost and exact input validation contract
      // for all 25 original tools while paginating new, opt-in extensions.
      expect(estimateTokens(JSON.stringify(legacy))).toBeLessThan(7800);
      const { createHash } = await import("node:crypto");
      const legacySchemas = legacy.map(({ name, inputSchema }) => ({ name, inputSchema }))
        .sort((a, b) => a.name.localeCompare(b.name));
      expect(createHash("sha256").update(JSON.stringify(legacySchemas)).digest("hex"))
        .toBe("9f9f3d321cde331762c4d696b0e68123697748e31276dff7bae503ff5f0b235a");
      const assertOpenAiSafeSchema = (node: unknown) => {
        if (!node || typeof node !== "object") return;
        const obj = node as Record<string, unknown>;
        expect(Array.isArray(obj.items)).toBe(false);
        expect(Array.isArray(obj.type)).toBe(false);
        expect(obj.anyOf).toBeUndefined();
        expect(obj.oneOf).toBeUndefined();
        expect(obj.allOf).toBeUndefined();
        for (const v of Object.values(obj)) assertOpenAiSafeSchema(v);
      };
      for (const t of tools) assertOpenAiSafeSchema(t.inputSchema);

      // Create note -> brief -> read L1 -> patch -> 304 -> graph -> stats
      const writeRes = await client.callTool({
        name: "vault_write",
        arguments: {
          title: "SQLite WAL Indexing",
          type: "concept",
          project: "ai-brain",
          tags: ["sqlite", "fts5"],
          tldr: "Dual-plane Markdown + SQLite WAL FTS5 delivers <3ms local search.",
          summary: ["Markdown stays git-native", "SQLite FTS5 indexes weighted fields"],
          body: "## Architecture\nUse BEGIN IMMEDIATE with busy_timeout.\n\n## Tuning\nSet synchronous=NORMAL.",
        },
      });
      const writeText = (writeRes.content as Array<{ text: string }>)[0]!.text;
      expect(writeText).toContain("CREATED [con-sqlite-wal-indexing]");

      const briefRes = await client.callTool({
        name: "vault_brief",
        arguments: { project: "ai-brain", budget_tokens: 500 },
      });
      const briefText = (briefRes.content as Array<{ text: string }>)[0]!.text;
      expect(briefText).toContain("con-sqlite-wal-indexing");

      const read304 = await client.callTool({
        name: "vault_read",
        arguments: { id: "con-sqlite-wal-indexing", if_changed_since_rev: 1 },
      });
      expect((read304.content as Array<{ text: string }>)[0]!.text).toContain("304 UNCHANGED");

      // Bi-temporal atomic facts via vault_patch + brief injection
      const f1 = await client.callTool({
        name: "vault_patch",
        arguments: {
          id: "ai-brain",
          op: "add_fact",
          target: "database",
          content: "Production uses SQLite WAL with busy_timeout=5000ms",
        },
      });
      const f1Text = (f1.content as Array<{ text: string }>)[0]!.text;
      const factId = f1Text.match(/\[(fct-[^\]]+)\]/)![1]!;

      const briefWithFact = await client.callTool({
        name: "vault_brief",
        arguments: { project: "ai-brain", budget_tokens: 600 },
      });
      expect((briefWithFact.content as Array<{ text: string }>)[0]!.text).toContain(
        "busy_timeout=5000ms",
      );

      // Supersede/invalidate old fact -> disappears from active brief
      await client.callTool({
        name: "vault_patch",
        arguments: { id: factId, op: "invalidate_fact" },
      });
      const briefAfterInv = await client.callTool({
        name: "vault_brief",
        arguments: { project: "ai-brain", budget_tokens: 600 },
      });
      expect((briefAfterInv.content as Array<{ text: string }>)[0]!.text).not.toContain(
        "busy_timeout=5000ms",
      );

      // Zero-AI multi-query FTS5 search
      const multi = await client.callTool({
        name: "vault_search",
        arguments: { queries: ["nonexistent_term_xyz", "SQLite WAL"], project: "ai-brain" },
      });
      expect((multi.content as Array<{ text: string }>)[0]!.text).toContain("con-sqlite-wal-indexing");

      // Exercise extended power tool packs (scratchpad, task, pin, stash, diff, projects, related)
      const spSet = await client.callTool({
        name: "vault_scratchpad",
        arguments: { action: "set", scope: "ai-brain", key: "plan", value: "step-1-verified", ttl_minutes: 30 },
      });
      expect(spSet.isError).not.toBe(true);
      const spGet = await client.callTool({
        name: "vault_scratchpad",
        arguments: { action: "get", scope: "ai-brain", key: "plan" },
      });
      expect((spGet.content as Array<{ text: string }>)[0]!.text).toContain("step-1-verified");

      const tkAdd = await client.callTool({
        name: "vault_task",
        arguments: { action: "add", project: "ai-brain", title: "Verify 19-tool suite", priority: 1 },
      });
      expect(tkAdd.isError).not.toBe(true);
      const tkNext = await client.callTool({ name: "vault_task", arguments: { action: "next", project: "ai-brain" } });
      expect((tkNext.content as Array<{ text: string }>)[0]!.text).toContain("Verify 19-tool suite");

      const pinRes = await client.callTool({
        name: "vault_pin",
        arguments: { action: "pin", id: "con-sqlite-wal-indexing", reason: "core architecture" },
      });
      expect(pinRes.isError).not.toBe(true);
      expect(pinRes.structuredContent).toMatchObject({
        status: "ok", provenance: { tool: "vault_pin" }, data: { action: "pin", noteId: "con-sqlite-wal-indexing" },
      });

      const stashRes = await client.callTool({
        name: "vault_stash",
        arguments: {
          title: "Build Error Trace",
          project: "ai-brain",
          kind: "trace",
          content: "Line 1 ok\nERROR: ECONNRESET at socket.ts:42\nLine 3 done",
        },
      });
      expect((stashRes.content as Array<{ text: string }>)[0]!.text).toContain("STASHED [art-");

      expect(stashRes.structuredContent).toMatchObject({ data: { kind: "trace", lineCount: 3 } });
      expect(JSON.stringify(stashRes.structuredContent)).not.toContain("ECONNRESET");

      const diffHist = await client.callTool({
        name: "vault_diff",
        arguments: { action: "history", id: "con-sqlite-wal-indexing" },
      });
      expect((diffHist.content as Array<{ text: string }>)[0]!.text).toContain("r1");

      expect(diffHist.structuredContent).toMatchObject({
        data: { currentRev: 1, total: 1, items: [{ rev: 1 }] }, truncated: false,
      });

      const projView = await client.callTool({
        name: "vault_projects",
        arguments: { view: "projects" },
      });
      expect((projView.content as Array<{ text: string }>)[0]!.text).toContain("ai-brain");

      expect(projView.structuredContent).toMatchObject({
        data: { view: "projects", total: 1, items: [{ project: "ai-brain", openTasks: 1 }] },
      });

      // Cognitive evolution: co-activating two unlinked notes wires a Hebbian synapse, then Sleep Consolidation bumps generation
      await client.callTool({
        name: "vault_write",
        arguments: {
          id: "con-hebbian-partner",
          title: "Lock-Free Read Cache",
          type: "concept",
          project: "ai-brain",
          tldr: "Cache hot note headers in memory for zero-disk reads.",
          body: "## Pattern\nPair with WAL checkpoints.",
          force: true,
        },
      });
      await client.callTool({ name: "vault_read", arguments: { id: "con-sqlite-wal-indexing", level: "summary" } });
      await client.callTool({ name: "vault_read", arguments: { id: "con-hebbian-partner", level: "summary" } });

      const sleepRes = await client.callTool({
        name: "vault_evolve",
        arguments: { action: "consolidate" },
      });
      const sleepText = (sleepRes.content as Array<{ text: string }>)[0]!.text;
      expect(sleepText).toContain("SLEEP_CYCLE GEN:1");

      const actRes = await client.callTool({
        name: "vault_evolve",
        arguments: { action: "activate", id: "con-hebbian-partner" },
      });
      expect((actRes.content as Array<{ text: string }>)[0]!.text).toContain("con-sqlite-wal-indexing");

      // Resource & Prompt checks
      const indexRes = await client.readResource({ uri: "vault://index" });
      expect((indexRes.contents[0] as { text: string }).text).toContain("BRIEF");

      const promptRes = await client.getPrompt({
        name: "checkpoint-session",
        arguments: { project: "ai-brain" },
      });
      expect(promptRes.messages.length).toBe(1);
    } finally {
      await client.close();
      await server.close();
      engine.close();
    }
  });

  it("returns bounded timeline and graph references without copying note bodies", async () => {
    const engine = makeTempVault();
    engine.config.autoRegenIndex = false;
    const server = createVaultMcpServer(engine);
    const client = new Client({ name: "structured-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(st), client.connect(ct)]);
      const create = (title: string) => engine.write({
        title, project: "tools", tags: ["redwood"], type: "decision", body: "## Plan\nLeave this text in Markdown.", force: true,
      }).id;
      const one = create("One");
      const two = create("Two");
      const timeline = await client.callTool({
        name: "vault_timeline", arguments: { project: "tools", type: "decision", limit: 1 },
      });
      expect(timeline.structuredContent).toMatchObject({
        status: "ok", truncated: true, data: { total: 2, items: [{ kind: "note", project: "tools" }] },
      });
      const pathRequest = { name: "vault_path", arguments: { from_id: one, to_id: two } };
      expect((await client.callTool(pathRequest)).structuredContent).toMatchObject({
        status: "no_match", data: { found: false, hops: null, steps: [] },
      });
      const related = await client.callTool({
        name: "vault_related", arguments: { id: one, auto_link: true, limit: 1 },
      });
      expect(related.structuredContent).toMatchObject({
        data: { anchorId: one, items: [{ id: two }], autoLinked: { ids: [two], rev: 2 } },
      });
      expect((await client.callTool(pathRequest)).structuredContent).toMatchObject({
        status: "ok", data: { found: true, hops: 1, steps: [{ fromId: one, toId: two }] },
      });
      const preview = await client.callTool({
        name: "vault_merge", arguments: { source_id: two, target_id: one, dry_run: true },
      });
      expect(preview.structuredContent).toMatchObject({
        data: { dryRun: true, sourceId: two, targetId: one, sourceRev: 1, targetRev: 2 },
      });
      for (const res of [timeline, related, preview]) {
        expect(JSON.stringify(res.structuredContent)).not.toContain("Leave this text");
      }
    } finally {
      await client.close();
      await server.close();
      engine.close();
    }
  });

  it("retains the same SDK schemas in a single page for the full profile", async () => {
    const engine = makeTempVault();
    const list = async (profile: string | undefined) => {
      vi.stubEnv("VAULT_TOOL_PROFILE", profile);
      const server = createVaultMcpServer(engine);
      const client = new Client({ name: "profile-test", version: "1.0.0" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      try {
        await Promise.all([server.connect(st), client.connect(ct)]);
        if (!profile) return await discoverTools(client);
        const result = await client.listTools();
        expect(result.nextCursor).toBeUndefined();
        expect(result.tools.length).toBeGreaterThanOrEqual(27);
        return result.tools;
      } finally {
        await client.close();
        await server.close();
      }
    };
    try {
      const paged = await list(undefined);
      const sortTools = <T extends { name: string }>(tools: T[]) => [...tools].sort((a, b) => a.name.localeCompare(b.name));
      expect(sortTools(await list("full"))).toEqual(sortTools(paged));
    } finally {
      engine.close();
    }
  });
});

describe("Streamable HTTP Daemon & 10-Agent Concurrent Stress", () => {
  it("handles 10 concurrent agents writing and reading over Streamable HTTP with zero corruption", async () => {
    const engine = makeTempVault();
    const httpHandle = await startHttpMcpServer(engine, {
      host: "127.0.0.1",
      port: 0,
      watch: false,
    });

    try {
      // Health check & 3D Studio Web UI + API
      const health = await fetch(`http://127.0.0.1:${httpHandle.port}/health`);
      expect(health.status).toBe(200);
      const healthJson = (await health.json()) as { status: string };
      expect(healthJson.status).toBe("ok");

      const uiHtml = await (await fetch(`http://127.0.0.1:${httpHandle.port}/`)).text();
      expect(uiHtml).toContain("AI Brain — Spatial Vault");
      expect(uiHtml).toContain('id="stage"');
      const scriptMatch = uiHtml.match(/<script>([\s\S]*?)<\/script>/);
      expect(scriptMatch?.[1]).toBeTruthy();
      expect(() => new Function(scriptMatch![1]!)).not.toThrow();

      const overview = (await (
        await fetch(`http://127.0.0.1:${httpHandle.port}/api/overview`)
      ).json()) as { nodes: unknown[]; edges: unknown[] };
      expect(Array.isArray(overview.nodes)).toBe(true);
      expect(overview.nodes.length).toBeGreaterThanOrEqual(2);

      // 10 parallel MCP agents hitting /mcp concurrently
      const agentTasks = Array.from({ length: 10 }, async (_, idx) => {
        const client = new Client({ name: `agent-${idx}`, version: "1.0.0" });
        const transport = new StreamableHTTPClientTransport(new URL(httpHandle.url));
        await client.connect(transport);
        try {
          const w = await client.callTool({
            name: "vault_write",
            arguments: {
              title: `Parallel Agent Finding ${idx}`,
              type: "checkpoint",
              project: "swarm-stress",
              tags: ["stress", `worker-${idx}`],
              tldr: `Worker ${idx} completed shard ${idx} with checksum hash-${idx * 7919}.`,
              body: `## Shard ${idx}\nVerified concurrent SQLite WAL safety for worker ${idx}.`,
              author: `agent:worker-${idx}`,
              force: true,
            },
          });
          expect(w.isError).not.toBe(true);

          const s = await client.callTool({
            name: "vault_search",
            arguments: { query: `worker ${idx}`, project: "swarm-stress", limit: 5 },
          });
          expect(s.isError).not.toBe(true);
        } finally {
          await client.close();
        }
      });

      await Promise.all(agentTasks);

      const stats = engine.getStats();
      const stressProject = stats.projects.find((p) => p.name === "swarm-stress");
      expect(stressProject?.noteCount).toBe(10);

      // Verify DNS rebinding protection rejects forged Host headers
      const net = await import("node:net");
      const statusLine = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection({ host: "127.0.0.1", port: httpHandle.port }, () => {
          sock.write("GET /health HTTP/1.1\r\nHost: evil.attacker.example\r\nConnection: close\r\n\r\n");
        });
        let raw = "";
        sock.on("data", (d) => (raw += d.toString("utf8")));
        sock.on("end", () => resolve(raw.split("\r\n")[0] ?? ""));
        sock.on("error", reject);
      });
      expect(statusLine).toContain("403");
    } finally {
      await httpHandle.close();
      engine.close();
    }
  });
});

describe("Live Bundled Stdio Child Process & Real-Time External Edit Watcher", () => {
  it("spawns dist/mcp-stdio.js over real Stdio transport, supports batch read, and syncs live Obsidian/external edits", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-brain-live-"));
    tempDirs.push(root);

    const stdioBin = path.resolve(process.cwd(), "dist", "mcp-stdio.js");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [stdioBin],
      env: { ...process.env, VAULT_ROOT: root, VAULT_WATCH: "false", VAULT_TOOL_PROFILE: "" },
      stderr: "pipe",
    });
    const client = new Client({ name: "live-stdio-client", version: "1.0.0" });

    const t0 = performance.now();
    await client.connect(transport);
    const coldStartMs = performance.now() - t0;

    try {
      const tools = await discoverTools(client);
      expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length);
      expect(tools.length).toBeGreaterThanOrEqual(27);
      const w1 = await client.callTool({
        name: "vault_write",
        arguments: {
          title: "Zero-Downtime Postgres Migrations",
          type: "concept",
          project: "platform",
          tags: ["postgres", "migrations"],
          tldr: "Expand-and-contract DDL avoids AccessExclusiveLock stalls.",
          body: "## Pattern\nAdd nullable column -> backfill in batches -> add NOT VALID constraint -> VALIDATE.",
        },
      });
      expect(w1.isError).not.toBe(true);

      const w2 = await client.callTool({
        name: "vault_write",
        arguments: {
          title: "Redis Lock Lease Jitter",
          type: "concept",
          project: "platform",
          tags: ["redis", "locks"],
          tldr: "Add randomized jitter to distributed lock retries to stop thundering herds.",
          body: "## Pattern\nUse full-jitter exponential backoff between 20ms and 400ms.",
          force: true,
        },
      });
      expect(w2.isError).not.toBe(true);

      const w1Text = (w1.content as Array<{ text: string }>)[0]!.text;
      const w2Text = (w2.content as Array<{ text: string }>)[0]!.text;
      const id1 = w1Text.match(/\[([^\]]+)\]/)![1]!;
      const id2 = w2Text.match(/\[([^\]]+)\]/)![1]!;

      // Batch read both notes in a single MCP roundtrip
      const batch = await client.callTool({
        name: "vault_read",
        arguments: {
          ids: [id1, id2],
          level: "summary",
        },
      });
      const batchText = (batch.content as Array<{ text: string }>)[0]!.text;
      expect(batchText).toContain("Zero-Downtime Postgres Migrations");
      expect(batchText).toContain("Redis Lock Lease Jitter");
      expect(coldStartMs).toBeLessThan(3000);
    } finally {
      await client.close();
    }

    // Verify real-time external edit sync via chokidar watcher
    const watchEngine = new VaultEngine(root);
    const watcher = startVaultWatcher(watchEngine, { debounceMs: 80 });
    try {
      // Wait briefly for chokidar readiness then drop an external Obsidian-style note
      await new Promise((r) => setTimeout(r, 250));
      const extFile = path.join(root, "03_KNOWLEDGE", "concepts", "external_obsidian_note.md");
      fs.writeFileSync(
        extFile,
        "# External Human Insight\n\nDropped directly from Obsidian with unique token `quantum_kestrel_991`.\n",
        "utf8",
      );

      let found = false;
      for (let attempt = 0; attempt < 25; attempt++) {
        await new Promise((r) => setTimeout(r, 120));
        const res = watchEngine.search({ query: "quantum_kestrel_991" });
        if (res.hits.length > 0) {
          found = true;
          break;
        }
      }
      expect(found).toBe(true);
    } finally {
      await watcher.close();
      watchEngine.close();
    }
  });
});

describe("ChatGPT Cloud OAuth 2.1 (PKCE + DCR + Refresh) & Bearer Auth", () => {
  it("completes full RFC 9728/8414/7591 OAuth 2.1 PKCE flow and enforces 401 without valid token", async () => {
    vi.stubEnv("VAULT_TOOL_PROFILE", undefined);
    const crypto = await import("node:crypto");
    const engine = makeTempVault();
    const handle = await startHttpMcpServer(engine, {
      host: "127.0.0.1",
      port: 0,
      watch: false,
      auth: {
        publicUrl: "https://vault.test.example",
        adminPassword: "super-secret-password",
        apiKey: "static-bearer-key-123",
      },
    });
    const base = `http://127.0.0.1:${handle.port}`;

    try {
      // 1. Unauthenticated /mcp & /api/overview return 401; /health leaks no note counts
      const unauth = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("www-authenticate")).toContain("oauth-protected-resource");
      expect(unauth.headers.get("x-frame-options")).toBe("DENY");

      const unauthApi = await fetch(`${base}/api/overview`);
      expect(unauthApi.status).toBe(401);

      const pubHealth = (await (await fetch(`${base}/health`)).json()) as Record<string, unknown>;
      expect(pubHealth.status).toBe("ok");
      expect(pubHealth.activeNotes).toBeUndefined();

      // 2. Discovery metadata endpoints
      const pr = (await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json()) as {
        resource: string;
      };
      expect(pr.resource).toBe("https://vault.test.example/mcp");
      const asMeta = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as {
        grant_types_supported: string[];
      };
      expect(asMeta.grant_types_supported).toContain("refresh_token");

      // 3. Dynamic Client Registration (ChatGPT Cloud)
      const regRes = await fetch(`${base}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "ChatGPT",
          redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
        }),
      });
      expect(regRes.status).toBe(201);
      const { client_id } = (await regRes.json()) as { client_id: string };

      // 4. PKCE S256 authorize approval -> code
      const verifier = crypto.randomBytes(32).toString("base64url");
      const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
      const authPost = await fetch(`${base}/oauth/authorize`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id,
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          state: "xyz123",
          code_challenge: challenge,
          scope: "vault:read vault:write offline_access",
          password: "super-secret-password",
        }),
      });
      expect(authPost.status).toBe(302);
      const code = new URL(authPost.headers.get("location")!).searchParams.get("code")!;
      expect(code).toBeTruthy();

      // 5. Exchange code + PKCE verifier -> access_token + refresh_token
      const tokRes = await fetch(`${base}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
        }),
      });
      expect(tokRes.status).toBe(200);
      const tokens = (await tokRes.json()) as { access_token: string; refresh_token: string };
      expect(tokens.access_token).toBeTruthy();
      expect(tokens.refresh_token).toBeTruthy();

      // 6. Access /mcp using OAuth Bearer token via real MCP Client
      const client = new Client({ name: "chatgpt-sim", version: "1.0.0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(handle.url), {
          requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
        }),
      );
      try {
        const tools = await discoverTools(client);
        expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length);
        expect(tools.length).toBeGreaterThanOrEqual(27);
      } finally {
        await client.close();
      }

      // 7. Refresh token rotation works cleanly
      const refRes = await fetch(`${base}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
        }),
      });
      expect(refRes.status).toBe(200);
      const refreshed = (await refRes.json()) as { access_token: string };
      expect(refreshed.access_token).toBeTruthy();
    } finally {
      await handle.close();
      engine.close();
    }
  });
});

describe("Code-Aware Memory, Knowledge Verification, Swarm Collaboration & Proactive Refresh Requests", () => {
  it("indexes code symbols/deps/git commits, detects drift & contradictions with auto-downgrade, enforces swarm claims/handoffs, and requests refreshes on agent connect/talk", async () => {
    const { execFileSync } = await import("node:child_process");
    const engine = makeTempVault();
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-brain-repo-"));
    tempDirs.push(repoDir);

    // Build a tiny real git repository with imports & a bugfix commit
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "src", "auth.ts"),
      `export function verifyJwtToken(token: string): boolean {\n  return token.startsWith("jwt_");\n}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, "src", "server.ts"),
      `import { verifyJwtToken } from "./auth.js";\nexport function handleRequest(tok: string) {\n  return verifyJwtToken(tok);\n}\n`,
      "utf8",
    );
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "bot@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Bot"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "fix(auth): validate jwt_ prefix in verifyJwtToken"], {
      cwd: repoDir,
      stdio: "ignore",
    });

    const server1 = createVaultMcpServer(engine);
    const client1 = new Client({ name: "agent-a", version: "1.0.0" });
    const [ct1, st1] = InMemoryTransport.createLinkedPair();
    await Promise.all([server1.connect(st1), client1.connect(ct1)]);

    try {
      // 1. Code-aware memory: index_repo -> search_symbols -> deps -> blame_fix
      const idxRes = await client1.callTool({
        name: "vault_code",
        arguments: { action: "index_repo", repo_root: repoDir },
      });
      const idxText = (idxRes.content as Array<{ text: string }>)[0]!.text;
      expect(idxText).toContain("CODE_INDEXED");
      expect(idxText).toContain("git:ok");

      const symRes = await client1.callTool({
        name: "vault_code",
        arguments: { action: "search_symbols", query: "verifyJwtToken" },
      });
      expect((symRes.content as Array<{ text: string }>)[0]!.text).toContain("src/auth.ts:1-");

      const depRes = await client1.callTool({
        name: "vault_code",
        arguments: { action: "deps", file: "src/auth.ts", repo_root: repoDir },
      });
      expect((depRes.content as Array<{ text: string }>)[0]!.text).toContain("src/server.ts");

      const blameRes = await client1.callTool({
        name: "vault_code",
        arguments: { action: "blame_fix", query: "verifyJwtToken", repo_root: repoDir },
      });
      const blameText = (blameRes.content as Array<{ text: string }>)[0]!.text;
      expect(blameText).toContain("validate jwt_ prefix");
      expect(blameText).toContain("src/auth.ts");

      // 2. Knowledge verification engine: source drift + contradicting facts + auto-downgrade
      await client1.callTool({
        name: "vault_write",
        arguments: {
          id: "con-drifted-auth",
          title: "Legacy Auth Path",
          type: "concept",
          project: "core",
          tldr: "References missing file src/does_not_exist.ts#L99.",
          body: "## Reference\nSee `src/does_not_exist.ts#L99` for token verification.",
          force: true,
        },
      });
      await client1.callTool({
        name: "vault_fact",
        arguments: { action: "add", project: "core", entity: "api", fact: "Server runs on port 3000" },
      });
      await client1.callTool({
        name: "vault_fact",
        arguments: { action: "add", project: "core", entity: "api", fact: "Server runs on port 8080" },
      });

      const auditRes = await client1.callTool({
        name: "vault_verify",
        arguments: { action: "audit", project: "core", repo_root: repoDir, auto_downgrade: true },
      });
      const auditText = (auditRes.content as Array<{ text: string }>)[0]!.text;
      expect(auditText).toContain("missing_source");
      expect(auditText).toContain("numeric_conflict");
      expect(auditText).toContain("DOWNGRADED");
      expect(auditRes.structuredContent).toMatchObject({
        data: {
          action: "audit",
          findings: expect.arrayContaining([expect.objectContaining({ issueKind: "missing_source" })]),
          downgraded: expect.arrayContaining([expect.objectContaining({ targetType: "fact" })]),
        },
      });

      const downgradedFacts = engine.listFacts({ project: "core", entity: "api" });
      expect(downgradedFacts.every((f) => f.confidence <= 0.35)).toBe(true);

      // 3. Agent collaboration layer: claim -> conflict -> handoff -> accept
      const claimA = await client1.callTool({
        name: "vault_collab",
        arguments: {
          action: "claim",
          agent_id: "worker-a",
          project: "core",
          resource: "src/server.ts",
          intent: "Refactor auth middleware",
        },
      });
      expect((claimA.content as Array<{ text: string }>)[0]!.text).toContain("CLAIMED");

      const conflictB = await client1.callTool({
        name: "vault_collab",
        arguments: {
          action: "claim",
          agent_id: "worker-b",
          project: "core",
          resource: "src/server.ts",
          intent: "Competing edit",
        },
      });
      const conflictText = (conflictB.content as Array<{ text: string }>)[0]!.text;
      expect(conflictText).toContain("CONFLICT");
      expect(conflictText).toContain("worker-a");

      const hoRes = await client1.callTool({
        name: "vault_collab",
        arguments: {
          action: "handoff",
          agent_id: "worker-a",
          to_agent: "worker-b",
          project: "core",
          summary: "Auth guard done; add rate limiter next",
          files: ["src/server.ts"],
          release_claims: true,
        },
      });
      const hoText = (hoRes.content as Array<{ text: string }>)[0]!.text;
      const hoId = hoText.match(/\[(ho-[^\]]+)\]/)![1]!;

      const acceptRes = await client1.callTool({
        name: "vault_collab",
        arguments: {
          action: "accept_handoff",
          id: hoId,
          agent_id: "worker-b",
          claim_files: true,
        },
      });
      expect((acceptRes.content as Array<{ text: string }>)[0]!.text).toContain("HANDOFF_ACCEPTED");

      // 4. Proactive refresh requests on agent connect (initialize) AND agent talk
      const refresh = await client1.callTool({
        name: "vault_verify",
        arguments: {
          action: "request_refresh",
          id: "con-drifted-auth",
          reason: "Re-check after auth refactor",
        },
      });

      expect(refresh.structuredContent).toMatchObject({
        data: { targetType: "note", targetId: "con-drifted-auth", status: "refresh_requested" },
      });
      const report = await client1.callTool({ name: "vault_verify", arguments: { action: "report", limit: 1 } });
      expect(report.structuredContent).toMatchObject({
        truncated: true, data: { recentIssues: [expect.objectContaining({ targetId: "con-drifted-auth" })] },
      });

      // Connect a fresh agent -> server instructions immediately request refresh!
      const server2 = createVaultMcpServer(engine);
      const client2 = new Client({ name: "agent-fresh", version: "1.0.0" });
      const [ct2, st2] = InMemoryTransport.createLinkedPair();
      await Promise.all([server2.connect(st2), client2.connect(ct2)]);
      try {
        const instructions = client2.getInstructions() ?? "";
        expect(instructions).toContain("AI Brain Refresh Protocol");
        expect(instructions).toContain("[BRAIN_REFRESH_REQUEST]");
        expect(instructions).toContain("con-drifted-auth");

        // Talking to the brain via vault_search also surfaces [BRAIN_REFRESH_REQUEST]
        const talkRes = await client2.callTool({
          name: "vault_search",
          arguments: { query: "Legacy Auth", project: "core" },
        });
        expect((talkRes.content as Array<{ text: string }>)[0]!.text).toContain(
          "[BRAIN_REFRESH_REQUEST]",
        );

        // Refreshing the note via vault_patch automatically resolves its refresh request
        await client2.callTool({
          name: "vault_patch",
          arguments: {
            id: "con-drifted-auth",
            op: "upsert_section",
            target: "Reference",
            content: "Updated to point at `src/auth.ts`.",
          },
        });
        const remaining = engine.getRefreshRequests({ project: "core" });
        expect(remaining.some((r) => r.targetId === "con-drifted-auth")).toBe(false);
      } finally {
        await client2.close();
        await server2.close();
      }
    } finally {
      await client1.close();
      await server1.close();
      engine.close();
    }
  });

  it("syncs GitHub repos via PAT with SHA-pinned tarballs + fallback, and enforces ingest_files integrity & security guards", async () => {
    const http = await import("node:http");
    const zlib = await import("node:zlib");
    const { sha256 } = await import("../src/core/fs-atomic.js");

    // Helper to build a valid USTAR .tar.gz archive with a GitHub-style root prefix
    const buildTarGz = (prefix: string, entries: Array<{ rel: string; content: string }>): Buffer => {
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
    };

    const sha1 = "1111111111111111111111111111111111111111";
    const sha2 = "2222222222222222222222222222222222222222";
    let currentHead = sha1;
    let forgeWrongTarSha = false;
    const tarballRefsRequested: string[] = [];
    let sawBearerToken = false;

    const mockGh = http.createServer((req, res) => {
      if (req.headers.authorization === "Bearer test-pat-secret-value") {
        sawBearerToken = true;
      }
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname === "/repos/acme/verseflow") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ default_branch: "main", private: true }));
        return;
      }
      if (u.pathname === "/repos/acme/verseflow/commits/main") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ sha: currentHead }));
        return;
      }
      if (u.pathname === "/repos/acme/verseflow/commits") {
        const list =
          currentHead === sha1
            ? [{ sha: sha1, commit: { message: "feat: initial flow engine", author: { name: "Dev", date: "2026-12-28T10:00:00Z" } } }]
            : [
                { sha: sha2, commit: { message: "fix(flow): handle retries", author: { name: "Dev", date: "2026-12-29T10:00:00Z" } } },
                { sha: sha1, commit: { message: "feat: initial flow engine", author: { name: "Dev", date: "2026-12-28T10:00:00Z" } } },
              ];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(list));
        return;
      }
      if (u.pathname === `/repos/acme/verseflow/commits/${sha1}` || u.pathname === `/repos/acme/verseflow/commits/${sha2}`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ files: [{ filename: "src/flow.ts" }] }));
        return;
      }
      if (u.pathname.startsWith("/repos/acme/verseflow/compare/")) {
        // Simulate diverged/incomplete compare so client MUST fall back to full SHA-pinned tarball
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "diverged", total_commits: 5, commits: [], files: [] }));
        return;
      }
      if (u.pathname === "/repos/acme/verseflow/contents/src/uncached.ts") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("export const onDemand = 'fetched-via-server-pat';\nexport const secret = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234';\n");
        return;
      }
      if (u.pathname.startsWith("/repos/acme/verseflow/tarball/")) {
        const ref = u.pathname.slice("/repos/acme/verseflow/tarball/".length);
        tarballRefsRequested.push(ref);
        const prefixSha = forgeWrongTarSha ? "deadbeef" : ref.slice(0, 7);
        const entries =
          ref === sha1
            ? [{ rel: "src/flow.ts", content: "export function runVerseFlow() { return 1; }\n" }]
            : [
                { rel: "src/flow.ts", content: "import { retryFlow } from './retry.js';\nexport function runVerseFlow() { return retryFlow(); }\n" },
                { rel: "src/retry.ts", content: "export function retryFlow() { return 2; }\n" },
              ];
        const gz = buildTarGz(`acme-verseflow-${prefixSha}`, entries);
        res.writeHead(200, { "content-type": "application/gzip", "content-length": String(gz.length) });
        res.end(gz);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => mockGh.listen(0, "127.0.0.1", () => resolve()));
    const ghPort = (mockGh.address() as { port: number }).port;
    const prevToken = process.env.GITHUB_TOKEN;
    const prevApi = process.env.GITHUB_API_URL;
    process.env.GITHUB_TOKEN = "test-pat-secret-value";
    process.env.GITHUB_API_URL = `http://127.0.0.1:${ghPort}`;

    const engine = makeTempVault();
    const server = createVaultMcpServer(engine, { authIdentity: "bearer:api-key" });
    const client = new Client({ name: "cloud-agent", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      // 1a. GitHub sync rejects forged tarball whose prefix SHA does not match pinned commit
      forgeWrongTarSha = true;
      const forged = await client.callTool({
        name: "vault_code",
        arguments: { action: "index_repo", repo_root: "https://github.com/acme/verseflow" },
      });
      expect(forged.isError).toBe(true);
      expect((forged.content as Array<{ text: string }>)[0]!.text).toContain("SHA mismatch");
      forgeWrongTarSha = false;

      // 1b. GitHub sync pins tarball to exact sha1 (not floating "main") & sends PAT header
      const gh1 = await client.callTool({
        name: "vault_code",
        arguments: { action: "index_repo", repo_root: "https://github.com/acme/verseflow" },
      });
      const gh1Text = (gh1.content as Array<{ text: string }>)[0]!.text;
      expect(gh1.isError).not.toBe(true);
      expect(gh1Text).toContain("GITHUB_INDEXED https://github.com/acme/verseflow@main");
      expect(gh1Text).toContain("mode:tarball");
      expect(sawBearerToken).toBe(true);
      expect(tarballRefsRequested).toContain(sha1);
      expect(tarballRefsRequested).not.toContain("main");

      // 1c. Re-indexing unchanged head short-circuits with 0 tarball downloads
      const ghSame = await client.callTool({
        name: "vault_code",
        arguments: { action: "index_repo", repo_root: "https://github.com/acme/verseflow" },
      });
      expect((ghSame.content as Array<{ text: string }>)[0]!.text).toContain("mode:unchanged");

      // 1d. Advancing head with diverged/incomplete compare falls back to full SHA-pinned tarball
      currentHead = sha2;
      const gh2 = await client.callTool({
        name: "vault_code",
        arguments: { action: "index_repo", repo_root: "https://github.com/acme/verseflow" },
      });
      const gh2Text = (gh2.content as Array<{ text: string }>)[0]!.text;
      expect(gh2Text).toContain("mode:tarball");
      expect(gh2Text).toContain("fallback:compare incomplete");
      expect(tarballRefsRequested).toContain(sha2);

      const symRetry = await client.callTool({
        name: "vault_code",
        arguments: { action: "search_symbols", query: "retryFlow", repo_root: "https://github.com/acme/verseflow" },
      });
      expect((symRetry.content as Array<{ text: string }>)[0]!.text).toContain("src/retry.ts");

      // 1e. Agent Workbench: agent without GitHub access lists, reads (cached + on-demand PAT w/ secret redaction), greps, and publishes a versioned tool for another agent
      const wbList = await client.callTool({
        name: "vault_workbench",
        arguments: { action: "list_files", repo_root: "https://github.com/acme/verseflow", prefix: "src/" },
      });
      expect((wbList.content as Array<{ text: string }>)[0]!.text).toContain("src/retry.ts");

      const wbReadCached = await client.callTool({
        name: "vault_workbench",
        arguments: { action: "read_file", repo_root: "https://github.com/acme/verseflow", file: "src/retry.ts", start_line: 1, end_line: 5 },
      });
      const wbCachedText = (wbReadCached.content as Array<{ text: string }>)[0]!.text;
      expect(wbCachedText).toContain("source:cache");
      expect(wbCachedText).toContain("export function retryFlow()");

      const wbReadGh = await client.callTool({
        name: "vault_workbench",
        arguments: { action: "read_file", repo_root: "https://github.com/acme/verseflow", file: "src/uncached.ts" },
      });
      const wbGhText = (wbReadGh.content as Array<{ text: string }>)[0]!.text;
      expect(wbGhText).toContain("source:github");
      expect(wbGhText).toContain("fetched-via-server-pat");
      expect(wbGhText).toContain("[REDACTED:GITHUB_TOKEN]");
      expect(wbGhText).not.toContain("ghp_1234567890");

      const wbBadRead = await client.callTool({
        name: "vault_workbench",
        arguments: { action: "read_file", repo_root: "https://github.com/acme/verseflow", file: ".env" },
      });
      expect(wbBadRead.isError).toBe(true);

      const wbGrep = await client.callTool({
        name: "vault_workbench",
        arguments: { action: "grep_files", repo_root: "https://github.com/acme/verseflow", query: "retryFlow" },
      });
      expect((wbGrep.content as Array<{ text: string }>)[0]!.text).toContain("src/retry.ts:1");

      const wbPub1 = await client.callTool({
        name: "vault_workbench",
        arguments: {
          action: "publish",
          name: "p40-parity-bench",
          kind: "tool",
          language: "typescript",
          target_repo: "https://github.com/acme/verseflow",
          target_path: "scripts/parity.ts",
          for_agent: "codex-worker",
          author: "chatgpt-planner",
          summary: "Deterministic seek parity benchmark harness",
          content: "export async function runParity() { return true; }\n",
          tags: ["bench", "p40"],
        },
      });
      expect((wbPub1.content as Array<{ text: string }>)[0]!.text).toContain("WORKBENCH_PUBLISHED [wb-p40-parity-bench]");

      const wbPub2 = await client.callTool({
        name: "vault_workbench",
        arguments: {
          action: "publish",
          name: "p40-parity-bench",
          kind: "tool",
          for_agent: "codex-worker",
          content: "export async function runParity() { return 'v2'; }\n",
        },
      });
      expect((wbPub2.content as Array<{ text: string }>)[0]!.text).toContain("rev:2");

      const wbListPub = await client.callTool({
        name: "vault_workbench",
        arguments: { action: "list_published", for_agent: "codex-worker" },
      });
      expect((wbListPub.content as Array<{ text: string }>)[0]!.text).toContain("p40-parity-bench");

      const wbGetPub = await client.callTool({
        name: "vault_workbench",
        arguments: { action: "get_published", name: "p40-parity-bench" },
      });
      expect((wbGetPub.content as Array<{ text: string }>)[0]!.text).toContain("return 'v2'");

      const wbDel = await client.callTool({
        name: "vault_workbench",
        arguments: { action: "delete_published", name: "p40-parity-bench" },
      });
      expect((wbDel.content as Array<{ text: string }>)[0]!.text).toContain("WORKBENCH_ARCHIVED");

      // 2a. ingest_files rejects unauthenticated callers
      const unauthServer = createVaultMcpServer(engine, { authIdentity: null });
      const unauthClient = new Client({ name: "anon", version: "1.0.0" });
      const [uct, ust] = InMemoryTransport.createLinkedPair();
      await Promise.all([unauthServer.connect(ust), unauthClient.connect(uct)]);
      try {
        const denied = await unauthClient.callTool({
          name: "vault_code",
          arguments: { action: "ingest_files", repo_root: "acme/local-app", commit_sha: "aaaa111", files: [] },
        });
        expect(denied.isError).toBe(true);
        expect((denied.content as Array<{ text: string }>)[0]!.text).toContain("authenticated");
      } finally {
        await unauthClient.close();
        await unauthServer.close();
      }

      // 2b. ingest_files rejects path traversal, hash mismatch, and secrets atomically
      const badPath = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "ingest_files",
          repo_root: "acme/local-app",
          commit_sha: "aaaa111",
          files: [{ path: "../escape.ts", content: "export const x = 1;", sha256: sha256("export const x = 1;") }],
        },
      });
      expect(badPath.isError).toBe(true);
      expect((badPath.content as Array<{ text: string }>)[0]!.text).toContain("traversal");

      const badHash = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "ingest_files",
          repo_root: "acme/local-app",
          commit_sha: "aaaa111",
          files: [{ path: "src/app.ts", content: "export const x = 1;", sha256: "0".repeat(64) }],
        },
      });
      expect(badHash.isError).toBe(true);
      expect((badHash.content as Array<{ text: string }>)[0]!.text).toContain("HASH_MISMATCH");

      const secretBody = "export const k = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234';\n";
      const badSecret = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "ingest_files",
          repo_root: "acme/local-app",
          commit_sha: "aaaa111",
          files: [{ path: "src/leak.ts", content: secretBody, sha256: sha256(secretBody) }],
        },
      });
      expect(badSecret.isError).toBe(true);
      expect((badSecret.content as Array<{ text: string }>)[0]!.text).toContain("GITHUB_TOKEN");

      // 2c. Valid ingest_files -> idempotent replay -> base_sha mismatch -> deletion & atomic replace
      const fileA = "export function alphaFn() { return 'a'; }\n";
      const fileB = "import { alphaFn } from './a.js';\nexport function betaFn() { return alphaFn(); }\n";
      const ing1 = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "ingest_files",
          repo_root: "acme/local-app",
          commit_sha: "aaaa111",
          files: [
            { path: "src/a.ts", content: fileA, sha256: sha256(fileA) },
            { path: "src/b.ts", content: fileB, sha256: sha256(fileB) },
          ],
          commits: [{ sha: "aaaa111", subject: "init local-app", files: ["src/a.ts", "src/b.ts"] }],
        },
      });
      expect(ing1.isError).not.toBe(true);
      expect((ing1.content as Array<{ text: string }>)[0]!.text).toContain("CODE_INGESTED acme/local-app@aaaa111");

      // Idempotent retry of same commit_sha
      const ingReplay = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "ingest_files",
          repo_root: "acme/local-app",
          commit_sha: "aaaa111",
          files: [{ path: "src/a.ts", content: fileA, sha256: sha256(fileA) }],
        },
      });
      const replayText = (ingReplay.content as Array<{ text: string }>)[0]!.text;
      expect(replayText).toContain("mode:replay");
      expect(replayText).toContain("upd:0");

      // Wrong base_sha fails cleanly
      const badBase = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "ingest_files",
          repo_root: "acme/local-app",
          commit_sha: "bbbb222",
          base_sha: "9999999",
          files: [],
        },
      });
      expect(badBase.isError).toBe(true);
      expect((badBase.content as Array<{ text: string }>)[0]!.text).toContain("BASE_SHA_MISMATCH");

      // Atomic replace removes src/b.ts and advances head to bbbb222
      const fileC = "export function gammaFn() { return 'g'; }\n";
      const ingReplace = await client.callTool({
        name: "vault_code",
        arguments: {
          action: "ingest_files",
          repo_root: "acme/local-app",
          commit_sha: "bbbb222",
          replace_index: true,
          files: [{ path: "src/c.ts", content: fileC, sha256: sha256(fileC) }],
        },
      });
      const repText = (ingReplace.content as Array<{ text: string }>)[0]!.text;
      expect(repText).toContain("mode:replace");
      expect(repText).toContain("files:1");
      expect(repText).toContain("rm:2");

      // 3. Multi-hop Brain Crawler (wikilinks + Hebbian synapse + live trace emission)
      const crawlEvents: Array<{ action: string; crawl?: { agentId: string; visitedIds: string[]; steps: unknown[] } }> = [];
      const crawlServer = createVaultMcpServer(engine, {
        onActivity: (ev) => crawlEvents.push(ev),
      });
      const crawlClient = new Client({ name: "crawler-agent", version: "1.0.0" });
      const [cct, cst] = InMemoryTransport.createLinkedPair();
      await Promise.all([crawlServer.connect(cst), crawlClient.connect(cct)]);
      try {
        await crawlClient.callTool({
          name: "vault_write",
          arguments: {
            id: "prj-crawl-hub",
            title: "Crawl Hub",
            type: "project",
            project: "crawl-demo",
            tldr: "Root hub for multi-hop crawl.",
            body: "## Links\nPoints to [[con-crawl-hop1]].",
            force: true,
          },
        });
        await crawlClient.callTool({
          name: "vault_write",
          arguments: {
            id: "con-crawl-hop1",
            title: "Auth Pipeline",
            type: "concept",
            project: "crawl-demo",
            tldr: "Validates tokens before routing.",
            body: "## Next\nSee [[con-crawl-hop2]] for token refresh.",
            force: true,
          },
        });
        await crawlClient.callTool({
          name: "vault_write",
          arguments: {
            id: "con-crawl-hop2",
            title: "Token Refresh Cache",
            type: "concept",
            project: "crawl-demo",
            tldr: "Caches refresh tokens safely.",
            body: "## Detail\nReduces OAuth roundtrips.",
            force: true,
          },
        });
        await crawlClient.callTool({
          name: "vault_write",
          arguments: {
            id: "con-crawl-synapse",
            title: "Rate Limit Backoff",
            type: "concept",
            project: "crawl-demo",
            tldr: "Exponential jitter backoff for retries.",
            body: "## Pattern\nConnected only via learned Hebbian synapse.",
            force: true,
          },
        });
        // Co-activate hop2 + synapse node so a Hebbian synapse forms between them
        await crawlClient.callTool({ name: "vault_read", arguments: { id: "con-crawl-hop2", level: "summary" } });
        await crawlClient.callTool({ name: "vault_read", arguments: { id: "con-crawl-synapse", level: "summary" } });

        const crawlRes = await crawlClient.callTool({
          name: "vault_crawl",
          arguments: {
            seed_id: "prj-crawl-hub",
            query: "token refresh backoff",
            project: "crawl-demo",
            strategy: "best_first",
            max_depth: 4,
            max_nodes: 8,
            agent_id: "scout-1",
          },
        });
        expect(crawlRes.isError).not.toBe(true);
        expect("_crawl" in (crawlRes as Record<string, unknown>)).toBe(false);
        const crawlText = (crawlRes.content as Array<{ text: string }>)[0]!.text;
        expect(crawlText).toContain("BRAIN_CRAWL agent:scout-1");
        expect(crawlText).toContain("prj-crawl-hub");
        expect(crawlText).toContain("con-crawl-hop1");
        expect(crawlText).toContain("con-crawl-hop2");
        expect(crawlText).toContain("con-crawl-synapse");

        const emitted = crawlEvents.find((e) => e.action === "vault_crawl" && e.crawl);
        expect(emitted?.crawl?.agentId).toBe("scout-1");
        expect(emitted?.crawl?.visitedIds).toEqual(
          expect.arrayContaining(["prj-crawl-hub", "con-crawl-hop1", "con-crawl-hop2", "con-crawl-synapse"]),
        );
        expect((emitted?.crawl?.steps.length ?? 0)).toBeGreaterThanOrEqual(4);
      } finally {
        await crawlClient.close();
        await crawlServer.close();
      }
    } finally {
      if (prevToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevToken;
      if (prevApi === undefined) delete process.env.GITHUB_API_URL;
      else process.env.GITHUB_API_URL = prevApi;
      await client.close();
      await server.close();
      engine.close();
      await new Promise<void>((resolve) => mockGh.close(() => resolve()));
    }
  });
});
