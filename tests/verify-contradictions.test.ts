import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { VaultEngine } from "../src/store/engine.js";
import { listAllNotes } from "../src/store/search.js";
import {
  collectRefreshRequests,
  downgradeStaleKnowledge,
  extractLifecycleClaims,
  findSummaryFactConflictsForNotes,
  getVerificationSummary,
  requestRefresh,
} from "../src/store/verifier.js";

const tempDirs: string[] = [];

function makeTempVault(): { root: string; engine: VaultEngine } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-brain-verify-"));
  tempDirs.push(root);
  const engine = new VaultEngine(root);
  engine.init();
  return { root, engine };
}

async function connectMcp(engine: VaultEngine) {
  const server = createVaultMcpServer(engine);
  const client = new Client({ name: "verify-tester", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures on Windows
    }
  }
});

describe("Verification Project Isolation & Refresh Queue Scoping", () => {
  it("isolates report counts, recentIssues, and refresh queue strictly to the requested project", async () => {
    const { engine } = makeTempVault();
    const mcp = await connectMcp(engine);
    try {
      // Alpha notes + referenced external repo
      await mcp.client.callTool({
        name: "vault_write",
        arguments: {
          id: "con-alpha-main",
          title: "Alpha Worker Spec",
          type: "concept",
          project: "alpha",
          tldr: "Alpha worker entrypoint.",
          body: "## Source\nImplemented in `src/alpha-worker.ts`.",
          force: true,
        },
      });
      // Beta note + Global note
      await mcp.client.callTool({
        name: "vault_write",
        arguments: {
          id: "con-beta-main",
          title: "Beta API Spec",
          type: "concept",
          project: "beta",
          tldr: "Beta API entrypoint.",
          body: "## Source\nImplemented in `src/beta-api.ts`.",
          force: true,
        },
      });
      await mcp.client.callTool({
        name: "vault_write",
        arguments: {
          id: "con-global-note",
          title: "Global Runbook",
          type: "concept",
          tldr: "Unscoped global note.",
          body: "## Notes\nGlobal operations.",
          force: true,
        },
      });

      // Contradicting facts in BOTH alpha and beta
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: { action: "add", project: "alpha", entity: "api", fact: "Alpha server port 3000" },
      });
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: { action: "add", project: "alpha", entity: "api", fact: "Alpha server port 8080" },
      });
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: { action: "add", project: "beta", entity: "api", fact: "Beta server port 4000" },
      });
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: { action: "add", project: "beta", entity: "api", fact: "Beta server port 9000" },
      });

      // Seed stale code_files rows for alpha repo, alpha-referenced repo, beta repo, and unrelated repo
      const oldIso = new Date(Date.now() - 48 * 3_600_000).toISOString();
      const insertCodeFile = engine.vdb.db.prepare(
        `INSERT INTO code_files (repo_root, rel_path, language, content_hash, line_count, indexed_at)
         VALUES (?, ?, 'typescript', 'hash', 50, ?)`,
      );
      insertCodeFile.run("https://github.com/acme/alpha", "src/index.ts", oldIso);
      insertCodeFile.run("https://github.com/org/shared-runner", "src/alpha-worker.ts", oldIso);
      insertCodeFile.run("https://github.com/acme/beta", "src/beta-api.ts", oldIso);
      insertCodeFile.run("https://github.com/other/unrelated-service", "src/unrelated.ts", oldIso);

      // Seed open handoff in beta
      await mcp.client.callTool({
        name: "vault_collab",
        arguments: {
          action: "handoff",
          agent_id: "worker-b",
          project: "beta",
          summary: "Beta-only handoff that must not leak to alpha",
        },
      });

      // Run global audit to record verified + contradicted items across both projects
      await mcp.client.callTool({
        name: "vault_verify",
        arguments: { action: "audit" },
      });

      // Request refreshes on notes and repos across alpha, beta, global, and unrelated repos
      requestRefresh(engine.vdb, {
        targetType: "note",
        targetId: "con-beta-main",
        reason: "Beta refresh needed",
      });
      requestRefresh(engine.vdb, {
        targetType: "note",
        targetId: "con-global-note",
        reason: "Global refresh needed",
      });
      requestRefresh(engine.vdb, {
        targetType: "repo",
        targetId: "https://github.com/acme/alpha",
        reason: "Alpha repo refresh",
      });
      requestRefresh(engine.vdb, {
        targetType: "repo",
        targetId: "https://github.com/acme/beta",
        reason: "Beta repo refresh",
      });
      requestRefresh(engine.vdb, {
        targetType: "repo",
        targetId: "https://github.com/other/unrelated-service",
        reason: "Unrelated repo refresh",
      });

      // 1. Report for project="alpha"
      const alphaReport = await mcp.client.callTool({
        name: "vault_verify",
        arguments: { action: "report", project: "Alpha", limit: 30 },
      });
      const reportText = (alphaReport.content as Array<{ text: string }>)[0]!.text;
      const reportData = (alphaReport.structuredContent as {
        data: {
          project: string | null;
          verifiedCount: number;
          staleCount: number;
          driftedCount: number;
          contradictedCount: number;
          refreshRequestedCount: number;
          recentIssues: Array<{ targetType: string; targetId: string }>;
          queue: Array<{ targetType: string; targetId: string }>;
        };
      }).data;

      expect(reportText).toContain("VERIFY_REPORT | proj:alpha |");
      expect(reportData.project).toBe("alpha");
      // Only alpha's 2 contradicted facts + 1 alpha repo refresh_requested + 1 verified alpha note
      expect(reportData.contradictedCount).toBe(2);
      expect(reportData.refreshRequestedCount).toBe(1);
      expect(reportData.verifiedCount).toBe(1);

      const issueIds = reportData.recentIssues.map((i) => i.targetId);
      const queueIds = reportData.queue.map((q) => q.targetId);

      // Must include alpha's repo and NOT leak beta, global note, or unrelated repos
      expect(issueIds).toContain("https://github.com/acme/alpha");
      expect(issueIds).not.toContain("con-beta-main");
      expect(issueIds).not.toContain("con-global-note");
      expect(issueIds).not.toContain("https://github.com/acme/beta");
      expect(issueIds).not.toContain("https://github.com/other/unrelated-service");

      expect(queueIds).toContain("https://github.com/acme/alpha");
      expect(queueIds).toContain("https://github.com/org/shared-runner");
      expect(queueIds).not.toContain("con-beta-main");
      expect(queueIds).not.toContain("con-global-note");
      expect(queueIds).not.toContain("https://github.com/acme/beta");
      expect(queueIds).not.toContain("https://github.com/other/unrelated-service");
      expect(reportData.queue.some((q) => q.targetType === "handoff")).toBe(false);

      // Direct collectRefreshRequests check
      const alphaQueue = collectRefreshRequests(engine.vdb.db, { project: "alpha", limit: 20 });
      const alphaQueueIds = alphaQueue.map((q) => q.targetId);
      expect(alphaQueueIds).not.toContain("con-beta-main");
      expect(alphaQueueIds).not.toContain("https://github.com/acme/beta");
      expect(alphaQueueIds).not.toContain("https://github.com/other/unrelated-service");
      expect(alphaQueue.some((q) => q.targetType === "handoff")).toBe(false);

      // Backwards-compatible numeric call to getVerificationSummary still returns global totals
      const globalSummary = getVerificationSummary(engine.vdb.db, 20);
      expect(globalSummary.project).toBeNull();
      expect(globalSummary.contradictedCount).toBe(4);
      expect(globalSummary.refreshRequestedCount).toBe(5);

      // Audit and detect_contradictions expose project in structuredContent.data
      const auditRes = await mcp.client.callTool({
        name: "vault_verify",
        arguments: { action: "audit", project: "alpha" },
      });
      expect((auditRes.structuredContent as { data: { project: string | null } }).data.project).toBe("alpha");

      const contraRes = await mcp.client.callTool({
        name: "vault_verify",
        arguments: { action: "detect_contradictions", project: "alpha" },
      });
      expect((contraRes.structuredContent as { data: { project: string | null } }).data.project).toBe("alpha");
    } finally {
      await mcp.close();
      engine.close();
    }
  });

  it("does not let recorded Beta issues suppress a fresh downgrade_stale audit for Alpha, and normalizes raw project names", async () => {
    const { engine } = makeTempVault();
    const mcp = await connectMcp(engine);
    try {
      // Seed contradicting facts in beta and record them (WITHOUT auto-downgrading)
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: { action: "add", project: "beta", entity: "api", fact: "Beta port 4000" },
      });
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: { action: "add", project: "beta", entity: "api", fact: "Beta port 9000" },
      });
      await mcp.client.callTool({
        name: "vault_verify",
        arguments: { action: "detect_contradictions", project: "beta", auto_downgrade: false },
      });

      // Seed contradicting facts in alpha AFTER beta's audit (never audited yet!)
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: { action: "add", project: "alpha", entity: "api", fact: "Alpha port 3000" },
      });
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: { action: "add", project: "alpha", entity: "api", fact: "Alpha port 8080" },
      });

      // downgrade_stale for alpha MUST run a fresh audit and downgrade alpha ONLY
      const dgRes = await mcp.client.callTool({
        name: "vault_verify",
        arguments: { action: "downgrade_stale", project: "alpha" },
      });
      const dgData = (dgRes.structuredContent as {
        data: { freshAudit: boolean; downgradedCount: number };
      }).data;
      expect(dgData.freshAudit).toBe(true);
      expect(dgData.downgradedCount).toBe(2);

      const alphaFacts = engine.listFacts({ project: "alpha", entity: "api" });
      const betaFacts = engine.listFacts({ project: "beta", entity: "api" });
      expect(alphaFacts.every((f) => f.confidence <= 0.35)).toBe(true);
      expect(betaFacts.every((f) => f.confidence === 1.0)).toBe(true);

      // Non-slugged raw project casing/spaces in notes table is matched by downgradeStaleKnowledge
      await mcp.client.callTool({
        name: "vault_write",
        arguments: {
          id: "not-my-alpha",
          title: "My Alpha Note",
          type: "note",
          project: "My Alpha",
          tldr: "Raw spaced project name.",
          body: "## Notes\nContent.",
          force: true,
        },
      });
      engine.vdb.db
        .prepare("UPDATE notes SET project = 'My Alpha' WHERE id = 'not-my-alpha'")
        .run();
      engine.vdb.db
        .prepare(
          `INSERT INTO verifications (target_type, target_id, status, confidence, issue_kind, detail, checked_at)
           VALUES ('note', 'not-my-alpha', 'drifted', 0.35, 'missing_source', 'Missing file', ?)`,
        )
        .run(new Date().toISOString());

      const slugDg = downgradeStaleKnowledge(engine.vdb, { project: "my-alpha" });
      expect(slugDg.items.some((i) => i.targetId === "not-my-alpha")).toBe(true);
    } finally {
      await mcp.close();
      engine.close();
    }
  });
});

describe("Body-Level Contradiction Detection & Lifecycle Non-Regression", () => {
  it("extracts independent lifecycle stages cleanly without false conflicts on published vs unverified deployment", () => {
    const dual = extractLifecycleClaims("Built locally, still awaiting push to main");
    expect(dual.get("implemented")).toBe("positive");
    expect(dual.get("pushed")).toBe("negative");

    const dashDual = extractLifecycleClaims("Built locally — still awaiting push to main");
    expect(dashDual.get("implemented")).toBe("positive");
    expect(dashDual.get("pushed")).toBe("negative");

    const pubUnverified = extractLifecycleClaims("Image published; live deployment unverified");
    expect(pubUnverified.get("published")).toBe("positive");
    expect(pubUnverified.get("deployed")).toBe("negative");
    expect(pubUnverified.has("tested")).toBe(false);
    expect(pubUnverified.has("resolved")).toBe(false);
  });

  it("catches stale body statements for published, pushed, resolved bugs, numeric configs, polarity, reverse lifecycle, and cross-entity facts", async () => {
    const { engine } = makeTempVault();
    const mcp = await connectMcp(engine);
    try {
      // 1. Stale published statement hidden in Markdown body (neutral TLDR!)
      await mcp.client.callTool({
        name: "vault_write",
        arguments: {
          id: "not-stale-publish",
          title: "Worker Release Checklist",
          type: "note",
          project: "verseflow",
          tldr: "Checklist for worker build and release steps.",
          body: "## Open Blockers\n- Worker image still pending release / hasn't been published yet\n",
          force: true,
        },
      });
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: {
          action: "add",
          project: "verseflow",
          entity: "worker",
          fact: "Worker #275 image published to GHCR",
          commit_sha: "abc1234",
          stage: "published",
        },
      });

      // 2. Stale pushed statement in body
      await mcp.client.callTool({
        name: "vault_write",
        arguments: {
          id: "not-stale-push",
          title: "Repo Sync Notes",
          type: "checkpoint",
          project: "verseflow",
          tldr: "Working branch notes.",
          body: "## Next Steps\n- Changes are still local-only and awaiting push\n",
          force: true,
        },
      });
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: {
          action: "add",
          project: "verseflow",
          entity: "repo",
          fact: "All changes pushed to main",
          commit_sha: "abc1234",
          stage: "pushed",
        },
      });

      // 3. Stale open bug / blocker in body vs commit-pinned resolved fact
      await mcp.client.callTool({
        name: "vault_write",
        arguments: {
          id: "not-stale-bug",
          title: "Seek Drift Investigation",
          type: "note",
          project: "verseflow",
          tldr: "Notes from seek parity debugging.",
          body: "## Open Blockers\n- Seek drift bug is still broken / open blocker\n",
          force: true,
        },
      });
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: {
          action: "add",
          project: "verseflow",
          entity: "renderer",
          fact: "Seek drift bug fixed and verified",
          commit_sha: "def5678",
        },
      });

      // 4. Stale numeric config in body vs active fact
      await mcp.client.callTool({
        name: "vault_write",
        arguments: {
          id: "not-stale-port",
          title: "Backend Service Ports",
          type: "note",
          project: "verseflow",
          tldr: "Local port reference.",
          body: "## Ports\n- API server port 3000\n",
          force: true,
        },
      });
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: {
          action: "add",
          project: "verseflow",
          entity: "api",
          fact: "API server runs on port 8080",
        },
      });

      // 5. Stale polarity in body vs active fact
      await mcp.client.callTool({
        name: "vault_write",
        arguments: {
          id: "not-stale-oauth",
          title: "Auth Configuration",
          type: "note",
          project: "verseflow",
          tldr: "Authentication notes.",
          body: "## Current Config\n- OAuth auth is disabled\n",
          force: true,
        },
      });
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: {
          action: "add",
          project: "verseflow",
          entity: "auth",
          fact: "OAuth auth is enabled",
        },
      });

      // 6. Reverse lifecycle conflict: stale positive note vs commit-pinned rollback/negative fact
      await mcp.client.callTool({
        name: "vault_write",
        arguments: {
          id: "not-stale-deploy",
          title: "Production Rollout",
          type: "note",
          project: "verseflow",
          tldr: "Rollout record.",
          body: "## Status\n- Billing service is deployed live in production.\n",
          force: true,
        },
      });
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: {
          action: "add",
          project: "verseflow",
          entity: "billing",
          fact: "Billing service rolled back / not deployed in production",
          commit_sha: "9988776",
          stage: "deployed",
        },
      });

      // 7. Cross-entity fact conflicts in same project (auth vs auth-service AND worker vs verseflow-worker)
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: {
          action: "add",
          project: "verseflow",
          entity: "auth",
          fact: "Session token timeout=5000ms",
        },
      });
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: {
          action: "add",
          project: "verseflow",
          entity: "auth-service",
          fact: "Session token timeout=15000ms",
        },
      });
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: {
          action: "add",
          project: "verseflow",
          entity: "verseflow-worker",
          fact: "Worker #275 image is unpublished",
        },
      });

      const contraRes = await mcp.client.callTool({
        name: "vault_verify",
        arguments: { action: "detect_contradictions", project: "verseflow", limit: 50 },
      });
      const findings = (contraRes.structuredContent as {
        data: { findings: Array<{ targetType: string; targetId: string; issueKind: string }> };
      }).data.findings;

      expect(findings.some((f) => f.targetId === "not-stale-publish" && f.issueKind === "summary_fact_conflict")).toBe(true);
      expect(findings.some((f) => f.targetId === "not-stale-push" && f.issueKind === "summary_fact_conflict")).toBe(true);
      expect(findings.some((f) => f.targetId === "not-stale-bug" && f.issueKind === "summary_fact_conflict")).toBe(true);
      expect(findings.some((f) => f.targetId === "not-stale-port" && f.issueKind === "numeric_conflict")).toBe(true);
      expect(findings.some((f) => f.targetId === "not-stale-oauth" && f.issueKind === "polarity_conflict")).toBe(true);
      expect(findings.some((f) => f.targetId === "not-stale-deploy" && f.issueKind === "summary_fact_conflict")).toBe(true);
      // Cross-entity conflicts: auth vs auth-service (numeric) and worker vs verseflow-worker (lifecycle)
      expect(findings.filter((f) => f.targetType === "fact" && f.issueKind === "numeric_conflict").length).toBeGreaterThanOrEqual(2);
      expect(findings.filter((f) => f.targetType === "fact" && f.issueKind === "lifecycle_conflict").length).toBeGreaterThanOrEqual(2);

      // Verify findSummaryFactConflictsForNotes (used by vault_brief) catches EVERY stale body note via notes_fts.body
      const allVfNotes = listAllNotes(engine.vdb.db, { project: "verseflow" });
      const allVfFacts = engine.listFacts({ project: "verseflow" });
      const briefConflicts = findSummaryFactConflictsForNotes(engine.vdb.db, allVfNotes, allVfFacts);
      for (const id of [
        "not-stale-publish",
        "not-stale-push",
        "not-stale-bug",
        "not-stale-port",
        "not-stale-oauth",
        "not-stale-deploy",
      ]) {
        expect(briefConflicts.get(id)?.length ?? 0).toBeGreaterThan(0);
      }

      // Verify vault_brief surfaces STALE_SUMMARY_CONFLICT inline for body-level stale notes
      const briefRes = await mcp.client.callTool({
        name: "vault_brief",
        arguments: { project: "verseflow", budget_tokens: 2400, learn: false },
      });
      const briefText = (briefRes.content as Array<{ text: string }>)[0]!.text;
      expect(briefText).toContain("STALE_SUMMARY_CONFLICT");
    } finally {
      await mcp.close();
      engine.close();
    }
  });

  it("avoids false positives on published-vs-unverified-deployment, fenced code blocks, historical sections, and unrelated bugs", async () => {
    const { engine } = makeTempVault();
    const mcp = await connectMcp(engine);
    try {
      // Published fact + live deployment unverified fact + clean note repeating both
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: {
          action: "add",
          project: "cleanproj",
          entity: "worker",
          fact: "Image published; live deployment unverified",
          commit_sha: "1122334",
          stage: "published",
        },
      });
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: {
          action: "add",
          project: "cleanproj",
          entity: "worker",
          fact: "Live deployment unverified (not deployed yet)",
          commit_sha: "1122334",
          stage: "deployed",
        },
      });
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: {
          action: "add",
          project: "cleanproj",
          entity: "api",
          fact: "API server runs on port 8080",
        },
      });
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: {
          action: "add",
          project: "cleanproj",
          entity: "auth",
          fact: "OAuth auth is enabled",
        },
      });
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: {
          action: "add",
          project: "cleanproj",
          entity: "worker",
          fact: "Seek drift bug fixed and verified",
          commit_sha: "1122334",
        },
      });

      // Clean note whose ONLY mentions of old port/disabled/unpublished/broken are inside a fenced block or ## Changelog / ## History / ## Superseded Notice
      await mcp.client.callTool({
        name: "vault_write",
        arguments: {
          id: "not-clean-history",
          title: "Service Operations Guide",
          type: "note",
          project: "cleanproj",
          tldr: "Image published; live deployment unverified. API server runs on port 8080.",
          body: [
            "## Status",
            "- Image published; live deployment unverified.",
            "- API server runs on port 8080 and OAuth auth is enabled.",
            "- Memory leak bug is still broken.",
            "",
            "## Example Legacy Config",
            "```bash",
            "# API server port 3000",
            "# OAuth auth is disabled",
            "# Worker image still unpublished and seek drift bug is still broken",
            "```",
            "",
            "## Changelog",
            "- 2026-01-01: API server port 3000; OAuth auth is disabled; worker image unpublished.",
            "### Legacy Notes",
            "- Seek drift bug was still broken / open blocker.",
            "",
            "## History",
            "- Previously changes were local-only and awaiting push.",
            "",
            "## Superseded Notice",
            "- Old port 3000 note superseded.",
          ].join("\n"),
          force: true,
        },
      });

      const contraRes = await mcp.client.callTool({
        name: "vault_verify",
        arguments: { action: "detect_contradictions", project: "cleanproj" },
      });
      const contraText = (contraRes.content as Array<{ text: string }>)[0]!.text;
      const findings = (contraRes.structuredContent as {
        data: { findings: Array<{ targetId: string; issueKind: string }> };
      }).data.findings;

      expect(contraText).not.toContain("lifecycle_conflict");
      expect(findings).toEqual([]);

      const briefRes = await mcp.client.callTool({
        name: "vault_brief",
        arguments: { project: "cleanproj", budget_tokens: 1200, learn: false },
      });
      expect((briefRes.content as Array<{ text: string }>)[0]!.text).not.toContain(
        "STALE_SUMMARY_CONFLICT",
      );
    } finally {
      await mcp.close();
      engine.close();
    }
  });
});
