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
  | "partial_error";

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
          : truncated
            ? "token_budget_truncated"
            : "complete";
      items.push({
        requestedId,
        ...(expectedRev !== undefined ? { requestedRev: expectedRev } : {}),
        ...(result.revisionMismatch ? { revisionMismatch: true } : {}),
        status: result.status,
        stopReason: itemStopReason,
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
  const anyTruncated = output.truncated || items.some((item) => item.truncated === true);

  const status = isError
    ? "error"
    : errors.length > 0 || omittedIds.length > 0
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
