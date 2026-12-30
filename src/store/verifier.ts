import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { FactRecord, NoteRecord } from "../core/types.js";
import { resolveStoredRepoKey } from "./code-memory.js";
import type { VaultDatabase } from "./db.js";
import { listFacts } from "./facts.js";
import { getNoteByIdOrPath, listAllNotes, normalizeProjectSlug } from "./search.js";

export type LifecycleStage =
  | "implemented"
  | "tested"
  | "pushed"
  | "published"
  | "deployed"
  | "resolved";
const LIFECYCLE_STAGES: readonly LifecycleStage[] = [
  "implemented",
  "tested",
  "pushed",
  "published",
  "deployed",
  "resolved",
];

export type VerificationTargetType = "note" | "fact" | "repo";
export type VerificationStatus =
  | "verified"
  | "stale"
  | "drifted"
  | "contradicted"
  | "disputed"
  | "refresh_requested";

/**
 * Evidence is a bounded exact excerpt of the indexed revision, not a generated
 * paraphrase. Facts are immutable text records while active; their source note
 * revision is observed at audit time, not assumed to be the original revision.
 */
export interface ContradictionEvidenceSide {
  kind: "note" | "fact";
  id: string;
  sourceNoteId: string | null;
  sourceNoteRevision: number | null;
  sourceNoteRevisionKind: "indexed" | "observed_at_audit" | null;
  sourceNoteContentHash: string | null;
  sourceNotePath: string | null;
  field: "title" | "tldr" | "body" | "summary" | "fact";
  bodyLine?: number;
  section?: string;
  excerpt: string;
  excerptOffset: number;
  excerptTruncated: boolean;
  commitSha?: string | null;
  stage?: FactRecord["stage"];
  updatedAt: string;
}

export interface ContradictionEvidence {
  /** Heuristic matches are review-only. Explicit facts may be downgraded only
   * while both evidence records still match their audited snapshots. */
  strength: "explicit" | "heuristic";
  target: ContradictionEvidenceSide;
  conflicting: ContradictionEvidenceSide;
}

export interface VerificationFinding {
  targetType: VerificationTargetType;
  targetId: string;
  status: VerificationStatus;
  confidence: number;
  issueKind: string;
  detail: string;
  evidencePath: string | null;
  checkedAt: string;
  evidence?: ContradictionEvidence;
}

export interface DowngradedItem {
  targetType: VerificationTargetType;
  targetId: string;
  status: VerificationStatus;
  action: string;
  detail: string;
}

export interface DowngradeResult {
  downgradedCount: number;
  items: DowngradedItem[];
}

export interface NoteVerificationResult {
  noteId: string;
  title: string;
  path: string;
  status: VerificationStatus;
  findings: VerificationFinding[];
  downgraded: DowngradedItem[];
}

export interface ResolvedContradiction {
  findingId: number;
  targetType: VerificationTargetType;
  targetId: string;
  conflictingType: "note" | "fact";
  conflictingId: string;
  issueKind: string;
  provenance: "heuristic" | "legacy_heuristic";
  resolvedAt: string;
}

export interface ContradictionResult {
  findings: VerificationFinding[];
  downgraded: DowngradedItem[];
  /** Historical review-only signals retracted by a complete pair recheck. */
  resolved: ResolvedContradiction[];
}

export interface AuditResult {
  notesChecked: number;
  factsChecked: number;
  verifiedCount: number;
  staleCount: number;
  driftedCount: number;
  contradictedCount: number;
  findings: VerificationFinding[];
  downgraded: DowngradedItem[];
}

export interface RefreshRequestItem {
  targetType: "note" | "fact" | "repo" | "handoff";
  targetId: string;
  priority: "high" | "medium" | "low";
  reason: string;
  suggestedAction: string;
  detectedAt: string;
}

export interface VerificationSummary {
  project?: string | null;
  verifiedCount: number;
  staleCount: number;
  driftedCount: number;
  contradictedCount: number;
  refreshRequestedCount: number;
  recentIssues: VerificationFinding[];
}

interface RawVerificationRow {
  id: number;
  target_type: string;
  target_id: string;
  status: string;
  confidence: number;
  issue_kind: string;
  detail: string;
  evidence_path: string | null;
  checked_at: string;
  evidence_json?: string | null;
}

interface CodeFileRow {
  repo_root: string;
  rel_path: string;
  line_count: number;
  indexed_at: string;
}

interface CodeFileRef {
  relPath: string;
  maxLine: number | null;
  raw: string;
}

interface SymbolRef {
  name: string;
  explicitCall: boolean;
}

const CODE_EXTS = "ts|tsx|js|jsx|py|rs|go|java|c|cpp|h|json|toml|yaml|yml|sql|sh";
const FILE_REF_RE = new RegExp(
  `(?<![\\w./\\\\:-])(?:\\.\\/)?([A-Za-z0-9_.-]+(?:\\/[A-Za-z0-9_.-]+)+\\.(?:${CODE_EXTS}))(?:#L(\\d+)(?:-L?(\\d+))?|:(\\d+)(?:-(\\d+))?(?::\\d+)?)?(?![\\w/.-])`,
  "gi",
);
const URL_RE = /\b(?:https?|file|ftp|ssh|git|mcp):\/\/\S+/gi;
const FENCED_BLOCK_RE = /```[\s\S]*?```/g;
const INLINE_CODE_RE = /`([^`\r\n]{2,80})`/g;
const EXPLICIT_CALL_RE = /^([A-Za-z_][A-Za-z0-9_]{2,})\(\)$/;
const CAMEL_IDENT_RE = /^([A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|[a-z]+[A-Z][A-Za-z0-9]{2,})$/;

const AGING_NOTE_TYPES = new Set(["checkpoint", "session", "note"]);
const SYSTEM_NOTE_IDS = new Set(["idx-master", "idx-facts"]);

const SEVERITY_RANK: Record<VerificationStatus, number> = {
  verified: 0,
  stale: 1,
  refresh_requested: 2,
  disputed: 3,
  drifted: 4,
  contradicted: 5,
};

const BUILTIN_SYMBOLS = new Set([
  "Date",
  "Array",
  "Promise",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Error",
  "TypeError",
  "RangeError",
  "Buffer",
  "RegExp",
  "Object",
  "String",
  "Number",
  "Boolean",
  "Symbol",
  "BigInt",
  "Uint8Array",
  "Int32Array",
  "SharedArrayBuffer",
  "TypeScript",
  "JavaScript",
  "NodeNext",
  "SQLite",
  "DatabaseSync",
  "McpServer",
  "OpenAI",
  "ChatGPT",
  "GitHub",
  "Markdown",
  "JsonSchema",
  "PostgreSQL",
  "GraphQL",
  "WebSocket",
  "FastAPI",
  "log",
  "map",
  "get",
  "set",
  "run",
  "all",
  "push",
  "pop",
  "trim",
  "split",
  "join",
  "slice",
  "filter",
  "reduce",
  "keys",
  "values",
  "entries",
  "parse",
  "stringify",
  "now",
  "min",
  "max",
  "abs",
  "floor",
  "ceil",
  "round",
  "close",
  "open",
  "read",
  "write",
  "exec",
  "prepare",
  "existsSync",
  "readFileSync",
  "writeFileSync",
  "mkdirSync",
  "resolve",
  "reject",
  "then",
  "catch",
  "finally",
  "toString",
  "valueOf",
  "forEach",
  "indexOf",
  "includes",
  "startsWith",
  "endsWith",
  "replace",
  "match",
  "test",
  "sort",
  "concat",
  "assign",
  "freeze",
  "create",
  "require",
  "fetch",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "main",
  "init",
  "help",
  "status",
  "audit",
  "check",
]);

const KEYWORD_NUMERIC_RE =
  /\b((?:[a-z0-9]+[_-])?(?:port|timeout|ttl|limit|max|version|interval|budget))\b(?:\s*(?:=|:|is|at|of|to)\s*|\s+)v?(\d+(?:\.\d+)?)(ms|secs?|s|mins?|m|hrs?|h|kb|mb|gb|%)?\b/gi;
const KV_NUMERIC_RE =
  /\b([a-z][a-z0-9_.-]{1,30})\s*=\s*v?(\d+(?:\.\d+)?)(ms|secs?|s|mins?|m|hrs?|h|kb|mb|gb|%)?\b/gi;

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "are",
  "was",
  "were",
  "has",
  "have",
  "been",
  "will",
  "should",
  "can",
  "not",
  "our",
  "all",
  "per",
  "via",
  "use",
  "uses",
  "using",
  "default",
  "currently",
  "now",
  "still",
  "only",
  "yet",
  "enabled",
  "enable",
  "true",
  "always",
  "required",
  "disabled",
  "disable",
  "false",
  "never",
  "deprecated",
  "removed",
  "avoid",
  "replaced",
  "runs",
  "running",
  "listens",
  "listening",
  "configured",
  "set",
  "sets",
  "value",
  "values",
  "remains",
  "remain",
  "exists",
  "exist",
  "being",
  "does",
  "doesn",
  "isn",
  "aren",
  "hasn",
  "haven",
  "wasn",
  "weren",
  "turned",
  "off",
]);

const TITLE_GENERIC_WORDS = new Set([
  ...STOPWORDS,
  "decision",
  "adr",
  "architecture",
  "design",
  "plan",
  "note",
  "summary",
  "checkpoint",
  "session",
  "update",
  "guide",
  "spec",
  "overview",
  "project",
  "system",
  "policy",
  "choice",
]);

const LIFECYCLE_STOPWORDS = new Set([
  ...STOPWORDS,
  "published",
  "unpublished",
  "publication",
  "released",
  "unreleased",
  "release",
  "deployed",
  "undeployed",
  "deployment",
  "deploy",
  "unlive",
  "live",
  "prod",
  "production",
  "staging",
  "rolled",
  "back",
  "pushed",
  "unpushed",
  "push",
  "pushing",
  "uncommitted",
  "committed",
  "commit",
  "merged",
  "merge",
  "tested",
  "untested",
  "testing",
  "tests",
  "test",
  "implemented",
  "unimplemented",
  "implementation",
  "wired",
  "built",
  "started",
  "stub",
  "placeholder",
  "unverified",
  "verified",
  "missing",
  "todo",
  "local",
  "locally",
  "pending",
  "awaiting",
  "needs",
  "need",
  "ready",
  "green",
  "pass",
  "passed",
  "passing",
  "fail",
  "failed",
  "failing",
  "broken",
  "fixed",
  "unfixed",
  "resolved",
  "unresolved",
  "working",
  "open",
  "bug",
  "bugs",
  "issue",
  "issues",
  "blocker",
  "blockers",
  "status",
  "state",
  "current",
  "establish",
]);

const DEPLOYED_NEG_RE =
  /\b(?:undeployed|unlive|not\s+(?:yet\s+)?deployed|never\s+deployed|(?:has(?:n't|\s+not)|have(?:n't|\s+not)|was(?:n't|\s+not)|were(?:n't|\s+not))\s+(?:yet\s+)?been\s+deployed|(?:pending|awaiting)\s+deploy(?:ment|ing)?|(?:still\s+)?needs?\s+(?:to\s+be\s+)?deploy(?:ed|ment|ing)?|not\s+(?:yet\s+)?(?:in|on)\s+prod(?:uction)?|staging[\s-]+only|rolled\s+back(?:\s+from\s+prod(?:uction)?)?|not\s+(?:yet\s+)?live|never\s+live|not\s+running\s+live|live\b[^.!?;,\n]{0,40}\b(?:unverified|not\s+verified|pending)|not\s+establish(?:es|ed)?\s+live\s+deployment|(?:no|without)\s+live\s+deployment|deployment\s+(?:is\s+|remains\s+)?(?:unverified|not\s+verified|pending|awaiting|rolled\s+back))\b/gi;
const DEPLOYED_POS_RE =
  /\b(?:deployed(?:\s+to\s+\S+)?|live\s+in\s+prod(?:uction)?|live\s+deployment\s+verified|running\s+live|(?:is|are|now)\s+live\b|live\s+on\s+prod(?:uction)?)\b/i;

const PUBLISHED_NEG_RE =
  /\b(?:unpublished|unreleased|not\s+(?:yet\s+)?(?:published|released)|never\s+(?:published|released)|(?:has(?:n't|\s+not)|have(?:n't|\s+not)|was(?:n't|\s+not)|were(?:n't|\s+not))\s+(?:yet\s+)?been\s+(?:published|released)|(?:pending|awaiting)\s+(?:publication|publish(?:ing)?|release)|(?:still\s+)?needs?\s+(?:to\s+be\s+)?(?:publish(?:ed|ing)?|releas(?:ed|ing)?)|ready\s+to\s+(?:publish|release)|(?:publication|release)\s+(?:is\s+|remains\s+)?(?:pending|blocked|unverified))\b/gi;
const PUBLISHED_POS_RE = /\b(?:published|released)\b/i;

const PUSHED_NEG_RE =
  /\b(?:unpushed|uncommitted|not\s+(?:yet\s+)?(?:pushed|committed)|never\s+(?:pushed|committed)|not\s+(?:yet\s+)?merged(?:\b[^.!?;,\n]{0,40}\b(?:to|into)\s+(?:main|master))?|(?:has(?:n't|\s+not)|have(?:n't|\s+not)|was(?:n't|\s+not)|were(?:n't|\s+not))\s+(?:yet\s+)?been\s+(?:pushed|committed|merged)|(?:pending|awaiting)\s+(?:push(?:ing)?|commit|merge)|(?:still\s+)?needs?\s+(?:to\s+be\s+)?(?:pushed|pushing|committed|merged)|local[\s-]+only|still\s+local(?:ly)?|only\s+local(?:ly)?|push\s+(?:is\s+|remains\s+)?(?:pending|blocked))\b/gi;
const PUSHED_POS_RE = /\b(?:pushed\b(?!\s+to\s+(?:ghcr|docker\s*hub|npm|pypi|registry)\b)|merged\b[^.!?;,\n]{0,40}\b(?:to|into)\s+(?:main|master))\b/i;

const TESTED_NEG_RE =
  /\b(?:untested|not\s+(?:yet\s+)?tested|never\s+tested|(?:has(?:n't|\s+not)|have(?:n't|\s+not)|was(?:n't|\s+not)|were(?:n't|\s+not))\s+(?:yet\s+)?been\s+tested|(?:pending|awaiting)\s+test(?:s|ing)?|(?:still\s+)?needs?\s+(?:to\s+be\s+)?test(?:ed|s|ing)?|tests?\s+(?:are\s+|still\s+)?fail(?:ed|ing)?|smoke\b[^.!?;,\n]{0,30}\bfail(?:ed|ing)?|(?:tests?|qa|parity)\s+(?:is\s+|are\s+|remains?\s+)?(?:unverified|not\s+(?:yet\s+)?verified))\b/gi;
const TESTED_POS_RE =
  /\b(?:tested|all\s+green|smoke\b[^.!?;,\n]{0,30}\bgreen|tests?\s+pass(?:ed|ing)?|verified\s+parity|parity\s+verified)\b/i;

const IMPLEMENTED_NEG_RE =
  /\b(?:unimplemented|not\s+(?:yet\s+)?(?:implemented|wired|built|started)|never\s+(?:implemented|wired|built)|(?:has(?:n't|\s+not)|have(?:n't|\s+not)|was(?:n't|\s+not)|were(?:n't|\s+not))\s+(?:yet\s+)?been\s+(?:implemented|wired|built)|(?:pending|awaiting)\s+implementation|(?:still\s+)?needs?\s+(?:to\s+be\s+)?(?:implemented|implementation|wired|built)|still\s+missing|missing|todo|stub[\s-]+only|placeholder[\s-]+only)\b/gi;
const IMPLEMENTED_POS_RE = /\b(?:implemented|wired|built)\b/i;

const RESOLVED_NEG_RE =
  /(?<!\bno\s+longer\s)\b(?:still\s+(?:broken|failing|buggy|unresolved|unfixed|blocked)|(?:is|are|remains?|currently)\s+(?:broken|failing|unresolved|unfixed)|open\s+blocker|blocking\s+(?:bug|issue)|(?:bug|issue|blocker)\s+(?:remains|persists|still\s+exists|is\s+open|unfixed|unresolved)|unresolved|unfixed|not\s+(?:yet\s+)?(?:fixed|resolved)|(?:has(?:n't|\s+not)|have(?:n't|\s+not)|was(?:n't|\s+not)|were(?:n't|\s+not))\s+(?:yet\s+)?been\s+(?:fixed|resolved)|broken\b(?!\s+(?:down|into|out)))\b/gi;
const RESOLVED_POS_RE =
  /\b(?:verified\s+fixed|fixed\b(?![\s-]+(?:size|width|height|length|point|rate|interval|cost|price|delay|window|buffer|port|schema|format|order))|resolved\b(?!\s+(?:commit|sha|path|ref|url|repo|key|symbol|link|id|host|ip|dns|address|name|type|value|version|dependenc|import))|(?:is|are|now)\s+working\b(?!\s+on\b)|working\s+(?:again|properly|correctly|fine|as\s+expected)|all\s+green|(?:ci|build|tests?|smoke|suite|status|pipeline)\s+(?:is\s+|are\s+)?green|blocker\s+(?:cleared|resolved|closed|fixed))\b/i;

const STAGE_PATTERNS: Record<LifecycleStage, { neg: RegExp; pos: RegExp; maskDeployedNeg?: boolean }> = {
  implemented: { neg: IMPLEMENTED_NEG_RE, pos: IMPLEMENTED_POS_RE },
  tested: { neg: TESTED_NEG_RE, pos: TESTED_POS_RE, maskDeployedNeg: true },
  pushed: { neg: PUSHED_NEG_RE, pos: PUSHED_POS_RE },
  published: { neg: PUBLISHED_NEG_RE, pos: PUBLISHED_POS_RE },
  deployed: { neg: DEPLOYED_NEG_RE, pos: DEPLOYED_POS_RE },
  resolved: { neg: RESOLVED_NEG_RE, pos: RESOLVED_POS_RE },
};

const CLAUSE_SPLIT_RE = /\r?\n|;\s*|(?<=[.!?])\s+|\s+(?:—|–|-)\s+/;
const HISTORICAL_HEADING_RE =
  /^(?:superseded(?:\s+notice)?|changelog|change\s+log|history|revision\s+history|release\s+history|audit\s+log|archive(?:d)?(?:\s+notes?)?|old\s+status|previous\s+(?:status|checkpoint|release|implementation|version|approach)|prior\s+(?:status|checkpoint|release|implementation|version|approach)|historical(?:\s+\w+)?)\b|\b(?:historical|pre[- ](?:push|release|deployment)|superseded)\b/i;
const HISTORICAL_CLAUSE_RE =
  /^(?:[-*+]\s+)?(?:historically|previously|formerly|originally|at\s+that\s+(?:time|checkpoint|stage)|in\s+the\s+(?:previous|prior|original|old)\s+(?:release|version|checkpoint)|(?:historical|superseded|earlier|prior|previous)\s+(?:status|checkpoint|draft|version|release|baseline|implementation|candidate|result)\b)/i;

function splitIntoClauses(text: string): string[] {
  return text
    .split(CLAUSE_SPLIT_RE)
    .map((c) => c.trim())
    .filter(Boolean);
}

interface NoteClaimPassage {
  /** Exact source text, with Markdown formatting intact. */
  raw: string;
  /** Claim text for lexical analysis; excluded strikethrough stays excluded. */
  text: string;
  field: "title" | "tldr" | "body" | "summary";
  bodyLine?: number;
  section?: string;
}

function isHistoricalClause(text: string): boolean {
  // A date alone is not enough to establish that a statement is historical.
  // Explicit retrospective qualifiers are. Do not treat "still pending" as history.
  return HISTORICAL_CLAUSE_RE.test(text.replace(/\*\*/g, "").trim()) ||
    /\b(?:at that checkpoint|at the time|since superseded|now superseded|subsequently superseded|historical pre[- ]push)\b/i.test(text);
}

function claimPassagesForText(
  raw: string,
  field: NoteClaimPassage["field"],
  bodyLine?: number,
  section?: string,
): NoteClaimPassage[] {
  // Preserve the exact quotation; only mask markup in the separate match text.
  return splitIntoClauses(raw).flatMap((clause) => {
    const text = clause.replace(/~~[^~\r\n]+~~/g, " ").replace(/\*\*/g, "").trim();
    if (!text || isHistoricalClause(text)) return [];
    return [{ raw: clause, text, field, bodyLine, section }];
  });
}

function getNoteClaimPassages(db: DatabaseSync, note: NoteRecord): NoteClaimPassage[] {
  // Read the body paired with note.rev/contentHash in the index, rather than a
  // newer on-disk file while the watcher is still catching up.
  // A review can therefore retrieve the exact referenced indexed revision.
  if (HISTORICAL_HEADING_RE.test(note.title)) return [];
  const passages = claimPassagesForText(note.tldr, "tldr");
  const fts = db
    .prepare("SELECT body FROM notes_fts WHERE note_id = ? LIMIT 1")
    .get(note.id) as { body?: string } | undefined;
  const sourceBody = fts?.body ?? note.summary;
  const field = fts?.body !== undefined ? "body" : "summary";
  let skipDepth: number | null = null;
  let section: string | undefined;
  let fence: { char: string; length: number } | null = null;
  for (const [index, line] of sourceBody.split(/\r?\n/).entries()) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (fenceMatch && fenceMatch[1]![0] === fence.char &&
          fenceMatch[1]!.length >= fence.length && !fenceMatch[2]!.trim()) fence = null;
      continue;
    }
    if (fenceMatch) {
      fence = { char: fenceMatch[1]![0]!, length: fenceMatch[1]!.length };
      continue;
    }
    const headingMatch = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (headingMatch) {
      const depth = headingMatch[1]!.length;
      section = headingMatch[2]!.trim();
      if (skipDepth !== null && depth <= skipDepth) skipDepth = null;
      if (skipDepth === null && HISTORICAL_HEADING_RE.test(section)) skipDepth = depth;
      // A section heading is context, not a standalone current assertion.
      continue;
    }
    if (skipDepth !== null || /^\s*>/.test(line)) continue;
    // Ignore date-only headings as history only when explicit qualifiers above
    // establish it, allowing dated current checkpoints to remain verifiable.
    passages.push(...claimPassagesForText(line, field, index + 1, section));
  }
  return passages;
}

const EVIDENCE_EXCERPT_LIMIT = 240;

function excerptAround(raw: string, focus?: string): Pick<ContradictionEvidenceSide, "excerpt" | "excerptOffset" | "excerptTruncated"> {
  if (raw.length <= EVIDENCE_EXCERPT_LIMIT) {
    return { excerpt: raw, excerptOffset: 0, excerptTruncated: false };
  }
  const matchAt = focus ? raw.toLowerCase().indexOf(focus.toLowerCase()) : -1;
  const start = Math.max(0, Math.min(
    raw.length - EVIDENCE_EXCERPT_LIMIT,
    matchAt < 0 ? 0 : matchAt - Math.floor(EVIDENCE_EXCERPT_LIMIT / 3),
  ));
  return {
    excerpt: raw.slice(start, start + EVIDENCE_EXCERPT_LIMIT),
    excerptOffset: start,
    excerptTruncated: true,
  };
}

function noteEvidence(note: NoteRecord, passage: NoteClaimPassage, focus?: string): ContradictionEvidenceSide {
  return {
    kind: "note",
    id: note.id,
    sourceNoteId: note.id,
    sourceNoteRevision: note.rev,
    sourceNoteRevisionKind: "indexed",
    sourceNoteContentHash: note.contentHash,
    sourceNotePath: note.path,
    field: passage.field,
    bodyLine: passage.bodyLine,
    section: passage.section?.slice(0, 120),
    updatedAt: note.updatedAt,
    ...excerptAround(passage.raw, focus),
  };
}

function factEvidence(
  fact: FactRecord,
  noteLookup: (id: string) => NoteRecord | null,
  focus?: string,
): ContradictionEvidenceSide {
  const candidate = fact.sourceNote ? noteLookup(fact.sourceNote) : null;
  const source = candidate && normalizeProjectSlug(candidate.project) === normalizeProjectSlug(fact.project)
    ? candidate : null;
  return {
    kind: "fact",
    id: fact.id,
    sourceNoteId: fact.sourceNote,
    // These are the observed source-note revision/hash, not a false claim of pinning.
    sourceNoteRevision: source?.rev ?? null,
    sourceNoteRevisionKind: source ? "observed_at_audit" : null,
    sourceNoteContentHash: source?.contentHash ?? null,
    sourceNotePath: source?.path ?? null,
    field: "fact",
    commitSha: fact.commitSha,
    stage: fact.stage,
    updatedAt: fact.updatedAt,
    ...excerptAround(fact.fact, focus),
  };
}

/**
 * Extracts positive/negative lifecycle assertions independently per delivery/status stage
 * (implemented, tested, pushed, published, deployed, resolved) so distinct stages are never conflated.
 */
export function extractLifecycleClaims(text: string): Map<LifecycleStage, "positive" | "negative"> {
  const claims = new Map<LifecycleStage, "positive" | "negative">();
  if (!text.trim()) return claims;

  const seen = new Map<LifecycleStage, { pos: boolean; neg: boolean }>();
  for (const clause of splitIntoClauses(text)) {
    // Mask out deployment-unverified phrases before evaluating "tested" so
    // "live deployment unverified" doesn't leak "unverified" into tested:negative.
    DEPLOYED_NEG_RE.lastIndex = 0;
    const withoutDeployedNeg = clause.replace(DEPLOYED_NEG_RE, " ");

    for (const stage of LIFECYCLE_STAGES) {
      const spec = STAGE_PATTERNS[stage];
      const targetText = spec.maskDeployedNeg ? withoutDeployedNeg : clause;
      spec.neg.lastIndex = 0;
      const hasNeg = spec.neg.test(targetText);
      spec.neg.lastIndex = 0;
      const stripped = targetText.replace(spec.neg, " ");
      const hasPos = spec.pos.test(stripped);

      if (hasPos || hasNeg) {
        const rec = seen.get(stage) ?? { pos: false, neg: false };
        if (hasPos) rec.pos = true;
        if (hasNeg) rec.neg = true;
        seen.set(stage, rec);
      }
    }
  }

  for (const [stage, rec] of seen.entries()) {
    if (rec.pos && !rec.neg) claims.set(stage, "positive");
    else if (rec.neg && !rec.pos) claims.set(stage, "negative");
  }

  return claims;
}

function getFactLifecycleClaims(fact: FactRecord): Map<LifecycleStage, "positive" | "negative"> {
  const claims = extractLifecycleClaims(fact.fact);
  if (
    fact.stage === "implemented" ||
    fact.stage === "tested" ||
    fact.stage === "pushed" ||
    fact.stage === "published" ||
    fact.stage === "deployed"
  ) {
    const spec = STAGE_PATTERNS[fact.stage];
    spec.neg.lastIndex = 0;
    const hasNegInText = spec.neg.test(fact.fact);
    if (!claims.has(fact.stage) && !hasNegInText) {
      claims.set(fact.stage, "positive");
    }
  }
  return claims;
}

interface SummaryFactConflictMatch {
  note: NoteRecord;
  fact: FactRecord;
  passage: NoteClaimPassage;
  issueKind: "summary_fact_conflict" | "numeric_conflict" | "polarity_conflict";
  detail: string;
  focus?: string;
}

const PROJECT_DELIVERY_ENTITIES = new Set([
  "repo", "git", "release", "delivery", "deployment", "deploy", "build", "project", "status",
]);

function entityContainsEntity(a: string, b: string): boolean {
  const na = normalizeProjectSlug(a);
  const nb = normalizeProjectSlug(b);
  if (!na || !nb || na === nb) return false;
  const [shorter, longer] = na.length <= nb.length ? [na, nb] : [nb, na];
  if (shorter.length < 3) return false;
  if (
    longer.startsWith(`${shorter}-`) ||
    longer.endsWith(`-${shorter}`) ||
    longer.includes(`-${shorter}-`)
  ) return true;
  return shorter.length >= 4 && (longer.startsWith(shorter) || longer.endsWith(shorter));
}

function incompatibleSha(a: string | null, b: string | null): boolean {
  return Boolean(a && b && !a.toLowerCase().startsWith(b.toLowerCase()) &&
    !b.toLowerCase().startsWith(a.toLowerCase()));
}

function referencedShas(text: string): string[] {
  return text.toLowerCase().match(/\b(?=[\da-f]*[a-f])(?=[\da-f]*\d)[\da-f]{7,40}\b/g) ?? [];
}

function differentExplicitScope(a: string, b: string, shaA?: string | null, shaB?: string | null): boolean {
  // Distinct commit-pinned facts describe different snapshots. A note that
  // explicitly quotes a historical SHA should not be judged against another SHA.
  if (incompatibleSha(shaA ?? null, shaB ?? null)) return true;
  const refsA = shaA ? [shaA] : referencedShas(a);
  const refsB = shaB ? [shaB] : referencedShas(b);
  if (refsA.length && refsB.length && refsA.every((x) => refsB.every((y) => incompatibleSha(x, y)))) return true;
  const workers = (text: string) => [...text.matchAll(/\bworker\s*#\s*(\d+)\b/gi)].map((m) => m[1]!);
  const wa = workers(a);
  const wb = workers(b);
  if (wa.length && wb.length && !wa.some((x) => wb.includes(x))) return true;

  // Explicit environment qualifiers identify separate configurations. A
  // bare "local-only" delivery status is not an environment qualifier.
  const scopes = (text: string) => [...text.matchAll(/\b(prod(?:uction)?|staging|development|dev|test)\s+(?:config(?:uration)?|environment|server|endpoint|port)\b/gi)]
    .map((m) => /^(?:prod|production)$/i.test(m[1]!) ? "production" :
      /^(?:dev|development)$/i.test(m[1]!) ? "development" : m[1]!.toLowerCase());
  const sa = scopes(a);
  const sb = scopes(b);
  return sa.length > 0 && sb.length > 0 && !sa.some((x) => sb.includes(x));
}

const SUBJECT_GENERIC = new Set([
  ...TITLE_GENERIC_WORDS, "service", "feature", "features", "component",
  "components", "details", "result", "results", "work", "changes", "code",
  "render", "audio", "video", "mode", "quality", "performance", "hardware",
]);

function subjectWords(text: string, project: string | null, exclude = SUBJECT_GENERIC): Set<string> {
  const words = extractKeywords(text, exclude);
  for (const sha of referencedShas(text)) words.delete(sha);
  if (project) {
    for (const word of project.toLowerCase().split(/[-_ ]+/)) words.delete(word);
    words.delete(project.toLowerCase());
  }
  return words;
}

const LIFECYCLE_SUBJECT_STOPWORDS = new Set([...LIFECYCLE_STOPWORDS, ...SUBJECT_GENERIC]);
// Approval describes the procedure for a delivery, not the delivered feature.
// Exclude only the procedural phrase, rather than globally banning "approval"
// (e.g. "Approval Workflow published" is a legitimate named subject).
const PROCEDURAL_APPROVAL_RE = /\b(?:await(?:s|ed|ing)?|pending|after|following|before|until|upon|with(?:out)?|requires?|needed|subject\s+to|received|given|once)\s+(?:the\s+)?(?:(?:(?:user|owner|admin|maintainer|reviewer)(?:['’]s)?|your|my|their|our)\s+)?(?:(?:explicit|manual|human|final|prior|written)\s+)*(?:approvals?|authori[sz]ation|consent)\b/gi;

function lifecycleSubjectWords(text: string, project: string | null): Set<string> {
  return subjectWords(text.replace(PROCEDURAL_APPROVAL_RE, " "), project, LIFECYCLE_SUBJECT_STOPWORDS);
}

function matchingSubject(a: Set<string>, b: Set<string>, minimum = 1): boolean {
  const overlap = sharedWords(a, b).length;
  return overlap >= minimum && overlap / Math.max(1, Math.min(a.size, b.size)) >= 0.5;
}

// Boolean polarity must belong to the same explicit predicate. "Uses GPU" is
// not the opposite of "never rewrites lyric text"; unrelated modality words
// are intentionally excluded. Restrict assertions to clear on/off/true/false
// predicates and explicit imperative forms.
const BOOL_ASSERTION_RE =
  /(?:\b(?:is|are|should\s+be|must\s+be|remains?)\b|[=:])\s*(?:still\s+|currently\s+|now\s+)?(not\s+)?(enabled|disabled|true|false|supported|unsupported|required|optional)\b|\b(enabled|disabled|true|false|unsupported)\s*$/gi;
const BOOL_IMPERATIVE_RE = /^(?:[-*+]\s+)?(?:do\s+not\s+|never\s+)?(enable|disable)\s+(.+)$/i;

interface BooleanAssertion {
  state: "positive" | "negative";
  family: "toggle" | "support" | "requirement";
  words: Set<string>;
  focus: string;
}

function booleanAssertions(text: string, project: string | null): BooleanAssertion[] {
  const result: BooleanAssertion[] = [];
  const clean = text.replace(/[`*]/g, " ").trim();
  BOOL_ASSERTION_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BOOL_ASSERTION_RE.exec(clean)) !== null) {
    const value = (m[2] ?? m[3]!).toLowerCase();
    // Generic may/should/alternatives are not current state assertions.
    if (/\b(?:if|unless|whether|when|maybe|could|might|example|either|should be|must be)\b/i.test(clean)) continue;
    const prefix = clean.slice(0, m.index).split(/[,;]|\b(?:and|but|while|whereas)\b/i).at(-1) ?? "";
    const words = subjectWords(prefix, project, TITLE_GENERIC_WORDS);
    const negative = /^(?:disabled|false|unsupported|optional)$/.test(value);
    const family = /^(?:supported|unsupported)$/.test(value) ? "support" :
      /^(?:required|optional)$/.test(value) ? "requirement" : "toggle";
    result.push({ state: Boolean(m[1]) !== negative ? "negative" : "positive", family, words, focus: m[0] });
  }
  const imperative = BOOL_IMPERATIVE_RE.exec(clean);
  if (imperative && !/\b(?:if|unless|when|example)\b/i.test(clean)) {
    const negated = /^\s*(?:[-*+]\s+)?(?:do\s+not|never)\b/i.test(clean);
    result.push({
      state: (imperative[1]!.toLowerCase() === "disable") !== negated ? "negative" : "positive",
      family: "toggle",
      words: subjectWords(imperative[2]!, project, TITLE_GENERIC_WORDS),
      focus: imperative[1]!,
    });
  }
  return result;
}

function oppositeBooleanAssertion(
  a: BooleanAssertion[], b: BooleanAssertion[], fallback?: Set<string>,
): { a: BooleanAssertion; b: BooleanAssertion; topic: string } | null {
  for (const x of a) for (const y of b) {
    if (x.family !== y.family || x.state === y.state) continue;
    const ax = x.words.size ? x.words : (fallback ?? x.words);
    const by = y.words.size ? y.words : (fallback ?? y.words);
    const common = sharedWords(ax, by);
    // Exact subject or a short alias with all its own words in common.
    // "GPU inference" versus "GPU rendering" is not one predicate.
    const minSize = Math.min(ax.size, by.size);
    if (!minSize || common.length !== minSize ||
        Math.max(ax.size, by.size) - minSize > 1) continue;
    return { a: x, b: y, topic: common.slice(0, 3).join(", ") };
  }
  return null;
}

function uncertaintyOnly(stage: LifecycleStage, polarity: "positive" | "negative", text: string): boolean {
  if (polarity !== "negative" || !/\b(?:unverified|not\s+(?:yet\s+)?verified|unconfirmed|unknown)\b/i.test(text)) return false;
  if (stage === "deployed") {
    return !/\b(?:not\s+(?:yet\s+)?deployed|undeployed|not\s+(?:yet\s+)?live|never\s+(?:deployed|live)|rolled\s+back|no\s+live\s+deployment|awaiting\s+deploy)\b/i.test(text);
  }
  if (stage === "published") return !/\b(?:unpublished|unreleased|not\s+(?:yet\s+)?(?:published|released)|awaiting\s+(?:publish|publication|release))\b/i.test(text);
  if (stage === "tested") return !/\b(?:untested|not\s+(?:yet\s+)?tested|tests?\s+(?:are\s+)?fail(?:ed|ing)?)\b/i.test(text);
  return false;
}

function stageFocus(stage: LifecycleStage, polarity: "positive" | "negative", text: string): string {
  const pattern = polarity === "positive" ? STAGE_PATTERNS[stage].pos : STAGE_PATTERNS[stage].neg;
  pattern.lastIndex = 0;
  const m = pattern.exec(text);
  pattern.lastIndex = 0;
  return m?.[0] ?? stage;
}

function numericSubject(text: string, project: string | null, param: string): Set<string> {
  return new Set([...subjectWords(text, project, TITLE_GENERIC_WORDS)].filter((w) =>
    w !== param && !/^v?\d+(?:\.\d+)?(?:ms|secs?|s|mins?|m|hrs?|h|kb|mb|gb)?$/.test(w)));
}

function computeSummaryFactConflicts(
  db: DatabaseSync,
  notes: NoteRecord[],
  facts: FactRecord[],
  // Retained for API compatibility; evidence is pinned to the indexed revision.
  _vaultRoot?: string,
): SummaryFactConflictMatch[] {
  const activeFacts = facts
    .filter((f) => f.validUntil === null && !isHistoricalClause(f.fact))
    .map((f) => {
      const project = normalizeProjectSlug(f.project);
      const lifecycleKeywords = lifecycleSubjectWords(`${f.entity} ${f.fact}`, project);
      return {
        fact: f,
        normProject: project,
        normEntity: normalizeProjectSlug(f.entity),
        claims: getFactLifecycleClaims(f),
        nums: extractNumericConfigs(f.fact),
        booleans: booleanAssertions(f.fact, project),
        lifecycleKeywords,
      };
    })
    .sort((a, b) => {
      const aPin = a.fact.commitSha ? 1 : 0;
      const bPin = b.fact.commitSha ? 1 : 0;
      if (aPin !== bPin) return bPin - aPin;
      return b.fact.updatedAt.localeCompare(a.fact.updatedAt);
    });

  if (activeFacts.length === 0) return [];
  const matches: SummaryFactConflictMatch[] = [];

  for (const note of notes) {
    if (note.isArchived || note.status === "superseded" || note.status === "archived" || SYSTEM_NOTE_IDS.has(note.id)) continue;
    const noteProj = normalizeProjectSlug(note.project);
    const passages = getNoteClaimPassages(db, note);
    if (!passages.length) continue;
    const titleLifeKeywords = lifecycleSubjectWords(note.title, noteProj);
    const titleSubjectKeywords = subjectWords(note.title, noteProj);
    const emitted = new Set<string>();

    for (const passage of passages) {
      const clause = passage.text;
      const clauseClaims = extractLifecycleClaims(clause);
      const clauseNums = extractNumericConfigs(clause);
      const clauseBooleans = booleanAssertions(clause, noteProj);
      if (!clauseClaims.size && !clauseNums.size && !clauseBooleans.length) continue;
      const clauseLifeWords = lifecycleSubjectWords(clause, noteProj);

      for (const fItem of activeFacts) {
        if (fItem.normProject !== noteProj) continue;
        if (differentExplicitScope(clause, fItem.fact.fact, undefined, fItem.fact.commitSha)) continue;
        const sameSourceNote = fItem.fact.sourceNote === note.id;
        const factAuthoritative = Boolean(fItem.fact.commitSha) || fItem.fact.updatedAt >= note.updatedAt;
        const shaTag = fItem.fact.commitSha ? ` [commit ${fItem.fact.commitSha}]` : "";

        // A. Lifecycle comparisons: compare current claims about the same
        // delivery subject. Project names and generic descriptive words are not
        // evidence of matching the same feature.
        for (const [stage, notePol] of clauseClaims.entries()) {
          const key = `stage:${stage}:${notePol}:${fItem.fact.id}`;
          if (emitted.has(key)) continue;
          const factPol = fItem.claims.get(stage);
          if (!factPol || factPol === notePol || uncertaintyOnly(stage, notePol, clause) ||
              uncertaintyOnly(stage, factPol, fItem.fact.fact)) continue;
          if (notePol === "positive" && !factAuthoritative) continue;
          if (stage === "resolved" && !factAuthoritative) continue;
          const context = new Set([...clauseLifeWords, ...titleLifeKeywords]);
          const sameProjectDelivery =
            stage !== "resolved" && note.status !== "draft" && note.type === "checkpoint" &&
            (fItem.normEntity === noteProj || PROJECT_DELIVERY_ENTITIES.has(fItem.normEntity ?? "")) &&
            /\b(?:repo(?:sitory)?|git|main)\b/i.test(note.title) &&
            [...clauseLifeWords].every((w) => /^(?:local-only|main|repo|repository|git|source|branch)$/.test(w));
          const subjectMatches =
            matchingSubject(clauseLifeWords, fItem.lifecycleKeywords) ||
            matchingSubject(context, fItem.lifecycleKeywords, 2) ||
            (sameSourceNote && (clauseLifeWords.size === 0 || fItem.lifecycleKeywords.size === 0)) ||
            sameProjectDelivery;
          if (!subjectMatches) continue;
          const detail = `Note asserts ${notePol} "${stage}" stage, conflicts with fact [${fItem.fact.id}]${shaTag} (${fItem.fact.entity})`;
          matches.push({ note, fact: fItem.fact, passage, issueKind: "summary_fact_conflict", detail, focus: stageFocus(stage, notePol, clause) });
          emitted.add(key);
        }

        // B. Numeric config conflicts remain review-only for note vs fact.
        // Match the compared parameter AND its subject, not just the project.
        for (const [param, noteVal] of clauseNums.entries()) {
          const key = `numeric:${param}:${fItem.fact.id}`;
          if (emitted.has(key)) continue;
          const factVal = fItem.nums.get(param);
          if (!factVal || factVal.comparable === noteVal.comparable) continue;
          const a = numericSubject(clause, noteProj, param);
          const b = numericSubject(`${fItem.fact.entity} ${fItem.fact.fact}`, noteProj, param);
          const context = a.size ? a : titleSubjectKeywords;
          if (!matchingSubject(context, b) && !(sameSourceNote && (!a.size || !b.size))) continue;
          matches.push({
            note, fact: fItem.fact, passage, issueKind: "numeric_conflict", focus: param,
            detail: `Numeric conflict on "${param}" (${noteVal.display} vs ${factVal.display}) with fact [${fItem.fact.id}]${shaTag} (${fItem.fact.entity})`,
          });
          emitted.add(key);
        }

        // C. Compare explicit boolean predicates, not arbitrary opposite
        // keywords anywhere in a project's text.
        const polarityKey = `bool:${fItem.fact.id}`;
        if (!emitted.has(polarityKey)) {
          const fallback = sameSourceNote ? titleSubjectKeywords : undefined;
          const conflict = oppositeBooleanAssertion(clauseBooleans, fItem.booleans, fallback);
          if (conflict) {
            matches.push({
              note, fact: fItem.fact, passage, issueKind: "polarity_conflict", focus: conflict.a.focus,
              detail: `Opposite ${conflict.a.family} state on "${conflict.topic}" with fact [${fItem.fact.id}]${shaTag} (${fItem.fact.entity})`,
            });
            emitted.add(polarityKey);
          }
        }
      }
    }
  }

  return matches;
}

/**
 * Identifies active notes (TLDR, summary, and sanitized body) whose lifecycle,
 * status, numeric config, or polarity claims conflict with authoritative active
 * facts in the same normalized project. Used by engine.brief() to annotate inline.
 */
export function findSummaryFactConflictsForNotes(
  db: DatabaseSync,
  notes: NoteRecord[],
  facts: FactRecord[],
  opts?: { vaultRoot?: string },
): Map<string, string[]> {
  const conflicts = computeSummaryFactConflicts(db, notes, facts, opts?.vaultRoot);
  const byNote = new Map<string, string[]>();
  for (const c of conflicts) {
    const list = byNote.get(c.note.id) ?? [];
    list.push(c.detail);
    byNote.set(c.note.id, list);
  }
  return byNote;
}

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function normalizeRootKey(p: string): string {
  return path.resolve(p).replace(/\\/g, "/").toLowerCase();
}

function countFileLines(content: string): number {
  if (content.length === 0) return 0;
  const trimmed = content.endsWith("\n") ? content.slice(0, -1) : content;
  return trimmed.split(/\r?\n/).length;
}

function mapVerificationRow(r: RawVerificationRow): VerificationFinding {
  let evidence: ContradictionEvidence | undefined;
  if (r.evidence_json) {
    try {
      const parsed = JSON.parse(r.evidence_json) as ContradictionEvidence;
      if ((parsed.strength === "explicit" || parsed.strength === "heuristic") &&
          parsed.target?.id === r.target_id && parsed.conflicting?.id) evidence = parsed;
    } catch {
      // Older/malformed evidence is not trusted for automatic downgrade.
    }
  }
  return {
    targetType: r.target_type as VerificationTargetType,
    targetId: r.target_id,
    status: r.status as VerificationStatus,
    confidence: r.confidence,
    issueKind: r.issue_kind,
    detail: r.detail,
    evidencePath: r.evidence_path,
    checkedAt: r.checked_at,
    ...(evidence ? { evidence } : {}),
  };
}

function extractCodeFileRefs(text: string): CodeFileRef[] {
  const cleaned = text.replace(URL_RE, " ");
  const byPath = new Map<string, CodeFileRef>();
  FILE_REF_RE.lastIndex = 0;

  let m: RegExpExecArray | null;
  while ((m = FILE_REF_RE.exec(cleaned)) !== null) {
    const rawRel = m[1];
    if (!rawRel) continue;
    const relPath = normalizeRelPath(rawRel);
    if (relPath.includes("..") || relPath.startsWith("/")) continue;

    const nums = [m[2], m[3], m[4], m[5]]
      .filter((n): n is string => Boolean(n))
      .map((n) => Number.parseInt(n, 10))
      .filter((n) => Number.isFinite(n) && n > 0);
    const maxLine = nums.length > 0 ? Math.max(...nums) : null;

    const prev = byPath.get(relPath);
    if (!prev || (maxLine !== null && (prev.maxLine === null || maxLine > prev.maxLine))) {
      byPath.set(relPath, { relPath, maxLine, raw: m[0] });
    }
  }
  return Array.from(byPath.values());
}

function extractSymbolRefs(text: string): SymbolRef[] {
  const withoutFences = text.replace(FENCED_BLOCK_RE, " ");
  const found = new Map<string, SymbolRef>();
  INLINE_CODE_RE.lastIndex = 0;

  let m: RegExpExecArray | null;
  while ((m = INLINE_CODE_RE.exec(withoutFences)) !== null) {
    const token = m[1]?.trim();
    if (!token || token.includes("/") || token.includes(" ") || token.includes(".")) continue;

    const callMatch = EXPLICIT_CALL_RE.exec(token);
    if (callMatch?.[1]) {
      const name = callMatch[1];
      if (name.startsWith("vault_") || BUILTIN_SYMBOLS.has(name) || BUILTIN_SYMBOLS.has(name.toLowerCase())) {
        continue;
      }
      found.set(name, { name, explicitCall: true });
      continue;
    }

    const camelMatch = CAMEL_IDENT_RE.exec(token);
    if (camelMatch?.[1]) {
      const name = camelMatch[1];
      if (name.startsWith("vault_") || BUILTIN_SYMBOLS.has(name)) continue;
      if (!found.has(name)) {
        found.set(name, { name, explicitCall: false });
      }
    }
  }
  return Array.from(found.values());
}

function getNoteScanText(db: DatabaseSync, note: NoteRecord, vaultRoot?: string): string {
  if (vaultRoot) {
    const absPath = path.join(vaultRoot, note.path);
    try {
      if (fs.existsSync(absPath)) {
        const raw = fs.readFileSync(absPath, "utf8");
        const body = raw.replace(/^---[\s\S]*?---\r?\n?/, "");
        return `${note.tldr}\n${body}`;
      }
    } catch {
      // Fall back to FTS body below
    }
  }
  const fts = db
    .prepare("SELECT body FROM notes_fts WHERE note_id = ? LIMIT 1")
    .get(note.id) as { body?: string } | undefined;
  return `${note.tldr}\n${fts?.body ?? note.summary}`;
}

interface CodeIndexContext {
  repoRoot: string | null;
  indexedRoots: string[];
  symbolRepoCount: number;
  filesByRel: Map<string, CodeFileRow[]>;
  symbolNames: Set<string>;
}

function loadCodeIndexContext(db: DatabaseSync, repoRoot?: string): CodeIndexContext {
  const resolvedRoot = resolveStoredRepoKey(db, repoRoot) ?? null;
  const resolvedKey = resolvedRoot ? normalizeRootKey(resolvedRoot) : null;

  const fileRows = db
    .prepare("SELECT repo_root, rel_path, line_count, indexed_at FROM code_files")
    .all() as unknown as CodeFileRow[];

  const filesByRel = new Map<string, CodeFileRow[]>();
  const rootSet = new Set<string>();
  for (const r of fileRows) {
    rootSet.add(r.repo_root);
    const rel = normalizeRelPath(r.rel_path);
    const list = filesByRel.get(rel) ?? [];
    list.push(r);
    filesByRel.set(rel, list);
  }

  const symRows = db
    .prepare("SELECT DISTINCT repo_root, name FROM code_symbols")
    .all() as unknown as Array<{ repo_root: string; name: string }>;

  const symbolNames = new Set<string>();
  const symRoots = new Set<string>();
  for (const s of symRows) {
    if (!resolvedKey || normalizeRootKey(s.repo_root) === resolvedKey) {
      symbolNames.add(s.name);
      symRoots.add(s.repo_root);
    }
  }

  return {
    repoRoot: resolvedRoot,
    indexedRoots: Array.from(rootSet),
    symbolRepoCount: symRoots.size,
    filesByRel,
    symbolNames,
  };
}

function checkCodeRefsForTarget(opts: {
  targetType: "note" | "fact";
  targetId: string;
  updatedAt: string;
  text: string;
  ctx: CodeIndexContext;
  nowIso: string;
}): VerificationFinding[] {
  const { targetType, targetId, updatedAt, text, ctx, nowIso } = opts;
  const findings: VerificationFinding[] = [];
  const fileRefs = extractCodeFileRefs(text);
  const symbolRefs = extractSymbolRefs(text);
  const candidateRoots = ctx.repoRoot ? [ctx.repoRoot] : ctx.indexedRoots;
  const resolvedRootKey = ctx.repoRoot ? normalizeRootKey(ctx.repoRoot) : null;

  let citesIndexedRepo = false;
  let firstMatchedFile: string | null = null;
  const updatedMs = Date.parse(updatedAt);

  if (candidateRoots.length > 0) {
    for (const ref of fileRefs) {
      const candidates = ctx.filesByRel.get(ref.relPath) ?? [];
      const codeRow = resolvedRootKey
        ? candidates.find((c) => normalizeRootKey(c.repo_root) === resolvedRootKey)
        : candidates[0];

      let diskPath: string | null = null;
      for (const root of candidateRoots) {
        if (/^https?:\/\//i.test(root) || !fs.existsSync(root)) continue;
        const candidate = path.resolve(root, ref.relPath);
        if (fs.existsSync(candidate)) {
          diskPath = candidate;
          break;
        }
      }

      if (codeRow) {
        citesIndexedRepo = true;
        if (!firstMatchedFile) firstMatchedFile = ref.relPath;
      } else if (diskPath && ctx.symbolRepoCount > 0) {
        citesIndexedRepo = true;
        if (!firstMatchedFile) firstMatchedFile = ref.relPath;
      }

      if (!diskPath && !codeRow) {
        findings.push({
          targetType,
          targetId,
          status: "drifted",
          confidence: 0.35,
          issueKind: "missing_source",
          detail: `Referenced file "${ref.relPath}" not found on disk or in code_files`,
          evidencePath: ref.relPath,
          checkedAt: nowIso,
        });
        continue;
      }

      if (ref.maxLine !== null) {
        let actualLines: number | null = null;
        if (diskPath) {
          try {
            actualLines = countFileLines(fs.readFileSync(diskPath, "utf8"));
          } catch {
            actualLines = codeRow?.line_count ?? null;
          }
        } else if (codeRow) {
          actualLines = codeRow.line_count;
        }

        if (actualLines !== null && ref.maxLine > actualLines) {
          findings.push({
            targetType,
            targetId,
            status: "drifted",
            confidence: 0.35,
            issueKind: "line_out_of_bounds",
            detail: `Reference "${ref.raw}" exceeds "${ref.relPath}" line count (${actualLines})`,
            evidencePath: ref.relPath,
            checkedAt: nowIso,
          });
        }
      }

      if (codeRow && Number.isFinite(updatedMs)) {
        const indexedMs = Date.parse(codeRow.indexed_at);
        if (Number.isFinite(indexedMs) && indexedMs - updatedMs > 60_000) {
          findings.push({
            targetType,
            targetId,
            status: "stale",
            confidence: 0.55,
            issueKind: "source_changed",
            detail: `Indexed source "${ref.relPath}" updated at ${codeRow.indexed_at} (newer than ${targetType} ${updatedAt})`,
            evidencePath: ref.relPath,
            checkedAt: nowIso,
          });
        }
      }
    }
  }

  if (ctx.symbolRepoCount > 0 && symbolRefs.length > 0) {
    for (const sym of symbolRefs) {
      if (!sym.explicitCall && !citesIndexedRepo) continue;
      if (!ctx.symbolNames.has(sym.name)) {
        findings.push({
          targetType,
          targetId,
          status: "drifted",
          confidence: 0.35,
          issueKind: "missing_symbol",
          detail: `Referenced symbol \`${sym.name}${sym.explicitCall ? "()" : ""}\` not found in indexed code_symbols`,
          evidencePath: firstMatchedFile ?? ctx.repoRoot,
          checkedAt: nowIso,
        });
      }
    }
  }

  return findings;
}

function evaluateNoteDrift(
  db: DatabaseSync,
  note: NoteRecord,
  ctx: CodeIndexContext,
  opts: { vaultRoot?: string; staleDays: number; nowMs: number; nowIso: string },
): VerificationFinding[] {
  const text = getNoteScanText(db, note, opts.vaultRoot);
  const findings = checkCodeRefsForTarget({
    targetType: "note",
    targetId: note.id,
    updatedAt: note.updatedAt,
    text,
    ctx,
    nowIso: opts.nowIso,
  });

  // Outgoing links pointing to superseded notes
  const supersededLinks = db
    .prepare(
      `SELECT n.id, n.path, n.title, n.superseded_by
       FROM links l
       JOIN notes n ON n.id = l.target_id
       WHERE l.source_id = ? AND n.status = 'superseded'`,
    )
    .all(note.id) as unknown as Array<{
    id: string;
    path: string;
    title: string;
    superseded_by: string | null;
  }>;

  for (const sup of supersededLinks) {
    const replacement = sup.superseded_by ? ` (superseded by ${sup.superseded_by})` : "";
    findings.push({
      targetType: "note",
      targetId: note.id,
      status: "stale",
      confidence: 0.55,
      issueKind: "superseded_ref",
      detail: `Links to superseded note [${sup.id}] "${sup.title}"${replacement}`,
      evidencePath: sup.path,
      checkedAt: opts.nowIso,
    });
  }

  // Age check for active non-evergreen notes (checkpoint, session, note)
  if (
    !note.isArchived &&
    note.status !== "evergreen" &&
    note.status !== "superseded" &&
    note.status !== "archived" &&
    !SYSTEM_NOTE_IDS.has(note.id) &&
    AGING_NOTE_TYPES.has(note.type as string)
  ) {
    const updatedMs = Date.parse(note.updatedAt);
    const ageDays = Number.isFinite(updatedMs) ? (opts.nowMs - updatedMs) / 86_400_000 : 0;
    if (ageDays > opts.staleDays) {
      findings.push({
        targetType: "note",
        targetId: note.id,
        status: "stale",
        confidence: 0.55,
        issueKind: "aged_note",
        detail: `${note.type} note is ${Math.floor(ageDays)}d old (threshold ${opts.staleDays}d)`,
        evidencePath: note.path,
        checkedAt: opts.nowIso,
      });
    }
  }

  return findings;
}

interface NormalizedNumeric {
  key: string;
  comparable: string;
  dimension: string;
  display: string;
}

function normalizeNumericValue(numStr: string, rawUnit?: string): { comparable: string; dimension: string; display: string } {
  const num = Number.parseFloat(numStr);
  const unit = (rawUnit ?? "").toLowerCase();
  const display = `${numStr}${unit}`;
  if (!Number.isFinite(num)) return { comparable: display, dimension: unit, display };

  if (unit === "ms") return { comparable: `time:${num}`, dimension: "time", display };
  if (unit === "s" || unit === "sec" || unit === "secs") return { comparable: `time:${num * 1000}`, dimension: "time", display };
  if (unit === "m" || unit === "min" || unit === "mins") return { comparable: `time:${num * 60_000}`, dimension: "time", display };
  if (unit === "h" || unit === "hr" || unit === "hrs") return { comparable: `time:${num * 3_600_000}`, dimension: "time", display };
  return { comparable: `${num}:${unit}`, dimension: unit, display };
}

function extractNumericConfigs(text: string): Map<string, NormalizedNumeric> {
  const result = new Map<string, NormalizedNumeric>();
  for (const re of [KEYWORD_NUMERIC_RE, KV_NUMERIC_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const key = m[1]?.toLowerCase();
      const numStr = m[2];
      if (!key || !numStr) continue;
      if (!result.has(key)) {
        const norm = normalizeNumericValue(numStr, m[3]);
        result.set(key, { key, ...norm });
      }
    }
  }
  return result;
}

function extractKeywords(text: string, exclude: Set<string>): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? [];
  const out = new Set<string>();
  for (const w of words) {
    if (!exclude.has(w) && !/^\d+$/.test(w)) out.add(w);
  }
  return out;
}

function sharedWords(a: Set<string>, b: Set<string>): string[] {
  const overlap: string[] = [];
  for (const w of a) {
    if (b.has(w)) overlap.push(w);
  }
  return overlap;
}

interface ContradictionScan {
  findings: VerificationFinding[];
  noteProjects: Map<string, string | null>;
  factProjects: Map<string, string | null>;
  fullyIndexedNotes: Set<string>;
  cappedLifecycleNotes: Set<string>;
  cappedPolarityNotes: Set<string>;
  factsComplete: boolean;
}

function computeContradictionFindings(
  db: DatabaseSync,
  opts: { vaultRoot?: string; project?: string; nowIso: string },
): ContradictionScan {
  const findings: VerificationFinding[] = [];
  const cappedLifecycleNotes = new Set<string>();
  const cappedPolarityNotes = new Set<string>();
  const seenKey = new Set<string>();
  const normProject = normalizeProjectSlug(opts.project);
  const noteCache = new Map<string, NoteRecord | null>();
  const noteLookup = (id: string) => {
    if (!noteCache.has(id)) noteCache.set(id, getNoteByIdOrPath(db, id));
    return noteCache.get(id) ?? null;
  };
  const pushFinding = (f: VerificationFinding) => {
    const k = `${f.targetType}:${f.targetId}:${f.issueKind}:${f.detail}`;
    if (seenKey.has(k)) return;
    seenKey.add(k);
    findings.push(f);
  };
  const pushPair = (
    a: ContradictionEvidenceSide, b: ContradictionEvidenceSide,
    issueKind: string, detailA: string, detailB: string,
    strength: ContradictionEvidence["strength"] = "heuristic",
  ) => {
    for (const [target, conflicting, detail] of [[a, b, detailA], [b, a, detailB]] as const) {
      pushFinding({
        targetType: target.kind,
        targetId: target.id,
        status: "contradicted",
        confidence: 0.3,
        issueKind,
        detail,
        evidencePath: conflicting.sourceNotePath ?? conflicting.sourceNoteId,
        checkedAt: opts.nowIso,
        evidence: { strength, target, conflicting },
      });
    }
  };

  // Scope before the bounded read, so a busy unrelated project cannot hide
  // all active facts from a requested project.
  const rawFacts = listFacts(db, {
    project: normProject ?? undefined,
    strictProject: Boolean(normProject),
    includeExpired: false,
    limit: 500,
  });
  const scopedFacts = rawFacts.filter((f) =>
    (!normProject || normalizeProjectSlug(f.project) === normProject) &&
    !isHistoricalClause(f.fact),
  );

  const factsByProject = new Map<string | null, FactRecord[]>();
  for (const f of scopedFacts) {
    // A project literally named "global" is not unscoped memory.
    const key = normalizeProjectSlug(f.project);
    const list = factsByProject.get(key) ?? [];
    list.push(f);
    factsByProject.set(key, list);
  }

  for (const [project, group] of factsByProject.entries()) {
    if (group.length < 2) continue;
    const parsed = group.map((f) => ({
      fact: f,
      normEntity: normalizeProjectSlug(f.entity) ?? f.entity.toLowerCase().trim(),
      nums: extractNumericConfigs(f.fact),
      lifecycle: getFactLifecycleClaims(f),
      booleans: booleanAssertions(f.fact, project),
      lifecycleKeywords: lifecycleSubjectWords(f.fact, project),
    }));

    for (let i = 0; i < parsed.length; i++) {
      const a = parsed[i]!;
      for (let j = i + 1; j < parsed.length; j++) {
        const b = parsed[j]!;
        const sameEntity = a.normEntity === b.normEntity;
        const relatedCrossEntity = !sameEntity && entityContainsEntity(a.fact.entity, b.fact.entity);
        if (!sameEntity && !relatedCrossEntity) continue;
        if (differentExplicitScope(a.fact.fact, b.fact.fact, a.fact.commitSha, b.fact.commitSha)) continue;

        // Only an explicit same-entity, same-parameter, identical-subject
        // numeric conflict is eligible for automatic confidence reduction.
        // Related entities or differing qualifiers require review.
        for (const [param, valA] of a.nums.entries()) {
          const valB = b.nums.get(param);
          if (!valB || valA.comparable === valB.comparable) continue;
          const subjectA = numericSubject(a.fact.fact, project, param);
          const subjectB = numericSubject(b.fact.fact, project, param);
          const sameSubject = subjectA.size === subjectB.size &&
            sharedWords(subjectA, subjectB).length === subjectA.size;
          if (!sameSubject && !matchingSubject(subjectA, subjectB)) continue;
          if (!sameEntity && !matchingSubject(subjectA, subjectB)) continue;
          // Avoid auto-downgrade when one fact lacks commit context of the
          // other, or when either fact has conditional/alternative wording.
          const explicit = sameEntity && sameSubject && valA.dimension === valB.dimension &&
            Boolean(a.fact.commitSha) === Boolean(b.fact.commitSha) &&
            !/\b(?:if|unless|when|maybe|could|might|example|either|previously|or|between|range)\b/i.test(`${a.fact.fact} ${b.fact.fact}`);
          pushPair(
            factEvidence(a.fact, noteLookup, param), factEvidence(b.fact, noteLookup, param), "numeric_conflict",
            `Numeric conflict on "${param}" (${valA.display} vs ${valB.display}) with fact [${b.fact.id}]`,
            `Numeric conflict on "${param}" (${valB.display} vs ${valA.display}) with fact [${a.fact.id}]`,
            explicit ? "explicit" : "heuristic",
          );
        }

        // Lifecycle is stage-specific and snapshot-specific; compare only
        // clearly overlapping subjects (or truly bare states of one entity).
        for (const stage of LIFECYCLE_STAGES) {
          const polA = a.lifecycle.get(stage);
          const polB = b.lifecycle.get(stage);
          if (!polA || !polB || polA === polB || uncertaintyOnly(stage, polA, a.fact.fact) ||
              uncertaintyOnly(stage, polB, b.fact.fact)) continue;
          const sameBareState = sameEntity && (a.lifecycleKeywords.size === 0 || b.lifecycleKeywords.size === 0);
          if (!matchingSubject(a.lifecycleKeywords, b.lifecycleKeywords) && !sameBareState) continue;
          pushPair(
            factEvidence(a.fact, noteLookup, stageFocus(stage, polA, a.fact.fact)),
            factEvidence(b.fact, noteLookup, stageFocus(stage, polB, b.fact.fact)),
            "lifecycle_conflict",
            `Lifecycle conflict on stage "${stage}" (${polA} vs ${polB}) with fact [${b.fact.id}]`,
            `Lifecycle conflict on stage "${stage}" (${polB} vs ${polA}) with fact [${a.fact.id}]`,
          );
        }

        const fallback = sameEntity ? subjectWords(a.fact.entity, project, TITLE_GENERIC_WORDS) : undefined;
        const booleanConflict = oppositeBooleanAssertion(a.booleans, b.booleans, fallback);
        if (booleanConflict) {
          pushPair(
            factEvidence(a.fact, noteLookup, booleanConflict.a.focus),
            factEvidence(b.fact, noteLookup, booleanConflict.b.focus),
            "polarity_conflict",
            `Opposite ${booleanConflict.a.family} state on "${booleanConflict.topic}" with fact [${b.fact.id}]`,
            `Opposite ${booleanConflict.b.family} state on "${booleanConflict.topic}" with fact [${a.fact.id}]`,
          );
        }
      }
    }
  }

  const notes = listAllNotes(db, { includeArchived: false }).filter((n) =>
    !SYSTEM_NOTE_IDS.has(n.id) && n.status !== "superseded" && n.status !== "archived" &&
    (!normProject || normalizeProjectSlug(n.project) === normProject),
  );
  for (const note of notes) noteCache.set(note.id, note);

  // Note-vs-note: compare explicit claims, not a document-wide positive or
  // negative adjective plus title overlap. Two overlapping decision titles
  // can be complementary rather than contradictory.
  const supersedesPairs = new Set<string>();
  const supRows = db
    .prepare("SELECT source_id, target_id FROM links WHERE relation = 'supersedes' AND target_id IS NOT NULL")
    .all() as unknown as Array<{ source_id: string; target_id: string }>;
  for (const r of supRows) {
    supersedesPairs.add(`${r.source_id}::${r.target_id}`);
    supersedesPairs.add(`${r.target_id}::${r.source_id}`);
  }
  const notesByProject = new Map<string | null, NoteRecord[]>();
  for (const n of notes) {
    const key = normalizeProjectSlug(n.project);
    const list = notesByProject.get(key) ?? [];
    list.push(n);
    notesByProject.set(key, list);
  }
  for (const [project, group] of notesByProject.entries()) {
    if (group.length < 2) continue;
    const parsed = group.flatMap((note) => {
      if (HISTORICAL_HEADING_RE.test(note.title)) return [];
      // Frontmatter first, then a bounded set of current explicit body claims.
      // Keep at most 32 stage-bearing claims for each note; the exhaustive
      // note-vs-active-fact check remains separate below.
      const titlePassages = claimPassagesForText(note.title, "title");
      const current = [...titlePassages, ...getNoteClaimPassages(db, note)];
      const allPolarity = [...titlePassages, ...claimPassagesForText(note.tldr, "tldr")]
        .map((passage) => ({ passage, assertions: booleanAssertions(passage.text, project) }))
        .filter((p) => p.assertions.length > 0);
      const allLifecycle = current
        .map((passage) => ({
          passage,
          claims: extractLifecycleClaims(passage.text),
          words: lifecycleSubjectWords(passage.text, project),
        }))
        .filter((p) => p.claims.size > 0);
      if (allPolarity.length > 32) cappedPolarityNotes.add(note.id);
      if (allLifecycle.length > 32) cappedLifecycleNotes.add(note.id);
      const passages = allPolarity.slice(0, 32);
      const lifecycle = allLifecycle.slice(0, 32);
      if (!passages.length && !lifecycle.length) return [];
      const lifecycleWords = new Set(lifecycle.flatMap((p) => [...p.words]));
      return [{ note, titleWords: subjectWords(note.title, project), passages, lifecycle, lifecycleWords }];
    });
    for (let i = 0; i < parsed.length; i++) {
      const a = parsed[i]!;
      for (let j = i + 1; j < parsed.length; j++) {
        const b = parsed[j]!;
        if (supersedesPairs.has(`${a.note.id}::${b.note.id}`) ||
            a.note.supersededBy === b.note.id || b.note.supersededBy === a.note.id) continue;
        // A draft is not an authoritative contradictory decision about main.
        if (a.note.status === "draft" || b.note.status === "draft") continue;
        const fallback = matchingSubject(a.titleWords, b.titleWords)
          ? new Set(sharedWords(a.titleWords, b.titleWords)) : undefined;
        let found = false;
        for (const pa of a.passages) {
          for (const pb of b.passages) {
            if (differentExplicitScope(pa.passage.text, pb.passage.text)) continue;
            const conflict = oppositeBooleanAssertion(pa.assertions, pb.assertions, fallback);
            if (!conflict) continue;
            pushPair(
              noteEvidence(a.note, pa.passage, conflict.a.focus),
              noteEvidence(b.note, pb.passage, conflict.b.focus),
              "polarity_conflict",
              `Opposite ${conflict.a.family} state on "${conflict.topic}" vs note [${b.note.id}]`,
              `Opposite ${conflict.b.family} state on "${conflict.topic}" vs note [${a.note.id}]`,
            );
            found = true;
            break;
          }
          if (found) break;
        }

        // Two current notes can disagree even when no active fact exists.
        // Match a specific subject in the actual clauses (>=2 shared words
        // and substantial coverage), not merely overlapping document titles.
        if (sharedWords(a.lifecycleWords, b.lifecycleWords).length < 2) continue;
        const stagesSeen = new Set<LifecycleStage>();
        for (const pa of a.lifecycle) for (const pb of b.lifecycle) {
          if (differentExplicitScope(pa.passage.text, pb.passage.text)) continue;
          const shared = sharedWords(pa.words, pb.words);
          if (shared.length < 2 || shared.length / Math.min(pa.words.size, pb.words.size) < 0.7) continue;
          for (const [stage, polA] of pa.claims) {
            if (stagesSeen.has(stage)) continue;
            const polB = pb.claims.get(stage);
            if (!polB || polA === polB || uncertaintyOnly(stage, polA, pa.passage.text) ||
                uncertaintyOnly(stage, polB, pb.passage.text)) continue;
            pushPair(
              noteEvidence(a.note, pa.passage, stageFocus(stage, polA, pa.passage.text)),
              noteEvidence(b.note, pb.passage, stageFocus(stage, polB, pb.passage.text)),
              "lifecycle_conflict",
              `Lifecycle conflict on "${stage}" for "${shared.slice(0, 3).join(", ")}" vs note [${b.note.id}]`,
              `Lifecycle conflict on "${stage}" for "${shared.slice(0, 3).join(", ")}" vs note [${a.note.id}]`,
            );
            stagesSeen.add(stage);
          }
        }
      }
    }
  }

  // Current note claims versus active facts are review-only. A matched
  // passage might be outdated, or the supposedly authoritative fact might be.
  const summaryFactConflicts = computeSummaryFactConflicts(db, notes, scopedFacts, opts.vaultRoot);
  for (const conflict of summaryFactConflicts) {
    const target = noteEvidence(conflict.note, conflict.passage, conflict.focus);
    const conflicting = factEvidence(conflict.fact, noteLookup, conflict.focus);
    pushFinding({
      targetType: "note",
      targetId: conflict.note.id,
      status: "contradicted",
      confidence: 0.3,
      issueKind: conflict.issueKind,
      detail: conflict.detail,
      evidencePath: conflicting.sourceNotePath ?? conflicting.sourceNoteId,
      checkedAt: opts.nowIso,
      evidence: { strength: "heuristic", target, conflicting },
    });
  }

  const indexedIds = new Set((db.prepare("SELECT note_id FROM notes_fts").all() as unknown as Array<{ note_id: string }>).map(r => r.note_id));
  return {
    findings,
    noteProjects: new Map(notes.map(n => [n.id, normalizeProjectSlug(n.project)])),
    factProjects: new Map(rawFacts.map(f => [f.id, normalizeProjectSlug(f.project)])),
    fullyIndexedNotes: new Set(notes.filter(n => indexedIds.has(n.id)).map(n => n.id)),
    cappedLifecycleNotes,
    cappedPolarityNotes,
    // listFacts is capped at 500. Equality is conservatively incomplete:
    // there could be additional active facts hidden behind that boundary.
    factsComplete: rawFacts.length < 500,
  };
}

function recordFindingsInTx(db: DatabaseSync, findings: VerificationFinding[]): void {
  // Insert lowest severity first so latest row (id DESC) always holds worst status
  const ordered = [...findings].sort(
    (a, b) => SEVERITY_RANK[a.status] - SEVERITY_RANK[b.status] ||
      Number(a.evidence?.strength === "explicit") - Number(b.evidence?.strength === "explicit"),
  );
  const insert = db.prepare(
    `INSERT INTO verifications (
      target_type, target_id, status, confidence, issue_kind, detail, evidence_path, checked_at, evidence_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const f of ordered) {
    insert.run(
      f.targetType,
      f.targetId,
      f.status,
      f.confidence,
      f.issueKind,
      f.detail,
      f.evidencePath,
      f.checkedAt,
      f.evidence ? JSON.stringify(f.evidence) : null,
    );
  }
}

function evidenceSideStillCurrent(db: DatabaseSync, side: ContradictionEvidenceSide): boolean {
  if (side.kind === "note") {
    const row = db.prepare("SELECT rev, content_hash, is_archived, status FROM notes WHERE id = ?")
      .get(side.id) as { rev: number; content_hash: string; is_archived: number; status: string } | undefined;
    return Boolean(row && !row.is_archived && row.status !== "superseded" &&
      row.status !== "archived" && row.rev === side.sourceNoteRevision &&
      row.content_hash === side.sourceNoteContentHash);
  }
  if (side.kind !== "fact") return false;
  const row = db.prepare("SELECT fact, valid_until, updated_at, commit_sha, stage FROM facts WHERE id = ?")
    .get(side.id) as { fact: string; valid_until: string | null; updated_at: string; commit_sha: string | null; stage: string } | undefined;
  if (side.sourceNoteRevision !== null && side.sourceNoteId) {
    const source = db.prepare("SELECT rev, content_hash, is_archived, status FROM notes WHERE id = ?")
      .get(side.sourceNoteId) as { rev: number; content_hash: string; is_archived: number; status: string } | undefined;
    if (!source || source.is_archived || source.status === "archived" || source.status === "superseded" ||
        source.rev !== side.sourceNoteRevision || source.content_hash !== side.sourceNoteContentHash) return false;
  }
  return Boolean(row && row.valid_until === null && row.updated_at === side.updatedAt &&
    row.commit_sha === side.commitSha && row.stage === side.stage &&
    typeof side.excerpt === "string" && side.excerpt.length <= EVIDENCE_EXCERPT_LIMIT &&
    row.fact.slice(side.excerptOffset, side.excerptOffset + side.excerpt.length) === side.excerpt);
}

function safeToDowngradeContradiction(db: DatabaseSync, finding: VerificationFinding): boolean {
  // A low confidence heuristic, or old record without verifiable excerpts,
  // must never silently reduce retention/confidence. Only explicit current
  // same-subject numeric fact conflicts are eligible for automatic reduction.
  const e = finding.evidence;
  return Boolean(e?.strength === "explicit" && finding.issueKind === "numeric_conflict" &&
    finding.targetType === "fact" && e.target.kind === "fact" && e.conflicting.kind === "fact" &&
    e.target.id === finding.targetId && e.target.id !== e.conflicting.id &&
    evidenceSideStillCurrent(db, e.target) && evidenceSideStillCurrent(db, e.conflicting));
}

function downgradeFindingsInTx(
  db: DatabaseSync,
  findings: VerificationFinding[],
  nowIso: string,
): DowngradedItem[] {
  // Collapse to worst status per (targetType, targetId)
  const worstByTarget = new Map<string, VerificationFinding>();
  for (const f of findings) {
    if (f.status === "verified" || f.status === "refresh_requested") continue;
    if ((f.status === "contradicted" || f.status === "disputed") &&
        !safeToDowngradeContradiction(db, f)) continue;
    const key = `${f.targetType}:${f.targetId}`;
    const prev = worstByTarget.get(key);
    if (!prev || SEVERITY_RANK[f.status] > SEVERITY_RANK[prev.status]) {
      worstByTarget.set(key, f);
    }
  }

  const pinnedSet = new Set(
    (db.prepare("SELECT note_id FROM pins").all() as unknown as Array<{ note_id: string }>).map(
      (r) => r.note_id,
    ),
  );
  const downgraded: DowngradedItem[] = [];

  for (const f of worstByTarget.values()) {
    if (f.targetType === "fact") {
      const cap =
        f.status === "drifted" || f.status === "contradicted" || f.status === "disputed"
          ? 0.35
          : 0.55;
      const cur = db
        .prepare("SELECT confidence FROM facts WHERE id = ? AND valid_until IS NULL")
        .get(f.targetId) as { confidence: number } | undefined;
      if (!cur) continue;
      if (cur.confidence > cap) {
        db.prepare("UPDATE facts SET confidence = MIN(confidence, ?) WHERE id = ? AND valid_until IS NULL").run(
          cap,
          f.targetId,
        );
        downgraded.push({
          targetType: "fact",
          targetId: f.targetId,
          status: f.status,
          action: `confidence->${cap}`,
          detail: f.detail,
        });
      }
      continue;
    }

    if (f.targetType === "note" && (f.status === "drifted" || f.status === "contradicted" || f.status === "disputed")) {
      const note = db
        .prepare("SELECT id, status, type, project FROM notes WHERE id = ? AND is_archived = 0")
        .get(f.targetId) as
        | { id: string; status: string; type: string; project: string | null }
        | undefined;
      if (!note) continue;

      const isProtected =
        pinnedSet.has(note.id) ||
        note.status === "evergreen" ||
        note.type === "decision" ||
        note.type === "project";

      const curMem = db
        .prepare("SELECT retention, stability_days, memory_tier FROM memory_state WHERE note_id = ?")
        .get(note.id) as
        | { retention: number; stability_days: number; memory_tier: string }
        | undefined;

      const needsMemDowngrade = !curMem || curMem.retention > 0.25 || curMem.stability_days > 2.0;
      const needsDisputedMark = isProtected && f.status === "contradicted";
      if (!needsMemDowngrade && !needsDisputedMark) continue;

      if (curMem) {
        if (needsMemDowngrade) {
          db.prepare(
            `UPDATE memory_state
             SET retention = MIN(retention, 0.25),
                 stability_days = MIN(stability_days, 2.0)
             WHERE note_id = ?`,
          ).run(note.id);
        }
      } else {
        db.prepare(
          `INSERT INTO memory_state (note_id, access_count, stability_days, retention, memory_tier, cluster_id, last_accessed_at)
           VALUES (?, 1, 2.0, 0.25, ?, ?, ?)`,
        ).run(note.id, isProtected ? "long_term" : "working", note.project ?? "general", nowIso);
      }

      // Keep protected core notes' tier intact; mark disputed when contradicted
      if (needsDisputedMark) {
        db.prepare(
          `INSERT INTO verifications (
            target_type, target_id, status, confidence, issue_kind, detail, evidence_path, checked_at
          ) VALUES ('note', ?, 'disputed', 0.35, ?, ?, ?, ?)`,
        ).run(note.id, f.issueKind, f.detail, f.evidencePath, nowIso);
      }

      downgraded.push({
        targetType: "note",
        targetId: note.id,
        status: isProtected && f.status === "contradicted" ? "disputed" : f.status,
        action: isProtected ? "retention<=0.25(tier_preserved)" : "retention<=0.25,stability<=2.0",
        detail: f.detail,
      });
    }
  }

  return downgraded;
}

export function verifyNote(
  vdb: VaultDatabase,
  noteIdOrPath: string,
  opts?: {
    vaultRoot?: string;
    repoRoot?: string;
    staleDays?: number;
    record?: boolean;
    autoDowngrade?: boolean;
  },
): NoteVerificationResult {
  const note = getNoteByIdOrPath(vdb.db, noteIdOrPath);
  if (!note) {
    throw new Error(`Note not found: "${noteIdOrPath}"`);
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const staleDays = opts?.staleDays ?? 14;
  const ctx = loadCodeIndexContext(vdb.db, opts?.repoRoot);
  const issues = evaluateNoteDrift(vdb.db, note, ctx, {
    vaultRoot: opts?.vaultRoot,
    staleDays,
    nowMs,
    nowIso,
  });

  const toRecord: VerificationFinding[] =
    issues.length > 0
      ? issues
      : [
          {
            targetType: "note",
            targetId: note.id,
            status: "verified",
            confidence: 1.0,
            issueKind: "none",
            detail: "Passed source-drift, link, and freshness checks",
            evidencePath: note.path,
            checkedAt: nowIso,
          },
        ];

  let downgraded: DowngradedItem[] = [];
  if (opts?.record !== false || opts?.autoDowngrade) {
    vdb.withTransaction(() => {
      if (opts?.record !== false) {
        recordFindingsInTx(vdb.db, toRecord);
      }
      if (opts?.autoDowngrade && issues.length > 0) {
        downgraded = downgradeFindingsInTx(vdb.db, issues, nowIso);
      }
    });
  }

  let status: VerificationStatus = "verified";
  for (const f of issues) {
    if (SEVERITY_RANK[f.status] > SEVERITY_RANK[status]) status = f.status;
  }

  return {
    noteId: note.id,
    title: note.title,
    path: note.path,
    status,
    findings: issues,
    downgraded,
  };
}

interface ContradictionPair {
  targetType: "note" | "fact";
  targetId: string;
  issueKind: string;
  conflictingType: "note" | "fact";
  conflictingId: string;
}

function pairFromFinding(finding: VerificationFinding): ContradictionPair | null {
  const e = finding.evidence;
  if ((finding.targetType !== "note" && finding.targetType !== "fact") ||
      !e || e.target.kind !== finding.targetType || e.target.id !== finding.targetId ||
      (e.conflicting.kind !== "note" && e.conflicting.kind !== "fact")) return null;
  return {
    targetType: finding.targetType,
    targetId: finding.targetId,
    issueKind: finding.issueKind,
    conflictingType: e.conflicting.kind,
    conflictingId: e.conflicting.id,
  };
}

function legacyHeuristicPair(row: RawVerificationRow): ContradictionPair | null {
  // Pre-evidence detector records have known review-only issue kinds and a
  // precise counterparty ID in their detail. Never guess at missing/malformed
  // provenance, ambiguous legacy numeric conflicts or protected disputed rows.
  if (row.evidence_json !== null || row.confidence !== 0.3 ||
      !["polarity_conflict", "lifecycle_conflict", "summary_fact_conflict"].includes(row.issue_kind) ||
      (row.target_type !== "note" && row.target_type !== "fact")) return null;
  const matches = [...row.detail.matchAll(/\b(?:with|vs\.?|contradicts)\s+(?:(?:active|authoritative)\s+)?(fact|note)\s+\[([^\]\r\n]+)\]/gi)];
  if (matches.length !== 1) return null;
  const match = matches[0]!;
  return {
    targetType: row.target_type,
    targetId: row.target_id,
    issueKind: row.issue_kind,
    conflictingType: match[1]!.toLowerCase() as "fact" | "note",
    conflictingId: match[2]!,
  };
}

function pairKey(pair: ContradictionPair): string {
  return JSON.stringify([pair.targetType, pair.targetId, pair.issueKind, pair.conflictingType, pair.conflictingId]);
}

function pairFullyRechecked(scan: ContradictionScan, pair: ContradictionPair): boolean {
  const projects = (kind: "note" | "fact") => kind === "note" ? scan.noteProjects : scan.factProjects;
  const own = projects(pair.targetType);
  const other = projects(pair.conflictingType);
  if (!own.has(pair.targetId) || !other.has(pair.conflictingId) ||
      own.get(pair.targetId) !== other.get(pair.conflictingId)) return false;
  if (pair.targetType === pair.conflictingType && pair.targetId === pair.conflictingId) return false;

  const hasFact = pair.targetType === "fact" || pair.conflictingType === "fact";
  if (hasFact && !scan.factsComplete) return false;
  if (pair.targetType === "fact" && pair.conflictingType === "fact") {
    return ["numeric_conflict", "lifecycle_conflict", "polarity_conflict"].includes(pair.issueKind);
  }
  if (pair.targetType === "note" && pair.conflictingType === "fact") {
    return scan.fullyIndexedNotes.has(pair.targetId) &&
      ["summary_fact_conflict", "numeric_conflict", "polarity_conflict"].includes(pair.issueKind);
  }
  if (pair.targetType === "note" && pair.conflictingType === "note") {
    if (pair.issueKind === "lifecycle_conflict") {
      return scan.fullyIndexedNotes.has(pair.targetId) && scan.fullyIndexedNotes.has(pair.conflictingId) &&
        !scan.cappedLifecycleNotes.has(pair.targetId) && !scan.cappedLifecycleNotes.has(pair.conflictingId);
    }
    if (pair.issueKind === "polarity_conflict") {
      return !scan.cappedPolarityNotes.has(pair.targetId) && !scan.cappedPolarityNotes.has(pair.conflictingId);
    }
  }
  return false;
}

function resolveObsoleteHeuristicsInTx(db: DatabaseSync, scan: ContradictionScan, nowIso: string): ResolvedContradiction[] {
  const currentPairs = new Set(scan.findings.flatMap(f => {
    const pair = pairFromFinding(f);
    return pair ? [pairKey(pair)] : [];
  }));
  const rows = db.prepare(`SELECT * FROM unresolved_verifications
    WHERE status = 'contradicted' AND target_type IN ('note','fact') AND
      issue_kind IN ('lifecycle_conflict','polarity_conflict','summary_fact_conflict','numeric_conflict')
    ORDER BY id`).iterate() as Iterable<unknown>;
  const resolved: ResolvedContradiction[] = [];
  for (const raw of rows) {
    const row = raw as RawVerificationRow;
    const finding = mapVerificationRow(row);
    const pair = finding.evidence?.strength === "heuristic" ? pairFromFinding(finding) :
      legacyHeuristicPair(row);
    if (!pair || !pairFullyRechecked(scan, pair) || currentPairs.has(pairKey(pair))) continue;
    resolved.push({ findingId: row.id, ...pair, provenance: finding.evidence ? "heuristic" : "legacy_heuristic", resolvedAt: nowIso });
  }

  const insert = db.prepare(`INSERT INTO verification_resolutions(finding_id, resolved_at, detector, reason)
    VALUES (?, ?, 'contradiction_detector', 'Review-only pair no longer reported after complete scoped re-evaluation')`);
  for (const r of resolved) insert.run(r.findingId, r.resolvedAt);
  return resolved;
}

export function detectContradictions(
  vdb: VaultDatabase,
  opts?: { vaultRoot?: string; project?: string; record?: boolean; autoDowngrade?: boolean },
): ContradictionResult {
  const run = (): ContradictionResult => {
    const nowIso = new Date().toISOString();
    const scan = computeContradictionFindings(vdb.db, {
      vaultRoot: opts?.vaultRoot,
      project: opts?.project,
      nowIso,
    });
    const { findings } = scan;
    let resolved: ResolvedContradiction[] = [];
    let downgraded: DowngradedItem[] = [];
    if (opts?.record !== false) {
      resolved = resolveObsoleteHeuristicsInTx(vdb.db, scan, nowIso);
      if (findings.length) recordFindingsInTx(vdb.db, findings);
    }
    if (opts?.autoDowngrade && findings.length) {
      downgraded = downgradeFindingsInTx(vdb.db, findings, nowIso);
    }
    return { findings, downgraded, resolved };
  };
  // Reconciliation and the scan must see exactly the same DB snapshot. No
  // separate transaction can change a counterparty before a finding is retired.
  return opts?.record !== false || opts?.autoDowngrade ? vdb.withTransaction(run) : run();
}

interface ScopedVerificationRow extends RawVerificationRow {
  note_id: string | null;
  note_project: string | null;
  note_archived?: number | null;
  note_status?: string | null;
  fact_id: string | null;
  fact_project: string | null;
  fact_valid_until?: string | null;
}

const IGNORED_PATH_SEGMENTS = new Set([
  "https:",
  "http:",
  "ssh:",
  "git:",
  "github.com",
  "gitlab.com",
  "bitbucket.org",
  "users",
  "home",
  "tmp",
  "temp",
  "var",
  "appdata",
  "local",
  "private",
  "folders",
  "mnt",
  "opt",
  "srv",
  "workspaces",
  "repos",
  "projects",
  "desktop",
]);

function normalizeRepoKey(repoId: string): string {
  return repoId.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function repoMatchesProjectSlug(repoId: string, normProject: string): boolean {
  const cleaned = repoId.trim().replace(/\\/g, "/").replace(/\/+$/, "").replace(/\.git$/i, "");
  if (!cleaned) return false;
  const segments = cleaned.split("/").filter(Boolean);
  for (const seg of segments) {
    const low = seg.toLowerCase();
    if (/^[a-z]:$/.test(low) || IGNORED_PATH_SEGMENTS.has(low)) continue;
    const segSlug = normalizeProjectSlug(seg.replace(/\.git$/i, ""));
    if (!segSlug) continue;
    if (segSlug === normProject) return true;
    if (
      normProject.length >= 3 &&
      (segSlug.startsWith(`${normProject}-`) ||
        segSlug.endsWith(`-${normProject}`) ||
        segSlug.includes(`-${normProject}-`))
    ) {
      return true;
    }
  }
  return false;
}

function buildProjectRepoMatcher(db: DatabaseSync, normProject: string): (repoId: string) => boolean {
  let referencedRepoKeys: Set<string> | null = null;
  const getReferencedRepos = (): Set<string> => {
    if (referencedRepoKeys) return referencedRepoKeys;
    referencedRepoKeys = new Set<string>();
    const projectNotes = listAllNotes(db, { includeArchived: false }).filter(
      (n) =>
        !SYSTEM_NOTE_IDS.has(n.id) &&
        n.status !== "superseded" &&
        n.status !== "archived" &&
        normalizeProjectSlug(n.project) === normProject,
    );
    if (projectNotes.length === 0) return referencedRepoKeys;

    const refFiles = new Set<string>();
    for (const note of projectNotes) {
      for (const ref of extractCodeFileRefs(getNoteScanText(db, note))) {
        refFiles.add(ref.relPath);
      }
    }
    if (refFiles.size === 0) return referencedRepoKeys;

    const rows = db
      .prepare("SELECT DISTINCT repo_root, rel_path FROM code_files")
      .all() as unknown as Array<{ repo_root: string; rel_path: string }>;
    for (const r of rows) {
      if (refFiles.has(normalizeRelPath(r.rel_path))) {
        referencedRepoKeys.add(normalizeRepoKey(r.repo_root));
      }
    }
    return referencedRepoKeys;
  };

  return (repoId: string): boolean => {
    if (repoMatchesProjectSlug(repoId, normProject)) return true;
    return getReferencedRepos().has(normalizeRepoKey(repoId));
  };
}

export function downgradeStaleKnowledge(
  vdb: VaultDatabase,
  opts?: { project?: string; findings?: VerificationFinding[] },
): DowngradeResult {
  const nowIso = new Date().toISOString();
  const normProject = normalizeProjectSlug(opts?.project);
  let targets = opts?.findings;

  if (!targets) {
    const latestRows = vdb.db
      .prepare(
        `WITH latest AS (
           SELECT id, target_type, target_id, status, confidence, issue_kind, detail, evidence_path, checked_at, evidence_json,
                  ROW_NUMBER() OVER (PARTITION BY target_type, target_id ORDER BY checked_at DESC, id DESC) AS rn
           FROM unresolved_verifications
         )
         SELECT l.id, l.target_type, l.target_id, l.status, l.confidence, l.issue_kind, l.detail, l.evidence_path, l.checked_at, l.evidence_json,
                n.id AS note_id, n.project AS note_project,
                f.id AS fact_id, f.project AS fact_project
         FROM latest l
         LEFT JOIN notes n ON l.target_type = 'note' AND n.id = l.target_id
         LEFT JOIN facts f ON l.target_type = 'fact' AND f.id = l.target_id
         WHERE l.rn = 1
           AND l.status IN ('drifted', 'contradicted', 'stale', 'disputed')`,
      )
      .all() as unknown as ScopedVerificationRow[];
    const filtered = normProject
      ? latestRows.filter(
          (r) =>
            (r.target_type === "note" &&
              r.note_id != null &&
              normalizeProjectSlug(r.note_project) === normProject) ||
            (r.target_type === "fact" &&
              r.fact_id != null &&
              normalizeProjectSlug(r.fact_project) === normProject),
        )
      : latestRows;
    targets = filtered.map(mapVerificationRow);
  }

  if (targets.length === 0) {
    return { downgradedCount: 0, items: [] };
  }

  const items = vdb.withTransaction(() => downgradeFindingsInTx(vdb.db, targets, nowIso));
  return { downgradedCount: items.length, items };
}

export function auditVaultKnowledge(
  vdb: VaultDatabase,
  opts?: {
    vaultRoot?: string;
    project?: string;
    repoRoot?: string;
    staleDays?: number;
    autoDowngrade?: boolean;
  },
): AuditResult {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const staleDays = opts?.staleDays ?? 14;
  const normProject = normalizeProjectSlug(opts?.project);
  const ctx = loadCodeIndexContext(vdb.db, opts?.repoRoot);

  const notes = listAllNotes(vdb.db, {
    includeArchived: false,
  }).filter(
    (n) =>
      !SYSTEM_NOTE_IDS.has(n.id) &&
      n.status !== "superseded" &&
      n.status !== "archived" &&
      (!normProject || normalizeProjectSlug(n.project) === normProject),
  );

  const facts = listFacts(vdb.db, {
    project: normProject ?? undefined,
    strictProject: Boolean(normProject),
    includeExpired: false,
    limit: 500,
  }).filter((f) => !normProject || normalizeProjectSlug(f.project) === normProject);

  const issueFindings: VerificationFinding[] = [];

  for (const note of notes) {
    issueFindings.push(
      ...evaluateNoteDrift(vdb.db, note, ctx, {
        vaultRoot: opts?.vaultRoot,
        staleDays,
        nowMs,
        nowIso,
      }),
    );
  }

  for (const fact of facts) {
    issueFindings.push(
      ...checkCodeRefsForTarget({
        targetType: "fact",
        targetId: fact.id,
        updatedAt: fact.updatedAt,
        text: `${fact.entity} ${fact.fact}`,
        ctx,
        nowIso,
      }),
    );
  }

  issueFindings.push(
    ...computeContradictionFindings(vdb.db, {
      vaultRoot: opts?.vaultRoot,
      project: normProject ?? undefined,
      nowIso,
    }).findings,
  );

  const worstStatusByTarget = new Map<string, VerificationStatus>();
  for (const f of issueFindings) {
    const key = `${f.targetType}:${f.targetId}`;
    const prev = worstStatusByTarget.get(key);
    if (!prev || SEVERITY_RANK[f.status] > SEVERITY_RANK[prev]) {
      worstStatusByTarget.set(key, f.status);
    }
  }

  const allToRecord: VerificationFinding[] = [...issueFindings];
  let verifiedCount = 0;

  for (const note of notes) {
    if (!worstStatusByTarget.has(`note:${note.id}`)) {
      verifiedCount++;
      allToRecord.push({
        targetType: "note",
        targetId: note.id,
        status: "verified",
        confidence: 1.0,
        issueKind: "none",
        detail: "Passed vault knowledge audit",
        evidencePath: note.path,
        checkedAt: nowIso,
      });
    }
  }

  for (const fact of facts) {
    if (!worstStatusByTarget.has(`fact:${fact.id}`)) {
      verifiedCount++;
      allToRecord.push({
        targetType: "fact",
        targetId: fact.id,
        status: "verified",
        confidence: 1.0,
        issueKind: "none",
        detail: "Passed vault knowledge audit",
        evidencePath: fact.sourceNote,
        checkedAt: nowIso,
      });
    }
  }

  let downgraded: DowngradedItem[] = [];
  vdb.withTransaction(() => {
    if (allToRecord.length > 0) {
      recordFindingsInTx(vdb.db, allToRecord);
    }
    if (opts?.autoDowngrade && issueFindings.length > 0) {
      downgraded = downgradeFindingsInTx(vdb.db, issueFindings, nowIso);
    }
  });

  let staleCount = 0;
  let driftedCount = 0;
  let contradictedCount = 0;
  for (const st of worstStatusByTarget.values()) {
    if (st === "stale") staleCount++;
    else if (st === "drifted") driftedCount++;
    else if (st === "contradicted" || st === "disputed") contradictedCount++;
  }

  return {
    notesChecked: notes.length,
    factsChecked: facts.length,
    verifiedCount,
    staleCount,
    driftedCount,
    contradictedCount,
    findings: issueFindings,
    downgraded,
  };
}

export function requestRefresh(
  vdb: VaultDatabase,
  opts: {
    targetType: VerificationTargetType;
    targetId: string;
    reason: string;
    evidencePath?: string;
  },
): VerificationFinding {
  const checkedAt = new Date().toISOString();
  const finding: VerificationFinding = {
    targetType: opts.targetType,
    targetId: opts.targetId.trim(),
    status: "refresh_requested",
    confidence: 0.4,
    issueKind: "manual_refresh",
    detail: opts.reason.trim() || "Manual refresh requested",
    evidencePath: opts.evidencePath ?? null,
    checkedAt,
  };

  vdb.withTransaction(() => {
    recordFindingsInTx(vdb.db, [finding]);
  });

  return finding;
}

export function resolveRefreshTarget(
  db: DatabaseSync,
  targetType: VerificationTargetType,
  targetId: string,
  detail?: string,
): VerificationFinding {
  const checkedAt = new Date().toISOString();
  const finding: VerificationFinding = {
    targetType,
    targetId: targetId.trim(),
    status: "verified",
    confidence: 1.0,
    issueKind: "none",
    detail: detail?.trim() || "Refresh resolved and verified",
    evidencePath: null,
    checkedAt,
  };

  db.prepare(
    `INSERT INTO verifications (
      target_type, target_id, status, confidence, issue_kind, detail, evidence_path, checked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    finding.targetType,
    finding.targetId,
    finding.status,
    finding.confidence,
    finding.issueKind,
    finding.detail,
    finding.evidencePath,
    finding.checkedAt,
  );

  return finding;
}

function suggestedActionForVerification(row: RawVerificationRow): string {
  if (row.target_type === "repo") {
    return `vault_code(action="index_repo", repo_root="${row.target_id}")`;
  }
  if (row.target_type === "fact") {
    if (row.status === "contradicted" || row.status === "drifted") {
      return `Review evidence with vault_verify(action="detect_contradictions") and vault_fact(action="history", id="${row.target_id}") before invalidating`;
    }
    return `vault_verify(action="audit")`;
  }
  return `vault_verify(action="check_note", id="${row.target_id}")`;
}

export function collectRefreshRequests(
  db: DatabaseSync,
  opts?: {
    project?: string;
    staleDays?: number;
    codeStaleHours?: number;
    limit?: number;
  },
): RefreshRequestItem[] {
  const nowMs = Date.now();
  const limit = Math.max(1, Math.min(50, opts?.limit ?? 5));
  const staleDays = opts?.staleDays ?? 7;
  const codeStaleHours = opts?.codeStaleHours ?? 12;
  const project = normalizeProjectSlug(opts?.project) ?? undefined;

  const high: RefreshRequestItem[] = [];
  const medium: RefreshRequestItem[] = [];
  const low: RefreshRequestItem[] = [];
  const seen = new Set<string>();

  const pushUnique = (bucket: RefreshRequestItem[], item: RefreshRequestItem) => {
    const key = `${item.targetType}:${item.targetId}`;
    if (seen.has(key)) return;
    seen.add(key);
    bucket.push(item);
  };

  const isRepoRelevant = project ? buildProjectRepoMatcher(db, project) : null;

  // 1. Latest unresolved verifications per (target_type, target_id)
  const verSql = `
    WITH latest AS (
      SELECT id, target_type, target_id, status, confidence, issue_kind, detail, evidence_path, checked_at, evidence_json,
             ROW_NUMBER() OVER (PARTITION BY target_type, target_id ORDER BY checked_at DESC, id DESC) AS rn
      FROM unresolved_verifications
    )
    SELECT l.id, l.target_type, l.target_id, l.status, l.confidence, l.issue_kind, l.detail, l.evidence_path, l.checked_at, l.evidence_json,
           n.id AS note_id, n.project AS note_project,
           f.id AS fact_id, f.project AS fact_project
    FROM latest l
    LEFT JOIN notes n ON l.target_type = 'note' AND n.id = l.target_id
    LEFT JOIN facts f ON l.target_type = 'fact' AND f.id = l.target_id
    WHERE l.rn = 1
      AND l.status IN ('refresh_requested', 'contradicted', 'drifted', 'disputed', 'stale')
      AND (l.target_type != 'note' OR n.id IS NULL OR (n.is_archived = 0 AND n.status != 'superseded'))
      AND (l.target_type != 'fact' OR f.id IS NULL OR f.valid_until IS NULL)
    ORDER BY l.checked_at DESC, l.id DESC
    ${project ? "" : "LIMIT ?"}`;

  const rawVerRows = (
    project ? db.prepare(verSql).all() : db.prepare(verSql).all(limit * 4)
  ) as unknown as ScopedVerificationRow[];

  const verRows = project
    ? rawVerRows.filter((r) => {
        if (r.target_type === "note") {
          return r.note_id != null && normalizeProjectSlug(r.note_project) === project;
        }
        if (r.target_type === "fact") {
          return r.fact_id != null && normalizeProjectSlug(r.fact_project) === project;
        }
        if (r.target_type === "repo") {
          return isRepoRelevant!(r.target_id);
        }
        return false;
      })
    : rawVerRows;

  for (const r of verRows) {
    const isHigh =
      r.status === "refresh_requested" ||
      r.status === "contradicted" ||
      r.status === "drifted";
    const item: RefreshRequestItem = {
      targetType: r.target_type as "note" | "fact" | "repo",
      targetId: r.target_id,
      priority: isHigh ? "high" : "medium",
      reason: r.detail ? `[${r.status}:${r.issue_kind}] ${r.detail}` : `[${r.status}:${r.issue_kind}]`,
      suggestedAction: suggestedActionForVerification(r),
      detectedAt: r.checked_at,
    };
    pushUnique(isHigh ? high : medium, item);
  }

  // 2. Open handoffs waiting for pickup
  const rawHandoffs = (
    project
      ? db
          .prepare(
            `SELECT id, project, from_agent, to_agent, summary, created_at
             FROM handoffs
             WHERE status = 'open'
             ORDER BY created_at DESC`,
          )
          .all()
      : db
          .prepare(
            `SELECT id, project, from_agent, to_agent, summary, created_at
             FROM handoffs
             WHERE status = 'open'
             ORDER BY created_at DESC
             LIMIT ?`,
          )
          .all(limit)
  ) as unknown as Array<{
    id: string;
    project: string | null;
    from_agent: string;
    to_agent: string;
    summary: string;
    created_at: string;
  }>;

  const handoffRows = project
    ? rawHandoffs.filter((h) => normalizeProjectSlug(h.project) === project).slice(0, limit)
    : rawHandoffs;

  for (const h of handoffRows) {
    pushUnique(medium, {
      targetType: "handoff",
      targetId: h.id,
      priority: "medium",
      reason: `Open handoff (${h.from_agent}->${h.to_agent}): ${h.summary.slice(0, 100)}`,
      suggestedAction: `vault_collab(action="accept_handoff", id="${h.id}")`,
      detectedAt: h.created_at,
    });
  }

  // 3. Indexed code_files repos older than codeStaleHours
  const codeCutoffIso = new Date(nowMs - codeStaleHours * 3_600_000).toISOString();
  const rawRepoRows = (
    project
      ? db
          .prepare(
            `SELECT repo_root, MAX(indexed_at) AS last_indexed, COUNT(*) AS file_count
             FROM code_files
             GROUP BY repo_root
             HAVING MAX(indexed_at) < ?
             ORDER BY last_indexed ASC`,
          )
          .all(codeCutoffIso)
      : db
          .prepare(
            `SELECT repo_root, MAX(indexed_at) AS last_indexed, COUNT(*) AS file_count
             FROM code_files
             GROUP BY repo_root
             HAVING MAX(indexed_at) < ?
             ORDER BY last_indexed ASC
             LIMIT ?`,
          )
          .all(codeCutoffIso, limit)
  ) as unknown as Array<{
    repo_root: string;
    last_indexed: string;
    file_count: number;
  }>;

  const repoRows = project
    ? rawRepoRows.filter((r) => isRepoRelevant!(r.repo_root)).slice(0, limit)
    : rawRepoRows;

  for (const r of repoRows) {
    const hrs = Math.max(1, Math.round((nowMs - Date.parse(r.last_indexed)) / 3_600_000));
    pushUnique(medium, {
      targetType: "repo",
      targetId: r.repo_root,
      priority: "medium",
      reason: `Code index stale (${hrs}h old, ${r.file_count} files)`,
      suggestedAction: `vault_code(action="index_repo", repo_root="${r.repo_root}")`,
      detectedAt: r.last_indexed,
    });
  }

  // 4. Active non-archived notes older than staleDays (not recently verified)
  if (high.length + medium.length < limit) {
    const noteCutoffIso = new Date(nowMs - staleDays * 86_400_000).toISOString();
    const agedSql = `
      WITH latest_ver AS (
        SELECT target_id, status, checked_at,
               ROW_NUMBER() OVER (PARTITION BY target_id ORDER BY checked_at DESC, id DESC) AS rn
        FROM unresolved_verifications
        WHERE target_type = 'note'
      )
      SELECT n.id, n.project, n.title, n.updated_at
      FROM notes n
      LEFT JOIN latest_ver lv ON lv.target_id = n.id AND lv.rn = 1
      WHERE n.is_archived = 0
        AND n.id NOT IN ('idx-master', 'idx-facts')
        AND n.status NOT IN ('evergreen', 'superseded', 'archived')
        AND n.updated_at < ?
        AND (lv.status IS NULL OR lv.status != 'verified' OR lv.checked_at < ?)
      ORDER BY n.updated_at ASC
      ${project ? "" : "LIMIT ?"}`;
    const rawAgedRows = (
      project
        ? db.prepare(agedSql).all(noteCutoffIso, noteCutoffIso)
        : db.prepare(agedSql).all(noteCutoffIso, noteCutoffIso, limit * 2)
    ) as unknown as Array<{ id: string; project: string | null; title: string; updated_at: string }>;

    const agedRows = project
      ? rawAgedRows.filter((n) => normalizeProjectSlug(n.project) === project).slice(0, limit * 2)
      : rawAgedRows;

    for (const n of agedRows) {
      const days = Math.max(1, Math.floor((nowMs - Date.parse(n.updated_at)) / 86_400_000));
      pushUnique(low, {
        targetType: "note",
        targetId: n.id,
        priority: "low",
        reason: `Note "${n.title}" not updated in ${days}d`,
        suggestedAction: `vault_verify(action="check_note", id="${n.id}")`,
        detectedAt: n.updated_at,
      });
    }
  }

  return [...high, ...medium, ...low].slice(0, limit);
}

export function getVerificationSummary(
  db: DatabaseSync,
  limitOrOpts?: number | { limit?: number; project?: string },
): VerificationSummary {
  const limit = typeof limitOrOpts === "number" ? limitOrOpts : (limitOrOpts?.limit ?? 20);
  const normProject =
    typeof limitOrOpts === "number" ? null : normalizeProjectSlug(limitOrOpts?.project);

  const rawRows = db
    .prepare(
      `WITH latest AS (
         SELECT id, target_type, target_id, status, confidence, issue_kind, detail, evidence_path, checked_at, evidence_json,
                ROW_NUMBER() OVER (PARTITION BY target_type, target_id ORDER BY checked_at DESC, id DESC) AS rn
         FROM unresolved_verifications
       )
       SELECT l.id, l.target_type, l.target_id, l.status, l.confidence, l.issue_kind, l.detail, l.evidence_path, l.checked_at, l.evidence_json,
              n.id AS note_id, n.project AS note_project, n.is_archived AS note_archived, n.status AS note_status,
              f.id AS fact_id, f.project AS fact_project, f.valid_until AS fact_valid_until
       FROM latest l
       LEFT JOIN notes n ON l.target_type = 'note' AND n.id = l.target_id
       LEFT JOIN facts f ON l.target_type = 'fact' AND f.id = l.target_id
       WHERE l.rn = 1
       ORDER BY l.checked_at DESC, l.id DESC`,
    )
    .all() as unknown as ScopedVerificationRow[];

  const isRepoRelevant = normProject ? buildProjectRepoMatcher(db, normProject) : null;
  const rows = normProject
    ? rawRows.filter((r) => {
        if (r.target_type === "note") {
          return (
            r.note_id != null &&
            r.note_archived === 0 &&
            r.note_status !== "superseded" &&
            r.note_status !== "archived" &&
            normalizeProjectSlug(r.note_project) === normProject
          );
        }
        if (r.target_type === "fact") {
          return (
            r.fact_id != null &&
            r.fact_valid_until == null &&
            normalizeProjectSlug(r.fact_project) === normProject
          );
        }
        if (r.target_type === "repo") {
          return isRepoRelevant!(r.target_id);
        }
        return false;
      })
    : rawRows;

  let verifiedCount = 0;
  let staleCount = 0;
  let driftedCount = 0;
  let contradictedCount = 0;
  let refreshRequestedCount = 0;
  const recentIssues: VerificationFinding[] = [];

  for (const r of rows) {
    if (r.status === "verified") {
      verifiedCount++;
      continue;
    }
    if (r.status === "stale") staleCount++;
    else if (r.status === "drifted") driftedCount++;
    else if (r.status === "contradicted" || r.status === "disputed") contradictedCount++;
    else if (r.status === "refresh_requested") refreshRequestedCount++;

    if (recentIssues.length < limit) {
      recentIssues.push(mapVerificationRow(r));
    }
  }

  return {
    project: normProject,
    verifiedCount,
    staleCount,
    driftedCount,
    contradictedCount,
    refreshRequestedCount,
    recentIssues,
  };
}
