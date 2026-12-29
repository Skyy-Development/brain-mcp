#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { VaultEngine } from "../store/engine.js";
import { startVaultWatcher } from "../store/watcher.js";
import { createVaultMcpServer } from "./server.js";

async function main() {
  const engine = new VaultEngine(process.env.VAULT_ROOT);
  engine.init();

  const watchEnabled = process.env.VAULT_WATCH !== "false";
  const watcher = watchEnabled
    ? startVaultWatcher(engine, {
        onError: (err) => {
          process.stderr.write(`[ai-brain-vault] watcher error: ${String(err)}\n`);
        },
      })
    : null;

  const mcpServer = createVaultMcpServer(engine);
  const transport = new StdioServerTransport();

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await watcher?.close();
    } catch {
      // ignore
    }
    try {
      await mcpServer.close();
    } catch {
      // ignore
    }
    engine.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  // MCP clients normally disconnect by closing the pipe. The watcher keeps Node alive after EOF.
  process.stdin.once("end", () => void shutdown());

  await mcpServer.connect(transport);
  process.stderr.write(
    `[ai-brain-vault] MCP stdio ready | vault=${engine.config.vaultRoot}\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`[ai-brain-vault] fatal: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
