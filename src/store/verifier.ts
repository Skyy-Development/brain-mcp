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

export interface VerificationFinding {
  targetType: VerificationTargetType;
  targetId: string;
  status: VerificationStatus;
  confidence: number;
  issueKind: string;
  detail: string;
  evidencePath: string | null;
  checkedAt: string;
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

export interface ContradictionResult {
  findings: VerificationFinding[];
  downgraded: DowngradedItem[];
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

const NEGATIVE_POLARITY_RE =
  /\b(?:disabled|disable|false|never|deprecated|removed|avoid|do\s+not\s+use|don't\s+use|not\s+(?:yet\s+)?enabled|not\s+(?:yet\s+)?required|not\s+supported|unsupported|turned\s+off|off\s+by\s+default|replaced)\b/i;
const NEGATIVE_POLARITY_STRIP_RE = new RegExp(NEGATIVE_POLARITY_RE.source, "gi");
const POSITIVE_POLARITY_RE =
  /(?<!\b(?:not|never|don't)\s)\b(?:uses|enabled|enable|true|always|required|turned\s+on|on\s+by\s+default)\b/i;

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
const PUSHED_POS_RE = /\b(?:pushed|merged\b[^.!?;,\n]{0,40}\b(?:to|into)\s+(?:main|master))\b/i;

const TESTED_NEG_RE =
  /\b(?:untested|not\s+(?:yet\s+)?tested|never\s+tested|(?:has(?:n't|\s+not)|have(?:n't|\s+not)|was(?:n't|\s+not)|were(?:n't|\s+not))\s+(?:yet\s+)?been\s+tested|(?:pending|awaiting)\s+test(?:s|ing)?|(?:still\s+)?needs?\s+(?:to\s+be\s+)?test(?:ed|s|ing)?|tests?\s+(?:are\s+|still\s+)?fail(?:ed|ing)?|smoke\b[^.!?;,\n]{0,30}\bfail(?:ed|ing)?|unverified|not\s+(?:yet\s+)?verified)\b/gi;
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
  /^(?:superseded\s+notice|superseded|changelog|change\s+log|history|revision\s+history|release\s+history|audit\s+log|archive(?:d)?(?:\s+notes?)?|old\s+status|previous\s+status|historical(?:\s+\w+)?)\b/i;

function splitIntoClauses(text: string): string[] {
  return text
    .split(CLAUSE_SPLIT_RE)
    .map((c) => c.trim())
    .filter(Boolean);
}

function sanitizeNoteTextForClaims(rawText: string): string {
  if (!rawText) return "";
  const withoutFences = rawText
    .replace(/```[\s\S]*?```/g, "\n")
    .replace(/~~~[\s\S]*?~~~/g, "\n");
  const out: string[] = [];
  let skipDepth: number | null = null;
  for (const line of withoutFences.split(/\r?\n/)) {
    const headingMatch = /^\s*(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (headingMatch) {
      const depth = headingMatch[1]!.length;
      const title = headingMatch[2]!.trim();
      if (skipDepth !== null && depth <= skipDepth) {
        skipDepth = null;
      }
      if (skipDepth === null && HISTORICAL_HEADING_RE.test(title)) {
        skipDepth = depth;
        continue;
      }
    }
    if (skipDepth !== null) continue;
    out.push(line.replace(/~~[^~\r\n]+~~/g, " ").replace(/\*\*/g, ""));
  }
  return out.join("\n");
}

function getNoteClaimText(db: DatabaseSync, note: NoteRecord, vaultRoot?: string): string {
  let body: string | null = null;
  if (vaultRoot) {
    const absPath = path.join(vaultRoot, note.path);
    try {
      if (fs.existsSync(absPath)) {
        const raw = fs.readFileSync(absPath, "utf8");
        body = raw.replace(/^---[\s\S]*?---\r?\n?/, "");
      }
    } catch {
      // Fall back to FTS body below
    }
  }
  if (body === null) {
    const fts = db
      .prepare("SELECT body FROM notes_fts WHERE note_id = ? LIMIT 1")
      .get(note.id) as { body?: string } | undefined;
    body = fts?.body ?? null;
  }
  const sourceBody = body !== null && body.trim() !== "" ? body : note.summary;
  return `${note.tldr}\n${sanitizeNoteTextForClaims(sourceBody)}`;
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
  issueKind: "summary_fact_conflict" | "numeric_conflict" | "polarity_conflict";
  detail: string;
}

const PROJECT_DELIVERY_ENTITIES = new Set([
  "repo",
  "git",
  "release",
  "delivery",
  "deployment",
  "deploy",
  "build",
  "project",
  "status",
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
  ) {
    return true;
  }
  return shorter.length >= 4 && (longer.startsWith(shorter) || longer.endsWith(shorter));
}

function computeSummaryFactConflicts(
  db: DatabaseSync,
  notes: NoteRecord[],
  facts: FactRecord[],
  vaultRoot?: string,
): SummaryFactConflictMatch[] {
  const activeFacts = facts
    .filter((f) => f.validUntil === null)
    .map((f) => ({
      fact: f,
      normProject: normalizeProjectSlug(f.project),
      normEntity: normalizeProjectSlug(f.entity),
      claims: getFactLifecycleClaims(f),
      nums: extractNumericConfigs(f.fact),
      polarity: classifyPolarity(f.fact),
      lifecycleKeywords: extractKeywords(`${f.entity} ${f.fact}`, LIFECYCLE_STOPWORDS),
      entityKeywords: extractKeywords(f.entity, STOPWORDS),
      bodyKeywords: extractKeywords(f.fact, STOPWORDS),
      allKeywords: extractKeywords(`${f.entity} ${f.fact}`, STOPWORDS),
    }))
    .sort((a, b) => {
      const aPin = a.fact.commitSha ? 1 : 0;
      const bPin = b.fact.commitSha ? 1 : 0;
      if (aPin !== bPin) return bPin - aPin;
      return b.fact.updatedAt.localeCompare(a.fact.updatedAt);
    });

  if (activeFacts.length === 0) return [];

  const matches: SummaryFactConflictMatch[] = [];

  for (const note of notes) {
    if (
      note.isArchived ||
      note.status === "superseded" ||
      note.status === "archived" ||
      SYSTEM_NOTE_IDS.has(note.id)
    ) {
      continue;
    }

    const noteProj = normalizeProjectSlug(note.project);
    const noteText = getNoteClaimText(db, note, vaultRoot);
    const clauses = splitIntoClauses(noteText);
    if (clauses.length === 0) continue;

    const titleLifeKeywords = extractKeywords(
      `${note.title} ${note.tags.join(" ")} ${noteProj ?? ""}`,
      LIFECYCLE_STOPWORDS,
    );
    const titleSubjectKeywords = extractKeywords(note.title, TITLE_GENERIC_WORDS);

    const emittedStage = new Set<string>();
    const emittedNumeric = new Set<string>();
    const emittedPolarity = new Set<string>();

    for (const clause of clauses) {
      const clauseClaims = extractLifecycleClaims(clause);
      const clauseNums = extractNumericConfigs(clause);
      const clausePolarity = classifyPolarity(clause);
      if (clauseClaims.size === 0 && clauseNums.size === 0 && clausePolarity === "neutral") {
        continue;
      }

      const clauseLifeWords = extractKeywords(clause, LIFECYCLE_STOPWORDS);
      const clauseSubjectWords = extractKeywords(clause, STOPWORDS);
      const lifecycleMatchFacts = new Set<string>();

      // A. Lifecycle & resolved-status conflicts (both stale-negative vs positive AND stale-positive vs newer/commit-pinned negative)
      for (const [stage, notePol] of clauseClaims.entries()) {
        const stageKey = `${stage}:${notePol}`;
        if (emittedStage.has(stageKey)) continue;

        const lifeContext = new Set([...clauseLifeWords, ...titleLifeKeywords]);
        for (const fItem of activeFacts) {
          const factPol = fItem.claims.get(stage);
          if (!factPol || factPol === notePol) continue;

          if (noteProj !== null) {
            if (fItem.normProject !== noteProj) continue;
          } else if (fItem.normProject !== null) {
            continue;
          }

          const factAuthoritative =
            Boolean(fItem.fact.commitSha) || fItem.fact.updatedAt >= note.updatedAt;
          if (notePol === "positive" && !factAuthoritative) continue;
          if (stage === "resolved" && !factAuthoritative) continue;

          const overlap = sharedWords(lifeContext, fItem.lifecycleKeywords);
          const sameSourceNote = fItem.fact.sourceNote === note.id;
          const sameProjectEntity =
            stage !== "resolved" &&
            noteProj !== null &&
            (fItem.normEntity === noteProj ||
              PROJECT_DELIVERY_ENTITIES.has(fItem.normEntity ?? ""));
          const subjectMatches =
            noteProj !== null
              ? overlap.length >= 1 || sameProjectEntity || sameSourceNote
              : overlap.length >= 2 || sameSourceNote;

          if (!subjectMatches) continue;

          const shaTag = fItem.fact.commitSha ? ` [commit ${fItem.fact.commitSha}]` : "";
          const detail = `Note asserts ${notePol} "${stage}" stage, contradicted by authoritative fact [${fItem.fact.id}]${shaTag} (${fItem.fact.entity}: "${fItem.fact.fact.slice(0, 100)}")`;
          matches.push({ note, fact: fItem.fact, issueKind: "summary_fact_conflict", detail });
          emittedStage.add(stageKey);
          lifecycleMatchFacts.add(fItem.fact.id);
          break;
        }
      }

      // B. Note-vs-Fact numeric config conflicts
      for (const [param, noteVal] of clauseNums.entries()) {
        if (emittedNumeric.has(param)) continue;

        const isNumericToken = (w: string) =>
          w === param || /^\d+(?:\.\d+)?(?:ms|secs?|s|mins?|m|hrs?|h|kb|mb|gb)?$/.test(w);
        const clauseWithoutParam = new Set([...clauseSubjectWords].filter((w) => !isNumericToken(w)));
        const effectiveSubject =
          clauseWithoutParam.size > 0
            ? clauseWithoutParam
            : new Set([...titleSubjectKeywords].filter((w) => !isNumericToken(w)));

        for (const fItem of activeFacts) {
          const factVal = fItem.nums.get(param);
          if (!factVal || factVal.comparable === noteVal.comparable) continue;

          if (noteProj !== null) {
            if (fItem.normProject !== noteProj) continue;
          } else if (fItem.normProject !== null) {
            continue;
          }

          const factWithoutParam = new Set([...fItem.allKeywords].filter((w) => w !== param));
          const overlap = sharedWords(effectiveSubject, factWithoutParam);
          const sameSourceNote = fItem.fact.sourceNote === note.id;
          const subjectMatches =
            noteProj !== null
              ? overlap.length >= 1 || sameSourceNote
              : overlap.length >= 2 || sameSourceNote;

          if (!subjectMatches) continue;

          const shaTag = fItem.fact.commitSha ? ` [commit ${fItem.fact.commitSha}]` : "";
          const detail = `Numeric conflict on "${param}" (${noteVal.display} vs ${factVal.display}) with authoritative fact [${fItem.fact.id}]${shaTag} (${fItem.fact.entity}: "${fItem.fact.fact.slice(0, 100)}")`;
          matches.push({ note, fact: fItem.fact, issueKind: "numeric_conflict", detail });
          emittedNumeric.add(param);
          break;
        }
      }

      // C. Note-vs-Fact polarity conflicts
      if (clausePolarity !== "neutral") {
        const effectiveSubject =
          clauseSubjectWords.size > 0 ? clauseSubjectWords : titleSubjectKeywords;

        for (const fItem of activeFacts) {
          if (lifecycleMatchFacts.has(fItem.fact.id)) continue;
          if (emittedPolarity.has(fItem.fact.id)) continue;
          if (
            !(
              (clausePolarity === "positive" && fItem.polarity === "negative") ||
              (clausePolarity === "negative" && fItem.polarity === "positive")
            )
          ) {
            continue;
          }

          if (noteProj !== null) {
            if (fItem.normProject !== noteProj) continue;
          } else if (fItem.normProject !== null) {
            continue;
          }

          const overlap = sharedWords(effectiveSubject, fItem.allKeywords);
          const entityOverlap = sharedWords(
            new Set([...effectiveSubject, ...titleSubjectKeywords]),
            fItem.entityKeywords,
          );
          const sameSourceNote = fItem.fact.sourceNote === note.id;
          const subjectMatches =
            noteProj !== null
              ? overlap.length >= 2 ||
                (overlap.length === 1 &&
                  (entityOverlap.length >= 1 || fItem.bodyKeywords.size <= 1 || sameSourceNote))
              : overlap.length >= 2 || sameSourceNote;

          if (!subjectMatches) continue;

          const topic = overlap.slice(0, 3).join(", ") || fItem.fact.entity;
          const shaTag = fItem.fact.commitSha ? ` [commit ${fItem.fact.commitSha}]` : "";
          const detail = `Polarity conflict on "${topic}" with authoritative fact [${fItem.fact.id}]${shaTag} (${fItem.fact.entity}: "${fItem.fact.fact.slice(0, 100)}")`;
          matches.push({ note, fact: fItem.fact, issueKind: "polarity_conflict", detail });
          emittedPolarity.add(fItem.fact.id);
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
  return {
    targetType: r.target_type as VerificationTargetType,
    targetId: r.target_id,
    status: r.status as VerificationStatus,
    confidence: r.confidence,
    issueKind: r.issue_kind,
    detail: r.detail,
    evidencePath: r.evidence_path,
    checkedAt: r.checked_at,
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
  display: string;
}

function normalizeNumericValue(numStr: string, rawUnit?: string): { comparable: string; display: string } {
  const num = Number.parseFloat(numStr);
  const unit = (rawUnit ?? "").toLowerCase();
  const display = `${numStr}${unit}`;
  if (!Number.isFinite(num)) return { comparable: display, display };

  if (unit === "ms") return { comparable: `time:${num}`, display };
  if (unit === "s" || unit === "sec" || unit === "secs") return { comparable: `time:${num * 1000}`, display };
  if (unit === "m" || unit === "min" || unit === "mins") return { comparable: `time:${num * 60_000}`, display };
  if (unit === "h" || unit === "hr" || unit === "hrs") return { comparable: `time:${num * 3_600_000}`, display };
  return { comparable: `${num}:${unit}`, display };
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

function classifyPolarity(text: string): "positive" | "negative" | "neutral" {
  const hasNeg = NEGATIVE_POLARITY_RE.test(text);
  NEGATIVE_POLARITY_STRIP_RE.lastIndex = 0;
  const withoutNegPhrases = text.replace(NEGATIVE_POLARITY_STRIP_RE, " ");
  const hasPos = POSITIVE_POLARITY_RE.test(withoutNegPhrases);
  if (hasPos && !hasNeg) return "positive";
  if (hasNeg && !hasPos) return "negative";
  return "neutral";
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

function computeContradictionFindings(
  db: DatabaseSync,
  opts: { vaultRoot?: string; project?: string; nowIso: string },
): VerificationFinding[] {
  const findings: VerificationFinding[] = [];
  const seenKey = new Set<string>();
  const normProject = normalizeProjectSlug(opts.project);
  const pushFinding = (f: VerificationFinding) => {
    const k = `${f.targetType}:${f.targetId}:${f.issueKind}:${f.detail}`;
    if (seenKey.has(k)) return;
    seenKey.add(k);
    findings.push(f);
  };

  // 1. Active facts grouped by normalized project (compares exact-same entity AND related cross-entity names)
  const rawFacts = listFacts(db, {
    includeExpired: false,
    limit: 500,
  });
  const scopedFacts = normProject
    ? rawFacts.filter((f) => normalizeProjectSlug(f.project) === normProject)
    : rawFacts;

  const factsByProject = new Map<string, FactRecord[]>();
  for (const f of scopedFacts) {
    const key = normalizeProjectSlug(f.project) ?? "global";
    const list = factsByProject.get(key) ?? [];
    list.push(f);
    factsByProject.set(key, list);
  }

  for (const group of factsByProject.values()) {
    if (group.length < 2) continue;
    const parsed = group.map((f) => ({
      fact: f,
      normEntity: normalizeProjectSlug(f.entity) ?? f.entity.toLowerCase().trim(),
      nums: extractNumericConfigs(f.fact),
      lifecycle: getFactLifecycleClaims(f),
      polarity: classifyPolarity(f.fact),
      keywords: extractKeywords(f.fact, STOPWORDS),
      lifecycleKeywords: extractKeywords(f.fact, LIFECYCLE_STOPWORDS),
    }));

    for (let i = 0; i < parsed.length; i++) {
      const a = parsed[i]!;
      for (let j = i + 1; j < parsed.length; j++) {
        const b = parsed[j]!;
        const sameEntity =
          a.fact.entity.toLowerCase() === b.fact.entity.toLowerCase() ||
          a.normEntity === b.normEntity;
        const relatedCrossEntity =
          !sameEntity && entityContainsEntity(a.fact.entity, b.fact.entity);
        if (!sameEntity && !relatedCrossEntity) continue;

        const keywordOverlap = sharedWords(a.keywords, b.keywords);
        if (relatedCrossEntity && keywordOverlap.length === 0) continue;

        // Numeric config conflict
        for (const [param, valA] of a.nums.entries()) {
          const valB = b.nums.get(param);
          if (valB && valA.comparable !== valB.comparable) {
            pushFinding({
              targetType: "fact",
              targetId: a.fact.id,
              status: "contradicted",
              confidence: 0.3,
              issueKind: "numeric_conflict",
              detail: `Numeric conflict on "${param}" (${valA.display} vs ${valB.display}) with fact [${b.fact.id}]`,
              evidencePath: a.fact.sourceNote ?? b.fact.sourceNote,
              checkedAt: opts.nowIso,
            });
            pushFinding({
              targetType: "fact",
              targetId: b.fact.id,
              status: "contradicted",
              confidence: 0.3,
              issueKind: "numeric_conflict",
              detail: `Numeric conflict on "${param}" (${valB.display} vs ${valA.display}) with fact [${a.fact.id}]`,
              evidencePath: b.fact.sourceNote ?? a.fact.sourceNote,
              checkedAt: opts.nowIso,
            });
          }
        }

        // Stage-aware lifecycle conflict (same stage ONLY — never conflates published vs deployed!)
        let hasLifecycleConflict = false;
        const lifeOverlap = sharedWords(a.lifecycleKeywords, b.lifecycleKeywords);
        for (const stage of LIFECYCLE_STAGES) {
          const polA = a.lifecycle.get(stage);
          const polB = b.lifecycle.get(stage);
          if (
            (polA === "positive" && polB === "negative") ||
            (polA === "negative" && polB === "positive")
          ) {
            if ((stage === "resolved" || relatedCrossEntity) && lifeOverlap.length === 0) continue;
            hasLifecycleConflict = true;
            const shaB = b.fact.commitSha ? ` [${b.fact.commitSha}]` : "";
            const shaA = a.fact.commitSha ? ` [${a.fact.commitSha}]` : "";
            pushFinding({
              targetType: "fact",
              targetId: a.fact.id,
              status: "contradicted",
              confidence: 0.3,
              issueKind: "lifecycle_conflict",
              detail: `Lifecycle conflict on stage "${stage}" (${polA} vs ${polB}) with fact [${b.fact.id}]${shaB} ("${b.fact.fact.slice(0, 80)}")`,
              evidencePath: a.fact.sourceNote ?? b.fact.sourceNote,
              checkedAt: opts.nowIso,
            });
            pushFinding({
              targetType: "fact",
              targetId: b.fact.id,
              status: "contradicted",
              confidence: 0.3,
              issueKind: "lifecycle_conflict",
              detail: `Lifecycle conflict on stage "${stage}" (${polB} vs ${polA}) with fact [${a.fact.id}]${shaA} ("${a.fact.fact.slice(0, 80)}")`,
              evidencePath: b.fact.sourceNote ?? a.fact.sourceNote,
              checkedAt: opts.nowIso,
            });
          }
        }

        // Boolean / polarity conflict
        if (
          !hasLifecycleConflict &&
          ((a.polarity === "positive" && b.polarity === "negative") ||
            (a.polarity === "negative" && b.polarity === "positive"))
        ) {
          const directEntityState = sameEntity && a.keywords.size === 0 && b.keywords.size === 0;
          if (keywordOverlap.length > 0 || directEntityState) {
            const topic = keywordOverlap.length > 0 ? keywordOverlap.slice(0, 3).join(", ") : a.fact.entity;
            pushFinding({
              targetType: "fact",
              targetId: a.fact.id,
              status: "contradicted",
              confidence: 0.3,
              issueKind: "polarity_conflict",
              detail: `Polarity conflict on "${topic}" with fact [${b.fact.id}] ("${b.fact.fact.slice(0, 80)}")`,
              evidencePath: a.fact.sourceNote ?? b.fact.sourceNote,
              checkedAt: opts.nowIso,
            });
            pushFinding({
              targetType: "fact",
              targetId: b.fact.id,
              status: "contradicted",
              confidence: 0.3,
              issueKind: "polarity_conflict",
              detail: `Polarity conflict on "${topic}" with fact [${a.fact.id}] ("${a.fact.fact.slice(0, 80)}")`,
              evidencePath: b.fact.sourceNote ?? a.fact.sourceNote,
              checkedAt: opts.nowIso,
            });
          }
        }
      }
    }
  }

  // 2. Active notes in same normalized project with overlapping titles + opposite polarity or competing decisions
  const notes = listAllNotes(db, {
    includeArchived: false,
  }).filter(
    (n) =>
      !SYSTEM_NOTE_IDS.has(n.id) &&
      n.status !== "superseded" &&
      n.status !== "archived" &&
      (!normProject || normalizeProjectSlug(n.project) === normProject),
  );

  const supersedesPairs = new Set<string>();
  const supRows = db
    .prepare("SELECT source_id, target_id FROM links WHERE relation = 'supersedes' AND target_id IS NOT NULL")
    .all() as unknown as Array<{ source_id: string; target_id: string }>;
  for (const r of supRows) {
    supersedesPairs.add(`${r.source_id}::${r.target_id}`);
    supersedesPairs.add(`${r.target_id}::${r.source_id}`);
  }

  const notesByProject = new Map<string, NoteRecord[]>();
  for (const n of notes) {
    const key = normalizeProjectSlug(n.project) ?? "global";
    const list = notesByProject.get(key) ?? [];
    list.push(n);
    notesByProject.set(key, list);
  }

  for (const group of notesByProject.values()) {
    if (group.length < 2) continue;
    const parsed = group.map((n) => ({
      note: n,
      titleWords: extractKeywords(n.title, TITLE_GENERIC_WORDS),
      polarity: classifyPolarity(`${n.title} ${n.tldr}`),
    }));

    for (let i = 0; i < parsed.length; i++) {
      const a = parsed[i]!;
      for (let j = i + 1; j < parsed.length; j++) {
        const b = parsed[j]!;
        if (supersedesPairs.has(`${a.note.id}::${b.note.id}`)) continue;
        if (a.note.supersededBy === b.note.id || b.note.supersededBy === a.note.id) continue;

        const overlap = sharedWords(a.titleWords, b.titleWords);
        const minSize = Math.min(a.titleWords.size, b.titleWords.size);
        const significantOverlap =
          overlap.length >= 2 || (overlap.length >= 1 && minSize > 0 && minSize <= 2);
        if (!significantOverlap) continue;

        const oppositePolarity =
          (a.polarity === "positive" && b.polarity === "negative") ||
          (a.polarity === "negative" && b.polarity === "positive");
        const bothDecisions = a.note.type === "decision" && b.note.type === "decision";

        if (oppositePolarity) {
          const topic = overlap.slice(0, 3).join(", ");
          pushFinding({
            targetType: "note",
            targetId: a.note.id,
            status: "contradicted",
            confidence: 0.3,
            issueKind: "polarity_conflict",
            detail: `Opposite stance on "${topic}" vs active note [${b.note.id}] "${b.note.title}"`,
            evidencePath: b.note.path,
            checkedAt: opts.nowIso,
          });
          pushFinding({
            targetType: "note",
            targetId: b.note.id,
            status: "contradicted",
            confidence: 0.3,
            issueKind: "polarity_conflict",
            detail: `Opposite stance on "${topic}" vs active note [${a.note.id}] "${a.note.title}"`,
            evidencePath: a.note.path,
            checkedAt: opts.nowIso,
          });
        } else if (bothDecisions) {
          const topic = overlap.slice(0, 3).join(", ");
          pushFinding({
            targetType: "note",
            targetId: a.note.id,
            status: "contradicted",
            confidence: 0.3,
            issueKind: "decision_conflict",
            detail: `Competing active decision on "${topic}" with [${b.note.id}] "${b.note.title}" (no supersedes link)`,
            evidencePath: b.note.path,
            checkedAt: opts.nowIso,
          });
          pushFinding({
            targetType: "note",
            targetId: b.note.id,
            status: "contradicted",
            confidence: 0.3,
            issueKind: "decision_conflict",
            detail: `Competing active decision on "${topic}" with [${a.note.id}] "${a.note.title}" (no supersedes link)`,
            evidencePath: a.note.path,
            checkedAt: opts.nowIso,
          });
        }
      }
    }
  }

  // 3. Active notes (TLDR, summary, and sanitized body) vs authoritative active facts in the same normalized project
  const summaryFactConflicts = computeSummaryFactConflicts(db, notes, scopedFacts, opts.vaultRoot);
  for (const conflict of summaryFactConflicts) {
    pushFinding({
      targetType: "note",
      targetId: conflict.note.id,
      status: "contradicted",
      confidence: 0.3,
      issueKind: conflict.issueKind,
      detail: conflict.detail,
      evidencePath: conflict.fact.sourceNote ?? conflict.note.path,
      checkedAt: opts.nowIso,
    });
  }

  return findings;
}

function recordFindingsInTx(db: DatabaseSync, findings: VerificationFinding[]): void {
  // Insert lowest severity first so latest row (id DESC) always holds worst status
  const ordered = [...findings].sort(
    (a, b) => SEVERITY_RANK[a.status] - SEVERITY_RANK[b.status],
  );
  const insert = db.prepare(
    `INSERT INTO verifications (
      target_type, target_id, status, confidence, issue_kind, detail, evidence_path, checked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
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
    );
  }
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

export function detectContradictions(
  vdb: VaultDatabase,
  opts?: { vaultRoot?: string; project?: string; record?: boolean; autoDowngrade?: boolean },
): ContradictionResult {
  const nowIso = new Date().toISOString();
  const findings = computeContradictionFindings(vdb.db, {
    vaultRoot: opts?.vaultRoot,
    project: opts?.project,
    nowIso,
  });

  let downgraded: DowngradedItem[] = [];
  if (findings.length > 0 && (opts?.record !== false || opts?.autoDowngrade)) {
    vdb.withTransaction(() => {
      if (opts?.record !== false) {
        recordFindingsInTx(vdb.db, findings);
      }
      if (opts?.autoDowngrade) {
        downgraded = downgradeFindingsInTx(vdb.db, findings, nowIso);
      }
    });
  }

  return { findings, downgraded };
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
           SELECT id, target_type, target_id, status, confidence, issue_kind, detail, evidence_path, checked_at,
                  ROW_NUMBER() OVER (PARTITION BY target_type, target_id ORDER BY checked_at DESC, id DESC) AS rn
           FROM verifications
         )
         SELECT l.id, l.target_type, l.target_id, l.status, l.confidence, l.issue_kind, l.detail, l.evidence_path, l.checked_at,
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
    }),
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
      return `vault_fact(action="invalidate", id="${row.target_id}")`;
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
      SELECT id, target_type, target_id, status, confidence, issue_kind, detail, evidence_path, checked_at,
             ROW_NUMBER() OVER (PARTITION BY target_type, target_id ORDER BY checked_at DESC, id DESC) AS rn
      FROM verifications
    )
    SELECT l.id, l.target_type, l.target_id, l.status, l.confidence, l.issue_kind, l.detail, l.evidence_path, l.checked_at,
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
        FROM verifications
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
         SELECT id, target_type, target_id, status, confidence, issue_kind, detail, evidence_path, checked_at,
                ROW_NUMBER() OVER (PARTITION BY target_type, target_id ORDER BY checked_at DESC, id DESC) AS rn
         FROM verifications
       )
       SELECT l.id, l.target_type, l.target_id, l.status, l.confidence, l.issue_kind, l.detail, l.evidence_path, l.checked_at,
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
