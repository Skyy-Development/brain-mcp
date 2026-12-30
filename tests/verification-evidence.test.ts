import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { VaultEngine } from "../src/store/engine.js";
import { VaultDatabase } from "../src/store/db.js";
import { detectContradictions, downgradeStaleKnowledge, getVerificationSummary, type VerificationFinding } from "../src/store/verifier.js";

const tempDirs: string[] = [];
function makeTempVault() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brain-verified-evidence-"));
  tempDirs.push(root);
  const engine = new VaultEngine(root);
  engine.init();
  return { root, engine };
}
async function connectMcp(engine: VaultEngine) {
  const server = createVaultMcpServer(engine);
  const client = new Client({ name: "evidence-tester", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Contradiction evidence and conservative review through vault_verify", () => {
  it("quotes both exact source passages, pins revisions, persists evidence, and never downgrades a heuristic", async () => {
    const { root, engine } = makeTempVault();
    const mcp = await connectMcp(engine);
    try {
      const write = async (id: string, title: string, body: string) => {
        await mcp.client.callTool({
          name: "vault_write",
          arguments: { id, title, type: "note", project: "demo", tldr: "Configuration.", body, force: true },
        });
      };
      await write("not-target", "Sync configuration", "## Current\n- **Auto Sync is disabled**");
      await write("not-source", "Sync source", "## Current\nAuto Sync is enabled");
      await mcp.client.callTool({
        name: "vault_fact",
        arguments: { action: "add", project: "demo", entity: "feature", fact: "Auto Sync is enabled", source_note: "not-source", commit_sha: "abcdef123456" },
      });
      const revisions = engine.vdb.db.prepare("SELECT id, rev, content_hash FROM notes WHERE id IN ('not-target','not-source')").all() as Array<{ id: string; rev: number; content_hash: string }>;
      const target = revisions.find((n) => n.id === "not-target")!;
      const source = revisions.find((n) => n.id === "not-source")!;
      const before = engine.vdb.db.prepare("SELECT retention, stability_days FROM memory_state WHERE note_id = 'not-target'").get();

      const result = await mcp.client.callTool({ name: "vault_verify", arguments: { action: "detect_contradictions", project: "DEMO", auto_downgrade: true } });
      expect(result.isError).not.toBe(true);
      const data = (result.structuredContent as { data: { findings: Array<VerificationFinding & { requiresReview?: boolean }>; downgradedCount: number } }).data;
      const finding = data.findings.find((f) => f.targetId === "not-target" && f.issueKind === "polarity_conflict")!;
      expect(finding).toMatchObject({
        requiresReview: true,
        evidence: {
          strength: "heuristic",
          target: {
            kind: "note", id: "not-target", sourceNoteId: "not-target",
            sourceNoteRevision: target.rev, sourceNoteContentHash: target.content_hash,
            field: "body", bodyLine: 2, section: "Current",
            excerpt: "- **Auto Sync is disabled**", excerptTruncated: false,
          },
          conflicting: {
            kind: "fact", sourceNoteId: "not-source", sourceNoteRevision: source.rev,
            sourceNoteContentHash: source.content_hash, commitSha: "abcdef123456",
            excerpt: "Auto Sync is enabled", field: "fact",
          },
        },
      });
      expect(data.downgradedCount).toBe(0);
      expect((result.content as Array<{ text: string }>)[0]!.text).toContain("REVIEW ONLY");
      expect((result.content as Array<{ text: string }>)[0]!.text).toContain("**Auto Sync is disabled**");
      expect(engine.vdb.db.prepare("SELECT retention, stability_days FROM memory_state WHERE note_id = 'not-target'").get()).toEqual(before);
      const recorded = getVerificationSummary(engine.vdb.db, { project: "demo", limit: 50 }).recentIssues.find((f) => f.targetId === "not-target");
      expect(recorded?.evidence).toEqual(finding.evidence);
      expect(downgradeStaleKnowledge(engine.vdb, { project: "demo" }).items).toEqual([]);

      // Reopening the exact same DB preserves both evidence and review policy.
      const reopened = new VaultEngine(root);
      try {
        expect(getVerificationSummary(reopened.vdb.db, { project: "demo" }).recentIssues.find((f) => f.targetId === "not-target")?.evidence).toEqual(finding.evidence);
      } finally { reopened.close(); }
    } finally { await mcp.close(); engine.close(); }
  });

  it("does not mistake archived historical passages, unrelated stances, different workers or commit snapshots for current conflicts", async () => {
    const { engine } = makeTempVault();
    const mcp = await connectMcp(engine);
    try {
      const note = async (id: string, title: string, tldr: string, body: string) => {
        await mcp.client.callTool({
          name: "vault_write",
          arguments: { id, title, tldr, body, force: true, project: "verseflow", type: "note" },
        });
      };
      await note("not-ai", "VerseFlow AI timing GPU model", "Full GPU-only timing; never rewrite lyrical text.", "## Status\nNative GPU quality unverified.");
      await note("not-gpu", "VerseFlow GPU AI timing hardware", "Uses P40 GPU and always preserves performance measurements.", "## Current\nGPU rendering uses P40.");
      await note("not-history", "Worker configuration", "Current operations.", [
        "## Previous checkpoint", "- Worker #275 unpublished.",
        "### Nested details", "- OAuth auth is disabled.",
        "## Current", "- Worker #274 image unpublished.",
        "- Previously OAuth auth is disabled.",
        "- Worker #275 image published.",
        "- ~~OAuth auth is disabled~~",
        "> OAuth auth is disabled.",
        "~~~text", "- OAuth auth is disabled.", "~~~",
      ].join("\n"));
      const add = async (entity: string, fact: string, commit_sha?: string) =>
        mcp.client.callTool({ name: "vault_fact", arguments: { action: "add", project: "verseflow", entity, fact, commit_sha } });
      await add("worker", "Worker #275 image published", "aaaaaaa1");
      await add("auth", "OAuth auth is enabled");
      await add("worker", "Worker #274 image unpublished", "bbbbbbb2");
      await add("api", "Production server port 8080", "aaaaaaa1");
      await add("api", "Production server port 3000", "bbbbbbb2");
      await add("api", "Staging server port 3000", "aaaaaaa1");
      const res = await mcp.client.callTool({ name: "vault_verify", arguments: { action: "detect_contradictions", project: "verseflow", limit: 50 } });
      expect((res.structuredContent as { data: { findings: unknown[] } }).data.findings).toEqual([]);
    } finally { await mcp.close(); engine.close(); }
  });

  it("matches the same named current delivery stage across note bodies without inferring conflict from unknown deployment", async () => {
    const { engine } = makeTempVault();
    const mcp = await connectMcp(engine);
    try {
      const note = (id: string, title: string, body: string) => mcp.client.callTool({
        name: "vault_write",
        arguments: { id, title, type: "note", project: "direct", tldr: "Status report.", body, force: true },
      });
      await note("director-old", "Director integration", "## Current\nCinematic Director still unpublished.");
      await note("director-new", "Director release", "## Current\nCinematic Director published to registry.");
      await note("director-historical", "Historical Director baseline", "## Current\nCinematic Director unpublished.");
      await note("director-caveat", "Director live check", "## Current\nCinematic Director live deployment unverified.");
      await note("director-live", "Director runtime", "## Current\nCinematic Director deployed live in production.");
      await note("auto-unpushed", "Auto Style integration", "## Current\nAuto Style unpublished.");
      const res = detectContradictions(engine.vdb, { project: "direct", record: false, autoDowngrade: true });
      expect(res.findings.map((f) => f.targetId).sort()).toEqual(["director-new", "director-old"]);
      expect(res.findings.every((f) => f.issueKind === "lifecycle_conflict" && f.evidence?.strength === "heuristic")).toBe(true);
      expect(res.findings.find((f) => f.targetId === "director-old")?.evidence?.conflicting.excerpt).toContain("Cinematic Director published");
      expect(res.downgraded).toEqual([]);

      const scoped = await mcp.client.callTool({ name: "vault_verify", arguments: { action: "check_note", id: "director-old", project: "different" } });
      expect(scoped.isError).toBe(true);
      expect(JSON.stringify(scoped)).not.toContain("Cinematic Director");
    } finally { await mcp.close(); engine.close(); }
  });

  it("does not treat shared approval wording as a delivery subject across unrelated sections", async () => {
    const { engine } = makeTempVault();
    const mcp = await connectMcp(engine);
    try {
      const note = (id: string, title: string, body: string) => mcp.client.callTool({
        name: "vault_write",
        arguments: { id, title, type: "note", project: "verseflow", tldr: "Status report.", body, force: true },
      });
      await note("project-overview", "VerseFlow project overview", "## Knowledge map\n- [[not-verseflow-auto-style-pick-standa]] (verified local candidate; not pushed, awaiting explicit approval).");
      await note("ai-timing-emote", "VerseFlow AI timing", "## Audio & Sync control emote\nDec29 21:43 CET pushed 6fced556236a0b704106c8a754a54374c374b186 to main after user's explicit approval.");
      // Approval can itself name a feature; don't ban the word globally.
      await note("approval-workflow-old", "Approval workflow implementation", "## Current\nApproval Workflow not pushed, awaiting explicit approval.");
      await note("approval-workflow-new", "Approval workflow delivery", "## Current\nApproval Workflow pushed to main after user's explicit approval.");
      const res = detectContradictions(engine.vdb, { project: "verseflow", record: false });
      expect(res.findings.map(f => f.targetId).sort()).toEqual(["approval-workflow-new", "approval-workflow-old"]);
      expect(res.findings.every(f => f.issueKind === "lifecycle_conflict")).toBe(true);
    } finally { await mcp.close(); engine.close(); }
  });

  it("retains explicit same-snapshot numeric downgrade but revalidates both records even after a stored finding", async () => {
    const { engine } = makeTempVault();
    const mcp = await connectMcp(engine);
    try {
      const add = (port: number) => mcp.client.callTool({
        name: "vault_fact", arguments: { action: "add", project: "config", entity: "api", fact: `API server port ${port}` },
      });
      await add(3000); await add(8080);
      const first = detectContradictions(engine.vdb, { project: "config", record: true });
      expect(first.findings).toHaveLength(2);
      expect(first.findings.every((f) => f.evidence?.strength === "explicit")).toBe(true);
      const observed = engine.listFacts({ project: "config" });
      const stale = observed.find((f) => f.fact.includes("3000"))!;
      await mcp.client.callTool({ name: "vault_fact", arguments: { action: "invalidate", id: stale.id } });
      expect(downgradeStaleKnowledge(engine.vdb, { project: "config" }).downgradedCount).toBe(0);
      expect(engine.listFacts({ project: "config" }).every((f) => f.confidence === 1)).toBe(true);

      await add(9000);
      const current = detectContradictions(engine.vdb, { project: "config", record: true, autoDowngrade: true });
      expect(current.downgraded).toHaveLength(2);
      expect(engine.listFacts({ project: "config" }).every((f) => f.confidence <= 0.35)).toBe(true);
    } finally { await mcp.close(); engine.close(); }
  });

  it("bounds long evidence excerpts around the disputed predicate", async () => {
    const { engine } = makeTempVault();
    const mcp = await connectMcp(engine);
    try {
      const body = "## Current\n" + "Long unrelated detail ".repeat(80) + ", **OAuth auth is disabled**";
      await mcp.client.callTool({
        name: "vault_write",
        arguments: { id: "long-note", title: "OAuth", type: "note", project: "scope", tldr: "Notes.", body, force: true },
      });
      await mcp.client.callTool({
        name: "vault_fact", arguments: { action: "add", project: "scope", entity: "auth", fact: "OAuth auth is enabled" },
      });
      const finding = detectContradictions(engine.vdb, { project: "scope", record: false }).findings.find((f) => f.targetId === "long-note");
      const evidence = finding?.evidence?.target;
      expect(evidence?.excerptTruncated).toBe(true);
      expect(evidence?.excerpt.length).toBeLessThanOrEqual(240);
      expect(evidence?.excerpt).toContain("OAuth auth is disabled");
      expect(body).toContain(evidence?.excerpt);
    } finally { await mcp.close(); engine.close(); }
  });

  it("ignores unscoped facts before the project verification limit and never merges project global with unscoped", async () => {
    const { engine } = makeTempVault();
    try {
      const db = engine.vdb.db;
      const old = "2024-01-01T00:00:00Z";
      const newer = "2025-01-01T00:00:00Z";
      const insert = db.prepare(`INSERT INTO facts(id, project, entity, fact, valid_from, updated_at) VALUES (?, ?, 'api', ?, ?, ?)`);
      engine.vdb.withTransaction(() => {
        insert.run("fct-project-a", "My Scope", "API port 3000", old, old);
        insert.run("fct-project-b", "my-scope", "API port 8080", old, old);
        for (let i = 0; i < 510; i++) insert.run(`fct-global-${i}`, null, "API port 99", newer, newer);
      });
      const scoped = detectContradictions(engine.vdb, { project: "MY-SCOPE", record: false });
      expect(scoped.findings.map((f) => f.targetId).sort()).toEqual(["fct-project-a", "fct-project-b"]);
      db.prepare("DELETE FROM facts WHERE project IS NULL").run();
      insert.run("fct-global-project", "global", "API port 3000", old, old);
      insert.run("fct-global-unscoped", null, "API port 8080", old, old);
      const global = detectContradictions(engine.vdb, { record: false });
      expect(global.findings.some((f) => f.targetId.startsWith("fct-global-"))).toBe(false);
    } finally { engine.close(); }
  });

  it("additively migrates a pre-evidence verifications table", () => {
    const { root, engine } = makeTempVault();
    const dbPath = engine.config.dbPath;
    engine.vdb.db.exec("ALTER TABLE verifications DROP COLUMN evidence_json");
    engine.vdb.db.prepare("INSERT INTO verifications(target_type,target_id,status,checked_at) VALUES ('note','old-note','contradicted',?)").run(new Date().toISOString());
    engine.close();
    const reopened = new VaultDatabase(dbPath);
    try {
      const records = reopened.db.prepare("SELECT target_id, evidence_json FROM verifications").all();
      expect(records).toEqual([expect.objectContaining({ target_id: "old-note", evidence_json: null })]);
    } finally { reopened.close(); }
  });
});
