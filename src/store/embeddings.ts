import type { DatabaseSync } from "node:sqlite";
import type { EmbeddingProvider, NoteRecord } from "../core/types.js";
import type { VaultDatabase } from "./db.js";
import { normalizeProjectSlug } from "./search.js";

const ELIGIBLE_NOTE = "n.id NOT IN ('idx-master', 'idx-facts')";
const CURRENT_VECTOR = `e.model = ? AND e.content_hash = n.content_hash AND e.dim > 0
  AND typeof(e.vec) = 'blob' AND length(e.vec) = e.dim * 4`;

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
    })().catch((err) => {
      // Only successful loads should remain cached after a transient download failure.
      pipelineCache.delete(model);
      throw err;
    });
    pipelineCache.set(model, promise);
  }
  return promise;
}

type EmbeddingText = Pick<NoteRecord, "title" | "tldr" | "project" | "tags" | "summary">;

export function buildEmbeddingText(note: EmbeddingText): string {
  const parts = [
    note.title,
    note.tldr,
    note.project ? `project: ${note.project}` : "",
    note.tags.length > 0 ? `tags: ${note.tags.join(", ")}` : "",
    note.summary ? note.summary.slice(0, 420) : "",
  ].filter(Boolean);
  return parts.join(". ");
}

function dotProduct(a: Float32Array, b: Float32Array): number {
  const len = a.length;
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

  /** Embed only missing or stale notes. Inference must run outside SQLite write transactions. */
  async syncMissing(
    vdb: VaultDatabase,
    opts?: { includeArchived?: boolean },
  ): Promise<{ embedded: number; total: number; durationMs: number }> {
    const start = performance.now();
    if (!this.enabled) return { embedded: 0, total: 0, durationMs: 0 };

    const eligible = opts?.includeArchived ? ELIGIBLE_NOTE : `${ELIGIBLE_NOTE} AND n.is_archived = 0`;
    const { total } = vdb.db.prepare(`SELECT count(*) AS total FROM notes n WHERE ${eligible}`)
      .get() as { total: number };
    // Avoid loading every note and tag on each warm search. Fetch tags together
    // with the text and hash so they all refer to the same SQLite snapshot.
    const pending = vdb.db.prepare(
      `SELECT n.id, n.content_hash, n.title, n.tldr, n.project, substr(n.summary, 1, 420) AS summary,
              (SELECT json_group_array(tag ORDER BY tag) FROM note_tags WHERE note_id = n.id) AS tags
       FROM notes n LEFT JOIN note_embeddings e ON e.note_id = n.id AND ${CURRENT_VECTOR}
       WHERE ${eligible} AND e.note_id IS NULL ORDER BY n.id`,
    ).all(this.model) as Array<Omit<EmbeddingText, "tags"> & { id: string; content_hash: string; tags: string }>;

    let embedded = 0;
    const batchSize = 16;
    for (let i = 0; i < pending.length; i += batchSize) {
      const batch = pending.slice(i, i + batchSize);
      const vectors = await this.embedTexts(
        batch.map((n) => buildEmbeddingText({ ...n, tags: JSON.parse(n.tags) })),
      );
      embedded += vdb.withTransaction(() => {
        // Another writer may edit or delete the note, or finish the same job, during inference.
        const stmt = vdb.db.prepare(
          `INSERT INTO note_embeddings (note_id, model, dim, content_hash, vec, updated_at)
           SELECT n.id, ?, ?, n.content_hash, ?, ?
           FROM notes n LEFT JOIN note_embeddings e ON e.note_id = n.id AND ${CURRENT_VECTOR}
           WHERE n.id = ? AND n.content_hash = ? AND e.note_id IS NULL
           ON CONFLICT(note_id) DO UPDATE SET
             model = excluded.model, dim = excluded.dim, content_hash = excluded.content_hash,
             vec = excluded.vec, updated_at = excluded.updated_at`,
        );
        const now = new Date().toISOString();
        let written = 0;
        for (const [j, note] of batch.entries()) {
          const vec = vectors[j];
          if (!vec?.length || !vec.every(Number.isFinite)) throw new Error("Invalid embedding vector");
          const bytes = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
          written += Number(stmt.run(
            this.model, vec.length, bytes, now, this.model, note.id, note.content_hash,
          ).changes);
        }
        return written;
      });
    }

    return {
      embedded,
      total,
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
      tags?: string[];
      includeArchived?: boolean;
      includeSuperseded?: boolean;
      excludeIds?: Set<string>;
      limit?: number;
      minSimilarity?: number;
    },
  ): Promise<Array<{ noteId: string; similarity: number }>> {
    if (!this.enabled || !query.trim()) return [];
    const [queryVec] = await this.embedTexts([query]);
    if (!queryVec?.length) return [];

    const clauses: string[] = [ELIGIBLE_NOTE, CURRENT_VECTOR, "e.dim = ?"];
    const params: Array<string | number> = [this.model, queryVec.length];

    if (!opts?.includeArchived) clauses.push("n.is_archived = 0");
    if (!opts?.includeSuperseded && opts?.status !== "superseded") clauses.push("n.status != 'superseded'");
    const project = normalizeProjectSlug(opts?.project);
    if (project) {
      clauses.push("(lower(n.project) = ? OR lower(n.project) = lower(?))");
      params.push(project, opts!.project!.trim());
    }
    const tags = opts?.tags?.map((t) => t.trim().toLowerCase().replace(/^#/, "")).filter(Boolean);
    if (tags?.length) {
      clauses.push(`n.id IN (SELECT note_id FROM note_tags WHERE tag IN (${tags.map(() => "?").join(",")}))`);
      params.push(...tags);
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
      const vec = new Float32Array(r.vec.buffer, r.vec.byteOffset, queryVec.length);
      const sim = dotProduct(queryVec, vec);
      if (Number.isFinite(sim) && sim >= minSim) {
        scored.push({ noteId: r.note_id, similarity: sim });
      }
    }

    scored.sort((a, b) => b.similarity - a.similarity || a.noteId.localeCompare(b.noteId));
    return scored.slice(0, opts?.limit ?? 20).map(({ noteId, similarity }) => ({
      noteId,
      similarity: Math.round(similarity * 1000) / 1000,
    }));
  }

  getEmbeddedCount(db: DatabaseSync): number {
    const row = db
      .prepare(`SELECT COUNT(*) AS c FROM note_embeddings e JOIN notes n ON n.id = e.note_id
                WHERE ${ELIGIBLE_NOTE} AND ${CURRENT_VECTOR}`)
      .get(this.model) as { c: number };
    return Number(row.c ?? 0);
  }
}
