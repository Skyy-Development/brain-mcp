/**
 * Optional retrieval check. Run "pnpm build" then "node scripts/semantic-check.mjs".
 * The first run downloads the configured q8 model (default Xenova/all-MiniLM-L6-v2).
 * Set VAULT_EMBEDDING_MODEL to test another supported feature-extraction model.
 * Transformers.js uses its own file layout inside HF_HUB_CACHE, HF_HOME/hub or
 * TRANSFORMERS_CACHE when provided. Set HF_HUB_OFFLINE=1 to require local files.
 *
 * The vault is temporary. Each of the first ten notes has a target query. The
 * other ten are distractors. Rank 0 means the target was absent from the top 3.
 * This small synthetic sample includes both paraphrases and exact matches.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { env } from "@huggingface/transformers";
import { VaultEngine } from "../dist/index.js";

const cache = process.env.HF_HUB_CACHE ||
  (process.env.HF_HOME && path.join(process.env.HF_HOME, "hub")) ||
  process.env.TRANSFORMERS_CACHE;
if (cache) env.cacheDir = cache;
if (/^(1|true|yes|on)$/i.test(process.env.HF_HUB_OFFLINE ?? "")) {
  env.allowRemoteModels = false;
  if (cache) env.localModelPath = cache;
}
process.env.VAULT_EMBEDDINGS = "onnx";

const corpus = [
  ["Car upkeep", "Change the oil regularly and rotate the tires.", "automobile maintenance"],
  ["Recovering family photos", "Move images from the trash back into the camera roll.", "restore deleted pictures"],
  ["Home energy savings", "Replace old bulbs with LED lamps and insulate windows to reduce utility costs.", "lower electricity bills"],
  ["SQL query optimization", "Use an index to speed up slow database queries.", "speed up SQL queries"],
  ["Sign-in verification", "Require a one-time passcode from a mobile app in addition to the password.", "two factor authentication"],
  ["SQLite WAL", "Enable write-ahead logging to allow concurrent readers.", "SQLite WAL"],
  ["Python virtual environments", "Create a venv for each project to isolate pip dependencies.", "isolate Python dependencies"],
  ["Shipment tracking", "Use the carrier reference number to check the location of a parcel.", "where is my package"],
  ["Web page loading", "Compress static files and cache assets to reduce browser startup latency.", "faster website performance"],
  ["Back pain relief", "Take standing breaks and use a chair with lumbar support.", "back pain"],
  ["Road safety", "Use headlights in heavy rain and maintain a safe following distance."],
  ["Image compression", "Choose JPEG settings to reduce file size for web photos."],
  ["Shopping list", "Bread, fruit, coffee and tea for the office kitchen."],
  ["Overdue invoices", "Send payment reminders at the end of each month."],
  ["Database backup", "Schedule nightly snapshots of production tables."],
  ["Password policy", "Require a long random password or passphrase for each account."],
  ["Fixing merge conflicts", "Combine both sets of edits and stage the resolved file."],
  ["Travel plans", "Reserve a train seat for the trip to Paris."],
  ["HTTP status codes", "Respond to a missing path with 404."],
  ["Workplace exercise", "Plan a lunchtime walk with the team."],
];

const root = mkdtempSync(path.join(tmpdir(), "vault-semantic-check-"));
let engine;
try {
  engine = new VaultEngine(root);
  engine.init();
  engine.config.autoRegenIndex = false;
  const docs = corpus.map(([title, body, query]) => ({
    id: engine.write({ title, body, project: "eval", force: true }).id,
    title,
    query,
  }));
  const synced = await engine.embeddings.syncMissing(engine.vdb);
  assert.ok(synced.embedded >= docs.length, "Missing document embeddings");
  const stats = {};
  for (const mode of ["fts", "semantic", "hybrid"]) stats[mode] = { top1: 0, top3: 0, noHits: 0 };
  const results = [];
  for (const { id, title, query } of docs) {
    if (!query) continue;
    const row = { query, title };
    for (const mode of Object.keys(stats)) {
      const { hits } = await engine.searchHybrid({ query, mode, limit: 3, project: "eval", learn: false });
      const rank = hits.findIndex((hit) => hit.note.id === id) + 1;
      if (mode === "semantic") assert.ok(hits.every((hit) => hit.matchSource === "vec"));
      row[mode] = { rank, top: hits[0]?.note.title ?? null, score: hits[0]?.score ?? null };
      if (rank === 1) stats[mode].top1++;
      if (rank > 0) stats[mode].top3++;
      if (!hits.length) stats[mode].noHits++;
    }
    results.push(row);
  }
  console.log(JSON.stringify({
    model: engine.config.embeddingModel, notes: docs.length, queries: results.length, stats, results,
  }, null, 2));
  assert.ok(stats.semantic.top3 > 0, "No target found by semantic search");
} finally {
  engine?.close();
  rmSync(root, { recursive: true, force: true });
}
