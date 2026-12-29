import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpAuthController, type HttpAuthConfig } from "../src/mcp/auth.js";
import { startHttpMcpServer, type HttpMcpHandle } from "../src/mcp/http.js";
import { VaultEngine } from "../src/store/engine.js";
import * as watcher from "../src/store/watcher.js";

const roots: string[] = [];
const engines: VaultEngine[] = [];
const servers: HttpMcpHandle[] = [];

function tempRoot() {
  const root = mkdtempSync(path.join(tmpdir(), "vault-transport-"));
  roots.push(root);
  return root;
}

async function serve(host = "127.0.0.1", auth: Partial<HttpAuthConfig> = {}) {
  const engine = new VaultEngine(tempRoot());
  engines.push(engine);
  engine.init();
  const handle = await startHttpMcpServer(engine, { host, port: 0, watch: false, auth });
  servers.push(handle);
  return { handle, engine };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const handle of servers.splice(0)) await handle.close();
  for (const engine of engines.splice(0)) engine.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("MCP transport lifecycle", () => {
  it("exits cleanly when the stdio client closes stdin with file watching enabled", async () => {
    const child = spawn(process.execPath, ["dist/mcp-stdio.js"], {
      env: { ...process.env, VAULT_ROOT: tempRoot(), VAULT_WATCH: "true" },
      timeout: 5000,
      killSignal: "SIGKILL",
    });
    const closed = once(child, "close");
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdin.end();
    expect(await closed, stderr).toEqual([0, null]);
    expect(stderr).toContain("MCP stdio ready");
  });

  it("does not leave a watcher running after a bind conflict", async () => {
    const { handle, engine } = await serve();
    const close = vi.fn(async () => {});
    const start = vi.spyOn(watcher, "startVaultWatcher").mockReturnValue({ close });
    await expect(startHttpMcpServer(engine, { host: handle.host, port: handle.port, watch: true }))
      .rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(close).toHaveBeenCalledTimes(start.mock.calls.length);
  });

  it("advertises a usable IPv6 loopback URL and serves requests on it", async (ctx) => {
    let handle: HttpMcpHandle;
    try {
      ({ handle } = await serve("::1"));
    } catch (err) {
      if (["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes((err as NodeJS.ErrnoException).code ?? "")) {
        return ctx.skip();
      }
      throw err;
    }
    expect(handle.url).toBe(`http://[::1]:${handle.port}/mcp`);
    const health = await fetch(new URL("/health", handle.url));
    expect(await health.json()).toMatchObject({ status: "ok" });
    const ping = await fetch(handle.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }),
    });
    expect(await ping.json()).toMatchObject({ id: 1, result: {} });
  });
});

describe("HTTP request handling", () => {
  const oauth = { adminPassword: "test-password", publicUrl: "https://vault.example" };

  it("treats a blank optional OAuth secret from Compose like an omitted secret", () => {
    vi.stubEnv("VAULT_OAUTH_SECRET", undefined);
    const derived = new McpAuthController(oauth).cfg.oauthSecret;
    vi.stubEnv("VAULT_OAUTH_SECRET", "");
    expect(new McpAuthController(oauth).cfg.oauthSecret).toBe(derived);
    expect(new McpAuthController({ ...oauth, oauthSecret: "configured" }).cfg.oauthSecret).toBe("configured");
  });

  it.each([
    ["/api/note", 1024 * 1024],
    ["/mcp", 5 * 1024 * 1024],
    ["/oauth/register", 64 * 1024],
  ] as const)("returns HTTP 413 instead of resetting the %s connection", async (route, limit) => {
    const { handle } = await serve("127.0.0.1", { ...oauth, apiKey: "test-key" });
    const response = await fetch(new URL(route, handle.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-key" },
      body: JSON.stringify({ body: "x".repeat(limit) }),
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toHaveProperty("error");
  });

  it("returns a client error for malformed token JSON", async () => {
    const { handle } = await serve("127.0.0.1", oauth);
    const response = await fetch(new URL("/oauth/token", handle.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request" });
  });

  it("rejects malformed Studio note data without storing invalid records", async () => {
    const { handle, engine } = await serve();
    const before = engine.getStats().activeNotes;
    for (const fields of [{ type: "unknown" }, { title: {} }, { body: ["Invalid"] }, { force: "false" }]) {
      const response = await fetch(new URL("/api/note", handle.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Test", body: "Some content", ...fields }),
      });
      expect(response.status).toBe(400);
    }
    expect(engine.getStats().activeNotes).toBe(before);
  });
});
