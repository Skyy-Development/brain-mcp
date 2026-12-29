#!/usr/bin/env node
import { VaultEngine } from "../store/engine.js";
import { startHttpMcpServer } from "./http.js";

const engine = new VaultEngine(process.env.VAULT_ROOT);
engine.init();

startHttpMcpServer(engine, { logActivity: true })
  .then((handle) => {
    process.stdout.write(
      [
        "┌──────────────────────────────────────────────────────────────────────┐",
        "│  AI BRAIN · MCP VAULT DAEMON (Streamable HTTP)                       │",
        `│  Endpoint : ${handle.url.padEnd(56)} │`,
        `│  Health   : ${`http://${handle.host}:${handle.port}/health`.padEnd(56)} │`,
        `│  Vault    : ${engine.config.vaultRoot.slice(0, 56).padEnd(56)} │`,
        "└──────────────────────────────────────────────────────────────────────┘",
        "",
      ].join("\n"),
    );

    const shutdown = async () => {
      await handle.close();
      engine.close();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
  })
  .catch((err) => {
    process.stderr.write(`[ai-brain-vault] http fatal: ${String(err)}\n`);
    process.exit(1);
  });
