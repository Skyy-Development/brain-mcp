import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { VaultEngine } from "../store/engine.js";
import { collectRefreshRequests } from "../store/verifier.js";
import { startVaultWatcher, type WatcherHandle } from "../store/watcher.js";
import { handleWebStudioRoute, VaultEventHub } from "../web/routes.js";
import { McpAuthController, type HttpAuthConfig } from "./auth.js";
import { createVaultMcpServer, formatActivityLog, type VaultActivityEvent } from "./server.js";

const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MiB

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body exceeds 5 MiB limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (chunks.length === 0) {
        resolve(undefined);
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });

    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

export interface HttpMcpHandle {
  server: http.Server;
  url: string;
  port: number;
  host: string;
  close(): Promise<void>;
}

/**
 * Starts a local Streamable HTTP MCP daemon sharing one warm VaultEngine
 * across unlimited concurrent agents (stateless request handling).
 */
export async function startHttpMcpServer(
  engine: VaultEngine,
  opts?: {
    host?: string;
    port?: number;
    watch?: boolean;
    auth?: Partial<HttpAuthConfig>;
    logActivity?: boolean;
    onActivity?: (ev: VaultActivityEvent) => void;
  },
): Promise<HttpMcpHandle> {
  const host = opts?.host ?? engine.config.httpHost;
  const port = opts?.port ?? engine.config.httpPort;
  const watch = opts?.watch ?? true;
  const auth = new McpAuthController(opts?.auth);
  const logActivity = opts?.logActivity ?? false;
  const hub = new VaultEventHub();

  const emitActivity = (ev: VaultActivityEvent) => {
    hub.broadcast(ev);
    opts?.onActivity?.(ev);
    if (logActivity) {
      process.stdout.write(`${formatActivityLog(ev)}\n`);
    }
  };

  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!isLoopback && !auth.authRequired && process.env.VAULT_ALLOW_PUBLIC_UNAUTH !== "true") {
    throw new Error(
      `Refusing to bind non-loopback host "${host}" without authentication. Set VAULT_API_KEY or (VAULT_PUBLIC_URL + VAULT_ADMIN_PASSWORD) for OAuth 2.1.`,
    );
  }

  const watcher: WatcherHandle | null = watch
    ? startVaultWatcher(engine, {
        onSync: (relPath, event) =>
          emitActivity({
            ts: new Date().toISOString(),
            kind: "sync",
            action: "fs_sync",
            detail: `${event} ${relPath}`,
            ok: true,
          }),
      })
    : null;

  const httpServer = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", `http://${host}`);

      // Hardened security headers on every response (blocks clickjacking & MIME sniffing)
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("x-frame-options", "DENY");
      res.setHeader("referrer-policy", "no-referrer");
      res.setHeader("content-security-policy", "frame-ancestors 'none'");

      // CORS only for /mcp & /oauth/* (keep /api/* same-origin unless allowed explicitly)
      const origin = req.headers.origin;
      const isMcpOrOAuth =
        reqUrl.pathname.startsWith("/mcp") ||
        reqUrl.pathname.startsWith("/oauth/") ||
        reqUrl.pathname.startsWith("/.well-known/");
      if (origin && isMcpOrOAuth) {
        res.setHeader("access-control-allow-origin", origin);
        res.setHeader("vary", "Origin");
        res.setHeader("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
        res.setHeader(
          "access-control-allow-headers",
          "Authorization, X-API-Key, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version",
        );
      }
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      // Loopback DNS-rebinding guard (relaxed when auth is enabled or behind trusted TLS tunnel/proxy)
      const isProxied = Boolean(req.headers["x-forwarded-host"] || req.headers["cf-connecting-ip"]);
      if (isLoopback && !auth.cfg.publicUrl && !auth.authRequired && !isProxied) {
        const hostHeader = (req.headers.host ?? "").toLowerCase();
        if (
          hostHeader &&
          !hostHeader.startsWith("127.0.0.1") &&
          !hostHeader.startsWith("localhost") &&
          !hostHeader.startsWith("[::1]")
        ) {
          sendJson(res, 403, { error: "Forbidden Host header (loopback only)" });
          return;
        }
      }

      // OAuth 2.1 discovery, registration, authorize & token endpoints
      if (await auth.handleOAuthRoute(req, res, reqUrl)) {
        emitActivity({
          ts: new Date().toISOString(),
          kind: "auth",
          action: "oauth_http",
          detail: `${req.method} ${reqUrl.pathname}`,
          ok: res.statusCode < 400,
          result: `HTTP ${res.statusCode}`,
        });
        return;
      }

      if (reqUrl.pathname === "/health" && req.method === "GET") {
        // When auth is enabled, keep unauthenticated /health minimal (no note/token counts leaked)
        if (auth.authRequired && !auth.verifyRequestAuth(req)) {
          sendJson(res, 200, { status: "ok", service: "ai-brain-vault" });
          return;
        }
        const stats = engine.getStats();
        sendJson(res, 200, {
          status: "ok",
          service: "ai-brain-vault",
          transport: "streamable-http",
          authMode: auth.oauthEnabled ? "oauth2.1+bearer" : auth.cfg.apiKey ? "bearer" : "loopback-open",
          embeddings: engine.embeddings.enabled ? engine.config.embeddingModel : "disabled",
          activeNotes: stats.activeNotes,
          archivedNotes: stats.archivedNotes,
          savingsPercent: Number(stats.telemetry.savingsPercent.toFixed(1)),
          totalSavedTokens: stats.telemetry.totalSavedTokens,
        });
        return;
      }

      if (reqUrl.pathname === "/mcp" || reqUrl.pathname === "/mcp/") {
        const retrySec = auth.isRateLimited(req);
        if (retrySec > 0) {
          auth.sendTooManyRequests(res, retrySec);
          return;
        }
        if (!auth.verifyRequestAuth(req)) {
          auth.recordAuthFailure(req);
          const authKeys = ["authorization", "x-api-key", "bearer"].filter((k) => Boolean(req.headers[k]));
          emitActivity({
            ts: new Date().toISOString(),
            kind: "auth",
            action: "auth_denied",
            detail: `${req.method} ${reqUrl.pathname} headers=[${authKeys.join(",") || "none"}]`,
            ok: false,
            result: "401 Unauthorized",
          });
          auth.sendUnauthorized(res);
          return;
        }
        auth.clearAuthFailures(req);
        if (req.method === "POST") {
          const reqStart = performance.now();
          let parsedBody: unknown;
          try {
            parsedBody = await readJsonBody(req);
          } catch {
            sendJson(res, 400, {
              jsonrpc: "2.0",
              error: { code: -32700, message: "Invalid JSON payload" },
              id: null,
            });
            return;
          }

          // Prevent strict 406 from SDK when clients send Accept: application/json or */*
          const accept = req.headers.accept ?? "";
          if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
            req.headers.accept = "application/json, text/event-stream";
          }

          const rpcMethod =
            parsedBody && typeof parsedBody === "object" && "method" in parsedBody
              ? String((parsedBody as { method?: unknown }).method ?? "rpc")
              : "batch";

          const authIdentity = auth.resolveRequestIdentity(req, isLoopback);
          const mcpServer = createVaultMcpServer(engine, { onActivity: emitActivity, authIdentity });
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
          });

          res.on("finish", () => {
            if (rpcMethod !== "tools/call") {
              emitActivity({
                ts: new Date().toISOString(),
                kind: "auth",
                action: "mcp_http",
                detail: `POST ${reqUrl.pathname} (${rpcMethod})`,
                latencyMs: performance.now() - reqStart,
                ok: res.statusCode < 400,
                result: `HTTP ${res.statusCode}`,
              });
              if (rpcMethod === "initialize" && res.statusCode < 400) {
                const pending = collectRefreshRequests(engine.vdb.db, { limit: 4 });
                if (pending.length > 0) {
                  emitActivity({
                    ts: new Date().toISOString(),
                    kind: "sync",
                    action: "refresh_request",
                    detail: `agent connect handshake requested ${pending.length} refresh(es)`,
                    ok: true,
                    result: pending.map((i) => `${i.targetType}:${i.targetId}`).join(", "),
                    touchedIds: pending.filter((i) => i.targetType === "note").map((i) => i.targetId),
                  });
                }
              }
            }
          });
          res.on("close", () => {
            void transport.close();
            void mcpServer.close();
          });

          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, parsedBody);
          return;
        }

        if (req.method === "DELETE") {
          res.writeHead(204);
          res.end();
          return;
        }

        if (req.method === "GET") {
          emitActivity({
            ts: new Date().toISOString(),
            kind: "auth",
            action: "mcp_http",
            detail: `GET ${reqUrl.pathname}`,
            ok: true,
            result: "405 (stateless POST-only)",
          });
          sendJson(res, 405, {
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Stateless Streamable HTTP endpoint accepts POST /mcp",
            },
            id: null,
          });
          return;
        }
      }

      // Built-in 3D Neural Brain Web Studio (GET / and /api/*)
      if (await handleWebStudioRoute(req, res, reqUrl, { engine, auth, hub, onActivity: emitActivity })) {
        return;
      }

      sendJson(res, 404, { error: "Not found. Open / for 3D Studio, POST /mcp, or GET /health." });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : "Internal server error",
          },
          id: null,
        });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const addr = httpServer.address() as AddressInfo;
  const boundPort = addr.port;
  const url = `http://${host}:${boundPort}/mcp`;

  return {
    server: httpServer,
    url,
    port: boundPort,
    host,
    async close() {
      hub.closeAll();
      await watcher?.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
