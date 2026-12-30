import { z } from "zod";
import {
  blameFixAtRef,
  findCodeCommitsAtRef,
  getCodeDependenciesAtRef,
  getCodeIndexStats,
  indexGitHubRepository,
  indexRepository,
  ingestRemoteFiles,
  searchCodeSymbolsAtRef,
  type CodeCommitRecord,
  type CodeSymbolRecord,
} from "../../store/code-memory.js";
import { parseGitHubRepo } from "../../store/github.js";
import type { ToolPackContext, ToolTextResult } from "./shared.js";

function commitRef(c: CodeCommitRecord) {
  return {
    repoRoot: c.repoRoot, sha: c.sha, committedAt: c.committedAt,
    subject: c.subject.slice(0, 200), fileCount: c.files.length, files: c.files.slice(0, 5),
  };
}

function symbolRef(s: CodeSymbolRecord) {
  return {
    id: s.id, name: s.name, kind: s.kind, repoRoot: s.repoRoot,
    relPath: s.relPath, startLine: s.startLine, endLine: s.endLine,
  };
}

function formatFileList(files: string[], maxShown = 5): string {
  if (files.length === 0) return "(none)";
  const shown = files.slice(0, maxShown);
  const rest = files.length - shown.length;
  return rest > 0 ? `${shown.join(", ")} (+${rest} more)` : shown.join(", ");
}

/**
 * Registers `vault_code` — Code-Aware Memory for repository indexing, symbol
 * search, git commit history, file import/importer graph, bug-fix blame, and stats.
 */
export function registerCodeToolPack(ctx: ToolPackContext): void {
  const { server, engine, mutating, authIdentity, runLogged } = ctx;

  server.registerTool(
    "vault_code",
    {
      description:
        "Code-aware memory: index_repo (local or GitHub URL w/ SHA-pinned tarball & GITHUB_TOKEN), ingest_files (verified remote push), search_symbols, find_commits, deps, blame_fix, stats.",
      inputSchema: {
        action: z.enum([
          "index_repo",
          "ingest_files",
          "search_symbols",
          "find_commits",
          "deps",
          "blame_fix",
          "stats",
        ]),
        repo_root: z.string().optional(),
        branch: z.string().optional(),
        expected_head_sha: z.string().optional(),
        commit_sha: z.string().optional(),
        base_sha: z.string().optional(),
        files: z
          .array(
            z.object({
              path: z.string(),
              content: z.string(),
              sha256: z.string(),
            }),
          )
          .max(100)
          .optional(),
        commits: z
          .array(
            z.object({
              sha: z.string(),
              author: z.string().optional(),
              committed_at: z.string().optional(),
              subject: z.string(),
              files: z.array(z.string()).optional(),
            }),
          )
          .max(200)
          .optional(),
        remove_files: z.array(z.string()).max(100).optional(),
        replace_index: z.boolean().optional(),
        query: z.string().optional(),
        file: z.string().optional(),
        symbol: z.string().optional(),
        kind: z.string().optional(),
        max_files: z.number().int().min(1).max(5000).optional(),
        max_commits: z.number().int().min(1).max(500).optional(),
        limit: z.number().int().min(1).max(30).optional(),
      },
      annotations: mutating,
    },
    async (args) => {
      const detail = [
        `action=${args.action}`,
        args.repo_root ? `repo="${args.repo_root}"` : "",
        args.branch ? `branch=${args.branch}` : "",
        args.commit_sha ? `sha=${args.commit_sha.slice(0, 7)}` : "",
        args.files?.length ? `files=${args.files.length}` : "",
        args.query ? `q="${args.query}"` : "",
        args.symbol ? `sym="${args.symbol}"` : "",
        args.file ? `file="${args.file}"` : "",
        args.kind ? `kind=${args.kind}` : "",
      ]
        .filter(Boolean)
        .join(" ");

      const clearRepoRefresh = (repoKey: string): number =>
        engine.vdb.withTransaction(() => {
          const info = engine.vdb.db
            .prepare(
              `DELETE FROM verifications
               WHERE target_type = 'repo' AND target_id = ? AND status = 'refresh_requested'`,
            )
            .run(repoKey);
          return Number(info.changes);
        });

      const reply = (text: string, data: object, truncated = false): ToolTextResult => ({
        content: [{ type: "text", text }],
        structuredContent: { action: args.action, data, truncated },
      });

      return runLogged("vault_code", detail, async () => {
        if (args.action === "index_repo") {
          const targetRoot = args.repo_root?.trim() || process.cwd();
          const gh = parseGitHubRepo(targetRoot);

          if (gh) {
            const res = await indexGitHubRepository(engine.vdb, targetRoot, {
              branch: args.branch,
              expectedHeadSha: args.expected_head_sha,
              maxFiles: args.max_files,
              maxCommits: args.max_commits,
            });
            const cleared = clearRepoRefresh(res.repoRoot);
            const clearedTail = cleared > 0 ? ` | refresh_cleared:${cleared}` : "";
            const fbTail = res.fallbackReason ? ` | fallback:${res.fallbackReason}` : "";
            const text =
              `GITHUB_INDEXED ${res.repoRoot}@${res.branch} (${res.headSha.slice(0, 7)} verified, mode:${res.syncMode}, ${res.isPrivate ? "private" : "public"}, ${res.apiCalls} api, ${res.durationMs}ms)` +
              ` | files:${res.filesScanned} (upd:${res.filesUpdated}, rm:${res.filesRemoved}, skip:${res.filesSkipped})` +
              ` | symbols:${res.symbolsIndexed} | deps:${res.depsIndexed} | commits:${res.commitsIndexed}${fbTail}${clearedTail}`;
            return reply(text, { ...res, refreshCleared: cleared });
          }

          const res = indexRepository(engine.vdb, targetRoot, {
            maxFiles: args.max_files,
            maxCommits: args.max_commits,
          });
          const cleared = clearRepoRefresh(res.repoRoot);
          const clearedTail = cleared > 0 ? ` | refresh_cleared:${cleared}` : "";
          const text =
            `CODE_INDEXED ${res.repoRoot} (${res.durationMs}ms)` +
            ` | files:${res.filesScanned} (upd:${res.filesUpdated}, rm:${res.filesRemoved})` +
            ` | symbols:${res.symbolsIndexed} | deps:${res.depsIndexed}` +
            ` | commits:${res.commitsIndexed} | git:${res.gitAvailable ? "ok" : "unavailable"}${clearedTail}`;
          return reply(text, { ...res, refreshCleared: cleared });
        }

        if (args.action === "ingest_files") {
          if (!args.repo_root?.trim()) {
            throw new Error(
              `vault_code(action="ingest_files") requires canonical repo_root (e.g. "https://github.com/owner/repo" or "owner/repo").`,
            );
          }
          if (!args.commit_sha?.trim()) {
            throw new Error(
              `vault_code(action="ingest_files") requires commit_sha (7-40 hex chars).`,
            );
          }
          const res = ingestRemoteFiles(engine.vdb, {
            repoRoot: args.repo_root,
            authIdentity: authIdentity ?? "",
            commitSha: args.commit_sha,
            baseSha: args.base_sha,
            files: args.files,
            commits: args.commits?.map((c) => ({
              sha: c.sha,
              author: c.author,
              committedAt: c.committed_at,
              subject: c.subject,
              files: c.files,
            })),
            removeFiles: args.remove_files,
            replaceIndex: Boolean(args.replace_index),
          });
          const cleared = clearRepoRefresh(res.repoRoot);
          const clearedTail = cleared > 0 ? ` | refresh_cleared:${cleared}` : "";
          const modeTag = res.replaced
            ? "replace"
            : res.idempotentReplay
              ? "replay"
              : "delta";
          const text =
            `CODE_INGESTED ${res.repoRoot}@${res.commitSha.slice(0, 7)} (mode:${modeTag}, ${res.durationMs}ms)` +
            ` | files:${res.filesScanned} (upd:${res.filesUpdated}, rm:${res.filesRemoved}, skip:${res.filesSkipped})` +
            ` | symbols:${res.symbolsIndexed} | deps:${res.depsIndexed} | commits:${res.commitsIndexed}${clearedTail}`;
          return reply(text, { ...res, mode: modeTag, refreshCleared: cleared });
        }

        if (args.action === "search_symbols") {
          const q = (args.query ?? args.symbol ?? "").trim();
          if (!q) {
            throw new Error(`vault_code(action="search_symbols") requires query or symbol.`);
          }
          const limit = args.limit ?? 15;
          const res = await searchCodeSymbolsAtRef(engine.vdb, {
            query: q,
            repoRoot: args.repo_root,
            branch: args.branch,
            commitSha: args.commit_sha,
            kind: args.kind,
            limit: limit + 1,
          });
          const hits = res.items.slice(0, limit);
          const refTag = `${res.commitSha ? ` | sha:${res.commitSha}` : ""}${res.ref ? ` | ref:${res.ref}` : ""}`;
          const data = {
            repoRoot: res.repoRoot,
            commitSha: res.commitSha,
            ...(res.ref ? { ref: res.ref } : {}),
            coverage: res.coverage,
            count: hits.length,
            items: hits.map(symbolRef),
          };
          if (hits.length === 0) {
            const hint = res.ref ? " Results cover the available source subset only." : ' Run vault_code(action="index_repo") if not indexed.';
            return reply(`SYMBOLS q="${q}" (0)${refTag} — no matches.${hint}`, data);
          }
          const lines = [
            `SYMBOLS q="${q}" (${hits.length})${args.kind ? ` kind:${args.kind}` : ""}${refTag} | coverage:${res.coverage}`,
            ...hits.map(
              (s, idx) =>
                `${idx + 1}. ${s.kind} ${s.name} — ${s.relPath}:${s.startLine}-${s.endLine}\n   ${s.signature}`,
            ),
          ];
          return reply(lines.join("\n"), data, res.items.length > limit);
        }

        if (args.action === "find_commits") {
          const limit = args.limit ?? 15;
          const res = await findCodeCommitsAtRef(engine.vdb, {
            query: args.query,
            file: args.file,
            repoRoot: args.repo_root,
            branch: args.branch,
            commitSha: args.commit_sha,
            limit: limit + 1,
          });
          const commits = res.items.slice(0, limit);
          const refTag = `${res.commitSha ? ` | sha:${res.commitSha}` : ""}${res.ref ? ` | ref:${res.ref}` : ""}`;
          const data = {
            repoRoot: res.repoRoot,
            commitSha: res.commitSha,
            ...(res.ref ? { ref: res.ref } : {}),
            historyScope: res.historyScope,
            count: commits.length,
            items: commits.map(commitRef),
          };
          const filterTag = [
            args.query ? `q="${args.query}"` : "",
            args.file ? `file="${args.file}"` : "",
          ]
            .filter(Boolean)
            .join(" ");
          if (commits.length === 0) {
            return reply(`COMMITS (0)${filterTag ? ` ${filterTag}` : ""}${refTag} — no matches.`, data);
          }
          const lines = [
            `COMMITS (${commits.length})${filterTag ? ` ${filterTag}` : ""}${refTag} | history:${res.historyScope}`,
            ...commits.map(
              (c, idx) =>
                `${idx + 1}. ${c.shortSha} ${c.committedAt.slice(0, 10)} (${c.author}) ${c.subject}\n   files: ${formatFileList(c.files)}`,
            ),
          ];
          return reply(lines.join("\n"), data, res.items.length > limit || commits.some((c) => c.files.length > 5));
        }

        if (args.action === "deps") {
          const file = args.file?.trim();
          if (!file) {
            throw new Error(`vault_code(action="deps") requires file.`);
          }
          const res = await getCodeDependenciesAtRef(engine.vdb, {
            file,
            repoRoot: args.repo_root,
            branch: args.branch,
            commitSha: args.commit_sha,
          });
          const refTag = `${res.commitSha ? ` | sha:${res.commitSha}` : ""}${res.ref ? ` | ref:${res.ref}` : ""}`;
          const lines = [
            `DEPS ${res.file}${refTag} | coverage:${res.coverage} | imports:${res.imports.length} | imported_by:${res.importedBy.length}`,
            ...(res.fileFound ? [] : ["File not found in the searched source set; this does not establish absence from the complete repository."]),
          ];
          if (res.imports.length > 0) {
            lines.push("IMPORTS:");
            for (const imp of res.imports) {
              lines.push(`- ${imp.targetSpec} -> ${imp.resolvedPath ?? (imp.targetSpec.startsWith(".") ? "(unresolved relative path)" : "(external or unresolved)")}`);
            }
          }
          if (res.importedBy.length > 0) {
            lines.push("IMPORTED_BY:");
            for (const src of res.importedBy) {
              lines.push(`- ${src}`);
            }
          }
          const cap = 100;
          return reply(lines.join("\n"), {
            file: res.file,
            fileFound: res.fileFound,
            coverage: res.coverage,
            repoRoot: res.repoRoot,
            commitSha: res.commitSha,
            ...(res.ref ? { ref: res.ref } : {}),
            importCount: res.imports.length,
            importedByCount: res.importedBy.length,
            imports: res.imports.slice(0, cap),
            importedBy: res.importedBy.slice(0, cap),
          }, res.imports.length > cap || res.importedBy.length > cap);
        }

        if (args.action === "blame_fix") {
          const q = (args.query ?? args.symbol ?? args.file ?? "").trim();
          if (!q) {
            throw new Error(`vault_code(action="blame_fix") requires query.`);
          }
          const res = await blameFixAtRef(engine.vdb, {
            query: q,
            repoRoot: args.repo_root,
            branch: args.branch,
            commitSha: args.commit_sha,
            limit: args.limit ?? 8,
          });
          const refTag = `${res.commitSha ? ` | sha:${res.commitSha}` : ""}${res.ref ? ` | ref:${res.ref}` : ""}`;
          const lines = [
            `BLAME_FIX q="${res.query}"${refTag} | commits:${res.commits.length} | symbols:${res.symbols.length} | notes:${res.notes.length}`,
          ];
          if (res.commits.length > 0) {
            lines.push("COMMITS:");
            for (const c of res.commits) {
              lines.push(
                `- ${c.shortSha} ${c.committedAt.slice(0, 10)} (${c.author}) ${c.subject} [${formatFileList(c.files, 4)}]`,
              );
            }
          }
          if (res.symbols.length > 0) {
            lines.push("SYMBOLS:");
            for (const s of res.symbols) {
              lines.push(`- ${s.kind} ${s.name} (${s.relPath}:${s.startLine}-${s.endLine}) — ${s.signature}`);
            }
          }
          if (res.notes.length > 0) {
            lines.push("NOTES:");
            for (const n of res.notes) {
              lines.push(`- [${n.id}] ${n.title} (${n.type}) — ${n.tldr}`);
            }
          }
          return reply(lines.join("\n"), {
            repoRoot: res.repoRoot,
            commitSha: res.commitSha,
            ...(res.ref ? { ref: res.ref } : {}),
            commits: res.commits.map(commitRef),
            symbols: res.symbols.map(symbolRef),
            notes: res.notes.map(({ id, type, path, updatedAt }) => ({ id, type, path, updatedAt })),
          }, res.commits.some((c) => c.files.length > 4));
        }

        // action === "stats"
        const st = getCodeIndexStats(engine.vdb.db, args.repo_root);
        const lines = [
          `CODE_STATS repos:${st.repos.length} | files:${st.totalFiles} | symbols:${st.totalSymbols} | deps:${st.totalDeps} | commits:${st.totalCommits}`,
          ...st.repos.map(
            (r) =>
              `- ${r.repoRoot} | files:${r.fileCount} | symbols:${r.symbolCount} | deps:${r.depCount} | commits:${r.commitCount} | indexed:${r.lastIndexedAt ?? "never"} | latest_commit:${r.latestCommitAt ?? "none"}`,
          ),
        ];
        return reply(lines.join("\n"), { ...st, repoCount: st.repos.length, repos: st.repos.slice(0, 100) }, st.repos.length > 100);
      });
    },
  );
}
