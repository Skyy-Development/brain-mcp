import type { DatabaseSync } from "node:sqlite";
import type { TelemetrySummary } from "../core/types.js";

export function recordTelemetry(
  db: DatabaseSync,
  entry: {
    tool: string;
    agent?: string;
    tokensServed: number;
    baselineTokens: number;
    latencyMs: number;
    cacheHit?: boolean;
  },
): void {
  try {
    db.prepare(
      `INSERT INTO telemetry (ts, tool, agent, tokens_served, baseline_tokens, latency_ms, cache_hit)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      new Date().toISOString(),
      entry.tool,
      entry.agent ?? "mcp",
      Math.max(0, Math.round(entry.tokensServed)),
      Math.max(0, Math.round(entry.baselineTokens)),
      Math.round(entry.latencyMs * 100) / 100,
      entry.cacheHit ? 1 : 0,
    );
  } catch {
    // Telemetry should never break user operations
  }
}

export function getTelemetrySummary(
  db: DatabaseSync,
  sinceDays = 30,
): TelemetrySummary {
  const cutoff = new Date(Date.now() - sinceDays * 86_400_000).toISOString();

  const agg = db
    .prepare(
      `WITH agg AS (SELECT
         COUNT(*) AS total_calls,
         COALESCE(SUM(tokens_served), 0) AS served,
         COALESCE(SUM(baseline_tokens), 0) AS baseline,
         COALESCE(AVG(latency_ms), 0) AS avg_ms,
         COALESCE(SUM(cache_hit), 0) AS cache_hits
       FROM telemetry
       WHERE ts >= ?)
       SELECT agg.*,
         COALESCE((SELECT latency_ms FROM telemetry WHERE ts >= ?
           ORDER BY latency_ms ASC LIMIT 1
           OFFSET (SELECT CAST(total_calls * 0.95 AS INTEGER) FROM agg)), 0) AS p95_ms
       FROM agg`,
    )
    .get(cutoff, cutoff) as {
    total_calls: number;
    served: number;
    baseline: number;
    avg_ms: number;
    cache_hits: number;
    p95_ms: number;
  };
  // Computing the exact existing percentile within SQLite avoids allocating
  // a JavaScript object for every 30-day telemetry row. Count and percentile
  // also observe one SQL statement's snapshot, even during concurrent writes.
  const p95LatencyMs = agg.p95_ms;

  const totalServed = Number(agg.served ?? 0);
  const totalBaseline = Number(agg.baseline ?? 0);
  const totalSaved = Math.max(0, totalBaseline - totalServed);
  const savingsPercent =
    totalBaseline > 0 ? Math.min(100, (totalSaved / totalBaseline) * 100) : 0;

  return {
    totalCalls: Number(agg.total_calls ?? 0),
    totalServedTokens: totalServed,
    totalBaselineTokens: totalBaseline,
    totalSavedTokens: totalSaved,
    savingsPercent,
    avgLatencyMs: Number(agg.avg_ms ?? 0),
    p95LatencyMs,
    cacheHits304: Number(agg.cache_hits ?? 0),
  };
}
