import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseMarkdownNote } from "../src/core/parser.js";
import { applySecretPolicy, assertInsideVault, SecurityError } from "../src/core/security.js";
import { estimateTokens, truncateToTokenBudget } from "../src/core/tokens.js";
import { ConflictError, DuplicateNoteError, VaultEngine } from "../src/store/engine.js";

const tempDirs: string[] = [];

function makeTempVault(): { root: string; engine: VaultEngine } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-brain-test-"));
  tempDirs.push(root);
  const engine = new VaultEngine(root);
  engine.init();
  return { root, engine };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows temp lock
    }
  }
});

describe("Parser, Tokenizer & Security Trust Boundaries", () => {
  it("parses CRLF markdown, ignores # inside code fences, and extracts nested sections + wikilinks", () => {
    const raw = [
      "---",
      "id: adr-010",
      'title: "Redis Session Store"',
      "type: decision",
      "tags: [Auth, Redis]",
      'tldr: "Store rotating refresh tokens in Redis with 7d TTL."',
      "rev: 2",
      "---",
      "",
      "## Executive Summary",
      "- Uses Redis hashes with family rotation.",
      "- Supersedes [[adr-002]].",
      "",
      "## Architecture",
      "See [[con-replay|Replay Protection]] and ignore `[[inline-code-link]]`.",
      "",
      "```bash",
      "# Not a real heading",
      "# [[not-a-link]]",
      "redis-cli ping",
      "```",
      "",
      "### Failover",
      "Sentinel promotes replica in <5s.",
    ].join("\r\n");

    const parsed = parseMarkdownNote("05_LOGS/decisions/adr-010.md", raw);
    expect(parsed.frontmatter.id).toBe("adr-010");
    expect(parsed.frontmatter.tags).toEqual(["auth", "redis"]);
    expect(parsed.sections.map((s) => s.headingPath)).toEqual([
      "Executive Summary",
      "Architecture",
      "Architecture > Failover",
    ]);
    expect(parsed.links.map((l) => l.targetRef)).toEqual(["adr-002", "con-replay"]);
    expect(parsed.summary).toContain("Redis hashes");
  });

  it("enforces path jail and secret redaction/blocking", () => {
    const root = path.join(os.tmpdir(), "vault-jail-check");
    expect(() => assertInsideVault(root, "../outside.md")).toThrow(SecurityError);
    expect(() => assertInsideVault(root, ".vault/index.db")).toThrow(SecurityError);
    expect(assertInsideVault(root, "01_PROJECTS/demo/note.md")).toContain("01_PROJECTS");

    const leaky = "token=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    expect(() => applySecretPolicy(leaky, "block")).toThrow(SecurityError);
    const redacted = applySecretPolicy(leaky, "redact");
    expect(redacted.redacted).toBe(true);
    expect(redacted.content).toContain("[REDACTED:GITHUB_TOKEN]");
  });

  it("truncates cleanly within token budget", () => {
    const longText = Array.from({ length: 80 }, (_, i) => `- Line ${i}: detailed architectural note about token budgets.`).join("\n");
    const res = truncateToTokenBudget(longText, 90, "read section");
    expect(res.truncated).toBe(true);
    expect(res.keptTokens).toBeLessThanOrEqual(96);
    expect(res.text).toContain("truncated:");
  });
});

describe("VaultEngine Core Lifecycle", () => {
  it("supports L0->L3 progressive reads, 304 delta cache, surgical patches, OCC conflicts, and dedupe", () => {
    const { engine } = makeTempVault();
    try {
      const created = engine.write({
        title: "Auth Token Rotation",
        type: "decision",
        project: "auth-service",
        tags: ["auth", "jwt", "redis"],
        tldr: "Rotate opaque refresh tokens in Redis; 15m stateless access JWT.",
        summary: ["15m access JWT TTL", "Reuse detection revokes entire token family"],
        body: [
          "## Context",
          "Long-lived static refresh tokens create high blast radius on theft.",
          "",
          "## Implementation",
          "Lock per-family mutex before issuing successor token.",
          "",
          "## Rollout",
          "Deploy behind feature flag auth_v2_rotation.",
        ].join("\n"),
      });

      expect(created.created).toBe(true);
      expect(created.rev).toBe(1);

      // Near-duplicate guard catches redundant note creation
      expect(() =>
        engine.write({
          title: "Auth Token Rotation",
          tldr: "Rotate opaque refresh tokens in Redis; 15m stateless access JWT.",
          body: "## Notes\nDuplicate attempt.",
        }),
      ).toThrow(DuplicateNoteError);

      // Progressive disclosure token ladder: L0 < L1 < L3
      const l0 = engine.read({ id: created.id, level: "meta" });
      const l1 = engine.read({ id: created.id, level: "summary" });
      const l2 = engine.read({ id: created.id, level: "section", sections: ["Implementation"] });
      const l3 = engine.read({ id: created.id, level: "full" });

      expect(l0.tokensServed).toBeLessThan(l1.tokensServed);
      expect(l1.content).toContain("SECTIONS (TOC):");
      expect(l2.content).toContain("Lock per-family mutex");
      expect(l2.content).not.toContain("feature flag auth_v2_rotation");
      expect(l3.content).toContain("feature flag auth_v2_rotation");

      // 304 Delta cache check
      const unchanged = engine.read({ id: created.id, ifChangedSinceRev: 1 });
      expect(unchanged.status).toBe("not_modified");
      expect(unchanged.content).toContain("304 UNCHANGED");
      expect(unchanged.tokensServed).toBeLessThan(20);

      // Surgical patch increments rev; stale expectedRev throws ConflictError
      const patched = engine.patch({
        id: created.id,
        op: "append_section",
        target: "Rollout",
        expectedRev: 1,
        content: "- Verified zero token reuse races in staging.",
      });
      expect(patched.rev).toBe(2);

      expect(() =>
        engine.patch({
          id: created.id,
          op: "upsert_section",
          target: "Rollout",
          expectedRev: 1,
          content: "Stale agent overwrite",
        }),
      ).toThrow(ConflictError);

      // Supersede demotes old note from default search
      const replacement = engine.write({
        title: "Passkey Auth Migration",
        type: "decision",
        project: "auth-service",
        tags: ["auth", "passkeys"],
        tldr: "Replace refresh-token password flows with WebAuthn passkeys.",
        body: "## Plan\nAdopt passkeys.",
        force: true,
      });

      engine.patch({
        id: created.id,
        op: "supersede",
        expectedRev: 2,
        supersededBy: replacement.id,
      });

      const searchDefault = engine.search({ query: "refresh tokens", project: "auth-service" });
      expect(searchDefault.hits.some((h) => h.note.id === created.id)).toBe(false);

      const graph = engine.graph({ id: created.id, hops: 1 });
      expect(graph.edges.some((e) => e.relation === "supersedes" && e.targetId === replacement.id)).toBe(true);
    } finally {
      engine.close();
    }
  });

  it("compacts old session checkpoints into a project rollup and archives originals", () => {
    const { root, engine } = makeTempVault();
    try {
      const c1 = engine.write({
        title: "Session 1 Setup",
        type: "checkpoint",
        project: "billing",
        tldr: "Initialized Stripe webhook handler and idempotency table.",
        body: "## Completed\n- Webhook skeleton ready.",
        force: true,
      });
      const c2 = engine.write({
        title: "Session 2 Retries",
        type: "checkpoint",
        project: "billing",
        tldr: "Added exponential retry queue for invoice sync failures.",
        body: "## Completed\n- Retry worker deployed.",
        force: true,
      });

      // Backdate updated_at in frontmatter & index to simulate 20-day-old sessions
      const oldIso = new Date(Date.now() - 20 * 86_400_000).toISOString();
      for (const note of [c1, c2]) {
        const abs = path.join(root, note.path);
        const content = fs.readFileSync(abs, "utf8").replace(/updated: .+/g, `updated: ${oldIso}`);
        fs.writeFileSync(abs, content, "utf8");
      }
      engine.reindex(true);

      const dry = engine.maintain({ action: "compact_sessions", project: "billing", olderThanDays: 14, dryRun: true });
      expect(dry.matchedCount).toBe(2);

      const applied = engine.maintain({ action: "compact_sessions", project: "billing", olderThanDays: 14, dryRun: false });
      expect((applied.archivedIds as string[]).length).toBe(2);

      // Archived checkpoints excluded from default search; rollup is searchable
      const found = engine.search({ query: "Stripe webhook", project: "billing" });
      expect(found.hits.length).toBeGreaterThanOrEqual(1);
      expect(found.hits[0]?.note.id).toBe(applied.rollupId);
      expect(estimateTokens(found.text)).toBeLessThan(300);
    } finally {
      engine.close();
    }
  });
});
