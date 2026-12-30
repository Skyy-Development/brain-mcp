import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, it, expect } from "vitest";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { VaultEngine } from "../src/store/engine.js";
import { estimateTokens } from "../src/core/tokens.js";

const SHA = "6fced556236a0b704106c8a754a54374c374b186";
const OLD = "0123456789012345678901234567890123456789";
const PROJECT = "context-fixture";
const TASK = "Optimize frame shader timeline and render latency";

async function usingMcp(fn: (engine: VaultEngine, client: Client, root: string) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brain-context-"));
  const engine = new VaultEngine(root);
  engine.init(); engine.config.autoRegenIndex = false;
  const server = createVaultMcpServer(engine);
  const client = new Client({ name: "task-context-fixture", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try { await Promise.all([client.connect(a), server.connect(b)]); await fn(engine, client, root); }
  finally { await client.close(); await server.close(); engine.close(); fs.rmSync(root, { recursive: true, force: true }); }
}

function fixture(engine: VaultEngine) {
  const checkpoint = engine.write({ id: "chk-context-current", title: "Repository and release checkpoint", type: "checkpoint", force: true, project: PROJECT,
    tldr: "Main commit verified; native deployment remains unverified.",
    body: `## Current\nlast_reviewed_main: ${SHA}\nSource published, not yet deployed.\n## Historical\nlast_reviewed_main: ${OLD}\nPrevious deployment.` });
  const note = engine.write({ id: "not-shader-pipeline", title: "Shader timeline and frame render latency", project: PROJECT, force: true,
    tldr: "Keep source timeline stable and preserve exact frame parity while optimizing capture latency.",
    body: "## Context\nCurrent source clock is explicit.\n\n## Shader timeline and render latency\nReuse the frame shader program and avoid duplicate capture copies.\nMaintain exact frame index and payload parity.\nDo not change native GPU quality.\n\n## Other\nUnrelated UI details." });
  const fact = engine.addFact({ project: PROJECT, entity: "Frame parity", fact: "Preserve exact frame and shader timeline output.", sourceNote: note.id });
  return { checkpoint, note, fact: fact.record };
}
function envelope(result: unknown, budget: number): { parsed: Record<string, any>; tokens: number } {
  const response = result as { content?: Array<{ type: string; text?: string }>; structuredContent?: unknown };
  const text = response.content?.[0]?.text ?? "";
  const parsed = JSON.parse(text);
  expect(parsed).toEqual(response.structuredContent);
  const tokens = estimateTokens(text);
  expect(tokens).toBeLessThanOrEqual(budget);
  expect(parsed.tokensServed).toBe(tokens);
  expect(parsed.budget.requestedTokens).toBe(budget);
  return { parsed, tokens };
}

const context = async (client: Client, budget: number, extra: Record<string, unknown> = {}) =>
  envelope(await client.callTool({ name: "vault_context", arguments: { project: PROJECT, task: TASK, budget_tokens: budget, ...extra } }), budget);
const resolve = async (client: Client, args: Record<string, unknown>, budget = 400) =>
  envelope(await client.callTool({ name: "vault_resolve", arguments: { ...args, budget_tokens: budget } }), budget).parsed;

describe("one-call task context and exact resolution", () => {
  it("keeps exact checkpoint, scoped active evidence, relevant section samples, no learning or cross-project leakage", async () => {
    await usingMcp(async (engine, client) => {
      const { checkpoint, note, fact } = fixture(engine);
      const other = engine.write({ id: "not-other-project", title: "Frame shader timeline and optimization", project: "unrelated", force: true, body: "## Current\nOUTSIDE_PROJECT_MARKER." });
      engine.write({ id: "not-draft", title: "Frame shader timeline optimization", project: PROJECT, status: "draft", force: true, body: "## Draft\nDRAFT_ONLY_MARKER." });
      engine.write({ id: "not-old", title: "Frame shader timeline optimization", project: PROJECT, status: "superseded", force: true, body: "## Old\nSUPERSEDED_MARKER." });
      engine.addFact({ entity: "Shader", fact: "GLOBAL_MARKER", project: null });
      engine.addFact({ entity: "Shader", fact: "CROSS_SOURCE_MARKER", project: PROJECT, sourceNote: other.id });
      const snapshot = () => JSON.stringify(engine.vdb.db.prepare("SELECT * FROM synapses ORDER BY note_a,note_b").all());
      const before = snapshot();
      for (const budget of [150, 200, 250, 500, 1000, 1800]) {
        const { parsed } = await context(client, budget);
        expect(parsed.checkpoint).toMatchObject({ id: checkpoint.id, rev: 1, commitSha: SHA });
        expect(JSON.stringify(parsed)).not.toMatch(/OUTSIDE_PROJECT_MARKER|GLOBAL_MARKER|CROSS_SOURCE_MARKER|SUPERSEDED_MARKER|DRAFT_ONLY_MARKER|not-other-project|not-old|not-draft/);
        if (budget === 1800) {
          expect(parsed.notes[0]).toMatchObject({ id: note.id, rev: 1, status: "active", slice: { text: expect.stringContaining("Reuse the frame shader program") } });
          expect(parsed.facts).toEqual(expect.arrayContaining([expect.objectContaining({ id: fact.id, fact: "Preserve exact frame and shader timeline output." })]));
        }
      }
      expect(snapshot()).toBe(before);
      const { parsed: draft } = await context(client, 2400, { include_drafts: true, task: "frame shader timeline optimization" });
      expect(draft.notes.some((n: any) => n.id === "not-draft")).toBe(true);
      const { parsed: missing } = await context(client, 350, { project: "unknown-fixture" });
      expect(missing).toMatchObject({ status: "not_found", reason: "project_not_found" });
      const { parsed: noTask } = await context(client, 900, { task: "zzzzxxxxxqwertyp" });
      expect(noTask.taskMatches).toBe(0);
      expect(noTask.notes).toEqual([]);
    });
  });

  it("never promotes shortened/ambiguous/historical SHA or stale file slices into exact evidence", async () => {
    await usingMcp(async (engine, client, root) => {
      const { checkpoint, note } = fixture(engine);
      fs.appendFileSync(path.join(root, note.path), "\n## Shader timeline\nUNINDEXED_DISK_MARKER\n");
      const stale = (await context(client, 1600)).parsed;
      expect(stale.notes[0].id).toBe(note.id);
      expect(stale.notes[0].slice).toBeUndefined();
      expect(JSON.stringify(stale)).not.toContain("UNINDEXED_DISK_MARKER");
      engine.write({ id: checkpoint.id, title: "Repository and release checkpoint", type: "checkpoint", project: PROJECT, force: true,
        body: `## Current\nlast_reviewed_main: ${SHA}\ncurrent_head: ${OLD}` });
      const ambiguous = (await context(client, 800)).parsed;
      expect(ambiguous.checkpoint).toMatchObject({ id: checkpoint.id, commitEvidence: "ambiguous" });
      expect(ambiguous.checkpoint.commitSha).toBeUndefined();
      engine.write({ id: checkpoint.id, title: "Repository and release checkpoint", type: "checkpoint", project: PROJECT, force: true,
        tldr: `Main ${SHA.slice(0, 7)} verified`, body: `## Current\nlast_reviewed_main: ${SHA.slice(0,7)}\n## Historical\nlast_reviewed_main: ${OLD}` });
      const short = (await context(client, 800)).parsed;
      expect(short.checkpoint).toMatchObject({ commitEvidence: "no_exact_sha" });
      expect(short.checkpoint.commitSha).toBeUndefined();
    });
  });

  it("returns exact cached code references only from a clean provider-index marker at the checkpoint", async () => {
    await usingMcp(async (engine, client) => {
      fixture(engine);
      const repo = "https://github.com/example/context";
      const db = engine.vdb.db;
      db.prepare(`INSERT INTO code_files (repo_root,rel_path,language,content_hash,line_count,indexed_at,content,commit_sha) VALUES (?,?,?,?,?,?,?,?)`)
        .run(repo, "src/shader.ts", "typescript", "a".repeat(64), 1, new Date().toISOString(), "export function renderFrame(){}", SHA);
      db.prepare(`INSERT INTO code_symbols (repo_root,rel_path,name,kind,signature,start_line,end_line) VALUES (?,?,?,?,?,?,?)`)
        .run(repo, "src/shader.ts", "renderFrame", "function", "renderFrame()", 1, 1);
      const opts = { repo_root: repo, symbols: ["renderFrame", "nonexistent"] };
      const unverified = (await context(client, 1800, opts)).parsed;
      expect(unverified.code).toMatchObject({ status: "unavailable", reason: "verified_index_not_at_checkpoint" });
      db.prepare("INSERT INTO meta(key,value) VALUES (?,?)").run(`code_head:${repo}`, SHA);
      db.prepare("INSERT INTO meta(key,value) VALUES (?,?)").run(`code_policy:${repo}`, "json-imports-v1:maxFiles=5000");
      const verified = (await context(client, 1800, opts)).parsed;
      expect(verified.code).toMatchObject({ status: "verified_cached_index", commitSha: SHA,
        items: [{ name: "renderFrame", path: "src/shader.ts", startLine: 1, endLine: 1 }], unresolved: ["nonexistent"] });
      db.prepare("UPDATE code_files SET commit_sha=? WHERE repo_root=?").run(OLD, repo);
      const mixed = (await context(client, 1800, opts)).parsed;
      expect(mixed.code).toMatchObject({ status: "unavailable", reason: "mixed_or_empty_index" });
    });
  });

  it("ranks live-shaped GPU timing evidence ahead of generic Full/release distractors and outdated sections", async () => {
    await usingMcp(async (engine, client) => {
      const { checkpoint } = fixture(engine);
      const note = engine.write({ id: "not-ai-timing", title: "VerseFlow v0.2 acoustic synchronization and GPU scheduling", project: PROJECT, force: true,
        tldr: "Current GPU inference requires CUDA; source lyrics stay unchanged.",
        body: [
          "## Model and controls",
          "### Full GPU synchronization timing release (historical pre-push verification)",
          "OLD_TIMING_GUIDANCE: Full GPU synchronization timing release had shorter word durations and an old benchmark.",
          "### Sustained-vocal release boundaries (current)",
          "CURRENT_TIMING_GUIDANCE: preserve held syllable endings in Full GPU sync timing; do not revert to old short durations.",
        ].join("\n") });
      const current = engine.addFact({ project: PROJECT, entity: "GPU inference timing", fact: "Full v0.2 sync requires CUDA and preserves held-note timing boundaries.", sourceNote: note.id, commitSha: SHA, stage: "tested" }).record;
      const older = engine.addFact({ project: PROJECT, entity: "Historical GPU sync timing", fact: "Full v0.2 synchronization timing used preliminary historical benchmarks.", sourceNote: note.id, commitSha: OLD, stage: "tested" }).record;
      const unrelatedAudio = engine.addFact({ project: PROJECT, entity: "CDN retention", fact: "Source audio export removed; media retention twelve hours.", commitSha: SHA }).record;
      const unrelated = engine.addFact({ project: PROJECT, entity: "CI run", fact: "Weekly manual full regression release passed.", commitSha: SHA }).record;
      const GPUOnly = engine.addFact({ project: PROJECT, entity: "GPU texture rendering", fact: "Full release optimized unrelated viewport composition.", commitSha: SHA }).record;
      // More distractors than the previous 33-fact topical cap, newer than the
      // relevant facts. Write via production API, then set stable timestamps.
      for (let i = 0; i < 40; i++) {
        engine.addFact({ project: PROJECT, entity: `CI check ${i}`, fact: `Full regression release queue entry ${i} finished.`, commitSha: SHA });
      }
      engine.vdb.db.prepare("UPDATE facts SET updated_at='2026-12-30T00:00:00.000Z' WHERE entity LIKE 'CI%'").run();
      engine.vdb.db.prepare("UPDATE facts SET updated_at='2026-12-28T00:00:00.000Z' WHERE id=?").run(current.id);
      const before = JSON.stringify(engine.vdb.db.prepare("SELECT * FROM synapses ORDER BY note_a,note_b").all());
      const task = "Understand latest Full v0.2 release timing and GPU audio synchronization requirements";
      for (const budget of [150, 250, 600, 1400, 2400]) {
        const { parsed } = await context(client, budget, { task });
        expect(parsed.checkpoint).toMatchObject({ id: checkpoint.id, commitSha: SHA });
        const displayedFacts = parsed.facts ?? [];
        expect(displayedFacts.filter((f: any) => f.relevant).map((f: any) => f.id).sort()).toEqual(displayedFacts.filter((f: any) => [current.id, older.id].includes(f.id)).map((f: any) => f.id).sort());
        if (budget >= 600) {
          expect(parsed.facts[0]).toMatchObject({ id: current.id, relevant: true, commitSha: SHA });
          expect(parsed.notes[0]).toMatchObject({ id: note.id, slice: { heading: expect.stringContaining("current"), text: expect.stringContaining("CURRENT_TIMING_GUIDANCE") } });
          expect(parsed.notes[0].slice.historical).toBeUndefined();
          expect(JSON.stringify(parsed.notes)).not.toContain("OLD_TIMING_GUIDANCE");
          expect(displayedFacts.find((f: any) => f.id === unrelatedAudio.id)?.relevant).toBeUndefined();
          expect(displayedFacts.find((f: any) => f.id === unrelated.id)?.relevant).toBeUndefined();
          expect(displayedFacts.find((f: any) => f.id === GPUOnly.id)?.relevant).toBeUndefined();
        }
      }
      const plain = (await context(client, 600, { task: "Understand latest audio synchronization and GPU requirements" })).parsed;
      expect(plain.facts[0].id).toBe(current.id);
      expect(plain.facts.find((f: any) => f.id === unrelatedAudio.id)?.relevant).toBeUndefined();
      expect(plain.facts.find((f: any) => f.id === GPUOnly.id)?.relevant).toBeUndefined();
      const currentFix = (await context(client, 1400, { task: "Fix previously missed Full GPU timing synchronization" })).parsed;
      expect(currentFix.notes[0].slice).toMatchObject({ text: expect.stringContaining("CURRENT_TIMING_GUIDANCE") });
      const historic = (await context(client, 1800, { task: `Show historical Full GPU synchronization timing from ${OLD}` })).parsed;
      expect(historic.facts[0]).toMatchObject({ id: older.id, commitSha: OLD });
      expect(historic.notes[0].slice).toMatchObject({ historical: true, text: expect.stringContaining("OLD_TIMING_GUIDANCE") });
      const broad = (await context(client, 1000, { task: "latest full release" })).parsed;
      expect(broad.facts.every((f: any) => f.relevant !== true)).toBe(true);
      expect(JSON.stringify(engine.vdb.db.prepare("SELECT * FROM synapses ORDER BY note_a,note_b").all())).toBe(before);
    });
  });

  it("fits explicitly requested verified code pointers before generic evidence, retaining exact identities at small budgets", async () => {
    await usingMcp(async (engine, client) => {
      const { checkpoint } = fixture(engine);
      const db = engine.vdb.db;
      const repo = "https://github.com/example/context";
      for (const [file, name, line, hash] of [["src/services/cinematic-director.js", "planDirector", 323, "a".repeat(64)], ["src/routes/director.js", "director", 18, "b".repeat(64)]] as const) {
        db.prepare(`INSERT INTO code_files (repo_root,rel_path,language,content_hash,line_count,indexed_at,content,commit_sha) VALUES (?,?,?,?,?,?,?,?)`)
          .run(repo, file, "javascript", hash, line+5, new Date().toISOString(), `export function ${name}(){}`, SHA);
        db.prepare(`INSERT INTO code_symbols (repo_root,rel_path,name,kind,signature,start_line,end_line) VALUES (?,?,?,?,?,?,?)`)
          .run(repo, file, name, "function", `${name}()`, line, line+2);
      }
      db.prepare("INSERT INTO meta(key,value) VALUES (?,?)").run(`code_head:${repo}`, SHA);
      db.prepare("INSERT INTO meta(key,value) VALUES (?,?)").run(`code_policy:${repo}`, "json-imports-v1:maxFiles=5000");
      const args = { task: TASK + " director", repo_root: repo, symbols: ["planDirector", "director", "unresolved-" + "x".repeat(90)] };
      const low = (await context(client, 150, args)).parsed;
      expect(low.checkpoint).toMatchObject({ id: checkpoint.id, commitSha: SHA });
      const compact = (await context(client, 250, args)).parsed;
      expect(compact.checkpoint).toMatchObject({ id: checkpoint.id, commitSha: SHA });
      expect(compact.code).toMatchObject({ status: "verified_cached_index", repo, commitSha: SHA,
        items: [{ name: "planDirector", path: "src/services/cinematic-director.js", startLine: 323, endLine: 325, contentHash: "a".repeat(64) },
          { name: "director", path: "src/routes/director.js", startLine: 18, endLine: 20, contentHash: "b".repeat(64) }] });
      expect(compact.omitted.code).toBe(3 - compact.code.items.length - (compact.code.unresolved?.length ?? 0));
      console.log(`[TASK_CONTEXT_CODE] 250-token budget: ${compact.code.items.length} verified exact pointers (${compact.omitted.code} requested names omitted for budget).`);
      const ample = (await context(client, 1200, args)).parsed;
      expect(ample.code).toMatchObject({ status: "verified_cached_index", commitSha: SHA, items: [{ name: "planDirector" }, { name: "director" }], unresolved: [args.symbols[2]] });
      expect(ample.omitted.code).toBe(0);
    });
  });

  it("resolves project and exact note identifiers while reporting title ambiguity and respecting scope", async () => {
    await usingMcp(async (engine, client) => {
      engine.write({ id: "not-one", title: "Same title", project: PROJECT, force: true, body: "## Context\nOne." });
      engine.write({ id: "not-two", title: "Same title", project: "different", force: true, body: "## Context\nTwo." });
      engine.write({ id: "not-arch", title: "Archive fixture", project: PROJECT, status: "superseded", force: true, body: "## History\nArchived." });
      expect(await resolve(client, { kind: "project", ref: "Context Fixture" })).toMatchObject({ status: "ok", project: PROJECT });
      expect(await resolve(client, { kind: "project", ref: "absent" })).toMatchObject({ status: "not_found" });
      const amb = await resolve(client, { kind: "note", ref: "SAME TITLE" }, 900);
      expect(amb).toMatchObject({ status: "ambiguous", total: 2, matches: [{ id: "not-one" }, { id: "not-two" }] });
      const scoped = await resolve(client, { kind: "note", ref: "same title", project: PROJECT });
      expect(scoped).toMatchObject({ status: "ok", matchedBy: "title", total: 1, matches: [{ id: "not-one", rev: 1, project: PROJECT }] });
      expect(await resolve(client, { kind: "note", ref: "not-two", project: PROJECT })).toMatchObject({ status: "not_found", total: 0 });
      expect(await resolve(client, { kind: "note", ref: "not-arch" })).toMatchObject({ status: "not_found" });
      expect(await resolve(client, { kind: "note", ref: "not-arch", include_inactive: true })).toMatchObject({ status: "ok", matches: [{ id: "not-arch", status: "superseded" }] });
      const tiny = await resolve(client, { kind: "note", ref: "same title" }, 150);
      expect(tiny).toMatchObject({ status: "ambiguous", total: 2, truncated: true });
    });
  });

  it("keeps metadata and provenance bounded under dense notes, facts and symbol request lists", async () => {
    await usingMcp(async (engine, client) => {
      const { checkpoint } = fixture(engine);
      for (let i = 0; i < 10; i++) {
        const note = engine.write({ id: `not-dense-${i}-` + "a".repeat(60), title: `Shader timeline render latency ${i} ` + "Dense title ".repeat(90), project: PROJECT, force: true,
          tldr: "Shader timeline render latency " + "!".repeat(800), body: "## Shader timeline render latency\n" + "[\"x\"] ".repeat(300) });
        engine.addFact({ project: PROJECT, entity: `Shader constraint ${i}`, fact: "Preserve shader timeline render latency " + "!".repeat(200), sourceNote: note.id });
      }
      for (let budget = 150; budget <= 400; budget += 13) {
        const { parsed } = await context(client, budget, { max_notes: 8, max_facts: 10, repo_root: "https://github.com/example/context", symbols: ["symbol".repeat(20)] });
        expect(parsed.checkpoint).toMatchObject({ id: checkpoint.id, rev: 1, commitSha: SHA });
        expect(parsed.truncated).toBe(true);
      }
    });
  });

  it("measures equivalent checkpoint + search + section workflow vs one task context call", async () => {
    await usingMcp(async (engine, client) => {
      const { checkpoint, note, fact } = fixture(engine);
      const brief = envelope(await client.callTool({ name: "vault_brief", arguments: { project: PROJECT, topic: TASK, learn: false, format: "json", budget_tokens: 800 } }), 800);
      const search = envelope(await client.callTool({ name: "vault_search", arguments: { project: PROJECT, query: TASK, mode: "fts", learn: false, format: "json", max_tokens: 700, depth: "snippets", limit: 3 } }), 700);
      const section = envelope(await client.callTool({ name: "vault_read", arguments: { id: note.id, sections: ["Shader timeline and render latency"], level: "section", learn: false, format: "json", max_tokens: 500 } }), 500);
      const one = await context(client, 900);
      expect(brief.parsed.checkpoint.id).toBe(checkpoint.id);
      expect(JSON.stringify(brief.parsed)).toContain(fact.id);
      expect(JSON.stringify(search.parsed)).toContain(note.id);
      expect(JSON.stringify(section.parsed)).toContain("Reuse the frame shader program");
      expect(one.parsed.checkpoint).toMatchObject({ id: checkpoint.id, commitSha: SHA });
      expect(one.parsed.notes[0]).toMatchObject({ id: note.id, slice: { text: expect.stringContaining("Reuse the frame shader program") } });
      expect(one.parsed.facts.some((f: any) => f.id === fact.id)).toBe(true);
      const before = brief.tokens + search.tokens + section.tokens;
      expect(one.tokens).toBeLessThan(before);
      console.log(`[TASK_CONTEXT_BENCH] 3 calls ${before} estimated envelope tokens -> 1 call ${one.tokens}; ${((1-one.tokens/before)*100).toFixed(1)}% reduction.`);
    });
  });
});
