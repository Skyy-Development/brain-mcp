#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveVaultRoot } from "../core/config.js";
import { startHttpMcpServer } from "../mcp/http.js";
import { backupVaultBundle, backupVaultDatabase, restoreVaultBundle } from "../store/backup.js";
import { VaultEngine } from "../store/engine.js";
import {
  renderCliBanner,
  renderDoctorReport,
  renderGraphTree,
  renderMcpConfigSnippets,
  renderStatusDashboard,
} from "./ascii.js";

function parseArgs(argv: string[]) {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0] ?? "help", rest: positionals.slice(1), flags };
}

function printHelp(): void {
  process.stdout.write(
    [
      renderCliBanner(),
      "",
      "USAGE:",
      "  vault <command> [options]",
      "",
      "COMMANDS:",
      "  init      [--root <dir>]                  Scaffold vault taxonomy, config.toml & ASCII MOC",
      "  status    [--root <dir>]                  Show ASCII storage, index & token-savings dashboard",
      "  serve     [--port 4173] [--host 127.0.0.1] Start Streamable HTTP MCP daemon + live watcher",
      "  search    <query> [--project <p>]         Run ranked FTS5 search from terminal",
      "  graph     [noteId] [--project <p>]        Render ASCII knowledge-graph neighborhood",
      "  doctor    [--root <dir>]                  Run health, wikilink & compaction diagnostics",
      "  compact   [--days 14] [--apply]           Roll up old checkpoints (dry-run unless --apply)",
      "  reindex   [--full]                        Sync/rebuild SQLite FTS5 index from Markdown",
      "  backup    <file.db> [--root <dir>]        Save SQLite to a new file, including committed WAL data",
      "  backup    <newDir> --full --offline       Save verified vault + database; stop all writers first",
      "  restore   <bundleDir> --root <newDir>     Restore verified bundle into a fresh vault (never overwrite)",
      "  bench     [--notes 500]                   Run live latency & token-savings benchmark suite",
      "  install   [--http] [--url <https://...>]  Wire ai-brain-vault + vault-memory skill into Antigravity",
      "  config    [--root <dir>]                  Print Antigravity / Claude / Cursor MCP JSON configs",
      "",
    ].join("\n"),
  );
}

async function main() {
  const { command, rest, flags } = parseArgs(process.argv.slice(2));
  const explicitRoot = typeof flags.root === "string" ? flags.root : undefined;

  if (command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }

  if (command === "backup") {
    if (rest.length !== 1 || !rest[0] || flags.root === true ||
      Object.keys(flags).some((key) => !["root", "full", "offline"].includes(key))) {
      throw new Error("Usage: vault backup <file.db> [--root <dir>] OR vault backup <newDir> --full --offline [--root <dir>]");
    }
    if (flags.full !== undefined || flags.offline !== undefined) {
      if (flags.full !== true || flags.offline !== true) {
        throw new Error("Full vault backup requires --full --offline flags. Stop all services, agents and external editors first.");
      }
      const saved = await backupVaultBundle(resolveVaultRoot(explicitRoot), rest[0]);
      process.stdout.write(`[OK] Saved verified full vault bundle to ${saved.path} (${saved.fileCount} files, ${saved.sizeBytes} bytes).\n`);
      return;
    }
    const saved = await backupVaultDatabase(resolveVaultRoot(explicitRoot), rest[0]);
    process.stdout.write(
      `[OK] Saved SQLite backup to ${saved.path} (${saved.sizeBytes} bytes). Save matching vault files separately.\n`,
    );
    return;
  }

  if (command === "restore") {
    if (rest.length !== 1 || !rest[0] || !explicitRoot?.trim() ||
      Object.keys(flags).some((key) => key !== "root")) {
      throw new Error("Usage: vault restore <bundleDir> --root <newDir> (destination must not exist)");
    }
    const restored = await restoreVaultBundle(rest[0], explicitRoot);
    process.stdout.write(`[OK] Restored verified vault to ${restored.path} (${restored.fileCount} files, ${restored.sizeBytes} bytes). Review it before switching services.\n`);
    return;
  }

  const engine = new VaultEngine(explicitRoot);

  try {
    if (command === "init") {
      const res = engine.init();
      const stats = engine.getStats();
      process.stdout.write(`${renderCliBanner()}\n\n`);
      process.stdout.write(
        `[OK] Vault initialized at ${engine.config.vaultRoot} (${res.createdDirs} new dirs, ${res.reindex.scanned} notes indexed in ${res.reindex.durationMs}ms)\n\n`,
      );
      process.stdout.write(`${renderStatusDashboard(stats)}\n`);
      return;
    }

    if (command === "status") {
      engine.reindex(false);
      const stats = engine.getStats();
      process.stdout.write(`${renderStatusDashboard(stats)}\n`);
      return;
    }

    if (command === "search") {
      const query = rest.join(" ").trim();
      const project = typeof flags.project === "string" ? flags.project : undefined;
      const limit = typeof flags.limit === "string" ? Number.parseInt(flags.limit, 10) : 10;
      const res = engine.search({ query, project, limit, agent: "cli" });
      process.stdout.write(`${res.text}\n`);
      return;
    }

    if (command === "graph") {
      const id = rest[0];
      const project = typeof flags.project === "string" ? flags.project : undefined;
      const hops = flags.hops === "2" ? 2 : 1;
      const g = engine.graph({ id, project, hops });
      process.stdout.write(`${renderGraphTree(g)}\n`);
      return;
    }

    if (command === "doctor") {
      engine.reindex(false);
      const stats = engine.getStats();
      const lint = engine.maintain({ action: "lint" }) as {
        danglingLinks: Array<{ sourceId: string; targetRef: string }>;
        orphanNotes: string[];
        staleCheckpoints: string[];
        expiredNotes: string[];
      };
      process.stdout.write(`${renderDoctorReport(stats, lint)}\n`);
      return;
    }

    if (command === "compact") {
      const project = typeof flags.project === "string" ? flags.project : undefined;
      const olderThanDays =
        typeof flags.days === "string" ? Number.parseInt(flags.days, 10) : undefined;
      const apply = flags.apply === true;
      const res = engine.maintain({
        action: "compact_sessions",
        project,
        olderThanDays,
        dryRun: !apply,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }

    if (command === "reindex") {
      const full = flags.full === true;
      const res = engine.reindex(full);
      process.stdout.write(
        `[OK] Reindex (${full ? "full" : "incremental"}): scanned=${res.scanned}, indexed=${res.indexed}, skipped=${res.skipped}, removed=${res.removed}, links=${res.resolvedLinks} (${res.durationMs}ms)\n`,
      );
      return;
    }

    if (command === "bench") {
      const fs = await import("node:fs");
      const os = await import("node:os");
      const { renderProgressBar } = await import("../core/templates.js");
      const noteCount = typeof flags.notes === "string" ? Math.max(50, Number.parseInt(flags.notes, 10) || 500) : 500;
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-brain-cli-bench-"));
      const benchEngine = new VaultEngine(tmpRoot);
      benchEngine.config.autoRegenIndex = false;
      benchEngine.init();
      try {
        const domains = ["auth", "billing", "search", "infra", "ml-ops"];
        const filler = Array.from(
          { length: 24 },
          (_, j) => `- Invariant ${j}: Enforce idempotency keys, circuit breakers, retry jitter, and structured telemetry across service boundaries.`,
        ).join("\n");

        const seedStart = performance.now();
        for (let i = 0; i < noteCount; i++) {
          const proj = domains[i % domains.length]!;
          const type = i % 12 === 0 ? "decision" : i % 8 === 0 ? "checkpoint" : "concept";
          benchEngine.write({
            id: `${type.slice(0, 3)}-${proj}-${String(i).padStart(4, "0")}`,
            title: `${proj.toUpperCase()} Runbook ${i} Circuit Breaker & Cache`,
            type,
            project: proj,
            tags: [proj, "resilience", `shard-${i % 5}`],
            tldr: `Runbook ${i} bounds ${proj} tail latency via adaptive circuit breaker & epoch cache.`,
            summary: [`Bounds p99 latency under downstream saturation.`, `Epoch key prevents stale cache reads.`],
            body: `## Context\n${filler}\n\n## Playbook\nTrip breaker at 15% error rate; half-open probe every 10s on \`${proj}:shard-${i % 5}\`.\n\n## Postmortem Notes\n${filler}`,
            force: true,
          });
        }
        const seedMs = performance.now() - seedStart;

        const pct = (arr: number[], p: number) => {
          const s = [...arr].sort((a, b) => a - b);
          return s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0;
        };

        const ftsMs: number[] = [];
        const briefMs: number[] = [];
        const patchMs: number[] = [];

        for (let q = 0; q < 60; q++) {
          const t0 = performance.now();
          benchEngine.search({ query: "adaptive circuit breaker epoch", project: domains[q % domains.length], limit: 8 });
          ftsMs.push(performance.now() - t0);
        }
        for (let b = 0; b < 20; b++) {
          const t0 = performance.now();
          benchEngine.brief({ project: domains[b % domains.length], topic: "circuit breaker", budgetTokens: 750 });
          briefMs.push(performance.now() - t0);
        }

        const sampleId = `con-auth-0005`;
        for (let k = 0; k < 15; k++) {
          const t0 = performance.now();
          benchEngine.patch({
            id: sampleId,
            op: "append_section",
            target: "Playbook",
            content: `- Probe check #${k}: verified <5ms fallback.`,
          });
          patchMs.push(performance.now() - t0);
        }

        // Measure realistic agent workflow input & output token savings
        const br = benchEngine.brief({ project: "auth", topic: "circuit breaker", budgetTokens: 750 });
        const sr = benchEngine.search({ query: "half-open probe", project: "auth", limit: 6 });
        const topId = sr.hits[0]!.note.id;
        const l1 = benchEngine.read({ id: topId, level: "summary" });
        const l2 = benchEngine.read({ id: topId, level: "section", sections: ["Playbook"] });
        const d304 = benchEngine.read({ id: topId, ifChangedSinceRev: l1.note.rev });

        const inputServed = br.tokensServed + sr.tokensServed + l1.tokensServed + l2.tokensServed + d304.tokensServed;
        const inputRaw = br.baselineTokens + sr.baselineTokens + l1.baselineTokens + l2.baselineTokens + d304.baselineTokens;
        const inputSavedPct = ((inputRaw - inputServed) / inputRaw) * 100;

        const patchFullNoteTokens = benchEngine.read({ id: sampleId, level: "full", maxTokens: 8000 }).baselineTokens;
        const patchOutTokens = 28;
        const outputSavedPct = ((patchFullNoteTokens - patchOutTokens) / patchFullNoteTokens) * 100;

        const stats = benchEngine.getStats();
        const rssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
        const dbMb = (stats.dbSizeBytes / (1024 * 1024)).toFixed(2);
        const pad = (s: string, w: number) => (s.length >= w ? s.slice(0, w) : s.padEnd(w, " "));

        const row = (l: string, r: string) => `║  ${pad(l, 35)} ║  ${pad(r, 36)} ║`;
        process.stdout.write(
          [
            "╔══════════════════════════════════════════════════════════════════════════════╗",
            `║  ${pad(`AI BRAIN MCP VAULT · LIVE BENCHMARK (${noteCount} NOTES · NODE ${process.version})`, 74)}  ║`,
            "╠══════════════════════════════════════╦═══════════════════════════════════════╣",
            row("LATENCY (MILLISECONDS)", "TOKEN & RESOURCE EFFICIENCY"),
            row(`Seed/Idx : ${(seedMs / noteCount).toFixed(2)} ms/note`, `Wire/Raw : ${inputServed.toLocaleString("en-US")} vs ${inputRaw.toLocaleString("en-US")}t`),
            row(`FTS5     : p50 ${pct(ftsMs, 0.5).toFixed(2)} / p95 ${pct(ftsMs, 0.95).toFixed(2)}`, `In Saved : ${inputSavedPct.toFixed(1)}% ${renderProgressBar(inputSavedPct, 12)}`),
            row(`Brief    : p50 ${pct(briefMs, 0.5).toFixed(2)} / p95 ${pct(briefMs, 0.95).toFixed(2)}`, `Out Save : ${outputSavedPct.toFixed(1)}% (${patchOutTokens}/${patchFullNoteTokens}t)`),
            row(`Patch    : p50 ${pct(patchMs, 0.5).toFixed(2)} / p95 ${pct(patchMs, 0.95).toFixed(2)}`, `Index DB : ${dbMb} MB (${stats.sectionCount} sec)`),
            row(`304 Hit  : ${d304.tokensServed} tok (cache hit)`, `Proc RSS : ${rssMb} MB`),
            "╚══════════════════════════════════════╩═══════════════════════════════════════╝",
            "",
          ].join("\n"),
        );
      } finally {
        benchEngine.close();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
      return;
    }

    if (command === "config") {
      const cliDir = path.dirname(fileURLToPath(import.meta.url));
      const repoRoot = path.resolve(cliDir, "..");
      process.stdout.write(
        `${renderMcpConfigSnippets(repoRoot, engine.config.vaultRoot, engine.config.httpPort)}\n`,
      );
      return;
    }

    if (command === "install") {
      const fs = await import("node:fs");
      const os = await import("node:os");
      const cliDir = path.dirname(fileURLToPath(import.meta.url));
      const repoRoot = path.resolve(cliDir, "..");
      const home = os.homedir();

      // 1. Wire into ~/.gemini/config/mcp_config.json with automatic backup
      const mcpCfgPath = path.join(home, ".gemini", "config", "mcp_config.json");
      fs.mkdirSync(path.dirname(mcpCfgPath), { recursive: true });
      let current: { mcpServers?: Record<string, unknown> } = { mcpServers: {} };
      if (fs.existsSync(mcpCfgPath)) {
        fs.copyFileSync(mcpCfgPath, `${mcpCfgPath}.ai-brain.backup`);
        current = JSON.parse(fs.readFileSync(mcpCfgPath, "utf8")) as { mcpServers?: Record<string, unknown> };
      }
      current.mcpServers = current.mcpServers ?? {};

      const remoteUrl = typeof flags.url === "string" ? flags.url : undefined;
      if (remoteUrl) {
        current.mcpServers["ai-brain-vault"] = { url: remoteUrl };
      } else if (flags.http === true) {
        current.mcpServers["ai-brain-vault"] = { url: `http://127.0.0.1:${engine.config.httpPort}/mcp` };
      } else {
        current.mcpServers["ai-brain-vault"] = {
          command: process.execPath,
          args: [path.join(repoRoot, "dist", "mcp-stdio.js")],
          env: { VAULT_ROOT: engine.config.vaultRoot },
        };
      }
      fs.writeFileSync(mcpCfgPath, `${JSON.stringify(current, null, 2)}\n`, "utf8");

      // 2. Install vault-memory skill into ~/.agents/skills/vault-memory/SKILL.md
      const srcSkill = path.join(repoRoot, "agent-kit", "skills", "vault-memory", "SKILL.md");
      const dstSkillDir = path.join(home, ".agents", "skills", "vault-memory");
      if (fs.existsSync(srcSkill)) {
        fs.mkdirSync(dstSkillDir, { recursive: true });
        fs.copyFileSync(srcSkill, path.join(dstSkillDir, "SKILL.md"));
      }

      process.stdout.write(
        [
          "[OK] Connected ai-brain-vault to Antigravity!",
          `  • MCP Config : ${mcpCfgPath} (backup saved alongside)`,
          `  • Agent Skill: ${path.join(dstSkillDir, "SKILL.md")}`,
          "  • Restart or open a new conversation to activate the 7 vault tools immediately.",
          "",
        ].join("\n"),
      );
      return;
    }

    if (command === "serve") {
      engine.init();
      const host = typeof flags.host === "string" ? flags.host : engine.config.httpHost;
      const port =
        typeof flags.port === "string"
          ? Number.parseInt(flags.port, 10)
          : engine.config.httpPort;

      const handle = await startHttpMcpServer(engine, { host, port, watch: true, logActivity: true });
      const stats = engine.getStats();
      process.stdout.write(`${renderCliBanner()}\n\n`);
      process.stdout.write(`${renderStatusDashboard(stats, handle.url)}\n`);
      process.stdout.write(`\nListening for MCP clients at ${handle.url} (Ctrl+C to stop)\n`);

      await new Promise<void>((resolve) => {
        const stop = async () => {
          await handle.close();
          resolve();
        };
        process.once("SIGINT", () => void stop());
        process.once("SIGTERM", () => void stop());
      });
      return;
    }

    process.stderr.write(`Unknown command: "${command}". Run "vault help" for usage.\n`);
    process.exitCode = 1;
  } finally {
    engine.close();
  }
}

main().catch((err) => {
  process.stderr.write(`ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
