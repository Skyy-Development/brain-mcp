import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { startHttpMcpServer } from "../src/mcp/http.js";
import { VaultEngine } from "../src/store/engine.js";
import * as verifier from "../src/store/verifier.js";
import { buildVaultConnectInstructions } from "../src/mcp/server.js";

it("keeps refresh guidance on initialize but skips refresh-queue construction on ordinary stateless HTTP requests", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "vault-http-efficiency-"));
  const engine = new VaultEngine(root);
  engine.init();
  const spy = vi.spyOn(verifier, "collectRefreshRequests");
  const server = await startHttpMcpServer(engine, { host: "127.0.0.1", port: 0, watch: false, auth: { apiKey: "fixture-key" } });
  const call = (method: string, params?: unknown) => fetch(server.url, {
    method: "POST",
    headers: { authorization: "Bearer fixture-key", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method, id: 1, ...(params !== undefined ? { params } : {}) }),
  });
  try {
    const initialized = await call("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "bench", version: "1" } });
    expect(await initialized.json()).toMatchObject({ result: { instructions: expect.stringContaining("AI Brain Refresh Protocol") } });
    expect(spy).toHaveBeenCalled();
    spy.mockClear();
    for (let i = 0; i < 10; i++) expect(await (await call("ping")).json()).toMatchObject({ id: 1, result: {} });
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
    await server.close();
    engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps initialize guidance short and allows explicit connector-side deduplication opt-out", () => {
  const root = mkdtempSync(path.join(tmpdir(), "vault-connect-guidance-"));
  const engine = new VaultEngine(root);
  engine.init();
  try {
    engine.write({id:"con-refresh-fixture",type:"concept",project:"fixture",title:"Refresh fixture",tldr:"Fixture",body:"## Current\nFixture",force:true});
    verifier.requestRefresh(engine.vdb,{targetType:"note",targetId:"con-refresh-fixture",reason:"Long diagnostic evidence ".repeat(18),evidencePath:"con-refresh-fixture"});
    vi.stubEnv("VAULT_CONNECT_GUIDANCE", "");
    const instructions = buildVaultConnectInstructions(engine)!;
    expect(instructions).toContain("[BRAIN_REFRESH_REQUEST]");
    expect(instructions).toContain("con-refresh-fixture");
    expect(instructions).not.toContain("Long diagnostic evidence");
    expect(Buffer.byteLength(instructions)).toBeLessThan(350);
    vi.stubEnv("VAULT_CONNECT_GUIDANCE", "off");
    expect(buildVaultConnectInstructions(engine)).toBeUndefined();
  } finally { vi.unstubAllEnvs(); engine.close(); rmSync(root,{recursive:true,force:true}); }
});

it("keeps JSON fallback by default and avoids duplicate text in explicitly opted-in structured clients", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "vault-wire-efficiency-"));
  const engine = new VaultEngine(root);
  engine.init();
  engine.write({ id: "con-wire", title: "Wire fixture", type: "concept", project: "wire", tldr: "Wire fixture title", body: "## Evidence\n" + "Verified source and constraints. ".repeat(24), force: true });
  const server = await startHttpMcpServer(engine, { host: "127.0.0.1", port: 0, watch: false, auth: { apiKey: "fixture-key" } });
  const call = async () => {
    const res = await fetch(server.url, {
      method: "POST",
      headers: { authorization: "Bearer fixture-key", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1, params: { name: "vault_read", arguments: { id: "con-wire", level: "full", format: "json", learn: false, max_tokens: 1200 } } }),
    });
    return await res.json() as { result: { content: { text: string }[]; structuredContent: Record<string, unknown> } };
  };
  try {
    vi.stubEnv("VAULT_JSON_WIRE_MODE", undefined);
    const full = await call();
    expect(JSON.parse(full.result.content[0]!.text)).toEqual(full.result.structuredContent);
    vi.stubEnv("VAULT_JSON_WIRE_MODE", "compact");
    const compact = await call();
    expect(compact.result.content[0]!.text).toBe("Structured result available.");
    expect(compact.result.structuredContent).toEqual(full.result.structuredContent);
    const before = Buffer.byteLength(JSON.stringify(full));
    const after = Buffer.byteLength(JSON.stringify(compact));
    expect(after).toBeLessThan(before * 0.65);
    console.log(`Compact JSON wire payload: ${before} -> ${after} bytes (${((1 - after / before) * 100).toFixed(1)}% smaller)`);
  } finally {
    vi.unstubAllEnvs();
    await server.close();
    engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps every advertised named tool callable through optimized stateless HTTP dispatch and full discovery intact", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "vault-http-dispatch-"));
  const engine = new VaultEngine(root);
  engine.init();
  const server = await startHttpMcpServer(engine, { host: "127.0.0.1", port: 0, watch: false, auth: { apiKey: "fixture-key" } });
  const call = async (method: string, params: Record<string, unknown> = {}) => {
    const res = await fetch(server.url, { method: "POST", headers: { authorization: "Bearer fixture-key", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method, id: 1, params }) });
    return await res.json() as { result?: { tools?: { name: string }[]; nextCursor?: string; structuredContent?: Record<string, unknown> }; error?: unknown };
  };
  try {
    vi.stubEnv("VAULT_TOOL_PROFILE", "");
    const all = new Set<string>();
    let cursor: string | undefined;
    do {
      const { result } = await call("tools/list", cursor ? { cursor } : {});
      expect(result?.tools).toBeDefined();
      for (const t of result!.tools!) all.add(t.name);
      cursor = result!.nextCursor;
    } while (cursor);
    expect(all.size).toBe(36);
    // Unknown argument deliberately triggers SDK validation for required-input
    // tools; assert the named tool exists rather than perform write operations.
    for (const name of all) {
      const response = await call("tools/call", { name, arguments: { __dispatch_fixture__: true } });
      expect(JSON.stringify(response)).not.toMatch(/tool[^a-z]+.*(?:not found|not registered|unknown tool)/i);
    }
    const help = await call("tools/call", { name: "vault_tool_help", arguments: { name: "vault_impact", max_tokens: 1200, mode: "schema" } });
    expect(help.result?.structuredContent).toMatchObject({ status: "ok", tool: "vault_impact" });
  } finally {
    vi.unstubAllEnvs();
    await server.close();
    engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});
