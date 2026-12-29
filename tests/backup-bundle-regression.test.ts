import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backupVaultBundle, restoreVaultBundle, RESTORE_INCOMPLETE_MARKER } from "../src/store/backup.js";
import { claimWork, createHandoff, listActiveClaims, listHandoffs } from "../src/store/collab.js";
import { VaultEngine } from "../src/store/engine.js";
import { attachMediaAsset, getMediaAsset } from "../src/store/media.js";
import { publishWorkbenchItem, getWorkbenchItem } from "../src/store/workbench.js";
import { addTask, listTasks } from "../src/store/workspace.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

let temp: string;
let root: string;
let bundle: string;
let recovered: string;

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "brain-full-backup-"));
  root = path.join(temp, "source");
  bundle = path.join(temp, "bundle");
  recovered = path.join(temp, "recovered");
});
afterEach(() => fs.rmSync(temp, { recursive: true, force: true }));

async function seed() {
  const source = new VaultEngine(root);
  try {
    source.init();
    const note = source.write({ title: "Synthetic recovery", body: "## Plan\nOriginal", tldr: "Offline copy" });
    source.patch({ id: note.id, op: "append_section", target: "Plan", content: "Revision two" });
    const fact = source.addFact({ entity: "backup", fact: "Verify it", sourceNote: note.id }).record;
    const { task } = addTask(source.vdb, root, { title: "Synthetic task", linkedNote: note.id, status: "in_progress" });
    const { claims } = claimWork(source.vdb, root, { agentId: "source-agent", resources: ["src/store.ts"] });
    const { handoff } = createHandoff(source.vdb, root, { fromAgent: "source-agent", toAgent: "reviewer", summary: "Synthetic handoff", commitSha: "abcdef1" });
    const { record } = publishWorkbenchItem(source.vdb, root, { name: "synthetic-artifact", kind: "spec", content: "Recovery case" });
    const { asset } = await attachMediaAsset(source.vdb, root, { title: "Synthetic image", noteId: note.id, base64: PNG });
    source.vdb.db.prepare("INSERT INTO pins(note_id, pinned_at) VALUES (?, ?)").run(note.id, new Date().toISOString());
    source.vdb.db.prepare("INSERT INTO scratchpad(scope,key,value,token_count,updated_at) VALUES ('global','fixture','keep',1,?)").run(new Date().toISOString());
    const history = source.vdb.db.prepare("SELECT rev, content FROM note_revisions WHERE note_id = ? ORDER BY rev").all(note.id);
    // Generated board notes need not be refreshed before backup: these are derived from SQL.
    fs.mkdirSync(path.join(root, "empty-folder"));
    fs.mkdirSync(path.join(root, ".obsidian"));
    fs.writeFileSync(path.join(root, ".obsidian", "fixture.json"), "{}");
    return { note, fact, task, claims, handoff, record, asset, history };
  } finally { source.close(); }
}

function checkRecovered(expected: Awaited<ReturnType<typeof seed>>) {
  const restore = new VaultEngine(recovered);
  try {
    restore.init();
    restore.reindex(true);
    expect(restore.vdb.db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(restore.vdb.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(restore.read({ id: expected.note.id, level: "full" }).content).toContain("Revision two");
    expect(restore.read({ id: expected.note.id, level: "full" }).content).not.toContain("Post-backup change");
    expect(restore.vdb.db.prepare("SELECT rev, content FROM note_revisions WHERE note_id = ? ORDER BY rev").all(expected.note.id)).toEqual(expected.history);
    expect(restore.listFacts()).toContainEqual(expected.fact);
    expect(listTasks(restore.vdb.db)).toEqual([expected.task]);
    expect(listActiveClaims(restore.vdb.db)).toEqual(expected.claims);
    expect(listHandoffs(restore.vdb.db)).toEqual([expected.handoff]);
    expect(getWorkbenchItem(restore.vdb.db, { id: expected.record.id }).record).toEqual(expected.record);
    expect(getMediaAsset(restore.vdb.db, recovered, { id: expected.asset.id, includeBytes: true }).inlineBase64).toBe(PNG);
    expect(restore.vdb.db.prepare("SELECT note_id FROM pins").get()).toEqual({ note_id: expected.note.id });
    expect(restore.vdb.db.prepare("SELECT value FROM scratchpad WHERE key='fixture'").get()).toEqual({ value: "keep" });
    expect(fs.readdirSync(path.join(recovered, "empty-folder"))).toEqual([]);
    expect(fs.readFileSync(path.join(recovered, ".obsidian", "fixture.json"), "utf8")).toBe("{}");
    expect(fs.existsSync(path.join(recovered, RESTORE_INCOMPLETE_MARKER))).toBe(false);
    expect(fs.existsSync(`${recovered}${RESTORE_INCOMPLETE_MARKER}`)).toBe(false);
  } finally { restore.close(); }
}

describe("full vault backup and recovery", () => {
  it("round-trips durable state, Markdown identity, media, config and extra files", async () => {
    const expected = await seed();
    const result = await backupVaultBundle(root, bundle);
    expect(result.fileCount).toBeGreaterThan(7);
    expect(result.sizeBytes).toBeGreaterThan(0);
    expect(fs.readdirSync(path.join(bundle, "vault", ".vault"))).not.toContain("index.db-wal");
    const manifest = fs.readFileSync(path.join(bundle, "manifest.json"), "utf8");
    const source = new VaultEngine(root);
    try {
      source.patch({ id: expected.note.id, op: "append_section", target: "Plan", content: "Post-backup change" });
      addTask(source.vdb, root, { title: "Post-backup task" });
    } finally { source.close(); }
    await restoreVaultBundle(bundle, recovered);
    checkRecovered(expected);
    expect(fs.readFileSync(path.join(bundle, "manifest.json"), "utf8")).toBe(manifest);
    if (process.platform !== "win32") {
      expect(fs.statSync(bundle).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(bundle, "vault", ".vault", "index.db")).mode & 0o777).toBe(0o600);
    }
  });

  it("rejects an externally edited indexed note and a missing indexed note without publishing a partial bundle", async () => {
    const expected = await seed();
    const note = path.join(root, expected.note.path);
    fs.appendFileSync(note, "\nExternal unindexed edit\n");
    await expect(backupVaultBundle(root, bundle)).rejects.toThrow(/Markdown\/SQLite mismatch/);
    expect(fs.existsSync(bundle)).toBe(false);
    fs.unlinkSync(note);
    await expect(backupVaultBundle(root, bundle)).rejects.toThrow(/Missing indexed Markdown note/);
    expect(fs.existsSync(bundle)).toBe(false);
  });

  it("rejects missing or corrupted media despite successful SQLite integrity", async () => {
    const expected = await seed();
    fs.appendFileSync(path.join(root, expected.asset.relPath), "altered");
    await expect(backupVaultBundle(root, bundle)).rejects.toThrow(/Media\/SQLite mismatch/);
    expect(fs.existsSync(bundle)).toBe(false);
    fs.unlinkSync(path.join(root, expected.asset.relPath));
    await expect(backupVaultBundle(root, bundle)).rejects.toThrow(/Media\/SQLite mismatch/);
    expect(fs.existsSync(bundle)).toBe(false);
  });

  it("refuses an overlapping destination, existing directory and competing backups", async () => {
    await seed();
    const nested = path.join(root, "new", "backup");
    await expect(backupVaultBundle(root, nested)).rejects.toThrow(/must not overlap/);
    expect(fs.existsSync(path.dirname(nested))).toBe(false);
    const results = await Promise.allSettled([backupVaultBundle(root, bundle), backupVaultBundle(root, bundle)]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    fs.mkdirSync(recovered);
    fs.writeFileSync(path.join(recovered, "keep"), "don't replace");
    await expect(restoreVaultBundle(bundle, recovered)).rejects.toThrow(/already exists/);
    expect(fs.readFileSync(path.join(recovered, "keep"), "utf8")).toBe("don't replace");
  });

  it("rejects modified, missing and unlisted bundle contents before initialization", async () => {
    const expected = await seed();
    await backupVaultBundle(root, bundle);
    const note = path.join(bundle, "vault", expected.note.path);
    const original = fs.readFileSync(note);
    fs.appendFileSync(note, "tampered");
    await expect(restoreVaultBundle(bundle, recovered)).rejects.toThrow(/checksum mismatch/);
    expect(fs.existsSync(recovered)).toBe(false);
    fs.unlinkSync(note);
    await expect(restoreVaultBundle(bundle, recovered)).rejects.toThrow(/do not match the manifest/);
    fs.writeFileSync(note, original);
    fs.writeFileSync(path.join(bundle, "vault", "unexpected.txt"), "unlisted");
    await expect(restoreVaultBundle(bundle, recovered)).rejects.toThrow(/do not match the manifest/);
    expect(fs.existsSync(recovered)).toBe(false);
  });

  it("rejects symlinks, traversal manifests and unfinished restores", async (ctx) => {
    if (process.platform === "win32") return ctx.skip();
    await seed();
    const outside = path.join(temp, "outside.txt");
    fs.writeFileSync(outside, "fixture outside vault");
    const link = path.join(root, "link.txt");
    fs.symlinkSync(outside, link);
    await expect(backupVaultBundle(root, bundle)).rejects.toThrow(/symlink/);
    expect(fs.existsSync(bundle)).toBe(false);
    fs.unlinkSync(link);
    await backupVaultBundle(root, bundle);
    const manifestPath = path.join(bundle, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.files[0].path = "../outside.txt";
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    await expect(restoreVaultBundle(bundle, recovered)).rejects.toThrow(/Invalid or duplicate bundle file entry/);
    expect(fs.readFileSync(outside, "utf8")).toBe("fixture outside vault");
    fs.unlinkSync(manifestPath);
    await expect(restoreVaultBundle(bundle, recovered)).rejects.toThrow(/Missing complete/);
    const reservation = `${recovered}${RESTORE_INCOMPLETE_MARKER}`;
    fs.writeFileSync(reservation, "simulated crash before mkdir");
    expect(() => new VaultEngine(recovered)).toThrow(/Incomplete vault restore/);
    expect(fs.existsSync(recovered)).toBe(false);
    fs.unlinkSync(reservation);
    fs.mkdirSync(recovered);
    fs.writeFileSync(path.join(recovered, RESTORE_INCOMPLETE_MARKER), "simulated interrupted restore");
    expect(() => new VaultEngine(recovered)).toThrow(/Incomplete vault restore/);
    expect(fs.existsSync(path.join(recovered, ".vault", "index.db"))).toBe(false);
  });

  it("backs up and restores through the built CLI with explicit offline and destination checks", async () => {
    const expected = await seed();
    const cli = (...args: string[]) => spawnSync(process.execPath, ["dist/cli.js", ...args], { encoding: "utf8", timeout: 10000 });
    const unsafe = cli("backup", bundle, "--full", "--root", root);
    expect(unsafe.status).toBe(1);
    expect(unsafe.stderr).toContain("requires --full --offline");
    expect(fs.existsSync(bundle)).toBe(false);
    const saved = cli("backup", bundle, "--full", "--offline", "--root", root);
    expect(saved.status, saved.stderr).toBe(0);
    expect(saved.stdout).toContain("Saved verified full vault bundle");
    const noRoot = cli("restore", bundle);
    expect(noRoot.status).toBe(1);
    const restored = cli("restore", bundle, "--root", recovered);
    expect(restored.status, restored.stderr).toBe(0);
    expect(restored.stdout).toContain("Restored verified vault");
    checkRecovered(expected);
  });
});
