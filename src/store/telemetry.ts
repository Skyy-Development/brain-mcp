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
      `SELECT
         COUNT(*) AS total_calls,
         COALESCE(SUM(tokens_served), 0) AS served,
         COALESCE(SUM(baseline_tokens), 0) AS baseline,
         COALESCE(AVG(latency_ms), 0) AS avg_ms,
         COALESCE(SUM(cache_hit), 0) AS cache_hits
       FROM telemetry
       WHERE ts >= ?`,
    )
    .get(cutoff) as {
    total_calls: number;
    served: number;
    baseline: number;
    avg_ms: number;
    cache_hits: number;
  };

  const latencies = (
    db
      .prepare(
        `SELECT latency_ms FROM telemetry WHERE ts >= ? ORDER BY latency_ms ASC`,
      )
      .all(cutoff) as Array<{ latency_ms: number }>
  ).map((r) => r.latency_ms);

  const p95Idx =
    latencies.length > 0 ? Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95)) : 0;
  const p95LatencyMs = latencies[p95Idx] ?? 0;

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
