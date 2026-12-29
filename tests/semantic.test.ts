import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VaultEngine } from "../src/store/engine.js";
import { EmbeddingStore } from "../src/store/embeddings.js";

// Keep the normal test suite offline, including first use of ONNX.
const loadModel = vi.hoisted(() => vi.fn());
vi.mock("@huggingface/transformers", () => ({ pipeline: loadModel }));

let vault: VaultEngine | undefined;
const horizontal = Float32Array.of(1, 0);
const vertical = Float32Array.of(0, 1);

function makeVault() {
  vi.stubEnv("VAULT_EMBEDDINGS", "onnx");
  vi.stubEnv("VAULT_EMBEDDING_MODEL", "test-model");
  vault = new VaultEngine(mkdtempSync(path.join(tmpdir(), "vault-vectors-")));
  vault.init();
  vault.config.autoRegenIndex = false;
  return vault;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (vault) {
    vault.close();
    rmSync(vault.config.vaultRoot, { recursive: true, force: true });
    vault = undefined;
  }
});

describe("Semantic retrieval", () => {
  it("finds synonyms without lexical or graph contamination and blends signals in hybrid mode", async () => {
    const engine = makeVault();
    const query = "automobile maintenance";
    const car = engine.write({ title: "Car upkeep", body: "Replace worn tires.", project: "fleet" });
    const text = engine.write({
      title: "Glossary",
      body: `Example string: ${query}. See [[${car.id}]].`,
      project: "fleet",
    });
    const embed = vi.spyOn(engine.embeddings, "embedTexts").mockImplementation(async (texts) =>
      texts.map((t) => t === query || t.startsWith("Car upkeep") ? horizontal : vertical),
    );
    const options = { query, project: "fleet" };
    const fts = await engine.searchHybrid({ ...options, mode: "fts" });
    expect(fts.hits.map((hit) => hit.note.id)).toEqual([text.id]);
    expect(embed).not.toHaveBeenCalled();
    const semantic = await engine.searchHybrid({ ...options, mode: "semantic" });
    expect(semantic.hits).toMatchObject([{ note: { id: car.id }, matchSource: "vec", score: 1 }]);
    const hybrid = await engine.searchHybrid({ ...options, mode: "hybrid" });
    expect(hybrid.hits.map((hit) => hit.note.id).sort()).toEqual([car.id, text.id].sort());
    expect(embed).toHaveBeenCalledTimes(3); // one note batch, two queries
  });

  it("applies tag, project, status and archive filters before limiting the vector results", async () => {
    const engine = makeVault();
    const { db } = engine.vdb;
    const search = (opts: NonNullable<Parameters<EmbeddingStore["searchVector"]>[2]>) =>
      engine.embeddings.searchVector(db, "query", { limit: 1, project: "Test Project", ...opts });
    const note = { body: "Details", project: "test-project", force: true };
    const chosen = engine.write({ ...note, title: "Chosen", tags: ["Home"] });
    const old = engine.write({ ...note, title: "Old", status: "superseded" });
    const archived = engine.write({ ...note, title: "Archive" });
    engine.archiveNote(archived.id);
    for (let i = 0; i < 21; i++) engine.write({ ...note, title: `Other ${i}`, tags: ["away"] });
    vi.spyOn(engine.embeddings, "embedTexts").mockImplementation(async (texts) =>
      texts.map((t) => t.startsWith("Chosen") ? Float32Array.of(0.8, 0.6) : horizontal),
    );
    const filtered = await engine.searchHybrid({
      query: "query", project: "Test Project", mode: "semantic", tags: ["#HOME"], limit: 1,
    });
    expect(filtered.hits.map((h) => h.note.id)).toEqual([chosen.id]);
    expect(await search({ tags: ["home"], excludeIds: new Set([chosen.id]) })).toEqual([]);
    expect(await search({ status: "superseded" })).toMatchObject([{ noteId: old.id }]);
    const visible = await engine.searchHybrid({
      query: "query", mode: "semantic", status: "archived", includeArchived: true,
    });
    expect(visible.hits.map((h) => h.note.id)).toEqual([archived.id]);
    expect(await search({ status: "archived" })).toEqual([]);
  });

  it("does not score obsolete, mismatched or malformed vectors", async () => {
    const engine = makeVault();
    const { embeddings, vdb } = engine;
    const note = engine.write({ title: "Example", body: "Data", project: "sample" });
    vi.spyOn(embeddings, "embedTexts").mockImplementation(async (texts) => texts.map(() => horizontal));
    await embeddings.syncMissing(vdb);
    const search = () => embeddings.searchVector(vdb.db, "query", { project: "sample" });
    expect(await search()).toMatchObject([{ noteId: note.id }]);
    for (const change of ["content_hash = 'old'", "model = 'other'", "dim = 1", "vec = substr(vec, 1, 4)"]) {
      vdb.db.prepare(`UPDATE note_embeddings SET ${change} WHERE note_id = ?`).run(note.id);
      expect(await search(), change).toEqual([]);
      expect((await embeddings.syncMissing(vdb)).embedded).toBe(1);
    }
    vdb.db.prepare("UPDATE note_embeddings SET dim = 1, vec = substr(vec, 1, 4) WHERE note_id = ?").run(note.id);
    expect(await search()).toEqual([]);
  });

  it("discards inference for deleted and edited notes without overwriting newer results", async () => {
    const engine = makeVault();
    const { embeddings, vdb } = engine;
    const removed = engine.write({ title: "Remove", body: "First" });
    const changed = engine.write({ title: "Change", body: "Second", project: "sample" });
    const embed = vi.spyOn(embeddings, "embedTexts").mockImplementation(async (texts) => texts.map(() => horizontal));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    embed.mockImplementationOnce(async (texts) => {
      await gate;
      return texts.map(() => vertical);
    });
    const pending = embeddings.syncMissing(vdb);
    vdb.db.prepare("DELETE FROM notes WHERE id = ?").run(removed.id);
    engine.write({ id: changed.id, title: "Edited", body: "Revised", project: "sample" });
    await embeddings.syncMissing(vdb);
    release();
    await expect(pending).resolves.toMatchObject({ embedded: 0 });
    const hits = await embeddings.searchVector(vdb.db, "query", { project: "sample" });
    expect(hits).toMatchObject([{ noteId: changed.id, similarity: 1 }]);
    expect((await embeddings.syncMissing(vdb)).embedded).toBe(0);
  });

  it("retries a transient model load failure and reuses a successful pipeline", async () => {
    const embeddings = new EmbeddingStore("onnx", "retry-fixture");
    loadModel.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(
      async () => ({ tolist: () => [[1, 0]] }),
    );
    await expect(embeddings.embedTexts(["query"])).rejects.toThrow("offline");
    expect(await embeddings.embedTexts(["query"])).toEqual([horizontal]);
    expect(await embeddings.embedTexts(["query"])).toEqual([horizontal]);
    expect(loadModel).toHaveBeenCalledTimes(2);
  });
});
