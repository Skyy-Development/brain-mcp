/**
 * Deterministic, disposable-vault before/after profile.
 * Run after building both revisions:
 *   node scripts/retrieval-profile.mjs /path/to/old/dist/index.js /path/to/new/dist/index.js
 *
 * Reports local engine timings (including telemetry), not remote MCP/model
 * latency or billing. Alternates measurement order on the same immutable
 * note set and checks exact retrieval/activation results before timing.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
const [baselinePath, candidatePath] = process.argv.slice(2);
if (!baselinePath || !candidatePath) throw new Error("Provide bundled baseline and candidate engine modules.");
const baseline = await import(pathToFileURL(path.resolve(baselinePath)).href);
const candidate = await import(pathToFileURL(path.resolve(candidatePath)).href);
const domains = ["auth", "billing", "search", "infra", "frontend"];
const sizes = (process.env.VAULT_PROFILE_SIZES ?? "250,1200").split(",").map(Number);
const rounds = Number(process.env.VAULT_PROFILE_ROUNDS ?? 40);
const filler = Array.from({ length: 22 }, (_, j) =>
  `- Detail point ${j}: Documenting concrete edge-case behavior, retry backoff limits, telemetry spans, and rollback invariants for service resilience.`,
).join("\n");
function stats(samples) {
  const values = [...samples].sort((a, b) => a - b);
  return {
    p50: +values[Math.floor(values.length * 0.5)].toFixed(3),
    p95: +values[Math.min(values.length - 1, Math.floor(values.length * 0.95))].toFixed(3),
  };
}
function projectQuery(i) {
  const project = domains[i % domains.length];
  const queries = ["epoch cache invalidation", "monotonic epoch counter", "cache", "rollback invariants"];
  return { query: queries[i % queries.length], project, limit: 8, maxTokens: 700 };
}
function noteId(i) {
  const type = i % 10 === 0 ? "decision" : i % 7 === 0 ? "checkpoint" : "concept";
  return `${type.slice(0, 3)}-${domains[i % domains.length]}-${String(i).padStart(3, "0")}`;
}
function seed(engine, count, connected) {
  engine.config.autoRegenIndex = false;
  engine.init();
  for (let i = 0; i < count; i++) {
    const project = domains[i % domains.length];
    const type = i % 10 === 0 ? "decision" : i % 7 === 0 ? "checkpoint" : "concept";
    const links = connected && i >= 5
      ? [`See [[${noteId(i - 5)}]] for prior system context.`]
      : [];
    engine.write({
      id: noteId(i),
      title: `${project.toUpperCase()} Pattern ${i} Cache Invalidation`,
      type, project, tags: [project, "cache", `tier-${i % 4}`],
      tldr: `Pattern ${i} keeps ${project} cache coherent via versioned epoch keys.`,
      summary: [
        `Epoch key invalidation prevents stale reads in ${project}.`,
        "Bounded memory footprint with deterministic TTL.",
      ],
      body: ["## Context", filler, "", "## Implementation",
        `Use key prefix \`${project}:v${i}\` with monotonic epoch counter.`,
        ...links, "", "## Benchmarks", filler].join("\n"),
      force: true,
    });
  }
  if (!connected) return;
  // A populated, sparse learned graph fixture; no user or production data.
  const now = "2026-01-01T00:00:00.000Z";
  const db = engine.vdb.db;
  // The write path itself learns links; replace those fixture-only links
  // with a deterministic sparse graph for reproducible paired measurements.
  db.exec("DELETE FROM synapses");
  const synapse = db.prepare("INSERT INTO synapses(note_a,note_b,weight,co_activations,last_fired_at,promoted) VALUES(?,?,?,?,?,0)");
  const state = db.prepare("INSERT INTO memory_state(note_id,access_count,stability_days,retention,memory_tier,cluster_id,last_accessed_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(note_id) DO UPDATE SET retention=excluded.retention,memory_tier=excluded.memory_tier");
  for (let i = 0; i < count; i++) {
    state.run(noteId(i), 4, 17, 0.6 + (i % 5) * 0.08, i % 3 === 0 ? "long_term" : "working", domains[i % domains.length], now);
    if (i >= 5) {
      const [a,b] = [noteId(i), noteId(i - 5)].sort();
      synapse.run(a,b,0.3 + (i % 11) * 0.15, 2, now);
    }
  }
}
function compareSearch(a, b) {
  assert.equal(a.totalMatched, b.totalMatched);
  assert.deepEqual(a.hits.map(({ note, score, snippet, matchSource }) => [note.id, score, snippet, matchSource]),
    b.hits.map(({ note, score, snippet, matchSource }) => [note.id, score, snippet, matchSource]));
  assert.equal(a.tokensServed, b.tokensServed);
}
async function measure(label, leftFn, rightFn, count = rounds) {
  const left = [], right = [];
  for (let i = -4; i < count; i++) {
    const order = i % 2 === 0 ? [[leftFn, left], [rightFn, right]] : [[rightFn, right], [leftFn, left]];
    for (const [fn, samples] of order) {
      const start = performance.now();
      await fn(Math.max(0, i));
      if (i >= 0) samples.push(performance.now() - start);
    }
  }
  const old = stats(left), updated = stats(right);
  return { label, callsPerVersion: count, beforeMs: old, afterMs: updated,
    medianLatencyChangePct: +((updated.p50 - old.p50) / old.p50 * 100).toFixed(1) };
}
const results = [];
for (const count of sizes) {
  if (!Number.isInteger(count) || count < 10 || count > 10000) throw new Error("Unsafe fixture size.");
  const connected = count > 250;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-retrieval-profile-"));
  const old = new baseline.VaultEngine(root);
  let updated;
  try {
    seed(old, count, connected);
    updated = new candidate.VaultEngine(root);
    for (let i = 0; i < 10; i++) {
      const q = projectQuery(i);
      compareSearch(old.search(q), updated.search(q));
      if (connected) compareSearch(
        await old.searchHybrid({ ...q, mode: "hybrid", learn: false }),
        await updated.searchHybrid({ ...q, mode: "hybrid", learn: false }),
      );
      const request = { project: q.project, topic: "cache", budgetTokens: 750, learn: false };
      const a = old.brief(request), b = updated.brief(request);
      assert.deepEqual(a.includedIds, b.includedIds);
      assert.deepEqual(a.checkpoint, b.checkpoint);
      assert.equal(a.text, b.text);
      if (connected) {
        const ids = [noteId(i + 5), noteId(i + 10)];
        for (const cap of [10, 250]) for (const hops of [1, 2]) {
          const opts = { project: q.project, maxEdgesVisited: cap, hops };
          assert.deepEqual(baseline.spreadActivation(old.vdb.db, ids, opts), candidate.spreadActivation(updated.vdb.db, ids, opts));
        }
      }
    }
    const rows = [];
    // Same 40-query task shape as token-bench.test.ts.
    rows.push(await measure("FTS", i => old.search(projectQuery(i)), i => updated.search(projectQuery(i))));
    rows.push(await measure("Brief (learn:false)", i => old.brief({ project: domains[i % 5], topic: "cache", budgetTokens: 750, learn:false }),
      i => updated.brief({ project: domains[i % 5], topic: "cache", budgetTokens: 750, learn:false })));
    if (connected) {
      rows.push(await measure("Hybrid", i => old.searchHybrid({ ...projectQuery(i), mode:"hybrid", learn:false }),
        i => updated.searchHybrid({ ...projectQuery(i), mode:"hybrid", learn:false })));
      rows.push(await measure("Spread activation", i => baseline.spreadActivation(old.vdb.db, [noteId(i + 5)], { hops: 2 }),
        i => candidate.spreadActivation(updated.vdb.db, [noteId(i + 5)], { hops: 2 })));
    }
    // Close the common vault and clone it for the default-learning comparison:
    // each version sees the same initial persisted memory state and receives the
    // same sequence, without changing its counterpart's synapses. Keep calls
    // below auto-consolidation's periodic trigger during this synchronous profile.
    updated.close(); updated = undefined;
    old.close();
    const learningRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vault-learning-profile-"));
    const leftRoot = path.join(learningRoot, "baseline"), rightRoot = path.join(learningRoot, "candidate");
    fs.cpSync(root, leftRoot, { recursive:true }); fs.cpSync(root, rightRoot, { recursive:true });
    const learnA = new baseline.VaultEngine(leftRoot), learnB = new candidate.VaultEngine(rightRoot);
    try {
      rows.push(await measure("Brief (default learning)", i => learnA.brief({ project:domains[i % 5], topic:"cache", budgetTokens:750 }),
        i => learnB.brief({ project:domains[i % 5], topic:"cache", budgetTokens:750 }), 12));
    } finally { learnA.close(); learnB.close(); fs.rmSync(learningRoot, {recursive:true,force:true}); }
    const report = { notes:count, explicitSparseGraph:connected, parity:"passed", operations: rows };
    results.push(report);
    console.log(JSON.stringify(report, null, 2));
  } finally {
    try { updated?.close(); } catch {}
    try { old.close(); } catch {}
    fs.rmSync(root,{recursive:true,force:true});
  }
}
console.log("JSON_RESULT " + JSON.stringify(results));
