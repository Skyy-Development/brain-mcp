import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseMarkdownNote, splitFrontmatter } from "../src/core/parser.js";
import { SecurityError } from "../src/core/security.js";
import { ConflictError, VaultEngine } from "../src/store/engine.js";
import { restoreNoteRevision } from "../src/store/intelligence.js";

describe("Vault note integrity", () => {
  let root: string;
  let engine: VaultEngine;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-integrity-"));
    engine = new VaultEngine(root);
    engine.config.autoRegenIndex = false;
    engine.config.secretPolicy = "block";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    engine.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses a second project overview without overwriting the first", () => {
    const overview = engine.write({ type: "project", project: "editor", title: "Editor", body: "Original" });
    const file = path.join(root, overview.path);
    const original = fs.readFileSync(file, "utf8");

    expect(() => engine.write({
      type: "project", project: "editor", title: "Other", body: "Unrelated", force: true,
    })).toThrow(/already exists/i);
    expect(fs.readFileSync(file, "utf8")).toEqual(original);
    expect(engine.read({ id: overview.id, level: "meta" }).note.rev).toBe(1);
  });

  it("archives matching basenames separately and retains history and fact provenance", () => {
    const notes = ["one", "two"].map((project) =>
      engine.write({ type: "project", project, title: project, body: project, facts: [project], force: true }),
    );
    const archived = notes.map((note) => engine.archiveNote(note.id));
    expect(archived[0]!.newPath).not.toEqual(archived[1]!.newPath);
    for (const { id, oldPath, newPath } of archived) {
      expect(fs.existsSync(path.join(root, oldPath))).toBe(false);
      const markdown = fs.readFileSync(path.join(root, newPath), "utf8");
      expect(parseMarkdownNote(newPath, markdown).frontmatter).toMatchObject({ id, status: "archived", rev: 2 });
      expect(engine.listFacts().some((f) => f.sourceNote === id)).toBe(true);
      const revisions = engine.vdb.db.prepare("SELECT rev FROM note_revisions WHERE note_id = ? ORDER BY rev").all(id);
      expect(revisions).toEqual([{ rev: 1 }, { rev: 2 }]);
    }
  });

  it("detects an intervening writer between the initial read and the write lock", () => {
    const { id } = engine.write({ title: "Shared", body: "## Decision\nPending" });
    const other = new VaultEngine(root);
    other.config.autoRegenIndex = false;
    try {
      const transaction = engine.vdb.withTransaction.bind(engine.vdb);
      vi.spyOn(engine.vdb, "withTransaction").mockImplementationOnce((fn) => {
        other.patch({ id, op: "upsert_section", target: "Decision", content: "Accepted", expectedRev: 1 });
        return transaction(fn);
      });
      expect(() => engine.patch({
        id, op: "upsert_section", target: "Decision", content: "Rejected", expectedRev: 1,
      })).toThrow(ConflictError);
      expect(engine.read({ id, level: "full" }).content).toContain("Accepted");
    } finally {
      other.close();
    }
  });

  it("rejects a patch when on-disk changes have not been indexed yet", () => {
    const { id, path: file } = engine.write({ title: "External", body: "## Context\nPending" });
    const abs = path.join(root, file);
    const change = fs.readFileSync(abs, "utf8").replace("Pending", "Changed");
    fs.writeFileSync(abs, change);
    expect(() => engine.patch({
      id, op: "upsert_section", target: "Context", content: "Lost", expectedRev: 1,
    })).toThrow(/changed|conflict/i);
    expect(fs.readFileSync(abs, "utf8")).toBe(change);
    engine.syncExternalFile(abs);
    expect(engine.patch({ id, op: "append_section", target: "Context", content: "More" }).rev).toBe(2);
  });

  it("keeps custom YAML and unrelated Markdown intact across a section edit", () => {
    const file = path.join(root, "manual.md");
    const untouched = "### Example\n\n```text\nfirst\n\n\nlast\n```\n\n## End\nDone\n";
    fs.writeFileSync(file, [
      "---", "id: manual", "aliases: [Manual, Docs]", "custom: |", "  a", "  ---", "  b", "---", "",
      "## C#", "Draft", "", untouched,
    ].join("\n"));
    engine.syncExternalFile(file);
    engine.patch({ id: "manual", op: "upsert_section", target: "C#", content: "Edited" });
    const { data, body } = splitFrontmatter(fs.readFileSync(file, "utf8"));
    expect(data).toMatchObject({ aliases: ["Manual", "Docs"], custom: "a\n---\nb\n" });
    expect(body).toEqual("## C#\nEdited\n\n" + untouched);

    engine.patch({ id: "manual", op: "append_section", target: "C#", content: "After" });
    expect(splitFrontmatter(fs.readFileSync(file, "utf8")).body).toEqual("## C#\nEdited\nAfter\n\n" + untouched);

    const restored = restoreNoteRevision(engine, { id: "manual", rev: 1 });
    expect(restored.newRev).toBe(4);
    expect(splitFrontmatter(fs.readFileSync(file, "utf8"))).toMatchObject({
      data: { aliases: ["Manual", "Docs"], custom: "a\n---\nb\n" },
      body: "## C#\nDraft\n\n" + untouched,
    });
  });

  it("rolls back the index and snapshot when a write fails", () => {
    const { id, path: file } = engine.write({ title: "Original", body: "First" });
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("Write failed"); });
    expect(() => engine.patch({ id, op: "update_meta", meta: { title: "Changed" } })).toThrow("Write failed");
    expect(engine.read({ id, level: "meta" }).note).toMatchObject({ title: "Original", rev: 1 });
    expect(splitFrontmatter(fs.readFileSync(path.join(root, file), "utf8")).data.title).toBe("Original");
    expect(engine.patch({ id, op: "update_meta", meta: { title: "Retry" } }).rev).toBe(2);
  });

  it("requires explicit replacement content to delete a section or block", () => {
    const { id } = engine.write({ title: "Draft", body: "## Context\nKeep this" });
    expect(() => engine.patch({ id, op: "upsert_section", target: "Context" })).toThrow(/requires content/);
    expect(() => engine.patch({ id, op: "replace_block", target: "Keep this" })).toThrow(/requires content/);
    expect(engine.read({ id, level: "full" }).content).toContain("Keep this");
    expect(engine.patch({ id, op: "replace_block", target: "Keep this", content: "" }).rev).toBe(2);
  });

  it("refuses to rewrite malformed YAML", () => {
    const file = path.join(root, "bad.md");
    const content = "---\ntags: [missing\n---\n\n## Overview\nPreserve it";
    fs.writeFileSync(file, content);
    engine.syncExternalFile(file);
    expect(() => engine.patch({ id: "bad", op: "update_meta", meta: { title: "Retry" } })).toThrow(/malformed YAML/);
    expect(fs.readFileSync(file, "utf8")).toBe(content);
  });

  it("disambiguates repeated headings using the path returned by the parser", () => {
    const { id, path: file } = engine.write({
      title: "Guide", body: "## Alpha\n### Usage\nOne\n\n## Beta\n### Usage\nTwo",
    });
    expect(() => engine.patch({ id, op: "upsert_section", target: "Usage", content: "New" })).toThrow(/ambiguous/i);
    engine.patch({ id, op: "upsert_section", target: "Beta > Usage", content: "New" });
    expect(splitFrontmatter(fs.readFileSync(path.join(root, file), "utf8")).body)
      .toEqual("## Alpha\n### Usage\nOne\n\n## Beta\n### Usage\nNew\n");
  });

  it("keeps omitted metadata on upsert and respects explicit project removal", () => {
    const { id } = engine.write({
      title: "Guide", body: "Details", type: "decision", status: "draft", project: "demo", tags: ["Design"],
    });
    engine.write({ id, title: "Updated", body: "New details" });
    expect(engine.read({ id, level: "meta" }).note).toMatchObject({
      type: "decision", status: "draft", project: "demo", tags: ["design"],
    });
    engine.patch({ id, op: "update_meta", meta: { project: null } });
    expect(engine.read({ id, level: "meta" }).note.project).toBeNull();
  });

  it("checks titles and all facts before publishing any part of a write", () => {
    const sample = "ghp_" + "X".repeat(36);
    expect(() => engine.write({ title: sample, body: "A clean description." })).toThrow(SecurityError);
    expect(() => engine.write({
      id: "blocked", title: "Blocked", body: "Another clean description.", facts: ["Safe", sample],
    })).toThrow(SecurityError);
    expect(engine.getStats().activeNotes).toBe(0);
    expect(engine.listFacts()).toEqual([]);
    engine.config.secretPolicy = "redact";
    const receipt = engine.write({ title: sample, body: "Safe", facts: [{ entity: sample, fact: "Test" }] });
    expect(receipt.warnings.length).toBeGreaterThan(0);
    expect(receipt.path).not.toContain("xxxx");
    expect(engine.read({ id: receipt.id, level: "meta" }).note.title).toBe("[REDACTED:GITHUB_TOKEN]");
    expect(engine.listFacts()[0]?.entity).toBe("[REDACTED:GITHUB_TOKEN]");
  });
});
