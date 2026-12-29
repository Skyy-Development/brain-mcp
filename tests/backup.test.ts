import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backupVaultDatabase } from "../src/store/backup.js";
import { claimWork, createHandoff, listActiveClaims, listHandoffs } from "../src/store/collab.js";
import { VaultEngine } from "../src/store/engine.js";
import { attachMediaAsset, getMediaAsset } from "../src/store/media.js";
import { getWorkbenchItem, listWorkbenchItems, publishWorkbenchItem } from "../src/store/workbench.js";
import { addTask, listTasks } from "../src/store/workspace.js";

describe("SQLite recovery", () => {
  let base: string;
  let root: string;
  let source: VaultEngine;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "vault-backup-"));
    root = path.join(base, "live");
    source = new VaultEngine(root);
    source.init();
  });

  afterEach(() => {
    source.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("recovers committed WAL data, structured records and media with matching files", async () => {
    source.vdb.db.exec("PRAGMA wal_autocheckpoint = 0; PRAGMA wal_checkpoint(TRUNCATE);");
    const note = source.write({ title: "Recovery", tldr: "Recovery plan", body: "## Plan\nStart" });
    source.patch({ id: note.id, op: "append_section", target: "Plan", content: "Verify snapshot" });
    const { task } = addTask(source.vdb, root, {
      title: "Recover database", status: "in_progress", linkedNote: note.id,
    });
    const { record: fact } = source.addFact({ entity: "store", fact: "Uses SQLite", sourceNote: note.id });
    const { claims } = claimWork(source.vdb, root, { agentId: "a", resources: ["src/db.ts"] });
    const { handoff } = createHandoff(source.vdb, root, {
      fromAgent: "a", toAgent: "b", summary: "Review", files: ["src/recovery.ts"], commitSha: "abc1234",
    });
    const { record } = publishWorkbenchItem(source.vdb, root, {
      name: "restore-plan", kind: "spec", content: "Check records",
    });
    const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
    const { asset } = await attachMediaAsset(source.vdb, root, { title: "Sample", noteId: note.id, base64 });
    expect(fs.statSync(`${source.config.dbPath}-wal`).size).toBeGreaterThan(0);

    const snapshot = await backupVaultDatabase(root, path.join(base, "backups", "snapshot.db"));
    expect(snapshot.sizeBytes).toBeGreaterThan(0);
    const restoredRoot = path.join(base, "restored");
    fs.cpSync(root, restoredRoot, {
      recursive: true,
      filter: (file) => !file.startsWith(source.config.dbPath),
    });
    fs.copyFileSync(snapshot.path, path.join(restoredRoot, ".vault", "index.db"), fs.constants.COPYFILE_EXCL);
    addTask(source.vdb, root, { title: "Created after backup" });

    const restored = new VaultEngine(restoredRoot);
    try {
      restored.init();
      restored.reindex(true);
      const { db } = restored.vdb;
      expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(restored.read({ id: note.id, level: "full" }).content).toContain("Verify snapshot");
      expect(db.prepare("SELECT rev FROM note_revisions WHERE note_id = ? ORDER BY rev").all(note.id))
        .toEqual([{ rev: 1 }, { rev: 2 }]);
      expect(listTasks(db)).toEqual([task]);
      expect(restored.listFacts()).toEqual([fact]);
      expect(listActiveClaims(db)).toEqual(claims);
      expect(listHandoffs(db)).toEqual([handoff]);
      expect(getWorkbenchItem(db, { id: record.id }).record).toEqual(record);
      expect(getMediaAsset(db, restoredRoot, { id: asset.id, includeBytes: true }).inlineBase64).toBe(base64);
    } finally {
      restored.close();
    }

    // The human-readable mirrors are notes, not an import of the original tables.
    const mdRoot = path.join(base, "markdown-only");
    fs.cpSync(restoredRoot, mdRoot, {
      recursive: true,
      filter: (file) => fs.statSync(file).isDirectory() || file.endsWith(".md"),
    });
    const markdownOnly = new VaultEngine(mdRoot);
    try {
      markdownOnly.init();
      markdownOnly.reindex(true);
      const { db } = markdownOnly.vdb;
      expect(markdownOnly.read({ id: note.id, level: "full" }).content).toContain("Verify snapshot");
      expect(listTasks(db)).toEqual([]);
      expect(markdownOnly.listFacts()).toEqual([]);
      expect(listActiveClaims(db)).toEqual([]);
      expect(listHandoffs(db)).toEqual([]);
      expect(listWorkbenchItems(db)).toEqual([]);
    } finally {
      markdownOnly.close();
    }
  });

  it("rejects missing roots, existing files and leftover SQLite sidecars", async () => {
    const missing = path.join(base, "missing");
    const target = path.join(base, "copy.db");
    await expect(backupVaultDatabase(missing, target)).rejects.toThrow(/not found/);
    expect(fs.existsSync(missing)).toBe(false);
    await expect(backupVaultDatabase(root, source.config.dbPath)).rejects.toThrow(/exists/);
    fs.writeFileSync(`${target}-wal`, "old sidecar");
    await expect(backupVaultDatabase(root, target)).rejects.toThrow(/exists/);
    expect(fs.existsSync(target)).toBe(false);
    fs.writeFileSync(target, "keep");
    await expect(backupVaultDatabase(root, target)).rejects.toThrow(/exists/);
    expect(fs.readFileSync(target, "utf8")).toBe("keep");
  });

  it("publishes only one complete backup when two writers choose the same output", async () => {
    const target = path.join(base, "snapshots", "copy.db");
    const writes = await Promise.allSettled([
      backupVaultDatabase(root, target),
      backupVaultDatabase(root, target),
    ]);
    expect(writes.map((w) => w.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(fs.readdirSync(path.dirname(target))).toEqual(["copy.db"]);
    if (process.platform !== "win32") expect(fs.statSync(target).mode & 0o777).toBe(0o600);
  });
});
