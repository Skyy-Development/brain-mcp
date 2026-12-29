export const NOTE_TYPES = [
  "note",
  "summary",
  "decision",
  "checkpoint",
  "concept",
  "project",
  "log",
] as const;

export type NoteType = (typeof NOTE_TYPES)[number];

export const NOTE_STATUSES = [
  "active",
  "draft",
  "evergreen",
  "superseded",
  "archived",
] as const;

export type NoteStatus = (typeof NOTE_STATUSES)[number];

export const LINK_RELATIONS = [
  "references",
  "supersedes",
  "part_of",
  "depends_on",
] as const;

export type LinkRelation = (typeof LINK_RELATIONS)[number];

export type SecretPolicy = "block" | "redact" | "warn";

export type ReadLevel = "meta" | "summary" | "section" | "full";

export type SearchMode = "fts" | "semantic" | "hybrid" | "tags";

export type EmbeddingProvider = "onnx" | "none";

export type SearchDepth = "index" | "snippets";

export type PatchOp =
  | "upsert_section"
  | "append_section"
  | "replace_block"
  | "update_meta"
  | "supersede";

export type MaintainAction =
  | "stats"
  | "compact_sessions"
  | "archive"
  | "reindex"
  | "lint";

export interface NoteFrontmatter {
  id: string;
  title: string;
  type: NoteType;
  status: NoteStatus;
  project: string | null;
  tags: string[];
  tldr: string;
  created: string;
  updated: string;
  author: string;
  rev: number;
  superseded_by: string | null;
  expires_at: string | null;
}

export interface SectionNode {
  headingPath: string;
  heading: string;
  depth: number;
  ordinal: number;
  startLine: number;
  endLine: number;
  tokenCount: number;
  contentHash: string;
  body: string;
}

export interface ParsedLink {
  targetRef: string;
  alias?: string;
  relation: LinkRelation;
  context: string;
}

export interface ParsedNote {
  relativePath: string;
  frontmatter: NoteFrontmatter;
  rawContent: string;
  body: string;
  summary: string;
  sections: SectionNode[];
  links: ParsedLink[];
  tokenCount: number;
  charCount: number;
  contentHash: string;
  isArchived: boolean;
}

export interface VaultConfig {
  vaultRoot: string;
  stateDir: string;
  dbPath: string;
  defaultBriefTokens: number;
  defaultSearchTokens: number;
  defaultReadTokens: number;
  secretPolicy: SecretPolicy;
  compactAfterDays: number;
  nearDuplicateThreshold: number;
  httpHost: string;
  httpPort: number;
  autoRegenIndex: boolean;
  embeddingProvider: EmbeddingProvider;
  embeddingModel: string;
}

export const DELIVERY_STAGES = [
  "general",
  "implemented",
  "tested",
  "pushed",
  "published",
  "deployed",
  "verified",
] as const;

export type DeliveryStage = (typeof DELIVERY_STAGES)[number];

export interface FactRecord {
  id: string;
  project: string | null;
  entity: string;
  fact: string;
  sourceNote: string | null;
  commitSha: string | null;
  stage: DeliveryStage;
  validFrom: string;
  validUntil: string | null;
  supersededBy: string | null;
  confidence: number;
  updatedAt: string;
}

export interface NoteRecord {
  id: string;
  path: string;
  title: string;
  type: NoteType;
  status: NoteStatus;
  project: string | null;
  tldr: string;
  summary: string;
  tokenCount: number;
  charCount: number;
  contentHash: string;
  rev: number;
  author: string;
  createdAt: string;
  updatedAt: string;
  supersededBy: string | null;
  expiresAt: string | null;
  isArchived: boolean;
  tags: string[];
}

export interface SectionRecord {
  noteId: string;
  headingPath: string;
  heading: string;
  depth: number;
  ordinal: number;
  startLine: number;
  endLine: number;
  tokenCount: number;
  contentHash: string;
}

export interface SearchHit {
  note: NoteRecord;
  score: number;
  snippet: string;
  matchSource?: "fts" | "vec" | "hybrid" | "graph" | "tags";
}

export interface GraphEdge {
  sourceId: string;
  targetRef: string;
  targetId: string | null;
  relation: LinkRelation;
  context: string;
}

export interface TelemetrySummary {
  totalCalls: number;
  totalServedTokens: number;
  totalBaselineTokens: number;
  totalSavedTokens: number;
  savingsPercent: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  cacheHits304: number;
}
