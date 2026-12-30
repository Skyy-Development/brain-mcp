```text
┌──────────────────────────────────────────────────────────────────────────────┐
│  AI BRAIN MCP VAULT  ·  DOCKER & PRODUCTION DEPLOYMENT GUIDE                 │
└──────────────────────────────────────────────────────────────────────────────┘
```

Deploy the **AI Brain MCP Vault** (36 MCP tools, 3D Spatial Vault UI, live SSE Agent Gaze & 3D Brain Crawler, GitHub PAT sync, OAuth 2.1 + Bearer auth, and SQLite WAL + Markdown storage) anywhere Docker runs.

```text
  ChatGPT Cloud / Claude / Antigravity / Browser (3D Studio)
                            │
                  HTTPS (443 / Tunnel)
                            ▼
          ┌───────────────────────────────────┐
          │  Caddy (profile: tls)             │  or  Cloudflare Tunnel (profile: tunnel)
          │  or Nginx / Traefik / Coolify     │      (zero open firewall ports)
          └─────────────────┬─────────────────┘
                            │  http://ai-brain-vault:4173
                            ▼
          ┌───────────────────────────────────┐
          │  ai-brain-vault  (Node 24, UID    │
          │  1000 non-root, /health check)    │
          └─────────────────┬─────────────────┘
                            │
                            ▼
              Persistent Volume (/data/vault)
              ├── 00_INDEX/ … 99_ARCHIVE/  (Markdown and media)
              └── .vault/index.db          (SQLite WAL)
```

---

## 1. Quick Start (Local / LAN in 60 Seconds)

### Step 1 — Create `.env`

```bash
umask 077
touch .env
```

Generate strong random secrets (PowerShell, Bash, or Node):

```bash
node -e "console.log('VAULT_API_KEY=' + require('crypto').randomBytes(32).toString('hex'))"
```

Edit `.env` and set at least `VAULT_API_KEY` (the server intentionally refuses to bind `0.0.0.0` inside Docker without authentication):

```env
VAULT_API_KEY=paste-your-64-char-hex-key-here
VAULT_EMBEDDINGS=none
# Optional: enable direct private GitHub repo indexing
# GITHUB_TOKEN=github_pat_...
```

### Step 2 — Build & Start

```bash
docker compose up -d --build
```

### Step 3 — Verify

```bash
# Watch live startup banner & real-time agent activity logs
docker compose logs -f ai-brain-vault

# Check health
curl http://127.0.0.1:4173/health
```

- **3D Spatial Vault UI:** open `http://127.0.0.1:4173/` and unlock with `VAULT_API_KEY`.
- **MCP Streamable HTTP URL:** `http://127.0.0.1:4173/mcp`

> **LAN access:** By default `docker-compose.yml` binds the host port to `127.0.0.1:4173` so the unencrypted HTTP port is never accidentally exposed on a public VPS. To reach it over LAN/Tailscale without a reverse proxy, set `VAULT_BIND_ADDR=0.0.0.0` in `.env`.

---

## 2. Production HTTPS Deployment (Required for ChatGPT Cloud)

ChatGPT Cloud requires an **HTTPS** `/mcp` URL. Pick one of the three built-in options:

### Option A — One-Command Auto-HTTPS with Caddy (VPS + Domain)

Point an `A`/`AAAA` DNS record for `vault.yourdomain.com` to your VPS IP (ports `80` and `443` open), then set in `.env`:

```env
VAULT_DOMAIN=vault.yourdomain.com
VAULT_PUBLIC_URL=https://vault.yourdomain.com
VAULT_ADMIN_PASSWORD=pick-a-strong-login-password
VAULT_OAUTH_SECRET=paste-a-separate-64-char-hex-secret
VAULT_API_KEY=paste-a-64-char-hex-bearer-key
# Optional: index private GitHub repositories directly
GITHUB_TOKEN=github_pat_...
```

Launch both the vault and Caddy (automatic Let's Encrypt TLS + unbuffered SSE):

```bash
docker compose --profile tls up -d --build
```

Your endpoints are now live at:
- **ChatGPT Cloud MCP URL:** `https://vault.yourdomain.com/mcp`
- **3D Brain Studio UI:** `https://vault.yourdomain.com/`

---

### Option B — Zero Open Ports with Cloudflare Tunnel (Home PC / NAT / VPS)

1. In **Cloudflare Zero Trust → Networks → Tunnels**, create a tunnel and copy its token.
2. Add a **Public Hostname** (`vault.yourdomain.com`) pointing to service:
   ```text
   http://ai-brain-vault:4173
   ```
3. Set in `.env`:
   ```env
   CLOUDFLARE_TUNNEL_TOKEN=eyJ...
   VAULT_PUBLIC_URL=https://vault.yourdomain.com
   VAULT_ADMIN_PASSWORD=pick-a-strong-login-password
   VAULT_OAUTH_SECRET=paste-a-64-char-hex-secret
   VAULT_API_KEY=paste-a-64-char-hex-bearer-key
   ```
4. Launch the vault + tunnel:
   ```bash
   docker compose --profile tunnel up -d --build
   ```

No ports need to be opened on your firewall or router.

---

### Option C — Behind Existing Nginx / Traefik / Coolify / Dokploy / Railway / Fly.io

Run only the base service (`docker compose up -d --build`) or point your platform directly at the root [`Dockerfile`](../Dockerfile) on port `4173` with a persistent disk mounted at `/data/vault`.

If using **Nginx**, disable proxy buffering on `/api/events` so live 3D Brain SSE updates stream immediately:

```nginx
server {
    listen 443 ssl http2;
    server_name vault.yourdomain.com;

    location /api/events {
        proxy_pass http://127.0.0.1:4173;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }

    location / {
        proxy_pass http://127.0.0.1:4173;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

---

## 3. Standalone `docker run` (Without Compose)

```bash
docker build -t ai-brain-vault:latest .

docker run -d \
  --name ai-brain-vault \
  --restart unless-stopped \
  --init \
  -p 127.0.0.1:4173:4173 \
  -v ai_brain_vault_data:/data/vault \
  --env-file .env \
  ai-brain-vault:latest
```

---

## 4. Environment Variable Reference

| Variable | Default | Required? | Purpose |
| :--- | :--- | :--- | :--- |
| `VAULT_ROOT` | `/data/vault` | No | Vault directory inside container (mount persistent storage here) |
| `VAULT_HTTP_HOST` | `0.0.0.0` | No | Container listen address |
| `VAULT_HTTP_PORT` | `4173` | No | HTTP port inside container (also used by `HEALTHCHECK` & Caddy) |
| `VAULT_BIND_ADDR` | `127.0.0.1` | No | Host interface for Docker port mapping (`0.0.0.0` for LAN) |
| `VAULT_API_KEY` | *(empty)* | Yes* | Static Bearer token for Antigravity, Claude, Cursor, Web Studio |
| `VAULT_TRUSTED_PROXY_IPS` | *(empty)* | No | Comma-separated exact socket-peer IPs of trusted proxies that sanitize `X-Forwarded-For`; leave empty for direct connections |
| `VAULT_JSON_WIRE_MODE` | *(empty)* | No | Set `compact` only for MCP clients that consume `structuredContent`; removes duplicate JSON text fallback for JSON-mode calls |
| `VAULT_TOOL_PROFILE` | *(empty)* | No | `focused` for direct-name-call-capable clients (core + router/help), `full` for clients without pagination support; default paginated tool categories |
| `VAULT_CONNECT_GUIDANCE` | *(empty)* | No | Set `off` only when client has separate Agent Kit instructions; default concise initialize guidance prevents repeating detailed refresh evidence per tool |
| `VAULT_PUBLIC_URL` | *(empty)* | OAuth | Public HTTPS origin (`https://vault.yourdomain.com`) |
| `VAULT_ADMIN_PASSWORD` | *(empty)* | OAuth | Password entered once during ChatGPT OAuth 2.1 connect |
| `VAULT_OAUTH_SECRET` | *(empty)* | OAuth | 64-char hex HMAC key signing JWT access & 30-day refresh tokens |
| `GITHUB_TOKEN` | *(empty)* | No | GitHub PAT (`Contents: Read`) for indexing private repos via `vault_code` |
| `VAULT_GITHUB_TOKEN` | *(empty)* | No | Alias for `GITHUB_TOKEN` (takes precedence if both set) |
| `GITHUB_API_URL` | `https://api.github.com` | No | Custom GitHub Enterprise API base URL |
| `VAULT_EMBEDDINGS` | `none` | No | `none` (fast zero-AI FTS5+Graph) or `onnx` (local semantic MiniLM, +~300 MB RAM) |
| `VAULT_WATCH` | `true` | No | Live chokidar watcher for external Markdown edits (`false` to disable) |
| `VAULT_DOMAIN` | `vault.example.com` | `tls` | Domain served by the Caddy auto-HTTPS profile |
| `CLOUDFLARE_TUNNEL_TOKEN` | *(empty)* | `tunnel` | Cloudflare Zero Trust tunnel token for `--profile tunnel` |

*\*At least `VAULT_API_KEY` OR (`VAULT_PUBLIC_URL` + `VAULT_ADMIN_PASSWORD`) must be set when `VAULT_HTTP_HOST` is non-loopback.*

---

## 5. Connecting AI Agents

### ChatGPT Cloud (Web / Desktop / Mobile)
1. Open **ChatGPT → Settings → Apps & Connectors → Create MCP Connector**.
2. Server URL: `https://vault.yourdomain.com/mcp`
3. Authentication: **OAuth** (auto-discovers RFC 9728/8414 metadata, dynamic client registration, PKCE `S256`, and 30-day refresh tokens).
4. Approve with `VAULT_ADMIN_PASSWORD`.

### Antigravity / Claude Code / Cursor (`mcp_config.json`)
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

---

## 6. Storage, Backups & Upgrades

### Named Volume vs Host Bind Mount (Obsidian)
- **Default (`vault_data:/data/vault`):** zero permission issues on fresh Linux VPS hosts.
- **Host folder bind mount (`./vault:/data/vault`):** edit `volumes:` in [`docker-compose.yml`](../docker-compose.yml) if you want Obsidian or host scripts to open the Markdown files directly. On Linux, ensure UID `1000` (`node`) owns the folder:
  ```bash
  mkdir -p ./vault && sudo chown -R 1000:1000 ./vault
  ```

### Back up SQLite and the vault files together

Markdown rebuilds the note and search indexes. Tasks, facts, claims, handoffs,
revision history, media metadata and published workbench records need
`.vault/index.db`. Reindexing the Markdown mirrors alone leaves those tables
empty. The database also depends on the corresponding notes and media files.

For a database-only snapshot, run `node dist/cli.js backup /backups/snapshot.db --root /data/vault`
where `/backups` is a private, persistent destination. The command includes
committed WAL transactions, checks the snapshot and refuses to replace an
existing file. The SQLite snapshot can run while the service is online.

For a **complete offline bundle**, stop all Brain service processes, agents, file
watchers and external editors. The `--offline` flag is your confirmation that
these writers are stopped; it is not automatic service shutdown. Run:

```bash
node dist/cli.js backup /backups/new-bundle --full --offline --root /data/vault
```

This reserves a new private destination, snapshots SQLite while preventing
concurrent SQL writes, copies vault files without following symlinks, checks
SQLite integrity/foreign keys and matches indexed Markdown identities/content
and media hashes against the database. Derived task/fact/collab/workbench mirrors
may lag their authoritative SQL records. A SHA-256 manifest is published last;
if it is missing, the bundle is incomplete and cannot be restored. SQLite
sidecars are never copied. The command refuses to overwrite an existing backup
or use a destination inside the source vault. If it detects missing/drifted
notes or media, it stops without publishing an incomplete bundle. Inspect and
reconcile those files first; **do not blindly reindex a damaged vault** because
missing Markdown can cause linked revision records to be deleted. In doubt,
keep an independent database-only snapshot and copy of the files for recovery.

For Docker Compose with the default named volume, the following Bash example
briefly stops the service and streams a complete verified bundle into a
private archive on the host. Run it from the project directory with the current
image already built. Pause all other writers sharing the volume as above.

```bash
backup_dir=$(mktemp -d "$HOME/brain-backup.XXXXXXXX")
(
  set -eu
  test -n "$backup_dir"
  umask 077
  docker compose stop ai-brain-vault
  trap 'docker compose start ai-brain-vault' EXIT
  docker compose run --rm --no-deps -T ai-brain-vault sh -ec '
    node dist/cli.js backup /tmp/brain-bundle --full --offline --root /data/vault >&2
    tar -czf - -C /tmp brain-bundle
  ' > "$backup_dir/vault.tar.gz.partial"
  tar -tzf "$backup_dir/vault.tar.gz.partial" >/dev/null
  mv "$backup_dir/vault.tar.gz.partial" "$backup_dir/vault.tar.gz"
  echo "$backup_dir/vault.tar.gz"
)
```

The full bundle and archive contain private database and vault contents. Store
protected copies off the machine with permissions appropriate to your service.
Checksums detect file corruption; they do not prove an untrusted archive is
authentic. Only restore trusted backup bundles.

### Verify recovery in a fresh directory

Use the verified complete bundle and leave the live vault intact. The CLI
requires a **nonexistent** destination, checks every manifest file and SQLite's
integrity, validates matching notes/media and clears an incomplete-restore
marker only after success. It does not initialize or reindex the original
vault, and it never overlays another database or its `-wal`, `-shm` or `-journal`
files. A sibling reservation is created before the destination directory, and
an internal marker protects the copied files. If a process crashes mid-restore,
these markers prevent the incomplete vault from being initialized; retry into
another fresh directory.

```bash
node dist/cli.js restore /backups/new-bundle --root /data/vault-recovered
node dist/cli.js status --root /data/vault-recovered
```

For the archive created by the Compose example (only extract your own trusted
archive), restore into an empty recovery workspace, then inspect the newly
created vault before changing the service's mount:

```bash
(
  set -eu
  umask 077
  recovered=$(mktemp -d "$HOME/brain-restore.XXXXXXXX")
  test -n "$recovered"
  tar -xzf "$backup_dir/vault.tar.gz" -C "$recovered"
  docker run --rm --user "$(id -u):$(id -g)" -v "$recovered:/recovery" \
    ai-brain-vault:latest sh -ec '
      node dist/cli.js restore /recovery/brain-bundle --root /recovery/vault
      node dist/cli.js status --root /recovery/vault
    '
  echo "$recovered/vault"
)
```

Check a known note and revision history, a task, a fact, a handoff, a published
item and a media attachment before switching the service to the recovered
directory. Active claims retain their original expiry times; never start two
live service instances from the same recovered agent state without reviewing
ownership. Ensure the container user has read/write access to the restored
private files. Keep the original backup unchanged.

### Optional host-side automatic updater (stock Compose deployment)

Brain does **not** update itself from a running container. The opt-in
`deploy/auto-update.py` host program needs Python 3.10+, Git, a local Linux
Docker daemon and Docker Compose v2 with `up --wait` and `--pull never`
support. It tracks **public** `Skyy-Development/brain-mcp` main without a PAT,
never mounts the Docker socket into Brain, and never executes a downloaded
installer. The upstream repository must already be public. The operator
chooses to trust future fast-forward commits on that branch; this is HTTPS +
Git object/ancestry verification, not a signed-release or supply-chain
attestation system.

This updater is deliberately limited to the stock Compose service
`ai-brain-vault` and its single project-managed local named `vault_data` volume.
Custom Compose file lists, bind-mounted Obsidian vaults, network-mounted or
otherwise custom volumes, and non-Linux/remote Docker daemons are not
supported. Use the manual backup/recovery workflow for those deployments.
Stop any outside editors, agents or processes that directly write the volume;
the updater can check Docker containers, not external host processes.

#### First-time enrollment and dry run

Use an updater copy that you have inspected and trust, from the checkout
whose deployment is currently running. If the running image was built from
the clean checkout, `git rev-parse HEAD` gives its commit. Otherwise determine
the **actual deployed** commit first. A supplied `--trusted-commit` is the
operator's assertion of the baseline if the old image has no revision label.
If an image revision label exists, the updater requires an exact match.
Only full 40-character commit IDs are accepted; never substitute a mutable
branch or guess a revision.

Example directories (adapt to your real installation):

```bash
cd /opt/brain-mcp
# Confirm this commit is what actually built the currently running image.
deployed_sha=$(git rev-parse HEAD)

sudo install -d -m 0700 /var/lib/brain-mcp-updater

# Default: dry run. Reads deployment metadata and fetches upstream objects;
# does not build, stop, recreate or modify the service/volume.
sudo python3 deploy/auto-update.py \
  --project-dir /opt/brain-mcp \
  --state-dir /var/lib/brain-mcp-updater \
  --trusted-commit "$deployed_sha"

# Explicitly opt in to enrollment/update after reviewing the dry-run result.
sudo python3 deploy/auto-update.py \
  --project-dir /opt/brain-mcp \
  --state-dir /var/lib/brain-mcp-updater \
  --trusted-commit "$deployed_sha" --apply
```

The persistent state records the exact deployed commit, local image ID and
volume. Later invocations omit `--trusted-commit`:

```bash
sudo python3 /opt/brain-mcp/deploy/auto-update.py \
  --project-dir /opt/brain-mcp \
  --state-dir /var/lib/brain-mcp-updater --apply
```

The updater uses an exclusive host lock and delays repeated attempts at the
same failing commit by at least one hour. All source is exported into an
isolated temporary checkout. It runs the frozen-lockfile build and full
TypeScript/test suite (plus updater regressions) in an isolated validation
image with networking disabled during tests; then builds the production
candidate. The live service remains up during these stages. An unhealthy
live service, locally changed deployment identity, changed Compose
environment, or non-fast-forward upstream history stops the automatic
workflow. The original checkout, Compose file and `.env` are never edited.
The updater itself is **not** self-replaced; install reviewed updates to this
host script separately.

#### Backup, promotion and recovery

After validation only, the updater:

1. Retains the exact previously running image, journals the pending
   transaction, stops Brain, and verifies that no running container mounts
   the live volume.
2. Streams a private, full offline backup to the state directory and checks
   that the complete bundle manifest is present.
3. Restores it with the **old** image's restore implementation into a fresh
   private replacement volume, establishing an independently recoverable
   copy before any candidate schema migration.
4. Starts the new image against that replacement volume in a separate,
   non-published, network-isolated container without production credentials.
   Requires Docker health, the Brain HTTP health response, and an actual MCP
   initialize/ping round trip; then stops the isolated service.
5. Applies a private Compose override referencing the exact candidate image
   ID and replacement volume. It recreates only Brain, preserving existing
   reverse proxy/tunnel services, and checks its health again.

The original volume and complete backup are retained after successful
promotion. A failed/interrupted transaction restores the **previous image
against its untouched previous volume**, not an old binary against a
migrated database. The failed candidate volume is retained separately,
including any writes it accepted before a public health failure: automatic
rollback does not silently merge those writes into the previous vault.
If necessary, pause writes and inspect/reconcile the preserved candidate
manually. Power loss or a killed process leaves a durable journal; the next
`--apply` invocation recovers before attempting another update. If a
concurrent local Compose/.env edit or unknown deployment prevents recovery,
restore the original configuration first and run `--apply` again; both
volumes and the journal are retained.

**Downtime is required** for the offline backup, verified restore, migration
and health gates. Duration depends on vault size and candidate startup.
Allocate disk space for the backup, old and replacement volumes, and build
images. The updater does not auto-delete previous volumes, completed
backups, failed candidates or retained images. Keep protected off-host
backups and manage retention manually only after validating recovery.

#### Keep using the managed Compose configuration

After a promotion or rollback, the active image/volume mapping lives in
`/var/lib/brain-mcp-updater/compose.override.json`, not the original
Compose file. To inspect logs or restart the active managed deployment,
use the **same current project name** recorded in
`/var/lib/brain-mcp-updater/state.json`:

```bash
cd /opt/brain-mcp
project=$(sudo python3 -c 'import json; print(json.load(open("/var/lib/brain-mcp-updater/state.json"))["project"])')
docker compose -p "$project" -f docker-compose.yml \
  -f /var/lib/brain-mcp-updater/compose.override.json logs -f ai-brain-vault
docker compose -p "$project" -f docker-compose.yml \
  -f /var/lib/brain-mcp-updater/compose.override.json up -d --no-build --pull never
```

Use sudo for those commands if your account cannot read the private updater
state. Add your original TLS/tunnel profile if needed. Do not use a plain
`docker compose up --build` or `down -v` after enrollment: the original
Compose file refers to the previous volume. Before a manual upgrade or
configuration change, disable the timer and coordinate the active mapping.

#### Optional systemd scheduling

Reviewed examples are provided in `deploy/brain-mcp-updater.service` and
`deploy/brain-mcp-updater.timer` (checks every 15 minutes with up to 2 minutes of jitter; builds only on a new commit). Adapt their absolute paths/account, first
complete enrollment (above), and explicitly install/enable them if wanted:

```bash
sudo install -m 0644 deploy/brain-mcp-updater.service /etc/systemd/system/
sudo install -m 0644 deploy/brain-mcp-updater.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now brain-mcp-updater.timer
systemctl list-timers brain-mcp-updater.timer
sudo journalctl -u brain-mcp-updater.service -n 40
```

To stop scheduled updates: `sudo systemctl disable --now brain-mcp-updater.timer`.
The oneshot service runs with the host's Docker privileges (effectively
root-equivalent); production container privileges remain unchanged. The
updater logs only stages, commit IDs, and generic command errors, not raw
environment/configuration, vault contents or command output.

Offline command-boundary updater regressions can be run with
`python3 -m unittest discover -s tests -p test_auto_update.py`. Those mock
tests do not prove compatibility with your specific Docker daemon; first
exercise an update on a disposable deployment and restore test data before
enabling the production timer.

### Manual upgrade (unmanaged deployments only)

For operators not enrolled in the auto updater, first make a verified offline
backup using the documented procedure above. Then, from a clean checkout:

```bash
git pull --ff-only
docker compose build ai-brain-vault
docker compose up -d --wait
```

Add `--profile tls` or `--profile tunnel` if you use those profiles. Schema
migrations run on startup. A rollback to old code may require restoring the
previous complete backup into a fresh vault rather than starting old code
against the migrated database.

---

## 7. Troubleshooting

- **`Refusing to bind non-loopback host "0.0.0.0" without authentication`**  
  Ensure `.env` exists next to `docker-compose.yml` and sets `VAULT_API_KEY` (or `VAULT_PUBLIC_URL` + `VAULT_ADMIN_PASSWORD`).
- **`EACCES: permission denied` on `/data/vault`**  
  You switched to a host bind mount (`./vault:/data/vault`) owned by `root`. Run `sudo chown -R 1000:1000 ./vault` and restart.
- **Live 3D Studio events lag or disconnect behind a proxy**  
  Make sure your proxy disables response buffering on `/api/events` (`flush_interval -1` in Caddy, `proxy_buffering off` in Nginx).
- **429 Too Many Requests**  
  Built-in brute-force protection locks an IP for 10 minutes after 10 failed auth attempts. Verify your Bearer token / password and wait for the `Retry-After` window.
- **Private GitHub repo returns 404 or 403**  
  Set `GITHUB_TOKEN` (fine-grained PAT with **Contents: Read** on the target repo) in `.env` and run `docker compose up -d`.
