import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { VaultEngine } from "../src/store/engine.js";
import { VaultDatabase } from "../src/store/db.js";
import { collectRefreshRequests, detectContradictions, getVerificationSummary, type ContradictionEvidenceSide } from "../src/store/verifier.js";

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brain-resolution-"));
  const engine = new VaultEngine(root);
  engine.init();
  const server = createVaultMcpServer(engine);
  const client = new Client({ name: "resolution-test", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const db = engine.vdb.db;
  const note = async (id: string, project: string, title: string, body: string) => {
    const response = await client.callTool({ name: "vault_write", arguments: {
      id, project, title, type: "note", tldr: "Current documentation.", body, force: true,
    }});
    expect(response.isError).not.toBe(true);
  };
  const fact = (id: string, project: string, claim: string) => {
    db.prepare(`INSERT INTO facts(id, project, entity, fact, valid_from, updated_at) VALUES (?, ?, 'feature', ?, ?, ?)`)
      .run(id, project, claim, new Date().toISOString(), new Date().toISOString());
  };
  const side = (id: string): ContradictionEvidenceSide => {
    const n = db.prepare("SELECT rev, content_hash, path, updated_at FROM notes WHERE id = ?").get(id) as
      { rev: number; content_hash: string; path: string; updated_at: string };
    return { kind: "note", id, sourceNoteId: id, sourceNoteRevision: n.rev, sourceNoteRevisionKind: "indexed",
      sourceNoteContentHash: n.content_hash, sourceNotePath: n.path, field: "body", excerpt: "explicit approval",
      excerptOffset: 0, excerptTruncated: false, updatedAt: n.updated_at };
  };
  const warning = (target: string, kind: string, detail: string, opts?: {
    type?: "note" | "fact"; status?: string; evidence?: object; checkedAt?: string; confidence?: number;
  }) => Number(db.prepare(`INSERT INTO verifications(target_type,target_id,status,confidence,issue_kind,detail,evidence_json,checked_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(opts?.type ?? "note", target, opts?.status ?? "contradicted", opts?.confidence ?? 0.3,
      kind, detail, opts?.evidence ? JSON.stringify(opts.evidence) : null, opts?.checkedAt ?? new Date().toISOString()).lastInsertRowid);
  return { root, engine, db, client, note, fact, side, warning, close: async () => {
    await client.close(); await server.close(); engine.close(); fs.rmSync(root, { recursive: true, force: true });
  }};
}

describe("Scoped contradiction resolution", () => {
  it("retracts old detector false positives (including legacy rows), preserves history and other warnings, and is idempotent", async () => {
    const f = await fixture();
    try {
      await f.note("verseflow-overview", "verseflow", "VerseFlow project overview", "## Knowledge map\n- [[not-verseflow-auto-style-pick-standa]] (verified local candidate; not pushed, awaiting explicit approval).");
      await f.note("verseflow-ai-timing", "verseflow", "VerseFlow AI timing", "## Audio & Sync control emote\nDec29 21:43 CET pushed 6fced556236a0b704106c8a754a54374c374b186 to main after user's explicit approval.");
      await f.note("verseflow-gpu-hardware", "verseflow", "GPU hardware", "GPU rendering uses P40 in production.");
      await f.note("verseflow-visual-modes", "verseflow", "Visual modes", "Rendering includes tide and comet.");
      f.fact("fct-verseflow-3159aa", "verseflow", "Sustained vocal releases use verified Full cues supported by contiguous FFT evidence, max8s, never premature.");
      await f.note("foreign-a", "foreign", "Other project", "Other feature.");
      await f.note("foreign-b", "foreign", "Other project detail", "Other configuration.");
      await f.note("mixed-target", "verseflow", "Service configuration", "Configuration.");
      await f.note("unknown-origin", "verseflow", "Unknown provenance", "Configuration.");
      await f.note("explicit-review", "verseflow", "Explicit review", "Configuration.");
      await f.note("real-a", "verseflow", "Director integration", "## Current\nCinematic Director still unpublished.");
      await f.note("real-b", "verseflow", "Director release", "## Current\nCinematic Director published to registry.");

      const pair = (a: string, b: string, strength: "explicit" | "heuristic" = "heuristic") => ({ strength, target: f.side(a), conflicting: f.side(b) });
      const history = [
        f.warning("verseflow-overview", "lifecycle_conflict", 'Lifecycle conflict on "pushed" for "explicit, approval" vs note [verseflow-ai-timing]', { evidence: pair("verseflow-overview", "verseflow-ai-timing") }),
        f.warning("verseflow-ai-timing", "lifecycle_conflict", 'Lifecycle conflict on "pushed" for "explicit, approval" vs note [verseflow-overview]', { evidence: pair("verseflow-ai-timing", "verseflow-overview") }),
        f.warning("verseflow-gpu-hardware", "polarity_conflict", 'Polarity conflict on "full" with authoritative fact [fct-verseflow-3159aa] (verseflow: "Sustained vocal releases use verified Full cues")'),
        f.warning("verseflow-visual-modes", "polarity_conflict", 'Polarity conflict on "releases" with authoritative fact [fct-verseflow-3159aa] (verseflow: "Sustained vocal releases use verified Full cues")'),
        // repeated old finding must not reappear after newer duplicate retires
        f.warning("verseflow-gpu-hardware", "polarity_conflict", 'Polarity conflict on "full" with authoritative fact [fct-verseflow-3159aa]'),
      ];
      const unrelated = f.warning("foreign-a", "lifecycle_conflict", "Lifecycle conflict vs note [foreign-b]", { evidence: pair("foreign-a", "foreign-b") });
      const drift = f.warning("mixed-target", "missing_file", "Missing source", { status: "drifted", checkedAt: "2020-01-01T00:00:00Z" });
      const mixed = f.warning("mixed-target", "lifecycle_conflict", "Lifecycle conflict vs note [verseflow-overview]", { evidence: pair("mixed-target", "verseflow-overview") });
      history.push(mixed);
      const explicit = f.warning("explicit-review", "numeric_conflict", "Explicit finding requiring review", { evidence: pair("explicit-review", "verseflow-overview", "explicit") });
      const unknown = f.warning("unknown-origin", "polarity_conflict", "Old finding without an identifiable counterparty");
      const live = f.warning("real-a", "lifecycle_conflict", "Existing real conflict", { evidence: pair("real-a", "real-b") });
      const other = f.warning("verseflow-gpu-hardware", "manual_refresh", "Manual request on same target", { status: "refresh_requested", checkedAt: "2020-01-01T00:00:00Z" });
      const allBefore = f.db.prepare("SELECT * FROM verifications ORDER BY id").all();
      const memoryBefore = f.db.prepare("SELECT * FROM memory_state ORDER BY note_id").all();
      const factsBefore = f.db.prepare("SELECT * FROM facts ORDER BY id").all();
      const readOnly = detectContradictions(f.engine.vdb, { project: "verseflow", record: false });
      expect(readOnly.findings.map(x => x.targetId).sort()).toEqual(["real-a", "real-b"]);
      expect(readOnly.resolved).toEqual([]);
      expect(f.db.prepare("SELECT * FROM verifications ORDER BY id").all()).toEqual(allBefore);
      expect(f.db.prepare("SELECT * FROM verification_resolutions").all()).toEqual([]);

      const response = await f.client.callTool({ name: "vault_verify", arguments: { action: "detect_contradictions", project: "VERSEFLOW", limit: 1 } });
      expect(response.isError).not.toBe(true);
      const envelope = response.structuredContent as { truncated: boolean; data: { resolvedCount: number; resolved: Array<{ provenance: string }>; findingCount: number } };
      expect(envelope).toMatchObject({ truncated: true, data: { resolvedCount: history.length, findingCount: 2 } });
      expect(envelope.data.resolved).toHaveLength(1);
      expect((response.content as Array<{ text: string }>)[0]?.text).toContain(`retracted_reviews:${history.length}`);
      expect(f.db.prepare("SELECT finding_id FROM verification_resolutions ORDER BY finding_id").all()).toEqual(history.sort((a,b) => a-b).map(finding_id => ({ finding_id })));
      const rawAfter = f.db.prepare("SELECT * FROM verifications ORDER BY id").all();
      expect(rawAfter.slice(0, allBefore.length)).toEqual(allBefore);
      const remaining = f.db.prepare("SELECT id FROM unresolved_verifications").all().map(row => row.id);
      expect(remaining).toEqual(expect.arrayContaining([unrelated, explicit, unknown, live, drift, other]));
      const summary = getVerificationSummary(f.db, { project: "verseflow", limit: 50 });
      expect(summary.recentIssues.map(x => x.targetId).sort()).toEqual([
        "explicit-review", "mixed-target", "real-a", "real-b", "unknown-origin", "verseflow-gpu-hardware",
      ].sort());
      expect(summary.recentIssues.find(x => x.targetId === "mixed-target")?.status).toBe("drifted");
      expect(summary.recentIssues.find(x => x.targetId === "verseflow-gpu-hardware")?.status).toBe("refresh_requested");
      expect(summary.verifiedCount).toBe(0);
      expect(getVerificationSummary(f.db, { project: "foreign" }).contradictedCount).toBe(1);
      expect(collectRefreshRequests(f.db, { project: "verseflow", limit: 50 }).filter(x => x.priority === "high").map(x => x.targetId)).not.toContain("verseflow-overview");
      const again = detectContradictions(f.engine.vdb, { project: "verseflow", record: true });
      expect(again.resolved).toEqual([]);
      expect(f.db.prepare("SELECT * FROM memory_state ORDER BY note_id").all()).toEqual(memoryBefore);
      expect(f.db.prepare("SELECT * FROM facts ORDER BY id").all()).toEqual(factsBefore);
    } finally { await f.close(); }
  });

  it("clears the four-warning queue even when the new detector finds zero conflicts", async () => {
    const f = await fixture();
    try {
      await f.note("overview", "demo", "Project overview", "## Knowledge map\nA local candidate was not pushed, awaiting explicit approval.");
      await f.note("timing", "demo", "Audio timing", "## Emote design\nThe unrelated emote fix was pushed after the user's explicit approval.");
      await f.note("hardware", "demo", "GPU hardware", "GPU rendering uses P40.");
      await f.note("visual", "demo", "Visual modes", "Rendering includes tide and comet.");
      f.fact("fct-demo", "demo", "Sustained vocal releases use verified Full cues supported by contiguous FFT evidence.");
      const addPair = (a: string, b: string) => f.warning(a, "lifecycle_conflict", `Old false positive vs note [${b}]`, { evidence: {
        strength: "heuristic", target: f.side(a), conflicting: f.side(b),
      }});
      addPair("overview", "timing"); addPair("timing", "overview");
      f.warning("hardware", "polarity_conflict", 'Polarity conflict on "full" with authoritative fact [fct-demo]');
      f.warning("visual", "polarity_conflict", 'Polarity conflict on "releases" with authoritative fact [fct-demo]');
      expect(getVerificationSummary(f.db, { project: "demo" }).contradictedCount).toBe(4);
      expect(collectRefreshRequests(f.db, { project: "demo" }).filter(x => x.priority === "high")).toHaveLength(4);
      const result = detectContradictions(f.engine.vdb, { project: "demo", record: true });
      expect(result.findings).toEqual([]);
      expect(result.resolved).toHaveLength(4);
      expect(result.downgraded).toEqual([]);
      expect(getVerificationSummary(f.db, { project: "demo" })).toMatchObject({ contradictedCount: 0, verifiedCount: 0, recentIssues: [] });
      expect(collectRefreshRequests(f.db, { project: "demo" }).filter(x => x.priority === "high")).toEqual([]);
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM verifications").get()).toEqual({ n: 4 });
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM verification_resolutions").get()).toEqual({ n: 4 });
    } finally { await f.close(); }
  });

  it("does not retract findings whose scope or detector comparisons were incomplete", async () => {
    const f = await fixture();
    try {
      await f.note("busy-note", "busy", "Busy note", "Generic documentation.");
      await f.note("capped-note", "busy", "Capped note", Array.from({ length: 34 }, (_, i) => `Service ${i} unpublished.`).join("\n"));
      await f.note("capped-peer", "busy", "Capped peer", "No lifecycle claims.");
      await f.note("foreign-peer", "foreign", "Foreign peer", "No conflict.");
      f.fact("fct-first", "busy", "First data.");
      f.engine.vdb.withTransaction(() => {
        for (let i = 0; i < 500; i++) f.fact(`fct-${i}`, "busy", `Unrelated neutral data ${i}.`);
      });
      const ids = [
        f.warning("busy-note", "polarity_conflict", "Polarity conflict with authoritative fact [fct-first]"),
        f.warning("capped-note", "lifecycle_conflict", "Lifecycle conflict vs note [capped-peer]", { evidence: {
          strength: "heuristic", target: f.side("capped-note"), conflicting: f.side("capped-peer"),
        }}),
        f.warning("busy-note", "polarity_conflict", "Polarity conflict vs note [foreign-peer]"),
        f.warning("busy-note", "polarity_conflict", "Polarity conflict vs note [missing-note]"),
      ];
      expect(detectContradictions(f.engine.vdb, { project: "busy" }).resolved).toEqual([]);
      expect(f.db.prepare("SELECT id FROM unresolved_verifications").all().map(x => x.id)).toEqual(expect.arrayContaining(ids));
    } finally { await f.close(); }
  });

  it("migrates existing databases without discarding history or requiring a data rewrite", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brain-resolution-migration-"));
    const dbPath = path.join(root, "vault.sqlite");
    try {
      const old = new VaultDatabase(dbPath);
      old.db.exec("DROP VIEW unresolved_verifications; DROP TABLE verification_resolutions;");
      old.db.prepare("INSERT INTO verifications(target_type,target_id,status,checked_at) VALUES ('note','legacy','contradicted',?)").run(new Date().toISOString());
      const original = old.db.prepare("SELECT * FROM verifications").all();
      old.close();
      const migrated = new VaultDatabase(dbPath);
      try {
        expect(migrated.db.prepare("SELECT * FROM verifications").all()).toEqual(original);
        expect(migrated.db.prepare("SELECT * FROM unresolved_verifications").all()).toEqual(original);
        expect(migrated.db.prepare("SELECT * FROM verification_resolutions").all()).toEqual([]);
      } finally { migrated.close(); }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
