import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { VaultEngine } from "../src/store/engine.js";
import { startHttpMcpServer } from "../src/mcp/http.js";
import { McpAuthController } from "../src/mcp/auth.js";

describe("unauthenticated loopback trust boundary", () => {
  it("rejects lookalike hosts, spoofed proxy headers and foreign browser origins", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "vault-loopback-"));
    const engine = new VaultEngine(root);
    for (const key of ["VAULT_API_KEY", "VAULT_ADMIN_PASSWORD", "VAULT_PUBLIC_URL"]) vi.stubEnv(key, undefined);
    engine.init();
    const server = await startHttpMcpServer(engine, { host: "127.0.0.1", port: 0, watch: false });
    const request = (headers: Record<string, string>, method = "GET") => new Promise<number>((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port: server.port, path: "/health", method, headers }, (res) => {
        res.resume();
        res.once("end", () => resolve(res.statusCode ?? 0));
      });
      req.once("error", reject);
      req.end();
    });
    try {
      const authority = `127.0.0.1:${server.port}`;
      expect(await request({ Host: authority })).toBe(200);
      expect(await request({ Host: authority, Origin: `http://${authority}` })).toBe(200);
      for (const host of ["localhost.example", "127.0.0.1.example", "[::1].example", "example.invalid"]) {
        expect(await request({ Host: host })).toBe(403);
        expect(await request({ Host: host, "X-Forwarded-Host": "localhost", "CF-Connecting-IP": "127.0.0.1" })).toBe(403);
      }
      expect(await request({ Host: authority, Origin: "https://example.invalid" })).toBe(403);
      expect(await request({ Host: authority, Origin: "null" })).toBe(403);
      expect(await request({ Host: authority, Origin: "https://example.invalid" }, "OPTIONS")).toBe(403);
      expect(await request({ Host: authority, Origin: `http://${authority}` }, "OPTIONS")).toBe(204);
    } finally {
      await server.close();
      engine.close();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("authentication rate-limit peer identity", () => {
  const req = (peer: string, headers: Record<string, string> = {}) => ({
    socket: { remoteAddress: peer }, headers,
  } as unknown as http.IncomingMessage);

  it("ignores spoofed forwarding headers from an untrusted peer and only walks a trusted proxy chain", () => {
    const direct = new McpAuthController({ apiKey: "fixture", trustedProxyIps: [] });
    for (let i = 0; i < 10; i++) direct.recordAuthFailure(req("192.0.2.10", { "x-forwarded-for": `198.51.100.${i}`, "cf-connecting-ip": `203.0.113.${i}` }));
    expect(direct.isRateLimited(req("192.0.2.10"))).toBeGreaterThan(0);
    expect(direct.isRateLimited(req("198.51.100.1"))).toBe(0);

    const proxy = new McpAuthController({ apiKey: "fixture", trustedProxyIps: ["192.0.2.1", "192.0.2.2"] });
    for (let i = 0; i < 10; i++) proxy.recordAuthFailure(req("::ffff:192.0.2.1", { "x-forwarded-for": `203.0.113.${i}, 198.51.100.8, 192.0.2.2` }));
    expect(proxy.isRateLimited(req("192.0.2.1", { "x-forwarded-for": "198.51.100.8, 192.0.2.2" }))).toBeGreaterThan(0);
    expect(proxy.isRateLimited(req("192.0.2.1", { "x-forwarded-for": "198.51.100.9, 192.0.2.2" }))).toBe(0);
  });

  it("blocks repeated bad tokens without locking out valid clients sharing a peer", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "vault-rate-limit-"));
    const engine = new VaultEngine(root);
    engine.init();
    const server = await startHttpMcpServer(engine, { host: "127.0.0.1", port: 0, watch: false, auth: { apiKey: "fixture-good-token", trustedProxyIps: [] } });
    const call = (token: string, index: number) => fetch(server.url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-forwarded-for": `192.0.2.${index + 1}` },
      body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }),
    });
    try {
      for (let i = 0; i < 10; i++) expect((await call("bad", i)).status).toBe(401);
      expect((await call("bad", 10)).status).toBe(429);
      expect(await (await call("fixture-good-token", 11)).json()).toMatchObject({ id: 1, result: {} });
      expect((await call("bad", 12)).status).toBe(429);
    } finally {
      await server.close();
      engine.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
