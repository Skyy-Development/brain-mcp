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

type ReadOptions = Omit<Parameters<VaultEngine["read"]>[0], "id">;

// Both single and batch reads use the same options and typed item format.
// The content budget covers all items, errors, truncation notices and separators.
export function readNotes(engine: VaultEngine, targets: string[], opts: ReadOptions): ToolTextResult {
  if (!targets.length) throw new Error("Provide id or ids[] to vault_read.");
  if (opts.lineRange && opts.lineRange[0] > opts.lineRange[1]) {
    throw new Error("line_range must be ordered from first to last line.");
  }
  const separator = "\n\n---\n\n";
  const budget = opts.maxTokens ?? (targets.length > 1 ? 1400 : engine.config.defaultReadTokens);
  const reserved = (targets.length - 1) * estimateTokens(separator);
  const perItem = Math.max(0, Math.floor((budget - reserved) / targets.length));
  const items = targets.map((requestedId) => {
    try {
      const result = engine.read({ ...opts, id: requestedId, maxTokens: perItem });
      return {
        requestedId,
        status: result.status,
        provenance: noteSource(result.note),
        level: result.level,
        content: result.content,
        truncated: result.truncated,
        tokensServed: result.tokensServed,
      };
    } catch (err) {
      const error = errorInfo(err);
      const bounded = truncateToTokenBudget(`[${requestedId}] ERROR: ${error.message}`, perItem);
      return {
        requestedId,
        status: "error" as const,
        error,
        content: bounded.text,
        truncated: bounded.truncated,
        tokensServed: bounded.keptTokens,
      };
    }
  });
  const errors = items.filter((item) => item.status === "error");
  const isError = errors.length === items.length;
  const status = isError ? "error" : errors.length ? "partial"
    : items.every((item) => item.status === "not_modified") ? "not_modified" : "ok";
  const output = truncateToTokenBudget(items.map((item) => item.content).join(separator), budget);
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text", text: output.text }],
    structuredContent: {
      status,
      items,
      ...(isError && items.length === 1 ? { error: items[0]!.error } : {}),
      truncated: output.truncated || items.some((item) => item.truncated),
      tokensServed: output.keptTokens,
    },
  };
}
