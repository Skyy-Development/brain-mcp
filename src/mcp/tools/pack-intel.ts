import { z } from "zod";
import { estimateTokens } from "../../core/tokens.js";
import { NOTE_TYPES } from "../../core/types.js";
import {
  ARTIFACT_KINDS,
  diffNoteRevisions,
  formatPinsCompact,
  getVaultTimeline,
  listNoteRevisions,
  listPins,
  pinNote,
  restoreNoteRevision,
  stashArtifact,
  unpinNote,
} from "../../store/intelligence.js";
import type { ToolPackContext } from "./shared.js";

/**
 * Registers the 4 intelligence/memory-management MCP tools:
 * vault_pin, vault_stash, vault_timeline, and vault_diff.
 */
export function registerIntelToolPack(ctx: ToolPackContext): void {
  const { server, engine, readOnly, mutating, runLogged } = ctx;

  // ── 1. vault_pin ───────────────────────────────────────────────────────────
  server.registerTool(
    "vault_pin",
    {
      description:
        "Manage always-on Core Memory pins (pin, unpin, list) prioritized at the top of vault_brief.",
      inputSchema: {
        action: z.enum(["pin", "unpin", "list"]),
        id: z.string().optional(),
        project: z.string().optional(),
        reason: z.string().optional(),
      },
      annotations: mutating,
    },
    async (args) => {
      const detail = [
        `action=${args.action}`,
        args.id ? `id=${args.id}` : "",
        args.project ? `proj=${args.project}` : "",
      ]
        .filter(Boolean)
        .join(" ");

      return runLogged("vault_pin", detail, () => {
        if (args.action === "pin") {
          if (!args.id?.trim()) {
            throw new Error(`vault_pin(action="pin") requires id.`);
          }
          const res = pinNote(engine, {
            id: args.id,
            project: args.project,
            reason: args.reason,
          });
          const reasonTail = res.reason ? ` | reason: ${res.reason}` : "";
          return {
            structuredContent: {
              data: { action: args.action, noteId: res.noteId, project: res.project, pinnedAt: res.pinnedAt },
            },
            content: [
              {
                type: "text",
                text: `PINNED [${res.noteId}] "${res.title}" | proj:${res.project ?? "global"} | ~${res.tokenCount}t${reasonTail}`,
              },
            ],
          };
        }

        if (args.action === "unpin") {
          if (!args.id?.trim()) {
            throw new Error(`vault_pin(action="unpin") requires id.`);
          }
          const res = unpinNote(engine, args.id);
          return {
            structuredContent: {
              status: res.removed ? "ok" : "no_match",
              data: { action: args.action, ...res },
            },
            content: [
              {
                type: "text",
                text: res.removed
                  ? `UNPINNED [${res.noteId}]`
                  : `NOT_PINNED [${res.noteId}]`,
              },
            ],
          };
        }

        const pins = listPins(engine, args.project);
        const items = pins.slice(0, 40).map(({ noteId, rev, project }) => ({ noteId, rev, project }));
        return {
          structuredContent: {
            status: pins.length ? "ok" : "no_match",
            truncated: items.length < pins.length,
            data: { action: args.action, total: pins.length, items },
          },
          content: [{ type: "text", text: formatPinsCompact(pins, args.project) }],
        };
      });
    },
  );

  // ── 2. vault_stash ─────────────────────────────────────────────────────────
  server.registerTool(
    "vault_stash",
    {
      description:
        "Offload large logs, stack traces, JSON dumps, code, or research into a secret-guarded vault artifact and return a compact handle receipt.",
      inputSchema: {
        title: z.string().min(1),
        content: z.string().min(1),
        project: z.string().optional(),
        kind: z.enum(ARTIFACT_KINDS).optional(),
        tags: z.array(z.string()).optional(),
      },
      annotations: mutating,
    },
    async (args) => {
      const detail = [
        `title="${args.title}"`,
        `kind=${args.kind ?? "log"}`,
        args.project ? `proj=${args.project}` : "",
        `chars=${args.content.length}`,
      ]
        .filter(Boolean)
        .join(" ");

      return runLogged("vault_stash", detail, () => {
        const res = stashArtifact(engine, {
          title: args.title,
          content: args.content,
          project: args.project,
          kind: args.kind,
          tags: args.tags,
        });
        const { id, path, kind, lineCount, tokenCount, warnings } = res;
        return {
          structuredContent: { data: { id, path, kind, lineCount, tokenCount, warnings } },
          content: [{ type: "text", text: res.receipt }],
        };
      });
    },
  );

  // ── 3. vault_timeline ──────────────────────────────────────────────────────
  server.registerTool(
    "vault_timeline",
    {
      description:
        "Chronological feed of recently updated notes and added/invalidated facts within since_hours (default 168h / 7d) without reading full notes.",
      inputSchema: {
        since_hours: z.number().int().min(1).max(8760).optional(),
        project: z.string().optional(),
        type: z.enum(NOTE_TYPES).optional(),
        limit: z.number().int().min(1).max(40).optional(),
      },
      annotations: readOnly,
    },
    async (args) => {
      const detail = [
        `since=${args.since_hours ?? 168}h`,
        args.project ? `proj=${args.project}` : "",
        args.type ? `type=${args.type}` : "",
        args.limit ? `limit=${args.limit}` : "",
      ]
        .filter(Boolean)
        .join(" ");

      return runLogged("vault_timeline", detail, () => {
        const res = getVaultTimeline(engine, {
          sinceHours: args.since_hours,
          project: args.project,
          type: args.type,
          limit: args.limit,
        });
        const items = res.entries.map(({ id, ts, kind, project }) => ({ id, ts, kind, project }));
        return {
          structuredContent: {
            status: items.length ? "ok" : "no_match",
            truncated: items.length < res.totalMatched,
            data: { sinceHours: res.sinceHours, total: res.totalMatched, items },
          },
          content: [{ type: "text", text: res.text }],
        };
      });
    },
  );

  // ── 4. vault_diff ──────────────────────────────────────────────────────────
  server.registerTool(
    "vault_diff",
    {
      description:
        "Inspect note revision history, compute concise unified line diffs, or safely restore a prior revision as a new incremented revision.",
      inputSchema: {
        action: z.enum(["history", "diff", "restore"]),
        id: z.string(),
        from_rev: z.number().int().min(1).optional(),
        to_rev: z.number().int().min(1).optional(),
        max_tokens: z.number().int().min(120).max(4000).optional(),
      },
      annotations: mutating,
    },
    async (args) => {
      const detail = [
        `action=${args.action}`,
        `id=${args.id}`,
        args.from_rev !== undefined ? `from=r${args.from_rev}` : "",
        args.to_rev !== undefined ? `to=r${args.to_rev}` : "",
      ]
        .filter(Boolean)
        .join(" ");

      return runLogged("vault_diff", detail, () => {
        if (args.action === "history") {
          const res = listNoteRevisions(engine, args.id, args.max_tokens);
          const items = [];
          let remaining = args.max_tokens ?? 1200;
          for (const { rev, createdAt, tokenCount } of res.revisions) {
            const item = { rev, createdAt, tokenCount };
            remaining -= estimateTokens(JSON.stringify(item)) + 1;
            if (remaining < 0) break;
            items.push(item);
          }
          return {
            structuredContent: {
              status: items.length ? "ok" : "no_match",
              truncated: res.truncated || items.length < res.revisions.length,
              data: {
                action: args.action, noteId: res.note.id, currentRev: res.note.rev,
                total: res.revisions.length, items,
              },
            },
            content: [{ type: "text", text: res.text }],
          };
        }

        if (args.action === "diff") {
          const res = diffNoteRevisions(engine, {
            id: args.id,
            fromRev: args.from_rev,
            toRev: args.to_rev,
            maxTokens: args.max_tokens,
          });
          const { text, truncated, ...changes } = res;
          return {
            structuredContent: { truncated, data: { action: args.action, ...changes } },
            content: [{ type: "text", text }],
          };
        }

        const targetRev = args.from_rev ?? args.to_rev;
        if (targetRev === undefined) {
          throw new Error(
            `vault_diff(action="restore") requires from_rev (the revision number to restore). Run action="history" first to list revisions.`,
          );
        }

        const res = restoreNoteRevision(engine, {
          id: args.id,
          rev: targetRev,
        });
        const warnLine = res.warnings.length > 0 ? `\nWARN: ${res.warnings.join(" | ")}` : "";
        return {
          structuredContent: { data: { action: args.action, ...res } },
          content: [
            {
              type: "text",
              text: `RESTORED [${res.noteId}] from r${res.restoredFromRev} -> r${res.newRev} | ~${res.tokenCount}t | path:${res.path}${warnLine}`,
            },
          ],
        };
      }, args.max_tokens);
    },
  );
}
