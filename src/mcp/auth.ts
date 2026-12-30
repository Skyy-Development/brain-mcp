import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { readRawBody } from "./http-body.js";

const MAX_OAUTH_BODY_BYTES = 64 * 1024;

export interface HttpAuthConfig {
  apiKey?: string;
  publicUrl?: string; // e.g. https://vault.yourdomain.com
  adminPassword?: string;
  oauthSecret: string;
  trustedProxyIps?: string[];
}

interface PendingAuthCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  expiresAt: number;
}

interface RegisteredClient {
  clientId: string;
  redirectUris: string[];
  clientName: string;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function normalizeIp(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  if (isIP(value) === 4) return value;
  if (isIP(value) !== 6) return null;
  let canonical: string;
  try { canonical = new URL(`http://[${value}]`).hostname.slice(1, -1); }
  catch { return null; }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (mapped?.[1] && mapped[2]) {
    const high = Number.parseInt(mapped[1], 16), low = Number.parseInt(mapped[2], 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join(".");
  }
  return canonical;
}

function base64UrlEncode(buf: Buffer | string): string {
  return Buffer.from(buf).toString("base64url");
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>) {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(raw),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(raw);
}

function sendHtml(res: ServerResponse, status: number, html: string) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    "cache-control": "no-store",
  });
  res.end(html);
}

/**
 * Spec-compliant Bearer + OAuth 2.1 (PKCE S256 + Refresh Tokens + Dynamic Client
 * Registration + RFC 9728/8414 discovery) for ChatGPT Cloud and remote MCP clients.
 */
export class McpAuthController {
  readonly cfg: HttpAuthConfig;
  private readonly clients = new Map<string, RegisteredClient>();
  private readonly codes = new Map<string, PendingAuthCode>();
  private readonly failedAttempts = new Map<string, { count: number; resetAt: number }>();
  private readonly trustedProxyIps: Set<string>;

  constructor(cfg?: Partial<HttpAuthConfig>) {
    const publicUrl = (cfg?.publicUrl ?? process.env.VAULT_PUBLIC_URL ?? "").replace(/\/+$/, "") || undefined;
    const apiKey = cfg?.apiKey ?? process.env.VAULT_API_KEY ?? undefined;
    const adminPassword = cfg?.adminPassword ?? process.env.VAULT_ADMIN_PASSWORD ?? undefined;
    // Compose supplies an empty value when the optional secret is unset.
    const oauthSecret =
      cfg?.oauthSecret ||
      process.env.VAULT_OAUTH_SECRET ||
      crypto.createHash("sha256").update(adminPassword || apiKey || crypto.randomBytes(32)).digest("hex");

    const trustedProxyIps = (cfg?.trustedProxyIps ?? (process.env.VAULT_TRUSTED_PROXY_IPS ?? "").split(","))
      .map(normalizeIp).filter((value): value is string => value !== null);
    this.trustedProxyIps = new Set(trustedProxyIps);
    this.cfg = { apiKey, publicUrl, adminPassword, oauthSecret, trustedProxyIps };
  }

  get authRequired(): boolean {
    return Boolean(this.cfg.apiKey || this.oauthEnabled);
  }

  get oauthEnabled(): boolean {
    return Boolean(this.cfg.publicUrl && this.cfg.adminPassword);
  }

  private signToken(payload: Record<string, unknown>): string {
    const header = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const body = base64UrlEncode(JSON.stringify(payload));
    const sig = crypto
      .createHmac("sha256", this.cfg.oauthSecret)
      .update(`${header}.${body}`)
      .digest("base64url");
    return `${header}.${body}.${sig}`;
  }

  private verifyToken(token: string, expectedKind: "access" | "refresh"): Record<string, unknown> | null {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [h, b, sig] = parts;
    const expectedSig = crypto
      .createHmac("sha256", this.cfg.oauthSecret)
      .update(`${h}.${b}`)
      .digest("base64url");
    if (!timingSafeEqualStr(sig!, expectedSig)) return null;
    try {
      const payload = JSON.parse(Buffer.from(b!, "base64url").toString("utf8")) as Record<string, unknown>;
      if (payload.kind !== expectedKind) return null;
      if (typeof payload.exp !== "number" || Date.now() / 1000 > payload.exp) return null;
      return payload;
    } catch {
      return null;
    }
  }

  /**
   * Resolves the authenticated caller principal for a request (constant-time).
   * Returns null when unauthenticated (or non-loopback with auth disabled).
   */
  resolveRequestIdentity(req: IncomingMessage, isLoopback = true): string | null {
    if (!this.authRequired) {
      return isLoopback ? "local:loopback" : null;
    }

    const candidates: string[] = [];
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.trim()) {
      const trimmed = authHeader.trim();
      candidates.push(trimmed.toLowerCase().startsWith("bearer ") ? trimmed.slice(7).trim() : trimmed);
    }
    const xApiKey = req.headers["x-api-key"];
    if (typeof xApiKey === "string" && xApiKey.trim()) candidates.push(xApiKey.trim());
    const bearerHeader = req.headers["bearer"];
    if (typeof bearerHeader === "string" && bearerHeader.trim()) candidates.push(bearerHeader.trim());

    for (const token of candidates) {
      if (!token) continue;
      if (this.cfg.apiKey && timingSafeEqualStr(token, this.cfg.apiKey)) {
        return "bearer:api-key";
      }
      if (this.oauthEnabled) {
        const payload = this.verifyToken(token, "access");
        if (payload) {
          const cid = typeof payload.client_id === "string" && payload.client_id
            ? payload.client_id
            : typeof payload.sub === "string" && payload.sub
              ? payload.sub
              : "client";
          return `oauth:${cid}`;
        }
      }
    }
    return null;
  }

  /**
   * Verifies Bearer / API-key auth across standard header shapes used by
   * ChatGPT Cloud, Antigravity, Claude, and proxies (always constant-time).
   */
  verifyRequestAuth(req: IncomingMessage): boolean {
    if (!this.authRequired) return true;
    return this.resolveRequestIdentity(req, true) !== null;
  }

  private getClientIp(req: IncomingMessage): string {
    const peer = normalizeIp(req.socket.remoteAddress ?? "") ?? "unknown";
    if (!this.trustedProxyIps.has(peer)) return peer;
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff !== "string") return peer;
    // Walk the proxy chain from the authenticated socket peer toward the
    // client. Never trust a client-supplied leftmost address or CF header.
    const chain = xff.split(",").map(normalizeIp);
    if (chain.some(ip => ip === null)) return peer;
    for (let i = chain.length - 1; i >= 0; i--) {
      const ip = chain[i];
      if (ip && !this.trustedProxyIps.has(ip)) return ip;
    }
    return peer;
  }

  /**
   * Fixed-window per-IP brute-force lockout (max 10 failed auth/login attempts per 10 min).
   */
  isRateLimited(req: IncomingMessage): number {
    const ip = this.getClientIp(req);
    const entry = this.failedAttempts.get(ip);
    if (!entry) return 0;
    if (Date.now() > entry.resetAt) {
      this.failedAttempts.delete(ip);
      return 0;
    }
    return entry.count >= 10 ? Math.ceil((entry.resetAt - Date.now()) / 1000) : 0;
  }

  recordAuthFailure(req: IncomingMessage): void {
    const ip = this.getClientIp(req);
    const now = Date.now();
    const cur = this.failedAttempts.get(ip);
    if (!cur || now > cur.resetAt) {
      if (this.failedAttempts.size >= 1000) {
        for (const [key, entry] of this.failedAttempts) if (now > entry.resetAt) this.failedAttempts.delete(key);
        if (this.failedAttempts.size >= 1000) {
          const oldest = this.failedAttempts.keys().next().value;
          if (oldest !== undefined) this.failedAttempts.delete(oldest);
        }
      }
      this.failedAttempts.set(ip, { count: 1, resetAt: now + 10 * 60_000 });
    } else {
      cur.count++;
    }
  }

  clearAuthFailures(req: IncomingMessage): void {
    this.failedAttempts.delete(this.getClientIp(req));
  }

  sendTooManyRequests(res: ServerResponse, retryAfterSec: number): void {
    sendJson(
      res,
      429,
      { error: "too_many_requests", message: "Too many failed authentication attempts. Try again later." },
      { "retry-after": String(Math.max(1, retryAfterSec)) },
    );
  }

  sendUnauthorized(res: ServerResponse): void {
    const wwwAuth = this.oauthEnabled
      ? `Bearer resource_metadata="${this.cfg.publicUrl}/.well-known/oauth-protected-resource"`
      : 'Bearer realm="ai-brain-vault"';
    sendJson(
      res,
      401,
      { error: "unauthorized", message: "Valid Bearer token required." },
      { "www-authenticate": wwwAuth },
    );
  }

  /**
   * Handles /.well-known/* and /oauth/* routes. Returns true if handled.
   */
  async handleOAuthRoute(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (!this.oauthEnabled) return false;
    const base = this.cfg.publicUrl!;

    if (url.pathname === "/.well-known/oauth-protected-resource" && req.method === "GET") {
      sendJson(res, 200, {
        resource: `${base}/mcp`,
        authorization_servers: [base],
        bearer_methods_supported: ["header"],
        scopes_supported: ["vault:read", "vault:write", "offline_access"],
      });
      return true;
    }

    if (url.pathname === "/.well-known/oauth-authorization-server" && req.method === "GET") {
      sendJson(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["vault:read", "vault:write", "offline_access"],
      });
      return true;
    }

    // RFC 7591 Dynamic Client Registration (required by ChatGPT Cloud)
    if (url.pathname === "/oauth/register" && req.method === "POST") {
      const raw = await readRawBody(req, MAX_OAUTH_BODY_BYTES);
      try {
        const body = JSON.parse(raw) as {
          redirect_uris?: string[];
          client_name?: string;
        };
        const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
        if (redirectUris.length === 0) {
          sendJson(res, 400, { error: "invalid_client_metadata", error_description: "redirect_uris required" });
          return true;
        }
        const clientId = `mcp_${crypto.randomBytes(12).toString("hex")}`;
        // Cap in-memory dynamic clients to prevent registration spam OOM
        if (this.clients.size >= 200) {
          const oldest = this.clients.keys().next().value;
          if (oldest) this.clients.delete(oldest);
        }
        this.clients.set(clientId, {
          clientId,
          redirectUris,
          clientName: body.client_name ?? "MCP Client",
        });
        sendJson(res, 201, {
          client_id: clientId,
          client_name: body.client_name ?? "MCP Client",
          redirect_uris: redirectUris,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        });
      } catch {
        sendJson(res, 400, { error: "invalid_request" });
      }
      return true;
    }

    if (url.pathname === "/oauth/authorize" && req.method === "GET") {
      const clientId = url.searchParams.get("client_id") ?? "";
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const codeChallenge = url.searchParams.get("code_challenge") ?? "";
      const method = url.searchParams.get("code_challenge_method") ?? "";
      const scope = url.searchParams.get("scope") ?? "vault:read vault:write offline_access";

      if (!clientId || !redirectUri || !codeChallenge || method !== "S256") {
        sendJson(res, 400, { error: "invalid_request", error_description: "PKCE S256 parameters required" });
        return true;
      }

      const clientName = this.clients.get(clientId)?.clientName ?? clientId;
      sendHtml(
        res,
        200,
        `<!doctype html><html><head><meta charset="utf-8"><title>Authorize AI Brain Vault</title>
<style>body{font-family:ui-monospace,monospace;background:#0d1117;color:#e6edf3;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0}
.card{border:1px solid #30363d;background:#161b22;padding:24px;border-radius:10px;max-width:400px;width:92%}
input,button{width:100%;padding:10px;margin-top:10px;border-radius:6px;box-sizing:border-box;font-family:inherit}
input{background:#0d1117;color:#e6edf3;border:1px solid #30363d}
button{background:#238636;color:#fff;border:0;cursor:pointer;font-weight:bold}</style></head>
<body><div class="card"><h3>AI Brain MCP Vault</h3>
<p>Authorize <b>${escapeHtml(clientName)}</b> for scope <code>${escapeHtml(scope)}</code>?</p>
<form method="POST" action="/oauth/authorize">
<input type="hidden" name="client_id" value="${escapeHtml(clientId)}"/>
<input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}"/>
<input type="hidden" name="state" value="${escapeHtml(state)}"/>
<input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}"/>
<input type="hidden" name="scope" value="${escapeHtml(scope)}"/>
<input type="password" name="password" placeholder="Vault admin password" required autofocus/>
<button type="submit">Approve Access</button></form></div></body></html>`,
      );
      return true;
    }

    if (url.pathname === "/oauth/authorize" && req.method === "POST") {
      const retrySec = this.isRateLimited(req);
      if (retrySec > 0) {
        this.sendTooManyRequests(res, retrySec);
        return true;
      }
      const form = new URLSearchParams(await readRawBody(req, MAX_OAUTH_BODY_BYTES));
      const password = form.get("password") ?? "";
      const clientId = form.get("client_id") ?? "";
      const redirectUri = form.get("redirect_uri") ?? "";
      const state = form.get("state") ?? "";
      const codeChallenge = form.get("code_challenge") ?? "";
      const scope = form.get("scope") ?? "vault:read vault:write offline_access";

      if (!timingSafeEqualStr(password, this.cfg.adminPassword!)) {
        this.recordAuthFailure(req);
        sendHtml(res, 403, "<h3>Invalid password.</h3><a href='javascript:history.back()'>Try again</a>");
        return true;
      }
      this.clearAuthFailures(req);

      const registered = this.clients.get(clientId);
      if (registered && !registered.redirectUris.includes(redirectUri)) {
        sendJson(res, 400, { error: "invalid_request", error_description: "redirect_uri mismatch" });
        return true;
      }

      const code = crypto.randomBytes(24).toString("base64url");
      this.codes.set(code, {
        clientId,
        redirectUri,
        codeChallenge,
        scope,
        expiresAt: Date.now() + 5 * 60_000,
      });

      const target = new URL(redirectUri);
      target.searchParams.set("code", code);
      if (state) target.searchParams.set("state", state);

      res.writeHead(302, { location: target.toString(), "cache-control": "no-store" });
      res.end();
      return true;
    }

    if (url.pathname === "/oauth/token" && req.method === "POST") {
      const raw = await readRawBody(req, MAX_OAUTH_BODY_BYTES);
      const isJson = (req.headers["content-type"] ?? "").includes("application/json");
      let params: URLSearchParams;
      try {
        params = isJson
          ? new URLSearchParams(Object.entries(JSON.parse(raw) as Record<string, string>))
          : new URLSearchParams(raw);
      } catch {
        sendJson(res, 400, { error: "invalid_request" });
        return true;
      }

      const grantType = params.get("grant_type");
      const nowSec = Math.floor(Date.now() / 1000);

      if (grantType === "authorization_code") {
        const code = params.get("code") ?? "";
        const verifier = params.get("code_verifier") ?? "";
        const redirectUri = params.get("redirect_uri") ?? "";
        const pending = this.codes.get(code);
        this.codes.delete(code);

        if (!pending || pending.expiresAt < Date.now() || pending.redirectUri !== redirectUri) {
          sendJson(res, 400, { error: "invalid_grant" });
          return true;
        }

        const expectedChallenge = crypto.createHash("sha256").update(verifier).digest("base64url");
        if (!timingSafeEqualStr(expectedChallenge, pending.codeChallenge)) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
          return true;
        }

        const accessToken = this.signToken({
          kind: "access",
          sub: pending.clientId,
          scope: pending.scope,
          iat: nowSec,
          exp: nowSec + 3600,
        });
        const refreshToken = this.signToken({
          kind: "refresh",
          sub: pending.clientId,
          scope: pending.scope,
          iat: nowSec,
          exp: nowSec + 30 * 86400,
        });

        sendJson(res, 200, {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: refreshToken,
          scope: pending.scope,
        });
        return true;
      }

      if (grantType === "refresh_token") {
        const rt = params.get("refresh_token") ?? "";
        const payload = this.verifyToken(rt, "refresh");
        if (!payload) {
          sendJson(res, 400, { error: "invalid_grant" });
          return true;
        }

        const accessToken = this.signToken({
          kind: "access",
          sub: payload.sub,
          scope: payload.scope,
          iat: nowSec,
          exp: nowSec + 3600,
        });
        const nextRefresh = this.signToken({
          kind: "refresh",
          sub: payload.sub,
          scope: payload.scope,
          iat: nowSec,
          exp: nowSec + 30 * 86400,
        });

        sendJson(res, 200, {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: nextRefresh,
          scope: payload.scope,
        });
        return true;
      }

      sendJson(res, 400, { error: "unsupported_grant_type" });
      return true;
    }

    return false;
  }
}
