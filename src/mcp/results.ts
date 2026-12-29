import { estimateTokens, truncateToTokenBudget } from "../core/tokens.js";
import type { NoteRecord } from "../core/types.js";
import type { VaultEngine } from "../store/engine.js";
import type { ToolTextResult } from "./tools/shared.js";

export function errorInfo(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  const code = err instanceof Error && "code" in err ? String(err.code) : "TOOL_ERROR";
  return {
    code,
    message,
    ...(err instanceof Error && "currentRev" in err ? { currentRev: err.currentRev } : {}),
  };
}

export function noteSource(note: NoteRecord) {
  return { id: note.id, path: note.path, rev: note.rev, contentHash: note.contentHash };
}

export type StopReason =
  | "complete"
  | "token_budget_exhausted"
  | "token_budget_truncated"
  | "limit_reached"
  | "not_modified"
  | "no_match"
  | "error"
  | "partial_error"
  | "partial_no_match";

type ReadOptions = Omit<Parameters<VaultEngine["read"]>[0], "id"> & {
  knownRevs?: Map<string, number> | Record<string, number>;
};

// Both single and batch reads use the same options and typed item format.
// Budget is allocated sequentially so batch reads yield usable slices or explicit omissions.
export function readNotes(engine: VaultEngine, targets: string[], opts: ReadOptions): ToolTextResult {
  if (!targets.length) throw new Error("Provide id or ids[] to vault_read.");
  if (opts.lineRange && opts.lineRange[0] > opts.lineRange[1]) {
    throw new Error("line_range must be ordered from first to last line.");
  }
  const { knownRevs, ...readOpts } = opts;
  const knownRevsMap = knownRevs instanceof Map
    ? knownRevs
    : knownRevs
      ? new Map(Object.entries(knownRevs))
      : undefined;

  const separator = "\n\n---\n\n";
  const sepTokens = estimateTokens(separator);
  const budget = readOpts.maxTokens ?? (targets.length > 1 ? 1400 : engine.config.defaultReadTokens);

  let usedTokens = 0;
  const renderedParts: string[] = [];
  const omittedIds: string[] = [];
  const items: Array<Record<string, unknown>> = [];

  for (let i = 0; i < targets.length; i++) {
    const requestedId = targets[i]!;
    const expectedRev = knownRevsMap?.get(requestedId) ?? readOpts.ifChangedSinceRev;
    const remaining = budget - usedTokens - (renderedParts.length > 0 ? sepTokens : 0);
    const remainingCount = targets.length - i;

    if (remaining < 32 && (expectedRev === undefined || remaining < 14)) {
      omittedIds.push(requestedId);
      items.push({
        requestedId,
        ...(expectedRev !== undefined ? { requestedRev: expectedRev } : {}),
        status: "omitted",
        stopReason: "token_budget_exhausted" satisfies StopReason,
        tokensServed: 0,
        truncated: true,
      });
      continue;
    }

    const itemCap = Math.min(remaining, Math.max(48, Math.floor(remaining / remainingCount)));
    try {
      const result = engine.read({
        ...readOpts,
        id: requestedId,
        maxTokens: itemCap,
        ifChangedSinceRev: expectedRev,
      });
      let content = result.content;
      let truncated = result.truncated;
      if (estimateTokens(content) > remaining) {
        content = truncateToTokenBudget(content, remaining).text;
        truncated = true;
      }
      const contentTokens = estimateTokens(content);
      if (renderedParts.length > 0) usedTokens += sepTokens;
      usedTokens += contentTokens;
      renderedParts.push(content);
      const itemStopReason: StopReason =
        result.status === "not_modified"
          ? "not_modified"
          : result.status === "not_found"
            ? "no_match"
            : result.status === "partial"
              ? "partial_no_match"
              : truncated
            ? "token_budget_truncated"
            : "complete";
      items.push({
        requestedId,
        ...(expectedRev !== undefined ? { requestedRev: expectedRev } : {}),
        ...(result.revisionMismatch ? { revisionMismatch: true } : {}),
        status: result.status,
        stopReason: itemStopReason,
        ...(result.notFoundReason ? { notFoundReason: result.notFoundReason } : {}),
        ...(result.missingSections ? { missingSections: result.missingSections } : {}),
        provenance: noteSource(result.note),
        level: result.level,
        content,
        truncated,
        tokensServed: contentTokens,
      });
    } catch (err) {
      const error = errorInfo(err);
      const bounded = truncateToTokenBudget(`[${requestedId}] ERROR: ${error.message}`, itemCap);
      const clamped = estimateTokens(bounded.text) > remaining
        ? truncateToTokenBudget(bounded.text, remaining)
        : bounded;
      if (renderedParts.length > 0) usedTokens += sepTokens;
      usedTokens += clamped.keptTokens;
      renderedParts.push(clamped.text);
      items.push({
        requestedId,
        ...(expectedRev !== undefined ? { requestedRev: expectedRev } : {}),
        status: "error",
        stopReason: "error" satisfies StopReason,
        error,
        content: clamped.text,
        truncated: bounded.truncated || clamped.truncated,
        tokensServed: clamped.keptTokens,
      });
    }
  }

  let combined = renderedParts.join(separator);
  if (omittedIds.length > 0) {
    const omittedLine = `OMITTED (token_budget_exhausted): ${omittedIds.join(", ")}`;
    const withOmitted = combined ? `${combined}\n\n${omittedLine}` : omittedLine;
    if (estimateTokens(withOmitted) <= budget) {
      combined = withOmitted;
    }
  }
  const output = truncateToTokenBudget(combined, budget);

  const errors = items.filter((item) => item.status === "error");
  const isError = errors.length === items.length;
  const allNotModified = items.every((item) => item.status === "not_modified");
  const allNotFound = items.every((item) => item.status === "not_found");
  const anyNoMatch = items.some((item) => item.status === "not_found" || item.status === "partial");
  const anyTruncated = output.truncated || items.some((item) => item.truncated === true);

  const status = isError
    ? "error"
    : allNotFound
      ? "not_found"
      : errors.length > 0 || omittedIds.length > 0 || anyNoMatch
        ? "partial"
        : allNotModified
          ? "not_modified"
          : "ok";

  const stopReason: StopReason = isError
    ? "error"
    : omittedIds.length > 0
      ? "token_budget_exhausted"
      : errors.length > 0
        ? "partial_error"
        : allNotModified
          ? "not_modified"
          : allNotFound
            ? "no_match"
            : anyNoMatch
              ? "partial_no_match"
              : anyTruncated
                ? "token_budget_truncated"
                : "complete";

  const servedTokens = output.keptTokens;
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text", text: output.text }],
    structuredContent: {
      status,
      stopReason,
      omittedIds,
      budget: {
        requestedTokens: budget,
        servedTokens,
        remainingTokens: Math.max(0, budget - servedTokens),
      },
      items,
      ...(isError && items.length === 1 ? { error: items[0]!.error } : {}),
      truncated: anyTruncated,
      tokensServed: servedTokens,
    },
  };
}

type JsonRecord = Record<string, unknown>;

/** Fit the complete serialized JSON envelope, not just its embedded prose.
 * The text fallback and structuredContent use the same fitted object. This
 * budgets one representation; MCP clients decide how they consume either.
 */
export function fitJsonToBudget(payload: JsonRecord, budget: number): string {
  const hasText = typeof payload.text === "string";
  const original = structuredClone(payload);
  const originalStatus = payload.status;

  // Reserve the maximum possible counter width while checking candidates.
  // Final counters are reconciled against the actual serialized envelope.
  function syncBudget(value: JsonRecord, served: number): string {
    value.tokensServed = served;
    value.budget = {
      requestedTokens: budget,
      servedTokens: served,
      remainingTokens: Math.max(0, budget - served),
    };
    return JSON.stringify(value);
  }
  function fits(value: JsonRecord): boolean {
    // All candidate checks include both budget counters and their punctuation.
    // The correction at finalize handles a digit-width transition exactly.
    return estimateTokens(syncBudget(value, budget)) <= budget;
  }
  function finalize(value: JsonRecord): string | undefined {
    let count = budget;
    for (let i = 0; i < 12; i++) {
      const raw = syncBudget(value, count);
      const measured = estimateTokens(raw);
      if (count === measured && measured <= budget) {
        for (const key of Object.keys(payload)) delete payload[key];
        Object.assign(payload, value);
        return raw;
      }
      count = measured;
    }
    // A counter-width oscillation is possible at decimal boundaries. Only
    // return this conservative upper bound when it still covers the payload.
    count = Math.max(count, estimateTokens(syncBudget(value, count)));
    const raw = syncBudget(value, count);
    if (estimateTokens(raw) <= count && count <= budget) {
      for (const key of Object.keys(payload)) delete payload[key];
      Object.assign(payload, value);
      return raw;
    }
    return undefined;
  }
  if (fits(original)) {
    const raw = finalize(original);
    if (raw !== undefined) return raw;
  }

  function markTruncated(value: JsonRecord, exhausted = false): void {
    value.truncated = true;
    if (value.stopReason === "complete" || value.stopReason === "limit_reached" || value.stopReason === undefined) {
      value.stopReason = exhausted ? "token_budget_exhausted" : "token_budget_truncated";
    } else if (exhausted && value.stopReason === "token_budget_truncated") {
      value.stopReason = "token_budget_exhausted";
    }
  }

  // Retain a count if a caller supplied too many/huge ids to enumerate in the
  // requested budget. Never silently report a partial enumeration as complete.
  function setOmissions(value: JsonRecord, ids: string[], cap = ids.length): void {
    value.omittedIds = ids.slice(0, cap);
    if (cap < ids.length) {
      value.omittedCount = ids.length;
      value.omittedIdsTruncated = true;
    } else {
      delete value.omittedCount;
      delete value.omittedIdsTruncated;
    }
  }
  const strings = (value: unknown) => Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string")
    : [];

  // Briefs: preserve the newest checkpoint in structured form before spending
  // budget on prose, ordinary facts, or potentially long omission lists.
  if (hasText && Array.isArray(original.includedIds)) {
    const allIds = [...new Set([...strings(original.includedIds), ...strings(original.omittedIds)])];
    const checkpoint = original.checkpoint as { id?: string } | undefined;
    const fullText = original.text as string;
    const facts = Array.isArray(original.facts) ? original.facts as JsonRecord[] : [];
    const makeCandidate = (textBudget: number, omissionCap: number): JsonRecord => {
      const value = structuredClone(original);
      const bounded = textBudget > 0 ? truncateToTokenBudget(fullText, textBudget).text : "";
      value.text = bounded;
      value.includedIds = allIds.filter((id) => id === checkpoint?.id || bounded.includes(`[${id}]`));
      const omitted = allIds.filter((id) => !(value.includedIds as string[]).includes(id));
      setOmissions(value, omitted, omissionCap);
      value.facts = facts.filter((f) => typeof f.id === "string" && bounded.includes(`[${f.id}]`));
      if (originalStatus === "ok" && (value.includedIds as string[]).length === 0 && (value.facts as JsonRecord[]).length === 0) {
        value.status = "partial";
      }
      markTruncated(value, omitted.length > 0);
      return value;
    };

    // Full id lists when feasible; only shorten them if even the minimal
    // brief cannot fit. Favor a little human-readable context over a giant
    // omission list when the budget is especially small.
    const caps = [...new Set([allIds.length, Math.min(3, allIds.length), Math.min(1, allIds.length), 0])];
    let best: JsonRecord | undefined;
    let bestTextTokens = -1;
    for (const cap of caps) {
      let candidate = makeCandidate(0, cap);
      if (!fits(candidate)) continue;
      let lo = 0;
      let hi = estimateTokens(fullText);
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const attempt = makeCandidate(mid, cap);
        if (fits(attempt)) {
          lo = mid;
          candidate = attempt;
        } else {
          hi = mid - 1;
        }
      }
      const kept = estimateTokens(String(candidate.text));
      if (kept > bestTextTokens) {
        bestTextTokens = kept;
        best = candidate;
      }
      // A useful text slice and complete omitted list need no further reduction.
      if (kept >= 80 && cap === allIds.length) break;
    }
    if (best) {
      const raw = finalize(best);
      if (raw !== undefined) return raw;
    }
  }

  // Batch reads: remove already-omitted placeholders, trim content at the tail,
  // then drop explicit tail items if their metadata alone will not fit.
  const value = structuredClone(original);
  if (Array.isArray(value.items)) {
    const allItems = value.items as JsonRecord[];
    const omittedIds = [...new Set([
      ...strings(value.omittedIds),
      ...allItems.filter((item) => item.status === "omitted").flatMap((item) => typeof item.requestedId === "string" ? [item.requestedId] : []),
    ])];
    const items = allItems.filter((item) => item.status !== "omitted");
    value.items = items;
    setOmissions(value, omittedIds);
    markTruncated(value, omittedIds.length > 0);
    for (let i = items.length - 1; i >= 0 && !fits(value); i--) {
      const item = items[i]!;
      const content = typeof item.content === "string" ? item.content : "";
      if (content) {
        item.truncated = true;
        if (item.stopReason === "complete") item.stopReason = "token_budget_truncated";
        let lo = 0;
        let hi = estimateTokens(content);
        // Keep status and provenance even when the prose must go.
        item.content = "";
        item.tokensServed = 0;
        let kept = "";
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          const candidate = truncateToTokenBudget(content, mid).text;
          item.content = candidate;
          item.tokensServed = estimateTokens(candidate);
          if (fits(value)) { lo = mid; kept = candidate; }
          else hi = mid - 1;
        }
        item.content = kept;
        item.tokensServed = estimateTokens(kept);
      }
      if (!fits(value)) {
        // Narrow optional diagnostic metadata before sacrificing this result.
        if (item.error && typeof item.error === "object") {
          const error = item.error as JsonRecord;
          if (typeof error.message === "string") error.message = truncateToTokenBudget(error.message, 24).text;
        }
        if (Array.isArray(item.missingSections)) {
          item.missingSectionCount = item.missingSections.length;
          delete item.missingSections;
          item.truncated = true;
        }
      }
      if (!fits(value) && items.length > 1) {
        const [removed] = items.splice(i, 1);
        if (typeof removed?.requestedId === "string" && !omittedIds.includes(removed.requestedId)) {
          omittedIds.unshift(removed.requestedId);
        }
        setOmissions(value, omittedIds);
        value.status = originalStatus === "error" ? "error" : "partial";
        markTruncated(value, true);
      }
    }
    if (!fits(value) && items.length === 1) {
      // Retain the identity/revision and typed status if the full provenance
      // descriptor and long path/hash cannot fit a tiny JSON budget.
      const item = items[0]!;
      if (item.provenance && typeof item.provenance === "object") {
        const { id, rev } = item.provenance as JsonRecord;
        item.provenance = { id, rev };
        item.truncated = true;
      }
      if (item.error && typeof item.error === "object") {
        item.error = { code: (item.error as JsonRecord).code };
      }
    }
    if (omittedIds.length > 0 && !fits(value)) {
      for (const cap of [3, 1, 0]) {
        setOmissions(value, omittedIds, Math.min(cap, omittedIds.length));
        if (fits(value)) break;
      }
    }
  }

  if (Array.isArray(value.hits) && !fits(value)) {
    const hits = value.hits as JsonRecord[];
    markTruncated(value);
    // Snippets are expendable before identities and relevance scores.
    for (let i = hits.length - 1; i >= 0 && !fits(value); i--) delete hits[i]!.snippet;
    while (hits.length > 0 && !fits(value)) {
      hits.pop();
      value.hasMore = true;
    }
    if (hits.length === 0 && Number(value.totalMatched) > 0) markTruncated(value, true);
  }
  if (fits(value)) {
    const raw = finalize(value);
    if (raw !== undefined) return raw;
  }

  // Last resort for extreme user-controlled lengths (very long IDs, error
  // messages, or lists). Preserve a small typed envelope, never emit invalid
  // JSON or quietly exceed the budget. The omitted count signals data loss.
  const omittedIds = [...new Set([
    ...strings(original.omittedIds),
    ...strings(original.includedIds).filter((id) => id !== (original.checkpoint as JsonRecord | undefined)?.id),
    ...(Array.isArray(original.items) ? (original.items as JsonRecord[]).flatMap((item) => typeof item.requestedId === "string" ? [item.requestedId] : []) : []),
  ])];
  const minimal: JsonRecord = {
    status: originalStatus === "error" || originalStatus === "not_found" || originalStatus === "no_match"
      ? originalStatus : "partial",
    provenance: original.provenance,
    truncated: true,
    stopReason: originalStatus === "error" ? "error" : originalStatus === "not_found" || originalStatus === "no_match" ? "no_match" : "token_budget_exhausted",
    ...(hasText ? { text: "" } : {}),
    ...(original.checkpoint ? { checkpoint: original.checkpoint, includedIds: [(original.checkpoint as JsonRecord).id] } : {}),
    ...(Array.isArray(original.items) ? { items: [] } : {}),
    ...(Array.isArray(original.hits) ? { hits: [], totalMatched: original.totalMatched, hasMore: Number(original.totalMatched) > 0 } : {}),
    ...(original.error && typeof original.error === "object" ? { error: { code: (original.error as JsonRecord).code } } : {}),
  };
  if (omittedIds.length || Array.isArray(original.omittedIds)) setOmissions(minimal, omittedIds, 0);
  if (!fits(minimal) && original.checkpoint) {
    // Only pathological, oversized checkpoint IDs should reach this path.
    delete minimal.checkpoint;
    delete minimal.includedIds;
    minimal.checkpointOmitted = true;
    if (typeof (original.checkpoint as JsonRecord).id === "string") {
      setOmissions(minimal, [...omittedIds, (original.checkpoint as JsonRecord).id as string], 0);
    }
  }
  // With the public tool minimum budget (100t), this final fallback always fits.
  if (!fits(minimal)) {
    delete minimal.provenance;
    delete minimal.error;
    delete minimal.omittedIds;
    delete minimal.omittedIdsTruncated;
    delete minimal.includedIds;
    delete minimal.items;
    delete minimal.hits;
    delete minimal.totalMatched;
    delete minimal.hasMore;
  }
  const raw = finalize(minimal);
  if (raw !== undefined) return raw;
  // Internal callers below the public minimum receive a valid, honest envelope.
  // This guard is intentionally not an oversized copy of the original payload.
  const tiny: JsonRecord = { status: "partial", stopReason: "token_budget_exhausted", truncated: true };
  for (const key of Object.keys(payload)) delete payload[key];
  Object.assign(payload, tiny);
  return JSON.stringify(tiny);
}
