```text
┌──────────────────────────────────────────────────────────────────────────────┐
│  AI BRAIN MCP VAULT  ·  CLOUD HOSTING & CHATGPT CLOUD CONNECTOR GUIDE        │
└──────────────────────────────────────────────────────────────────────────────┘
```

Yes — **AI Brain Vault** speaks **Streamable HTTP + OAuth 2.1 (PKCE + Refresh Tokens + Dynamic Client Registration)** out of the box, so you can connect **ChatGPT Cloud**, **Antigravity**, **Claude**, and **Cursor** to the exact same brain!

> For full Docker Compose deployment (including one-command Caddy auto-HTTPS, Cloudflare Tunnel, GitHub PAT config, backups, and upgrades), see [`deploy/DOCKER.md`](./DOCKER.md).

---

## Option 1 — Instant Zero-Cost Hosting From Your PC (Cloudflare Tunnel)

Run the vault locally on your Windows PC (so Obsidian / Antigravity / ChatGPT Cloud all share the exact same `vault/` folder in real time):

1. Start your vault daemon with OAuth 2.1 enabled:
   ```powershell
   $env:VAULT_PUBLIC_URL = "https://vault.yourdomain.com"
   $env:VAULT_ADMIN_PASSWORD = "pick-a-strong-password"
   $env:VAULT_OAUTH_SECRET = "pick-a-random-32-char-secret"
   node dist/cli.js serve
   ```
2. Expose `http://127.0.0.1:4173` over HTTPS using **Cloudflare Tunnel**:
   ```powershell
   cloudflared tunnel --url http://127.0.0.1:4173
   ```
   *(For a permanent URL like `https://vault.yourdomain.com`, create a named Cloudflare Tunnel pointing to `http://127.0.0.1:4173`.)*

---

## Option 2 — 24/7 Cloud Hosting (VPS / Railway / Fly.io / Render)

Deploy the included `Dockerfile` with a persistent disk mounted at `/data/vault`:

| Required Env Variable | Purpose |
| :--- | :--- |
| `VAULT_ROOT=/data/vault` | Persistent volume holding Markdown notes & SQLite WAL index |
| `VAULT_HTTP_HOST=0.0.0.0` | Listen inside container (server refuses `0.0.0.0` without auth!) |
| `VAULT_PUBLIC_URL=https://vault.yourdomain.com` | Public HTTPS origin advertised in `/.well-known/oauth-*` |
| `VAULT_ADMIN_PASSWORD=<strong-password>` | Password shown on the OAuth 2.1 login prompt when connecting ChatGPT |
| `VAULT_OAUTH_SECRET=<random-64-hex>` | HMAC key signing JWT access & 30-day refresh tokens |
| `VAULT_API_KEY=<optional-secret>` | Optional static `Bearer` token for Antigravity / Claude Code / scripts |
| `VAULT_EMBEDDINGS=onnx` | Local quantized `all-MiniLM-L6-v2` semantic search (use `none` on <256 MB RAM) |

With Docker Compose behind Caddy / Nginx TLS:
```bash
docker compose up -d --build
```

---

## Connecting ChatGPT Cloud (Web / Desktop / Mobile)

1. Open **ChatGPT → Settings → Apps & Connectors (or Developer Mode → Create MCP Connector)**.
2. Enter your remote MCP Server URL:
   ```text
   https://vault.yourdomain.com/mcp
   ```
3. Choose **Authentication: OAuth** — ChatGPT automatically discovers:
   - `/.well-known/oauth-protected-resource`
   - `/.well-known/oauth-authorization-server`
   - `/oauth/register` (Dynamic Client Registration)
   - `/oauth/authorize` + `/oauth/token` (PKCE S256 + 30-day Refresh Tokens)
4. Click **Connect**, enter your `VAULT_ADMIN_PASSWORD`, approve access, and ChatGPT Cloud can now call `vault_brief`, `vault_search` (hybrid semantic + BM25 + graph), `vault_read`, `vault_write`, `vault_patch`, `vault_graph`, and `vault_maintain` across every chat!

---

## Connecting Local Antigravity / Claude Code to Your Cloud Vault

Point `~/.gemini/config/mcp_config.json` at the same hosted URL (or keep local Stdio + Git sync):
```json
{
  "mcpServers": {
    "ai-brain-vault": {
      "url": "https://vault.yourdomain.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_VAULT_API_KEY"
      }
    }
  }
}
```
