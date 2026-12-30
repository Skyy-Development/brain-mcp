import http, { type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { VaultEngine } from "../store/engine.js";
import { collectRefreshRequests } from "../store/verifier.js";
import { startVaultWatcher, type WatcherHandle } from "../store/watcher.js";
import { handleWebStudioRoute, VaultEventHub } from "../web/routes.js";
import { McpAuthController, type HttpAuthConfig } from "./auth.js";
import { PayloadTooLargeError, readRawBody } from "./http-body.js";
import { createVaultMcpServer, formatActivityLog, type VaultActivityEvent } from "./server.js";

const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MiB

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
  const urlHost = host.includes(":") ? `[${host}]` : host;
  const port = opts?.port ?? engine.config.httpPort;
  const watch = opts?.watch ?? (process.env.VAULT_WATCH !== "false");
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
      const reqUrl = new URL(req.url ?? "/", `http://${urlHost}`);

      // Hardened security headers on every response (blocks clickjacking & MIME sniffing)
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("x-frame-options", "DENY");
      res.setHeader("referrer-policy", "no-referrer");
      res.setHeader("content-security-policy", "frame-ancestors 'none'");

      // An unauthenticated loopback server must not trust an arbitrary Host,
      // proxy header or browser Origin. A reverse proxy must use authentication.
      if (isLoopback && !auth.authRequired) {
        const authority = (req.headers.host ?? "").toLowerCase();
        const match = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/.exec(authority);
        if (!match || (match[1] !== undefined && Number(match[1]) > 65535)) {
          sendJson(res, 403, { error: "Forbidden Host header (loopback only)" });
          return;
        }
        // Native clients typically omit Origin; a same-origin Studio page is
        // allowed. Reject cross-origin browser requests before any API routing.
        const origin = req.headers.origin;
        if (origin && origin.toLowerCase() !== `http://${authority}`) {
          sendJson(res, 403, { error: "Forbidden Origin (loopback only)" });
          return;
        }
      }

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
        if (!auth.verifyRequestAuth(req)) {
          const retrySec = auth.isRateLimited(req);
          if (retrySec > 0) {
            auth.sendTooManyRequests(res, retrySec);
            return;
          }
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
        // A valid caller sharing a reverse-proxy connection should not be
        // locked out, nor erase another caller's failure accounting.
        if (req.method === "POST") {
          const reqStart = performance.now();
          let parsedBody: unknown;
          try {
            parsedBody = JSON.parse(await readRawBody(req, MAX_BODY_BYTES));
          } catch (err) {
            const oversized = err instanceof PayloadTooLargeError;
            sendJson(res, oversized ? 413 : 400, {
              jsonrpc: "2.0",
              error: oversized
                ? { code: -32000, message: err.message }
                : { code: -32700, message: "Invalid JSON payload" },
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
          const includeConnectInstructions = rpcMethod === "initialize" ||
            (Array.isArray(parsedBody) && parsedBody.some(
              (message: unknown) => message !== null && typeof message === "object" &&
                "method" in message && message.method === "initialize",
            ));
          const params = !Array.isArray(parsedBody) && parsedBody !== null && typeof parsedBody === "object" && "params" in parsedBody
            ? parsedBody.params : undefined;
          const requestToolName = rpcMethod === "tools/call" && params !== null && typeof params === "object" &&
            "name" in params && typeof params.name === "string" ? params.name : undefined;
          const mcpServer = createVaultMcpServer(engine, { onActivity: emitActivity, authIdentity, includeConnectInstructions,
            requestToolName, skipExtensionPacks: rpcMethod === "ping" });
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
        if (err instanceof PayloadTooLargeError) {
          sendJson(res, 413, { error: "invalid_request", error_description: err.message });
          return;
        }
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
  }).catch(async (err) => {
    await watcher?.close();
    throw err;
  });

  const addr = httpServer.address() as AddressInfo;
  const boundPort = addr.port;
  const url = `http://${urlHost}:${boundPort}/mcp`;

  return {
    server: httpServer,
    url,
    port: boundPort,
    host,
    async close() {
      const closed = new Promise<void>((resolve) => httpServer.close(() => resolve()));
      hub.closeAll();
      await Promise.all([closed, watcher?.close()]);
    },
  };
}
