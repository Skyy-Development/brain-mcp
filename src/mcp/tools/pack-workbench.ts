import { z } from "zod";
import {
  attachMediaAsset,
  deleteMediaAsset,
  getMediaAsset,
  listMediaAssets,
} from "../../store/media.js";
import {
  deleteWorkbenchItem,
  getWorkbenchItem,
  grepRepoFiles,
  listRepoFiles,
  listWorkbenchItems,
  publishWorkbenchItem,
  readRepoFile,
  WORKBENCH_KINDS,
} from "../../store/workbench.js";
import type { ToolContentBlock, ToolPackContext } from "./shared.js";

/**
 * Registers `vault_workbench` — lets agents WITHOUT direct GitHub/filesystem access
 * inspect repo files (list_files, read_file, grep_files via cache or server PAT)
 * and build/share versioned tools, scripts, patches, and specs for other agents.
 */
export function registerWorkbenchToolPack(ctx: ToolPackContext): void {
  const { server, engine, mutating, runLogged } = ctx;

  server.registerTool(
    "vault_workbench",
    {
      description:
        "Agent workbench: inspect commit-pinned repo files without GitHub access (list_files/read_file/grep_files), publish tools/patches, and attach/view image & GIF references.",
      inputSchema: {
        action: z.enum([
          "list_files",
          "read_file",
          "grep_files",
          "publish",
          "list_published",
          "get_published",
          "delete_published",
          "attach_media",
          "list_media",
          "get_media",
          "delete_media",
        ]),
        repo_root: z.string().optional(),
        branch: z.string().optional(),
        commit_sha: z.string().optional(),
        prefix: z.string().optional(),
        file: z.string().optional(),
        start_line: z.number().int().min(1).optional(),
        end_line: z.number().int().min(1).optional(),
        query: z.string().optional(),
        id: z.string().optional(),
        name: z.string().optional(),
        kind: z.enum(WORKBENCH_KINDS).optional(),
        language: z.string().optional(),
        target_repo: z.string().optional(),
        target_path: z.string().optional(),
        for_agent: z.string().optional(),
        author: z.string().optional(),
        summary: z.string().optional(),
        content: z.string().optional(),
        base64: z.string().optional(),
        mime_type: z.string().optional(),
        note_id: z.string().optional(),
        project: z.string().optional(),
        include_image: z.boolean().optional(),
        tags: z.array(z.string()).max(12).optional(),
        max_tokens: z.number().int().min(150).max(6000).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: mutating,
    },
    async (args) => {
      const detail = [
        `action=${args.action}`,
        args.repo_root ? `repo="${args.repo_root}"` : "",
        args.branch ? `branch=${args.branch}` : "",
        args.commit_sha ? `sha=${args.commit_sha.slice(0, 12)}` : "",
        args.file ? `file="${args.file}"` : "",
        args.name ? `name=${args.name}` : "",
        args.id ? `id=${args.id}` : "",
        args.for_agent ? `for=${args.for_agent}` : "",
        args.query ? `q="${args.query}"` : "",
      ]
        .filter(Boolean)
        .join(" ");

      return runLogged("vault_workbench", detail, async () => {
        if (args.action === "list_files") {
          const res = await listRepoFiles(engine.vdb, {
            repoRoot: args.repo_root,
            branch: args.branch,
            commitSha: args.commit_sha,
            prefix: args.prefix,
            limit: args.limit ?? 120,
          });
          const lines = [
            `REPO_FILES ${res.repoRoot} | source:${res.source} | sha:${res.commitSha ?? "unknown"}${res.ref ? ` | ref:${res.ref}` : ""} | shown:${res.files.length}/${res.total}${res.truncated ? " (truncated)" : ""}`,
            ...res.files.map(
              (f) => `- ${f.path} (${f.language}${f.lineCount ? `, ${f.lineCount}L` : ""}${f.hasContent ? ", cached" : ""})`,
            ),
          ];
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        if (args.action === "read_file") {
          if (!args.file?.trim()) {
            throw new Error(`vault_workbench(action="read_file") requires file.`);
          }
          const res = await readRepoFile(engine.vdb, {
            repoRoot: args.repo_root,
            file: args.file,
            branch: args.branch,
            commitSha: args.commit_sha,
            startLine: args.start_line,
            endLine: args.end_line,
            maxTokens: args.max_tokens,
          });
          const meta = [
            `REPO_FILE ${res.file} | repo:${res.repoRoot} | source:${res.source} | sha:${res.commitSha}${res.ref ? ` | ref:${res.ref}` : ""}`,
            `LINES ${res.startLine}-${res.endLine}/${res.totalLines} | ~${res.tokensServed}t${res.redactedSecrets > 0 ? ` | redacted_secrets:${res.redactedSecrets}` : ""}${res.truncated ? " | truncated" : ""}`,
            res.content,
          ];
          return { content: [{ type: "text", text: meta.join("\n") }] };
        }

        if (args.action === "grep_files") {
          if (!args.query?.trim()) {
            throw new Error(`vault_workbench(action="grep_files") requires query.`);
          }
          const hits = grepRepoFiles(engine.vdb.db, {
            query: args.query,
            repoRoot: args.repo_root,
            prefix: args.prefix,
            limit: args.limit ?? 25,
          });
          if (hits.length === 0) {
            return {
              content: [
                {
                  type: "text",
                  text: `GREP q="${args.query}" (0) — no matches in cached repo files. Run vault_code(action="index_repo") to cache repo files.`,
                },
              ],
            };
          }
          const uniqueShas = Array.from(new Set(hits.map((h) => h.commitSha ?? "unknown")));
          const headerSha = uniqueShas.length === 1 ? ` | sha:${uniqueShas[0]}` : "";
          const lines = [
            `GREP q="${args.query}" (${hits.length})${headerSha}`,
            ...hits.map((h) => `- ${h.file}:${h.line} | sha:${h.commitSha ?? "unknown"} | ${h.snippet}`),
          ];
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        if (args.action === "publish") {
          if (!args.name?.trim()) {
            throw new Error(`vault_workbench(action="publish") requires name.`);
          }
          if (!args.content?.trim()) {
            throw new Error(`vault_workbench(action="publish") requires content.`);
          }
          const res = publishWorkbenchItem(engine.vdb, engine.config.vaultRoot, {
            name: args.name,
            kind: args.kind,
            language: args.language,
            targetRepo: args.target_repo ?? args.repo_root,
            targetPath: args.target_path ?? args.file,
            forAgent: args.for_agent,
            author: args.author,
            summary: args.summary,
            content: args.content,
            tags: args.tags,
            secretPolicy: engine.config.secretPolicy,
          });
          const r = res.record;
          const lines = [
            `${res.created ? "WORKBENCH_PUBLISHED" : "WORKBENCH_UPDATED"} [${r.id}] ${r.name} (${r.kind}|${r.language}|rev:${r.rev}|for:${r.forAgent}|by:${r.author})`,
            r.targetRepo || r.targetPath
              ? `target: ${r.targetRepo ?? "-"} ${r.targetPath ? `-> ${r.targetPath}` : ""}`.trim()
              : "",
            r.summary ? `summary: ${r.summary}` : "",
            res.mirrorPath ? `mirror: ${res.mirrorPath}` : "",
            ...res.warnings.map((w) => `WARN: ${w}`),
          ].filter(Boolean);
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        if (args.action === "list_published") {
          const items = listWorkbenchItems(engine.vdb.db, {
            kind: args.kind,
            forAgent: args.for_agent,
            targetRepo: args.target_repo ?? args.repo_root,
            query: args.query,
            limit: args.limit ?? 20,
          });
          if (items.length === 0) {
            return {
              content: [{ type: "text", text: "WORKBENCH (0) — no published agent tools/scripts yet." }],
            };
          }
          const lines = [
            `WORKBENCH (${items.length})`,
            ...items.map(
              (r) =>
                `- [${r.id}] ${r.name} (${r.kind}|${r.language}|rev:${r.rev}|for:${r.forAgent}|by:${r.author})${r.targetPath ? ` -> ${r.targetPath}` : ""}\n  ${r.summary || "(no summary)"}`,
            ),
          ];
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        if (args.action === "get_published") {
          const { record: r, slice } = getWorkbenchItem(engine.vdb.db, {
            id: args.id,
            name: args.name,
            startLine: args.start_line,
            endLine: args.end_line,
            maxTokens: args.max_tokens,
          });
          const lines = [
            `WORKBENCH_ITEM [${r.id}] ${r.name} (${r.kind}|${r.language}|rev:${r.rev}|for:${r.forAgent}|by:${r.author})`,
            r.targetRepo || r.targetPath
              ? `TARGET: ${r.targetRepo ?? "-"} ${r.targetPath ? `-> ${r.targetPath}` : ""}`.trim()
              : "",
            r.summary ? `SUMMARY: ${r.summary}` : "",
            `LINES ${slice.startLine}-${slice.endLine}/${slice.totalLines} | sha256:${r.contentHash.slice(0, 12)} | ~${slice.tokensServed}t${slice.truncated ? " | truncated" : ""}`,
            slice.text,
          ].filter(Boolean);
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        if (args.action === "delete_published") {
          const del = deleteWorkbenchItem(engine.vdb, engine.config.vaultRoot, {
            id: args.id,
            name: args.name,
          });
          return {
            content: [
              {
                type: "text",
                text: del.archived
                  ? `WORKBENCH_ARCHIVED [${del.id}] ${del.name}`
                  : `WORKBENCH_NOT_FOUND "${args.id ?? args.name ?? ""}"`,
              },
            ],
          };
        }

        if (args.action === "attach_media") {
          const title = (args.name ?? args.summary ?? args.file ?? "Visual Reference").trim();
          const { asset, deduplicated } = await attachMediaAsset(
            engine.vdb,
            engine.config.vaultRoot,
            {
              title,
              base64: args.base64,
              repoRoot: args.repo_root,
              file: args.file,
              branch: args.branch,
              commitSha: args.commit_sha,
              mimeType: args.mime_type,
              project: args.project,
              noteId: args.note_id,
              caption: args.summary,
              tags: args.tags,
              author: args.author,
              secretPolicy: engine.config.secretPolicy,
            },
          );
          let noteLinked = "";
          if (args.note_id?.trim() && !deduplicated) {
            try {
              const p = engine.patch({
                id: args.note_id.trim(),
                op: "append_section",
                target: "Visual References",
                content: `- ${asset.obsidianEmbed}${asset.commitSha ? ` (@${asset.commitSha.slice(0, 7)})` : ""}`,
                author: args.author ?? "agent:mcp",
              });
              noteLinked = ` | linked:[${p.id}] rev:${p.rev}`;
            } catch {
              noteLinked = " | note_link:skipped";
            }
          }
          const lines = [
            `${deduplicated ? "MEDIA_EXISTS" : "MEDIA_ATTACHED"} [${asset.id}] ${asset.title} (${asset.mimeType}|${asset.byteSize}B${asset.commitSha ? `|sha:${asset.commitSha.slice(0, 12)}` : ""})${noteLinked}`,
            `path: ${asset.relPath} | url: ${asset.apiUrl} | embed: ${asset.obsidianEmbed}`,
          ];
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        if (args.action === "list_media") {
          const items = listMediaAssets(engine.vdb.db, {
            project: args.project,
            noteId: args.note_id,
            query: args.query,
            limit: args.limit ?? 20,
          });
          if (items.length === 0) {
            return {
              content: [{ type: "text", text: "NO_MATCH | MEDIA (0) — no visual references attached." }],
            };
          }
          const lines = [
            `MEDIA (${items.length})`,
            ...items.map(
              (m) =>
                `- [${m.id}] ${m.title} (${m.mimeType}|${Math.round(m.byteSize / 1024)}KiB${m.noteId ? `|note:${m.noteId}` : ""}${m.commitSha ? `|@${m.commitSha.slice(0, 7)}` : ""}) ${m.apiUrl}`,
            ),
          ];
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        if (args.action === "get_media") {
          const id = (args.id ?? args.name ?? "").trim();
          if (!id) throw new Error(`vault_workbench(action="get_media") requires id.`);
          const wantImage = args.include_image !== false;
          const res = getMediaAsset(engine.vdb.db, engine.config.vaultRoot, {
            id,
            includeBytes: wantImage,
          });
          const m = res.asset;
          const text = [
            `MEDIA [${m.id}] ${m.title} (${m.mimeType}|${m.byteSize}B|sha256:${m.sha256.slice(0, 12)}${m.commitSha ? `|commit:${m.commitSha}` : ""})`,
            m.caption ? `caption: ${m.caption}` : "",
            `path: ${m.relPath} | url: ${m.apiUrl} | embed: ${m.obsidianEmbed}`,
            wantImage && !res.inlineBase64 ? "NOTE: Image exceeds 4 MiB MCP inline cap; fetch via url." : "",
          ]
            .filter(Boolean)
            .join("\n");
          const blocks: ToolContentBlock[] = [{ type: "text", text }];
          if (wantImage && res.inlineBase64) {
            blocks.push({ type: "image", data: res.inlineBase64, mimeType: m.mimeType });
          }
          return { content: blocks };
        }

        // action === "delete_media"
        const delId = (args.id ?? args.name ?? "").trim();
        if (!delId) throw new Error(`vault_workbench(action="delete_media") requires id.`);
        const del = deleteMediaAsset(engine.vdb, engine.config.vaultRoot, delId);
        return {
          content: [
            {
              type: "text",
              text: del.deleted ? `MEDIA_DELETED [${del.id}]` : `MEDIA_NOT_FOUND [${del.id}]`,
            },
          ],
        };
      });
    },
  );
}
