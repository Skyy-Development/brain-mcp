import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaultEngine } from "../src/store/engine.js";
import { spreadActivation } from "../src/store/cognition.js";
import { findNearDuplicateNote, getNotesByIds, listBriefCandidates } from "../src/store/search.js";
import { getTelemetrySummary } from "../src/store/telemetry.js";

describe("retrieval hot-path equivalence and freshness", () => {
  let root: string;
  let engine: VaultEngine;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-fast-retrieval-"));
    engine = new VaultEngine(root);
    engine.config.autoRegenIndex = false;
    engine.init();
  });
  afterEach(() => {
    engine.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("uses the same weighted BM25 top-K and exact match count as the former two-pass SQL, including ties and filters", () => {
    for (let i = 0; i < 80; i++) {
      engine.write({
        id: "rank-fixture-" + i,
        type: i % 8 === 0 ? "decision" : "note",
        title: i % 5 === 0 ? "Epoch cache" : "Cache pattern",
        tldr: "Epoch cache", body: "Epoch cache " + "detail ".repeat(i % 5),
        project: i % 3 === 0 ? "other" : "demo",
        status: i % 7 === 0 ? "superseded" : i % 11 === 0 ? "evergreen" : "active",
        tags: [i % 4 === 0 ? "special" : "default"], force: true,
      });
    }
    const query = '"epoch" AND "cache"';
    const excluded = ["rank-fixture-1", "rank-fixture-2"];
    const db = engine.vdb.db;
    const where = `AND n.id NOT IN ('idx-master','idx-facts')
      AND n.is_archived = 0 AND n.status != 'superseded' AND LOWER(n.project) = ?
      AND n.id IN (SELECT note_id FROM note_tags WHERE tag = ?)
      AND n.id NOT IN (SELECT value FROM json_each(?))`;
    const params = [query, "demo", "default", JSON.stringify(excluded)];
    const legacy = db.prepare(`
      WITH top_hits AS (
        SELECT notes_fts.rowid AS fts_rowid,n.id AS matched_id,
          bm25(notes_fts,0.0,6.0,4.0,4.0,3.0,2.0,1.0) AS bm25_score
        FROM notes_fts JOIN notes n ON n.id=notes_fts.note_id
        WHERE notes_fts MATCH ? ${where}
        ORDER BY bm25_score ASC LIMIT ?
      )
      SELECT n.id,n.status,n.type,n.tldr,th.bm25_score,
        snippet(notes_fts,-1,'[',']','...',18) AS snippet_text
      FROM top_hits th JOIN notes n ON n.id=th.matched_id
      JOIN notes_fts ON notes_fts.rowid=th.fts_rowid
      WHERE notes_fts MATCH ? ORDER BY th.bm25_score ASC
    `).all(...params, 14, query) as Array<{
      id: string; status: string; type: string; bm25_score: number; tldr: string; snippet_text: string;
    }>;
    const expected = legacy.map((r) => {
      let boost = 1;
      if (r.status === "evergreen") boost *= 1.15;
      if (r.type === "decision" || r.type === "project") boost *= 1.1;
      return {
        id: r.id, score: Math.round((Math.abs(r.bm25_score) + 0.1) * boost * 100) / 100,
        snippet: (r.snippet_text || r.tldr).replace(/\s+/g, " ").trim(),
      };
    }).sort((a,b) => b.score - a.score).slice(0,8);
    const count = db.prepare(
      `SELECT count(*) AS total FROM notes_fts JOIN notes n ON n.id=notes_fts.note_id WHERE notes_fts MATCH ? ${where}`,
    ).get(...params) as { total: number };
    const result = engine.search({ query: "epoch cache", project: "DEMO", tags: [" #DEFAULT "], excludeIds: excluded, limit: 8 });
    expect(result.totalMatched).toBe(count.total);
    expect(result.hits.map((h) => ({ id: h.note.id, score: h.score, snippet: h.snippet }))).toEqual(expected);
  });

  it("hydrates current snapshots, retains checkpoint/freshness and never learns on learn:false", () => {
    const cp = engine.write({ id: "fresh-checkpoint", project: "demo", type:"checkpoint", title:"Release checkpoint", tldr:"Commit aaa1111", body:"## Current\nFirst", force:true });
    const target = engine.write({ id: "fresh-cache", project: "demo", title:"Cache state", tldr:"Cache original", body:"## Details\nOld value", force:true });
    engine.write({ id:"foreign-checkpoint", project:"other", type:"checkpoint", title:"Release cache checkpoint", tldr:"Commit bbb2222", body:"Private scope", force:true });
    const before = engine.vdb.db.prepare("SELECT * FROM memory_state ORDER BY note_id").all();
    const beforeSyn = engine.vdb.db.prepare("SELECT * FROM synapses ORDER BY note_a,note_b").all();
    expect(engine.brief({ project:"demo", topic:"cache", learn:false, budgetTokens:1000 }).includedIds).toContain(cp.id);
    expect(engine.vdb.db.prepare("SELECT * FROM memory_state ORDER BY note_id").all()).toEqual(before);
    expect(engine.vdb.db.prepare("SELECT * FROM synapses ORDER BY note_a,note_b").all()).toEqual(beforeSyn);
    engine.patch({ id:cp.id, op:"update_meta", meta:{ tldr:"Commit ccc3333" }, expectedRev:1 });
    engine.patch({ id:target.id, op:"update_meta", meta:{ tldr:"Cache updated", tags:["fresh"] }, expectedRev:1 });
    const records = getNotesByIds(engine.vdb.db, [target.id,target.id,cp.id,"nonexistent"]);
    expect(records.size).toBe(2);
    expect(records.get(target.id)).toMatchObject({ tldr:"Cache updated", rev:2, tags:["fresh"] });
    expect(listBriefCandidates(engine.vdb.db,"demo").map((n) => n.id)).not.toContain("foreign-checkpoint");
    const scoped = engine.brief({ project:"demo", topic:"cache", budgetTokens:1000, learn:false });
    expect(scoped.checkpoint).toMatchObject({ id:cp.id, rev:2, commitSha:"ccc3333" });
    expect(scoped.text).toContain("Cache updated");
    expect(scoped.text).not.toContain("foreign-checkpoint");
  });

  it("retains two-hop activation scores, edge caps, scope and strongest path provenance", () => {
    for (const n of ["a","b","c","d","other","hidden"]) {
      engine.write({ id:"perf-"+n, title:"Perf "+n, tldr:"Info "+n, body:"Text", project:n === "other" ? "other" : "demo", status:n === "hidden" ? "superseded" : "active", force:true });
    }
    const db = engine.vdb.db;
    db.exec("DELETE FROM links; DELETE FROM synapses; DELETE FROM memory_state;");
    for (const [a,b] of [["a","b"],["c","a"],["a","other"],["b","d"],["d","b"],["a","hidden"]] as const)
      db.prepare("INSERT INTO links(source_id,target_ref,target_id,relation) VALUES(?,?,?,?)").run("perf-"+a,"perf-"+b,"perf-"+b,"references");
    for (const [a,b,w] of [["a","b",1],["a","d",2],["c","d",.75]] as const)
      db.prepare("INSERT INTO synapses(note_a,note_b,weight,co_activations,last_fired_at,promoted) VALUES(?,?,?,?,?,0)").run("perf-"+a,"perf-"+b,w,3,"2026-01-01");
    db.prepare("INSERT INTO memory_state(note_id,access_count,stability_days,retention,memory_tier,cluster_id,last_accessed_at) VALUES(?,1,7,.4,'dormant','demo','2026-01-01')").run("perf-b");
    const compact = (opts: Parameters<typeof spreadActivation>[2]) => spreadActivation(db,["perf-a"],opts).map((r) => [r.noteId,r.activation,r.hop,r.via,r.tier]);
    expect(compact({ project:"demo",hops:1,maxEdgesVisited:2 })).toEqual([
      ["perf-b",.369,1,"link:references","dormant"], ["perf-c",.353,1,"backlink:references","working"],
    ]);
    const two = [
      ["perf-b",.839,1,"link:references","dormant"], ["perf-d",.743,1,"synapse(w:0.75,×3)","working"], ["perf-c",.353,1,"backlink:references","working"],
    ];
    expect(compact({ project:"demo",hops:2,maxEdgesVisited:12 })).toEqual(two);
    expect(compact({ hops:2,maxEdgesVisited:12 })).toEqual(two);
    expect(compact({ project:"demo",hops:2,allowCrossProject:true,maxEdgesVisited:12 })).toEqual([
      ["perf-d",.743,1,"synapse(w:0.75,×3)","working"],["perf-b",.642,1,"synapse(w:1.00,×3)","dormant"],["perf-other",.461,1,"link:references","working"],["perf-c",.353,1,"backlink:references","working"],
    ]);
  });

  it("keeps duplicate similarity and exclusion semantics without hydrating unused notes", () => {
    const record = engine.write({ title:"Cache retry policy", tldr:"Adaptive retry interval", body:"Policy", force:true });
    engine.write({ title:"Completely different event", tldr:"Unrelated", body:"Details", force:true });
    const match = findNearDuplicateNote(engine.vdb.db,"Cache retry policy","Adaptive retry interval",0.9);
    expect(match?.note.id).toBe(record.id);
    expect(match?.similarity).toBe(1);
    expect(findNearDuplicateNote(engine.vdb.db,"Cache retry policy","Adaptive retry interval",0.9,record.id)).toBeNull();
  });

  it("computes the exact original percentile without returning all latency rows to JavaScript", () => {
    const db = engine.vdb.db;
    db.exec("DELETE FROM telemetry;");
    expect(getTelemetrySummary(db).p95LatencyMs).toBe(0);
    const now = new Date().toISOString();
    const latencies = Array.from({length:317},(_,i) => (i*37)%109);
    const stmt = db.prepare("INSERT INTO telemetry(ts,tool,tokens_served,baseline_tokens,latency_ms,cache_hit) VALUES(?, 'test', 2, 20, ?, 0)");
    for (const v of latencies) stmt.run(now,v);
    stmt.run("2000-01-01T00:00:00.000Z", 999999);
    latencies.sort((a,b) => a-b);
    expect(getTelemetrySummary(db)).toMatchObject({
      totalCalls:latencies.length, totalServedTokens:latencies.length*2,
      p95LatencyMs:latencies[Math.floor(latencies.length*.95)],
    });
  });
});
