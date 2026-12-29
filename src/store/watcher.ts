import path from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import type { VaultEngine } from "./engine.js";

export interface WatcherHandle {
  close(): Promise<void>;
}

/**
 * Watches vault/ for external human edits (Obsidian, VS Code, git pull) and
 * incrementally syncs changed or deleted .md files into SQLite with debounce.
 */
export function startVaultWatcher(
  engine: VaultEngine,
  opts?: {
    debounceMs?: number;
    onSync?: (relPath: string, event: string) => void;
    onError?: (err: unknown) => void;
  },
): WatcherHandle {
  const debounceMs = opts?.debounceMs ?? 150;
  const timers = new Map<string, NodeJS.Timeout>();

  const scheduleSync = (filePath: string, event: string) => {
    if (!filePath.toLowerCase().endsWith(".md")) return;
    const rel = path.relative(engine.config.vaultRoot, filePath);
    if (
      rel.startsWith("..") ||
      rel.startsWith(".vault") ||
      rel.startsWith(".git") ||
      rel.startsWith(".obsidian")
    ) {
      return;
    }

    const existing = timers.get(filePath);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      timers.delete(filePath);
      try {
        engine.syncExternalFile(filePath);
        opts?.onSync?.(rel.split(path.sep).join("/"), event);
      } catch (err) {
        opts?.onError?.(err);
      }
    }, debounceMs);

    timers.set(filePath, timer);
  };

  const watcher: FSWatcher = chokidar.watch(engine.config.vaultRoot, {
    ignoreInitial: true,
    persistent: true,
    awaitWriteFinish: {
      stabilityThreshold: 120,
      pollInterval: 40,
    },
    ignored: (targetPath: string) => {
      const norm = targetPath.replace(/\\/g, "/");
      return (
        norm.includes("/.vault/") ||
        norm.endsWith("/.vault") ||
        norm.includes("/.git/") ||
        norm.includes("/.obsidian/") ||
        norm.includes("/node_modules/") ||
        norm.endsWith(".tmp")
      );
    },
  });

  watcher
    .on("add", (p) => scheduleSync(p, "add"))
    .on("change", (p) => scheduleSync(p, "change"))
    .on("unlink", (p) => scheduleSync(p, "unlink"))
    .on("error", (err) => opts?.onError?.(err));

  return {
    async close() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      await watcher.close();
    },
  };
}
