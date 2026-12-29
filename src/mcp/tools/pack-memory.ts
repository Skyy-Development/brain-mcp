import { z } from "zod";
import { slugify } from "../../core/parser.js";
import { applySecretPolicy } from "../../core/security.js";
import { estimateTokens, truncateToTokenBudget } from "../../core/tokens.js";
import { DELIVERY_STAGES } from "../../core/types.js";
import {
  addTask,
  clearScratchpad,
  completeTask,
  deleteScratchpad,
  deleteTask,
  getNextTasks,
  getScratchpad,
  listScratchpad,
  listTasks,
  setScratchpad,
  updateTask,
} from "../../store/workspace.js";
import { formatWriteReceipt } from "../formatter.js";
import type { ToolPackContext } from "./shared.js";

function singleLine(text: string, maxLen = 100): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
}

function cleanBullets(items?: string[]): string[] {
  if (!items || items.length === 0) return [];
  return items
    .map((item) => item.replace(/\s+/g, " ").replace(/^[-*•]\s*/, "").trim())
    .filter(Boolean);
}

interface CheckpointSectionInput {
  heading: string;
  items: string[];
}

function renderCheckpointSections(sections: CheckpointSectionInput[]): string {
  return sections
    .map((sec) => {
      const body =
        sec.items.length > 0
          ? sec.items.map((item) => `- ${item}`).join("\n")
          : "- None";
      return `## ${sec.heading}\n${body}`;
    })
    .join("\n\n");
}

/**
 * Builds a concise Markdown checkpoint containing all 5 canonical handoff
 * sections while keeping the body tightly budgeted so the complete note
 * (including YAML frontmatter) remains <= 350 tokens.
 */
function buildCompactCheckpointBody(
  sections: CheckpointSectionInput[],
  maxBodyTokens = 260,
): string {
  const working = sections.map((s) => ({ heading: s.heading, items: [...s.items] }));
  let rendered = renderCheckpointSections(working);
  if (estimateTokens(rendered) <= maxBodyTokens) {
    return rendered;
  }

  // Pass 1: progressively trim verbose bullets while preserving all items
  for (const cap of [140, 96, 68]) {
    for (const sec of working) {
      sec.items = sec.items.map((item) =>
        item.length > cap ? `${item.slice(0, cap - 1).trimEnd()}…` : item,
      );
    }
    rendered = renderCheckpointSections(working);
    if (estimateTokens(rendered) <= maxBodyTokens) {
      return rendered;
    }
  }

  // Pass 2: drop tail bullets from the largest section while keeping >=1 per non-empty section
  while (estimateTokens(rendered) > maxBodyTokens) {
    let widest: CheckpointSectionInput | undefined;
    for (const sec of working) {
      if (sec.items.length > 1 && (!widest || sec.items.length > widest.items.length)) {
        widest = sec;
      }
    }
    if (!widest) break;
    widest.items.pop();
    rendered = renderCheckpointSections(working);
  }

  if (estimateTokens(rendered) <= maxBodyTokens) {
    return rendered;
  }
  return truncateToTokenBudget(rendered, maxBodyTokens).text;
}

function buildCheckpointTldr(
  project: string,
  completed: string[],
  decisions: string[],
  blockers: string[],
  nextSteps: string[],
): string {
  const parts: string[] = [];
  if (completed[0]) parts.push(`Done: ${completed[0]}`);
  if (nextSteps[0]) parts.push(`Next: ${nextSteps[0]}`);
  if (parts.length === 0 && decisions[0]) parts.push(`Decision: ${decisions[0]}`);
  if (parts.length === 0 && blockers[0]) parts.push(`Blocker: ${blockers[0]}`);
  const raw = parts.length > 0 ? parts.join(" | ") : `Session checkpoint for ${project}.`;
  return raw.length > 160 ? `${raw.slice(0, 157)}...` : raw;
}

export function registerMemoryToolPack(ctx: ToolPackContext): void {
  const { server, engine, mutating, runLogged } = ctx;

  // ── 1. vault_scratchpad ────────────────────────────────────────────────────
  server.registerTool(
    "vault_scratchpad",
    {
      description:
        "Working-memory RAM with TTL in SQLite (set/get/list/delete/clear). Auto-prunes expired entries & runs secret guard.",
      inputSchema: {
        action: z.enum(["set", "get", "list", "delete", "clear"]),
        scope: z.string().optional(),
        key: z.string().optional(),
        value: z.string().optional(),
        ttl_minutes: z.number().int().min(1).max(10080).optional(),
      },
      annotations: mutating,
    },
    async (args) => {
      const detail = [
        `action=${args.action}`,
        args.scope ? `scope=${args.scope}` : "",
        args.key ? `key=${args.key}` : "",
        args.ttl_minutes ? `ttl=${args.ttl_minutes}m` : "",
      ]
        .filter(Boolean)
        .join(" ");

      return runLogged("vault_scratchpad", detail, () => {
        if (args.action === "set") {
          if (!args.key?.trim()) {
            throw new Error('vault_scratchpad(action="set") requires key.');
          }
          if (args.value === undefined) {
            throw new Error('vault_scratchpad(action="set") requires value.');
          }
          const { entry, warnings } = setScratchpad(engine.vdb, {
            scope: args.scope,
            key: args.key,
            value: args.value,
            ttlMinutes: args.ttl_minutes,
            secretPolicy: engine.config.secretPolicy,
          });
          const expPart = entry.expiresAt ? ` exp:${entry.expiresAt}` : "";
          const lines = [
            `SCRATCHPAD_SET [${entry.scope}/${entry.key}] ~${entry.tokenCount}t${expPart}`,
          ];
          if (warnings.length > 0) lines.push(`WARN: ${warnings.join(" | ")}`);
          return {
            structuredContent: { data: { scope: entry.scope, key: entry.key, expiresAt: entry.expiresAt, warnings } },
            content: [{ type: "text", text: lines.join("\n") }],
          };
        }

        if (args.action === "get") {
          if (!args.key?.trim()) {
            throw new Error('vault_scratchpad(action="get") requires key.');
          }
          const scopeLabel = args.scope?.trim() || "global";
          const entry = getScratchpad(engine.vdb.db, {
            scope: args.scope,
            key: args.key,
          });
          if (!entry) {
            return {
              structuredContent: { status: "not_found", scope: scopeLabel, key: args.key },
              content: [{ type: "text", text: `SCRATCHPAD_MISS [${scopeLabel}/${args.key.trim()}]` }],
            };
          }
          const expPart = entry.expiresAt ? ` | exp:${entry.expiresAt}` : "";
          return {
            structuredContent: { data: entry },
            content: [
              {
                type: "text",
                text: `[${entry.scope}/${entry.key}] ~${entry.tokenCount}t | updated:${entry.updatedAt}${expPart}\n${entry.value}`,
              },
            ],
          };
        }

        if (args.action === "list") {
          const entries = listScratchpad(engine.vdb.db, { scope: args.scope });
          const scopeLabel = args.scope?.trim() || "*";
          if (entries.length === 0) {
            return {
              structuredContent: { status: "no_match", items: [] },
              content: [{ type: "text", text: `SCRATCHPAD ${scopeLabel} | 0 entries` }],
            };
          }
          const totalTokens = entries.reduce((sum, e) => sum + e.tokenCount, 0);
          const lines = [
            `SCRATCHPAD ${scopeLabel} | ${entries.length} entries | ~${totalTokens}t`,
            ...entries.map((e) => {
              const exp = e.expiresAt ? `|exp:${e.expiresAt.slice(0, 16)}Z` : "";
              return `- [${e.scope}/${e.key}] (~${e.tokenCount}t${exp}): ${singleLine(e.value, 90)}`;
            }),
          ];
          return {
            structuredContent: {
              items: entries.map(({ value, ...entry }) => ({ ...entry, preview: singleLine(value, 90) })),
              truncated: entries.some((e) => e.value.length > 90),
            },
            content: [{ type: "text", text: lines.join("\n") }],
          };
        }

        if (args.action === "delete") {
          if (!args.key?.trim()) {
            throw new Error('vault_scratchpad(action="delete") requires key.');
          }
          const scopeLabel = args.scope?.trim() || "global";
          const ok = deleteScratchpad(engine.vdb, {
            scope: args.scope,
            key: args.key,
          });
          return {
            structuredContent: { status: ok ? "ok" : "not_found", deleted: ok, scope: scopeLabel, key: args.key },
            content: [
              {
                type: "text",
                text: ok
                  ? `SCRATCHPAD_DELETED [${scopeLabel}/${args.key.trim()}]`
                  : `SCRATCHPAD_MISS [${scopeLabel}/${args.key.trim()}]`,
              },
            ],
          };
        }

        // clear
        const removed = clearScratchpad(engine.vdb, { scope: args.scope });
        const scopeLabel = args.scope?.trim() || "*";
        return {
          structuredContent: { removed, scope: scopeLabel },
          content: [
            {
              type: "text",
              text: `SCRATCHPAD_CLEARED scope:${scopeLabel} removed:${removed}`,
            },
          ],
        };
      });
    },
  );

  // ── 2. vault_task ──────────────────────────────────────────────────────────
  server.registerTool(
    "vault_task",
    {
      description:
        "Persistent multi-session task/plan board mirrored to 00_INDEX/TASKS.md (add/update/complete/list/next/delete).",
      inputSchema: {
        action: z.enum(["add", "update", "complete", "list", "next", "delete"]),
        id: z.string().optional(),
        project: z.string().optional(),
        title: z.string().optional(),
        status: z.enum(["todo", "in_progress", "blocked", "done"]).optional(),
        priority: z.number().int().min(1).max(4).optional(),
        notes: z.string().optional(),
        linked_note: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: mutating,
    },
    async (args) => {
      const detail = [
        `action=${args.action}`,
        args.id ? `id=${args.id}` : "",
        args.project ? `proj=${args.project}` : "",
        args.status ? `status=${args.status}` : "",
        args.priority ? `P${args.priority}` : "",
      ]
        .filter(Boolean)
        .join(" ");

      return runLogged("vault_task", detail, () => {
        if (args.action === "add") {
          if (!args.title?.trim()) {
            throw new Error('vault_task(action="add") requires title.');
          }
          const { task, warnings } = addTask(engine.vdb, engine.config.vaultRoot, {
            id: args.id,
            project: args.project,
            title: args.title,
            status: args.status,
            priority: args.priority,
            notes: args.notes,
            linkedNote: args.linked_note,
            secretPolicy: engine.config.secretPolicy,
          });
          const lines = [
            `TASK_ADDED [${task.id}] P${task.priority} ${task.status}${task.project ? ` proj:${task.project}` : ""} — ${task.title}${task.linkedNote ? ` [[${task.linkedNote}]]` : ""}`,
          ];
          if (warnings.length > 0) lines.push(`WARN: ${warnings.join(" | ")}`);
          return {
            structuredContent: { data: task, warnings },
            content: [{ type: "text", text: lines.join("\n") }],
          };
        }

        if (args.action === "update") {
          if (!args.id?.trim()) {
            throw new Error('vault_task(action="update") requires id.');
          }
          const { task, warnings } = updateTask(engine.vdb, engine.config.vaultRoot, {
            id: args.id,
            project: args.project,
            title: args.title,
            status: args.status,
            priority: args.priority,
            notes: args.notes,
            linkedNote: args.linked_note,
            secretPolicy: engine.config.secretPolicy,
          });
          const lines = [
            `TASK_UPDATED [${task.id}] P${task.priority} ${task.status}${task.project ? ` proj:${task.project}` : ""} — ${task.title}${task.linkedNote ? ` [[${task.linkedNote}]]` : ""}`,
          ];
          if (warnings.length > 0) lines.push(`WARN: ${warnings.join(" | ")}`);
          return {
            structuredContent: { data: task, warnings },
            content: [{ type: "text", text: lines.join("\n") }],
          };
        }

        if (args.action === "complete") {
          if (!args.id?.trim()) {
            throw new Error('vault_task(action="complete") requires id.');
          }
          const { task, warnings } = completeTask(
            engine.vdb,
            engine.config.vaultRoot,
            args.id,
            {
              notes: args.notes,
              secretPolicy: engine.config.secretPolicy,
            },
          );
          const lines = [
            `TASK_DONE [${task.id}] P${task.priority}${task.project ? ` proj:${task.project}` : ""} — ${task.title}`,
          ];
          if (warnings.length > 0) lines.push(`WARN: ${warnings.join(" | ")}`);
          return {
            structuredContent: { data: task, warnings },
            content: [{ type: "text", text: lines.join("\n") }],
          };
        }

        if (args.action === "delete") {
          if (!args.id?.trim()) {
            throw new Error('vault_task(action="delete") requires id.');
          }
          const ok = deleteTask(engine.vdb, engine.config.vaultRoot, args.id);
          return {
            structuredContent: { status: ok ? "ok" : "not_found", deleted: ok, id: args.id },
            content: [
              {
                type: "text",
                text: ok ? `TASK_DELETED [${args.id.trim()}]` : `TASK_NOT_FOUND [${args.id.trim()}]`,
              },
            ],
          };
        }

        if (args.action === "next") {
          const tasks = getNextTasks(engine.vdb.db, {
            project: args.project,
            limit: args.limit ?? 3,
          });
          const scope = args.project?.trim() ? ` | proj:${slugify(args.project.trim(), 48)}` : "";
          if (tasks.length === 0) {
            return {
              structuredContent: { status: "no_match", items: [] },
              content: [{ type: "text", text: `NEXT_TASKS 0${scope} | No open tasks.` }],
            };
          }
          const lines = [`NEXT_TASKS ${tasks.length}${scope}`];
          tasks.forEach((t, idx) => {
            lines.push(
              `${idx + 1}. [${t.id}] P${t.priority} ${t.status}${t.project ? ` (${t.project})` : ""} — ${t.title}${t.linkedNote ? ` [[${t.linkedNote}]]` : ""}`,
            );
            if (t.notes) {
              lines.push(`   notes: ${singleLine(t.notes, 140)}`);
            }
          });
          return {
            structuredContent: { items: tasks },
            content: [{ type: "text", text: lines.join("\n") }],
          };
        }

        // list
        const tasks = listTasks(engine.vdb.db, {
          project: args.project,
          status: args.status,
          limit: args.limit,
        });
        const headerParts = [
          `TASKS ${tasks.length}`,
          args.project?.trim() ? `proj:${slugify(args.project.trim(), 48)}` : "",
          args.status ? `status:${args.status}` : "",
        ].filter(Boolean);
        if (tasks.length === 0) {
          return {
            structuredContent: { status: "no_match", items: [] },
            content: [{ type: "text", text: `${headerParts.join(" | ")} | No matching tasks.` }],
          };
        }
        const lines = [
          headerParts.join(" | "),
          ...tasks.map(
            (t) =>
              `- [${t.id}] P${t.priority} ${t.status}${t.project ? ` (${t.project})` : ""} — ${t.title}${t.linkedNote ? ` [[${t.linkedNote}]]` : ""}${t.notes ? ` | ${singleLine(t.notes, 90)}` : ""}`,
          ),
        ];
        return {
          structuredContent: { items: tasks },
          content: [{ type: "text", text: lines.join("\n") }],
        };
      });
    },
  );

  // ── 3. vault_fact ──────────────────────────────────────────────────────────
  server.registerTool(
    "vault_fact",
    {
      description:
        "Bi-temporal atomic facts ledger (add/list/search/supersede/history/invalidate). Use history to see changes over time.",
      inputSchema: {
        action: z.enum(["add", "list", "search", "supersede", "history", "invalidate"]),
        id: z.string().optional(),
        entity: z.string().optional(),
        fact: z.string().optional(),
        project: z.string().optional(),
        query: z.string().optional(),
        source_note: z.string().optional(),
        commit_sha: z.string().optional(),
        stage: z.enum(DELIVERY_STAGES).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: mutating,
    },
    async (args) => {
      const detail = [
        `action=${args.action}`,
        args.id ? `id=${args.id}` : "",
        args.entity ? `entity=${args.entity}` : "",
        args.project ? `proj=${args.project}` : "",
        args.query ? `q="${args.query}"` : "",
      ]
        .filter(Boolean)
        .join(" ");

      return runLogged("vault_fact", detail, () => {
        const normalizedProject = args.project?.trim()
          ? slugify(args.project.trim(), 48)
          : undefined;

        if (args.action === "add") {
          const entity = args.entity?.trim();
          const rawFact = args.fact?.trim();
          if (!entity) throw new Error('vault_fact(action="add") requires entity.');
          if (!rawFact) throw new Error('vault_fact(action="add") requires fact.');

          const guardedFact = applySecretPolicy(rawFact, engine.config.secretPolicy);
          const guardedEntity = applySecretPolicy(entity, engine.config.secretPolicy);
          const findingCount =
            guardedFact.findings.length + guardedEntity.findings.length;

          const res = engine.addFact({
            entity: guardedEntity.content,
            fact: guardedFact.content,
            project: normalizedProject ?? null,
            sourceNote: args.source_note?.trim() || null,
            commitSha: args.commit_sha?.trim() || null,
            stage: args.stage,
          });
          const stageSha = [
            res.record.stage !== "general" ? res.record.stage : "",
            res.record.commitSha ? `@${res.record.commitSha.slice(0, 7)}` : "",
          ]
            .filter(Boolean)
            .join("|");
          const lines = [
            `${res.created ? "FACT_ADDED" : "FACT_EXISTS"} [${res.record.id}]${stageSha ? ` (${stageSha})` : ""} ${res.record.entity}: ${res.record.fact}${res.record.project ? ` (proj:${res.record.project})` : ""}`,
          ];
          if (findingCount > 0) {
            lines.push(
              `WARN: Secret guard (${engine.config.secretPolicy}): ${findingCount} finding(s) handled.`,
            );
          }
          return {
            structuredContent: { data: res },
            content: [{ type: "text", text: lines.join("\n") }],
          };
        }

        if (args.action === "supersede") {
          const targetId = args.id?.trim();
          const rawFact = args.fact?.trim();
          if (!targetId) {
            throw new Error('vault_fact(action="supersede") requires id.');
          }
          if (!rawFact) {
            throw new Error('vault_fact(action="supersede") requires fact.');
          }

          const guardedFact = applySecretPolicy(rawFact, engine.config.secretPolicy);
          const existing =
            engine
              .listFacts({ includeExpired: true, limit: 100 })
              .find((f) => f.id === targetId) ?? null;

          const fallbackRow = existing
            ? null
            : (engine.vdb.db
                .prepare("SELECT entity, project, source_note FROM facts WHERE id = ? LIMIT 1")
                .get(targetId) as
                | { entity: string; project: string | null; source_note: string | null }
                | undefined) ?? null;

          const resolvedEntityRaw =
            args.entity?.trim() || existing?.entity || fallbackRow?.entity;
          if (!resolvedEntityRaw) {
            throw new Error(
              `Fact "${targetId}" not found; pass entity along with fact to supersede.`,
            );
          }

          const guardedEntity = applySecretPolicy(
            resolvedEntityRaw,
            engine.config.secretPolicy,
          );
          const findingCount =
            guardedFact.findings.length + guardedEntity.findings.length;

          const res = engine.addFact({
            entity: guardedEntity.content,
            fact: guardedFact.content,
            project:
              normalizedProject ??
              existing?.project ??
              fallbackRow?.project ??
              null,
            sourceNote:
              args.source_note?.trim() ||
              existing?.sourceNote ||
              fallbackRow?.source_note ||
              null,
            commitSha: args.commit_sha?.trim() || null,
            stage: args.stage,
            supersedesId: targetId,
          });

          const lines = [
            `FACT_SUPERSEDED [${targetId}] -> [${res.record.id}] ${res.record.entity}: ${res.record.fact}`,
          ];
          if (findingCount > 0) {
            lines.push(
              `WARN: Secret guard (${engine.config.secretPolicy}): ${findingCount} finding(s) handled.`,
            );
          }
          return {
            structuredContent: { data: res, supersedesId: targetId },
            content: [{ type: "text", text: lines.join("\n") }],
          };
        }

        if (args.action === "invalidate") {
          const targetId = args.id?.trim();
          if (!targetId) {
            throw new Error('vault_fact(action="invalidate") requires id.');
          }
          const ok = engine.invalidateFact(targetId);
          return {
            structuredContent: { status: ok ? "ok" : "not_found", invalidated: ok, id: targetId },
            content: [
              {
                type: "text",
                text: ok
                  ? `FACT_INVALIDATED [${targetId}]`
                  : `FACT_NOT_FOUND [${targetId}]`,
              },
            ],
          };
        }

        if (args.action === "history") {
          const limit = args.limit ?? 30;
          const facts = engine
            .listFacts({
              project: normalizedProject,
              entity: args.entity,
              query: args.query,
              includeExpired: true,
              stage: args.stage,
              limit,
            });

          const activeCount = facts.filter((f) => f.validUntil === null).length;
          const expiredCount = facts.length - activeCount;
          const headerParts = [
            `FACT_HISTORY ${facts.length} (active:${activeCount}, expired:${expiredCount})`,
            normalizedProject ? `proj:${normalizedProject}` : "",
            args.entity?.trim() ? `entity:${args.entity.trim()}` : "",
          ].filter(Boolean);

          if (facts.length === 0) {
            return {
              structuredContent: { status: "no_match", items: [] },
              content: [{ type: "text", text: `${headerParts.join(" | ")} | No facts found.` }],
            };
          }

          const lines = [
            headerParts.join(" | "),
            ...facts.map((f) => {
              const state = f.validUntil ? "EXPIRED" : "ACTIVE";
              const window = f.validUntil
                ? `${f.validFrom.slice(0, 10)}..${f.validUntil.slice(0, 10)}`
                : `${f.validFrom.slice(0, 10)}..present`;
              const chain = f.supersededBy ? ` -> ${f.supersededBy}` : "";
              return `- [${state}] [${f.id}] ${f.entity}: ${f.fact} (${window}${chain})`;
            }),
          ];
          return {
            structuredContent: { items: facts },
            content: [{ type: "text", text: lines.join("\n") }],
          };
        }

        // list or search (active facts only)
        const limit = args.limit ?? 30;
        const facts = engine
          .listFacts({
            project: normalizedProject,
            entity: args.entity,
            query: args.query,
            includeExpired: false,
            stage: args.stage,
            limit,
          });

        const label = args.action === "search" ? "FACT_SEARCH" : "FACTS";
        const headerParts = [
          `${label} ${facts.length}`,
          normalizedProject ? `proj:${normalizedProject}` : "",
          args.entity?.trim() ? `entity:${args.entity.trim()}` : "",
          args.query?.trim() ? `q:"${args.query.trim()}"` : "",
        ].filter(Boolean);

        if (facts.length === 0) {
          return {
            structuredContent: { status: "no_match", items: [] },
            content: [{ type: "text", text: `${headerParts.join(" | ")} | No active facts.` }],
          };
        }

        const lines = [
          headerParts.join(" | "),
          ...facts.map((f) => {
            const stageTag = f.stage && f.stage !== "general" ? ` ${f.stage}` : "";
            const shaTag = f.commitSha ? ` @${f.commitSha.slice(0, 7)}` : "";
            return `- [${f.id}] ${f.entity}: ${f.fact}${f.project ? ` (${f.project})` : ""} [${f.validFrom.slice(0, 10)}${stageTag}${shaTag}${f.sourceNote ? ` src:${f.sourceNote}` : ""}]`;
          }),
        ];
        return {
          structuredContent: { items: facts },
          content: [{ type: "text", text: lines.join("\n") }],
        };
      });
    },
  );

  // ── 4. vault_checkpoint ────────────────────────────────────────────────────
  server.registerTool(
    "vault_checkpoint",
    {
      description:
        "1-call structured session handoff (<=350t): writes Completed, Key Decisions, Open Blockers, Next Steps & File Pointers + logs decisions as atomic facts.",
      inputSchema: {
        project: z.string(),
        title: z.string().optional(),
        completed: z.array(z.string()).optional(),
        decisions: z.array(z.string()).optional(),
        blockers: z.array(z.string()).optional(),
        next_steps: z.array(z.string()).optional(),
        file_pointers: z.array(z.string()).optional(),
        author: z.string().optional(),
      },
      annotations: mutating,
    },
    async (args) => {
      const detail = [
        `proj=${args.project}`,
        args.title ? `title="${args.title}"` : "",
        args.decisions?.length ? `decisions=${args.decisions.length}` : "",
        args.author ? `by=${args.author}` : "",
      ]
        .filter(Boolean)
        .join(" ");

      return runLogged("vault_checkpoint", detail, () => {
        const projectRaw = args.project.trim();
        if (!projectRaw) {
          throw new Error("vault_checkpoint requires a non-empty project.");
        }
        const project = slugify(projectRaw, 48);
        const nowStamp = new Date().toISOString().slice(0, 16).replace("T", " ");
        const title = args.title?.trim() || `${project} checkpoint ${nowStamp}Z`;

        const completed = cleanBullets(args.completed);
        const decisions = cleanBullets(args.decisions);
        const blockers = cleanBullets(args.blockers);
        const nextSteps = cleanBullets(args.next_steps);
        const filePointers = cleanBullets(args.file_pointers);

        const tldr = buildCheckpointTldr(
          project,
          completed,
          decisions,
          blockers,
          nextSteps,
        );

        const estFrontmatterTokens =
          75 +
          estimateTokens(title) +
          estimateTokens(tldr) +
          estimateTokens(project) +
          estimateTokens(args.author ?? "agent:mcp");
        const maxBodyTokens = Math.max(120, Math.min(250, 345 - estFrontmatterTokens));

        const body = buildCompactCheckpointBody(
          [
            { heading: "Completed", items: completed },
            { heading: "Key Decisions", items: decisions },
            { heading: "Open Blockers", items: blockers },
            { heading: "Next Steps", items: nextSteps },
            { heading: "File Pointers", items: filePointers },
          ],
          maxBodyTokens,
        );

        const res = engine.write({
          title,
          type: "checkpoint",
          project,
          tags: ["checkpoint", "handoff"],
          tldr,
          body,
          facts: decisions.length > 0 ? decisions : undefined,
          author: args.author,
          force: true,
        });

        const receiptLines = formatWriteReceipt(res).split("\n");
        const factsSuffix = decisions.length > 0 ? ` | facts:+${decisions.length}` : "";
        receiptLines[0] = `CHECKPOINT ${receiptLines[0] ?? ""}${factsSuffix}`;
        return {
          structuredContent: { data: res, decisions: decisions.length },
          content: [{ type: "text", text: receiptLines.join("\n") }],
        };
      });
    },
  );
}
