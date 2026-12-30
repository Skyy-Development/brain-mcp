import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaultEngine } from "../src/store/engine.js";
import { reindexVault } from "../src/store/indexer.js";
import { getNoteByIdOrPath } from "../src/store/search.js";

describe("Index lifecycle", () => {
  let engine: VaultEngine;
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-lifecycle-"));
    engine = new VaultEngine(root);
    engine.config.autoRegenIndex = false;
    engine.init();
  });
  afterEach(() => {
    engine.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([true, false])("preserves note identity through moves and rebuilds (full=%s)", (full) => {
    const db = engine.vdb.db;
    const write = (title: string) => engine.write({ title, body: "## Notes\nInitial state", tldr: title, force: true });
    const first = write("First note");
    const second = write("Second note");
    const removed = write("Obsolete");
    engine.patch({ id: first.id, op: "append_section", target: "Notes", content: "Pelican" });
    engine.addFact({ entity: "bird", fact: "Pelican", sourceNote: first.id });
    db.prepare("INSERT INTO pins(note_id, pinned_at) VALUES (?, ?)").run(first.id, new Date().toISOString());
    const history = () => db.prepare("SELECT * FROM note_revisions WHERE note_id = ? ORDER BY rev").all(first.id);
    const revisions = history();
    expect(revisions).toHaveLength(2);

    const a = path.join(root, first.path);
    const b = path.join(root, second.path);
    fs.renameSync(a, path.join(root, "Moved.md"));
    fs.renameSync(b, a);
    fs.unlinkSync(path.join(root, removed.path));
    if (full) db.exec("DELETE FROM notes_fts");
    const stats = engine.reindex(full);
    expect(getNoteByIdOrPath(db, first.id)?.path).toBe("Moved.md");
    expect(getNoteByIdOrPath(db, second.id)?.path).toBe(first.path);
    expect(getNoteByIdOrPath(db, removed.id)).toBeNull();
    expect(engine.search({ query: "pelican" }).hits.map((h) => h.note.id)).toEqual([first.id]);
    expect(history()).toEqual(revisions);
    expect(db.prepare("SELECT note_id FROM pins").get()).toEqual({ note_id: first.id });
    expect(engine.listFacts()[0]?.sourceNote).toBe(first.id);
    expect(stats.removed).toBe(1);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("does not commit any changes for dry-run reindex", () => {
    const db = engine.vdb.db;
    const changes = () => db.prepare("SELECT total_changes() AS n").get();
    const before = changes();
    fs.writeFileSync(path.join(root, "Fresh.md"), "# Newly created");
    expect(engine.maintain({ action: "reindex", dryRun: true })).toMatchObject({ dryRun: true });
    expect(changes()).toEqual(before);
    expect(getNoteByIdOrPath(db, "fresh")).toBeNull();
  });

  it("keeps projects and unscoped checkpoints separate when compacting the whole vault", () => {
    for (const project of ["alpha", "beta", null]) {
      const title = project ?? "personal";
      engine.write({ type: "checkpoint", project, title, body: title, tldr: title, force: true });
    }
    const result = engine.maintain({ action: "compact_sessions", olderThanDays: 0 });
    expect(result.archivedIds).toHaveLength(3);
    const rollups = engine.search({ query: "", tags: ["rollup"] }).hits;
    expect(rollups).toHaveLength(3);
    for (const { note } of rollups) {
      const text = engine.read({ id: note.id, level: "full" }).content;
      for (const slug of ["alpha", "beta", "personal"]) {
        expect(text.includes(slug)).toBe(slug === (note.project ?? "personal"));
      }
    }
  });
  it("keeps revisions after an unlink-first rename, and resolves a vault-relative link to the new path", () => {
    const target = engine.write({ title: "Moving", body: "Original" });
    const from = engine.write({ title: "Source", body: "See [[02_AREAS/Moved.md#Details|target]]" });
    const old = path.join(root, target.path);
    fs.renameSync(old, path.join(root, "02_AREAS", "Moved.md"));
    engine.syncExternalFile(old);
    expect(engine.graph({ id: from.id }).edges).toContainEqual(
      expect.objectContaining({ sourceId: from.id, targetId: target.id }),
    );
    expect(engine.vdb.db.prepare("SELECT rev FROM note_revisions WHERE note_id = ?").get(target.id)).toEqual({ rev: 1 });
  });

  it("leaves existing notes intact if a scan cannot open the root", () => {
    const note = engine.write({ title: "Store", body: "Original" });
    expect(() => reindexVault(engine.vdb, path.join(root, "missing"), true)).toThrow();
    expect(engine.read({ id: note.id, level: "full" }).content).toContain("Original");
  });
});
