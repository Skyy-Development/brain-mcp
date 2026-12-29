#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(rootDir, ".env");
if (fs.existsSync(envPath) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(envPath);
}
const distEntry = path.join(rootDir, "dist", "index.js");

if (!fs.existsSync(distEntry)) {
  process.stderr.write('ERROR: dist/index.js not found. Run "pnpm build" first.\n');
  process.exit(1);
}

const args = process.argv.slice(2);
let port;
let host;
let vaultRoot;
let watch = process.env.VAULT_WATCH !== "false";
let quiet = false;

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--help" || a === "-h") {
    process.stdout.write(
      "Usage: node start.js [--port 5346] [--host 127.0.0.1] [--root ./vault] [--no-watch] [--quiet]\n",
    );
    process.exit(0);
  } else if ((a === "--port" || a === "-p") && args[i + 1]) {
    port = Number.parseInt(args[++i], 10);
  } else if (a.startsWith("--port=")) {
    port = Number.parseInt(a.slice(7), 10);
  } else if (a === "--host" && args[i + 1]) {
    host = args[++i];
  } else if (a.startsWith("--host=")) {
    host = a.slice(7);
  } else if (a === "--root" && args[i + 1]) {
    vaultRoot = args[++i];
  } else if (a.startsWith("--root=")) {
    vaultRoot = a.slice(7);
  } else if (a === "--no-watch") {
    watch = false;
  } else if (a === "--quiet" || a === "-q") {
    quiet = true;
  }
}

if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
  process.stderr.write(`ERROR: Invalid --port value "${port}". Expected 1..65535.\n`);
  process.exit(1);
}

const { VaultEngine, startHttpMcpServer } = await import("./dist/index.js");

const engine = new VaultEngine(vaultRoot);
engine.init();

const handle = await startHttpMcpServer(engine, {
  host: host ?? engine.config.httpHost,
  port: port ?? engine.config.httpPort,
  watch,
  logActivity: !quiet,
});

const authMode =
  process.env.VAULT_PUBLIC_URL && process.env.VAULT_ADMIN_PASSWORD
    ? "OAuth 2.1 + Bearer"
    : process.env.VAULT_API_KEY
      ? "Bearer API Key"
      : "Loopback Local";

const ghConfigured = Boolean(process.env.VAULT_GITHUB_TOKEN || process.env.GITHUB_TOKEN);

const fit = (s, w) => (s.length > w ? `${s.slice(0, w - 1)}…` : s.padEnd(w, " "));
process.stdout.write(
  [
    "┌──────────────────────────────────────────────────────────────────────┐",
    "│  AI BRAIN · MCP VAULT & 3D NEURAL STUDIO                             │",
    "├──────────────────────────────────────────────────────────────────────┤",
    `│  3D Studio: ${fit(`http://${handle.host}:${handle.port}/`, 56)} │`,
    `│  MCP URL  : ${fit(handle.url, 56)} │`,
    `│  Health   : ${fit(`http://${handle.host}:${handle.port}/health`, 56)} │`,
    `│  Vault    : ${fit(engine.config.vaultRoot, 56)} │`,
    `│  Auth     : ${fit(authMode, 56)} │`,
    `│  GitHub   : ${fit(ghConfigured ? "PAT configured (public + private repos)" : "Public repos only (set GITHUB_TOKEN for private)", 56)} │`,
    `│  Search   : ${fit(engine.embeddings.enabled ? `Hybrid ONNX (${engine.config.embeddingModel})` : "Zero-AI Multi-Query FTS5 + HippoRAG Graph", 56)} │`,
    "└──────────────────────────────────────────────────────────────────────┘",
    quiet ? "Press Ctrl+C to stop.\n" : "Live activity log active (Ctrl+C to stop):\n",
  ].join("\n"),
);

const shutdown = async () => {
  await handle.close();
  engine.close();
  process.exit(0);
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
