import type { DatabaseSync } from "node:sqlite";
import type { EmbeddingProvider, NoteRecord } from "../core/types.js";
import type { VaultDatabase } from "./db.js";
import { listAllNotes } from "./search.js";

type FeatureExtractor = (
  input: string | string[],
  opts: { pooling: "mean"; normalize: boolean },
) => Promise<{ tolist(): number[][] }>;

// Module-level singleton avoids reloading ONNX weights per VaultEngine or HTTP request
const pipelineCache = new Map<string, Promise<FeatureExtractor>>();

async function getOnnxExtractor(model: string): Promise<FeatureExtractor> {
  let promise = pipelineCache.get(model);
  if (!promise) {
    promise = (async () => {
      const { pipeline } = await import("@huggingface/transformers");
      return (await pipeline("feature-extraction", model, {
        dtype: "q8",
      })) as unknown as FeatureExtractor;
    })();
    pipelineCache.set(model, promise);
  }
  return promise;
}

export function buildEmbeddingText(note: NoteRecord): string {
  const parts = [
    note.title,
    note.tldr,
    note.project ? `project: ${note.project}` : "",
    note.tags.length > 0 ? `tags: ${note.tags.join(", ")}` : "",
    note.summary ? note.summary.slice(0, 420) : "",
  ].filter(Boolean);
  return parts.join(". ");
}

function toBlob(vec: number[]): Uint8Array {
  const f32 = Float32Array.from(vec);
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
}

function fromBlob(buf: Uint8Array): Float32Array {
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
}

function dotProduct(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += a[i]! * b[i]!;
  }
  return sum;
}

export class EmbeddingStore {
  private readonly provider: EmbeddingProvider;
  private readonly model: string;

  constructor(provider: EmbeddingProvider, model: string) {
    this.provider = provider;
    this.model = model;
  }

  get enabled(): boolean {
    return this.provider === "onnx";
  }

  async embedTexts(texts: string[]): Promise<Float32Array[]> {
    if (!this.enabled || texts.length === 0) return [];
    const extractor = await getOnnxExtractor(this.model);
    const out = await extractor(texts, { pooling: "mean", normalize: true });
    return out.tolist().map((row) => Float32Array.from(row));
  }

  /**
   * Incrementally embeds any active notes whose content_hash changed or lacks a vector.
   * Uses batched ONNX inference (batch size 16) for optimal CPU vectorization.
   */
  async syncMissing(vdb: VaultDatabase): Promise<{ embedded: number; total: number; durationMs: number }> {
    const start = performance.now();
    if (!this.enabled) return { embedded: 0, total: 0, durationMs: 0 };

    const activeNotes = listAllNotes(vdb.db, { includeArchived: false }).filter(
      (n) => n.id !== "idx-master",
    );
    const existingRows = vdb.db
      .prepare("SELECT note_id, content_hash, model FROM note_embeddings")
      .all() as Array<{ note_id: string; content_hash: string; model: string }>;

    const existing = new Map(existingRows.map((r) => [r.note_id, r]));
    const pending = activeNotes.filter((n) => {
      const cur = existing.get(n.id);
      return !cur || cur.content_hash !== n.contentHash || cur.model !== this.model;
    });

    if (pending.length === 0) {
      return { embedded: 0, total: activeNotes.length, durationMs: 0 };
    }

    const batchSize = 16;
    const nowIso = new Date().toISOString();

    for (let i = 0; i < pending.length; i += batchSize) {
      const batch = pending.slice(i, i + batchSize);
      const vectors = await this.embedTexts(batch.map(buildEmbeddingText));
      vdb.withTransaction(() => {
        const stmt = vdb.db.prepare(
          `INSERT INTO note_embeddings (note_id, model, dim, content_hash, vec, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(note_id) DO UPDATE SET
             model = excluded.model,
             dim = excluded.dim,
             content_hash = excluded.content_hash,
             vec = excluded.vec,
             updated_at = excluded.updated_at`,
        );
        for (let j = 0; j < batch.length; j++) {
          const note = batch[j]!;
          const vec = vectors[j];
          if (!vec) continue;
          stmt.run(
            note.id,
            this.model,
            vec.length,
            note.contentHash,
            toBlob(Array.from(vec)),
            nowIso,
          );
        }
      });
    }

    return {
      embedded: pending.length,
      total: activeNotes.length,
      durationMs: Math.round((performance.now() - start) * 100) / 100,
    };
  }

  /**
   * Vector cosine similarity search over normalized Float32 SQLite BLOBs.
   * shortcut: linear scan in JS (<1.5ms for <=5,000 notes); switch to ANN index above ~25,000 notes.
   */
  async searchVector(
    db: DatabaseSync,
    query: string,
    opts?: {
      project?: string;
      type?: string;
      status?: string;
      includeArchived?: boolean;
      includeSuperseded?: boolean;
      excludeIds?: Set<string>;
      limit?: number;
      minSimilarity?: number;
    },
  ): Promise<Array<{ noteId: string; similarity: number }>> {
    if (!this.enabled || !query.trim()) return [];
    const [queryVec] = await this.embedTexts([query]);
    if (!queryVec) return [];

    const clauses: string[] = ["e.model = ?"];
    const params: Array<string | number> = [this.model];

    if (!opts?.includeArchived) clauses.push("n.is_archived = 0");
    if (!opts?.includeSuperseded) clauses.push("n.status != 'superseded'");
    if (opts?.project) {
      clauses.push("n.project = ?");
      params.push(opts.project);
    }
    if (opts?.type) {
      clauses.push("n.type = ?");
      params.push(opts.type);
    }
    if (opts?.status) {
      clauses.push("n.status = ?");
      params.push(opts.status);
    }

    const rows = db
      .prepare(
        `SELECT e.note_id, e.vec FROM note_embeddings e
         JOIN notes n ON n.id = e.note_id
         WHERE ${clauses.join(" AND ")}`,
      )
      .all(...params) as Array<{ note_id: string; vec: Uint8Array }>;

    const minSim = opts?.minSimilarity ?? 0.22;
    const scored: Array<{ noteId: string; similarity: number }> = [];

    for (const r of rows) {
      if (opts?.excludeIds?.has(r.note_id)) continue;
      const sim = dotProduct(queryVec, fromBlob(r.vec));
      if (sim >= minSim) {
        scored.push({ noteId: r.note_id, similarity: Math.round(sim * 1000) / 1000 });
      }
    }

    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.slice(0, opts?.limit ?? 20);
  }

  getEmbeddedCount(db: DatabaseSync): number {
    const row = db
      .prepare("SELECT COUNT(*) AS c FROM note_embeddings WHERE model = ?")
      .get(this.model) as { c: number };
    return Number(row.c ?? 0);
  }
}
