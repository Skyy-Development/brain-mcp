import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadVaultConfig } from "../core/config.js";

/** Snapshot all committed SQLite state, including transactions still in WAL.
 * The matching Markdown, media and configuration files must be saved separately.
 */
export async function backupVaultDatabase(
  vaultRoot: string,
  destination: string,
): Promise<{ path: string; sizeBytes: number }> {
  const { dbPath } = loadVaultConfig(vaultRoot);
  if (!fs.statSync(dbPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Vault database not found: ${dbPath}`);
  }
  if (!destination.trim() || /[-](wal|shm|journal)$/i.test(destination)) {
    throw new Error("Provide a new backup file path, avoiding SQLite sidecar names.");
  }
  const target = path.resolve(destination);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    if (fs.lstatSync(target + suffix, { throwIfNoEntry: false })) {
      throw new Error(`Backup destination or sidecar already exists: ${target + suffix}`);
    }
  }

  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(path.join(parent, ".vault-backup-"));
  const snapshot = path.join(staging, "index.db");
  try {
    // Opening via VaultEngine would bootstrap a new DB at a mistyped root
    // and run migrations or modify an existing source before the backup.
    const source = new DatabaseSync(dbPath, { readOnly: true });
    try {
      if (!source.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'notes'").get()) {
        throw new Error(`Uninitialized vault database: ${dbPath}`);
      }
      const { backup } = await import("node:sqlite");
      if (typeof backup === "function") {
        await backup(source, snapshot);
      } else {
        // Node 22.13–22.15 supports SQLite snapshots via VACUUM INTO.
        source.prepare("VACUUM INTO ?").run(snapshot);
      }
    } finally {
      source.close();
    }

    fs.chmodSync(snapshot, 0o600);
    const copy = new DatabaseSync(snapshot, { readOnly: true });
    try {
      const result = copy.prepare("PRAGMA quick_check").get();
      if (result?.quick_check !== "ok") throw new Error("SQLite backup failed quick_check.");
    } finally {
      copy.close();
    }

    const sizeBytes = fs.statSync(snapshot).size;
    // Publish only the verified file. Unlike rename, link fails atomically
    // if another process created the destination while we were copying.
    fs.linkSync(snapshot, target);
    return { path: target, sizeBytes };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
