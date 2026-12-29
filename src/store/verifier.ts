import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { FactRecord, NoteRecord } from "../core/types.js";
import { resolveStoredRepoKey } from "./code-memory.js";
import type { VaultDatabase } from "./db.js";
import { listFacts } from "./facts.js";
import { getNoteByIdOrPath, listAllNotes, normalizeProjectSlug } from "./search.js";

export type LifecycleStage = "implemented" | "tested" | "pushed" | "published" | "deployed";
const LIFECYCLE_STAGES: readonly LifecycleStage[] = [
  "implemented",
  "tested",
  "pushed",
  "published",
  "deployed",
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
  /\b(?:disabled|disable|false|never|deprecated|removed|avoid|do\s+not\s+use|don't\s+use|not\s+enabled|not\s+required|replaced)\b/i;
const POSITIVE_POLARITY_RE =
  /(?<!\b(?:not|never|don't)\s)\b(?:uses|enabled|enable|true|always|required)\b/i;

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
  "released",
  "unreleased",
  "deployed",
  "undeployed",
  "unlive",
  "live",
  "pushed",
  "unpushed",
  "tested",
  "untested",
  "implemented",
  "unimplemented",
  "wired",
  "built",
  "unverified",
  "verified",
  "missing",
  "todo",
  "local",
  "yet",
  "green",
  "pass",
  "passed",
  "passing",
  "fail",
  "failed",
  "failing",
  "status",
  "state",
  "current",
  "remains",
  "establish",
  "does",
  "doesn",
]);

const DEPLOYED_NEG_RE =
  /\b(?:undeployed|unlive|not\s+(?:yet\s+)?deployed|never\s+deployed|not\s+(?:yet\s+)?live|not\s+running\s+live|live\b[^.!?;,\n]{0,40}\bunverified|live\b[^.!?;,\n]{0,40}\bnot\s+verified|not\s+establish(?:es|ed)?\s+live\s+deployment|no\s+live\s+deployment|without\s+live\s+deployment|deployment\s+(?:is\s+|remains\s+)?(?:unverified|not\s+verified|pending))\b/gi;
const DEPLOYED_POS_RE =
  /\b(?:deployed(?:\s+to\s+\S+)?|live\s+in\s+prod(?:uction)?|live\s+deployment\s+verified|running\s+live|(?:is|are|now)\s+live\b|live\s+on\s+prod(?:uction)?)\b/i;

const PUBLISHED_NEG_RE =
  /\b(?:unpublished|unreleased|not\s+(?:yet\s+)?published|never\s+published|not\s+(?:yet\s+)?released|never\s+released)\b/gi;
const PUBLISHED_POS_RE = /\b(?:published|released)\b/i;

const PUSHED_NEG_RE =
  /\b(?:unpushed|not\s+(?:yet\s+)?pushed|never\s+pushed|local[\s-]+only|not\s+(?:yet\s+)?merged\b[^.!?;,\n]{0,40}\b(?:to|into)\s+(?:main|master))\b/gi;
const PUSHED_POS_RE = /\b(?:pushed|merged\b[^.!?;,\n]{0,40}\b(?:to|into)\s+(?:main|master))\b/i;

const TESTED_NEG_RE =
  /\b(?:untested|not\s+(?:yet\s+)?tested|never\s+tested|tests?\s+fail(?:ed|ing)?|smoke\b[^.!?;,\n]{0,30}\bfail(?:ed|ing)?|unverified|not\s+(?:yet\s+)?verified)\b/gi;
const TESTED_POS_RE =
  /\b(?:tested|all\s+green|smoke\b[^.!?;,\n]{0,30}\bgreen|tests?\s+pass(?:ed|ing)?|verified\s+parity|parity\s+verified)\b/i;

const IMPLEMENTED_NEG_RE =
  /\b(?:unimplemented|not\s+(?:yet\s+)?implemented|never\s+implemented|not\s+(?:yet\s+)?wired|not\s+(?:yet\s+)?built|missing|todo)\b/gi;
const IMPLEMENTED_POS_RE = /\b(?:implemented|wired|built)\b/i;

const STAGE_PATTERNS: Record<LifecycleStage, { neg: RegExp; pos: RegExp; maskDeployedNeg?: boolean }> = {
  implemented: { neg: IMPLEMENTED_NEG_RE, pos: IMPLEMENTED_POS_RE },
  tested: { neg: TESTED_NEG_RE, pos: TESTED_POS_RE, maskDeployedNeg: true },
  pushed: { neg: PUSHED_NEG_RE, pos: PUSHED_POS_RE },
  published: { neg: PUBLISHED_NEG_RE, pos: PUBLISHED_POS_RE },
  deployed: { neg: DEPLOYED_NEG_RE, pos: DEPLOYED_POS_RE },
};

/**
 * Extracts positive/negative lifecycle assertions independently per delivery stage
 * (implemented, tested, pushed, published, deployed) so distinct stages are never conflated.
 */
export function extractLifecycleClaims(text: string): Map<LifecycleStage, "positive" | "negative"> {
  const claims = new Map<LifecycleStage, "positive" | "negative">();
  if (!text.trim()) return claims;

  // Mask out deployment-unverified phrases before evaluating "tested" so
  // "live deployment unverified" doesn't leak "unverified" into tested:negative.
  DEPLOYED_NEG_RE.lastIndex = 0;
  const withoutDeployedNeg = text.replace(DEPLOYED_NEG_RE, " ");

  for (const stage of LIFECYCLE_STAGES) {
    const spec = STAGE_PATTERNS[stage];
    const targetText = spec.maskDeployedNeg ? withoutDeployedNeg : text;
    spec.neg.lastIndex = 0;
    const hasNeg = spec.neg.test(targetText);
    spec.neg.lastIndex = 0;
    const stripped = targetText.replace(spec.neg, " ");
    const hasPos = spec.pos.test(stripped);

    if (hasPos && !hasNeg) {
      claims.set(stage, "positive");
    } else if (hasNeg && !hasPos) {
      claims.set(stage, "negative");
    }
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
  stage: LifecycleStage;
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

function computeSummaryFactConflicts(
  notes: NoteRecord[],
  facts: FactRecord[],
): SummaryFactConflictMatch[] {
  const activeFacts = facts
    .filter((f) => f.validUntil === null)
    .map((f) => ({
      fact: f,
      normProject: normalizeProjectSlug(f.project),
      normEntity: normalizeProjectSlug(f.entity),
      claims: getFactLifecycleClaims(f),
      keywords: extractKeywords(`${f.entity} ${f.fact}`, LIFECYCLE_STOPWORDS),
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

    const summaryText = `${note.tldr}\n${note.summary}`;
    const clauses = summaryText
      .split(/\r?\n|;\s+|(?<=[.!?])\s+/)
      .map((c) => c.trim())
      .filter(Boolean);

    const negStages = new Map<LifecycleStage, string>();
    for (const clause of clauses) {
      const clauseClaims = extractLifecycleClaims(clause);
      for (const [stage, polarity] of clauseClaims.entries()) {
        if (polarity === "negative" && !negStages.has(stage)) {
          negStages.set(stage, clause);
        }
      }
    }
    if (negStages.size === 0) continue;

    const noteProj = normalizeProjectSlug(note.project);
    const noteKeywords = extractKeywords(
      `${note.title} ${note.tldr} ${note.summary} ${note.tags.join(" ")} ${noteProj ?? ""}`,
      LIFECYCLE_STOPWORDS,
    );

    for (const [stage] of negStages.entries()) {
      for (const fItem of activeFacts) {
        if (fItem.claims.get(stage) !== "positive") continue;

        // Require matching normalized project (or both global with tighter keyword match)
        if (noteProj !== null) {
          if (fItem.normProject !== noteProj) continue;
        } else if (fItem.normProject !== null) {
          continue;
        }

        const overlap = sharedWords(noteKeywords, fItem.keywords);
        const sameProjectEntity =
          noteProj !== null &&
          (fItem.normEntity === noteProj ||
            (note.type === "project" && PROJECT_DELIVERY_ENTITIES.has(fItem.normEntity ?? "")));
        const sameSourceNote = fItem.fact.sourceNote === note.id;
        const subjectMatches =
          noteProj !== null
            ? overlap.length >= 1 || sameProjectEntity || sameSourceNote
            : overlap.length >= 2 || sameSourceNote;

        if (!subjectMatches) continue;

        const shaTag = fItem.fact.commitSha ? ` [commit ${fItem.fact.commitSha}]` : "";
        const detail = `Summary asserts negative "${stage}" stage, contradicted by authoritative fact [${fItem.fact.id}]${shaTag} (${fItem.fact.entity}: "${fItem.fact.fact.slice(0, 100)}")`;
        matches.push({ note, fact: fItem.fact, stage, detail });
        break; // Cite highest-authority matching fact per (note, stage)
      }
    }
  }

  return matches;
}

/**
 * Identifies active note summaries/TLDRs whose negative lifecycle claims conflict
 * with authoritative active facts in the same normalized project.
 * Used by engine.brief() to annotate stale summaries inline.
 */
export function findSummaryFactConflictsForNotes(
  _db: DatabaseSync,
  notes: NoteRecord[],
  facts: FactRecord[],
): Map<string, string[]> {
  const conflicts = computeSummaryFactConflicts(notes, facts);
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
  const withoutNegPhrases = text.replace(NEGATIVE_POLARITY_RE, " ");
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
  opts: { project?: string; nowIso: string },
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

  // 1. Active facts grouped by (normalized project ?? 'global', entity.toLowerCase())
  const rawFacts = listFacts(db, {
    project: normProject ?? undefined,
    includeExpired: false,
    limit: 500,
  });
  const scopedFacts = normProject
    ? rawFacts.filter((f) => normalizeProjectSlug(f.project) === normProject)
    : rawFacts;

  const factGroups = new Map<string, FactRecord[]>();
  for (const f of scopedFacts) {
    const key = `${normalizeProjectSlug(f.project) ?? "global"}::${f.entity.toLowerCase()}`;
    const list = factGroups.get(key) ?? [];
    list.push(f);
    factGroups.set(key, list);
  }

  for (const group of factGroups.values()) {
    if (group.length < 2) continue;
    const parsed = group.map((f) => ({
      fact: f,
      nums: extractNumericConfigs(f.fact),
      lifecycle: getFactLifecycleClaims(f),
      polarity: classifyPolarity(f.fact),
      keywords: extractKeywords(f.fact, STOPWORDS),
    }));

    for (let i = 0; i < parsed.length; i++) {
      const a = parsed[i]!;
      for (let j = i + 1; j < parsed.length; j++) {
        const b = parsed[j]!;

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
        for (const stage of LIFECYCLE_STAGES) {
          const polA = a.lifecycle.get(stage);
          const polB = b.lifecycle.get(stage);
          if (
            (polA === "positive" && polB === "negative") ||
            (polA === "negative" && polB === "positive")
          ) {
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
          const overlap = sharedWords(a.keywords, b.keywords);
          const directEntityState = a.keywords.size === 0 && b.keywords.size === 0;
          if (overlap.length > 0 || directEntityState) {
            const topic = overlap.length > 0 ? overlap.slice(0, 3).join(", ") : a.fact.entity;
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
    project: normProject ?? undefined,
    includeArchived: false,
  }).filter(
    (n) =>
      !SYSTEM_NOTE_IDS.has(n.id) &&
      n.status !== "superseded" &&
      n.status !== "archived",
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

  // 3. Active note summaries/TLDRs vs authoritative active facts in the same normalized project
  const summaryFactConflicts = computeSummaryFactConflicts(notes, scopedFacts);
  for (const conflict of summaryFactConflicts) {
    pushFinding({
      targetType: "note",
      targetId: conflict.note.id,
      status: "contradicted",
      confidence: 0.3,
      issueKind: "summary_fact_conflict",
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
  opts?: { project?: string; record?: boolean; autoDowngrade?: boolean },
): ContradictionResult {
  const nowIso = new Date().toISOString();
  const findings = computeContradictionFindings(vdb.db, {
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
         SELECT l.id, l.target_type, l.target_id, l.status, l.confidence, l.issue_kind, l.detail, l.evidence_path, l.checked_at
         FROM latest l
         LEFT JOIN notes n ON l.target_type = 'note' AND n.id = l.target_id
         LEFT JOIN facts f ON l.target_type = 'fact' AND f.id = l.target_id
         WHERE l.rn = 1
           AND l.status IN ('drifted', 'contradicted', 'stale', 'disputed')
           ${normProject ? "AND ((l.target_type = 'note' AND LOWER(n.project) = ?) OR (l.target_type = 'fact' AND LOWER(f.project) = ?))" : ""}`,
      )
      .all(...(normProject ? [normProject, normProject] : [])) as unknown as RawVerificationRow[];
    targets = latestRows.map(mapVerificationRow);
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
    project: normProject ?? undefined,
    includeArchived: false,
  }).filter(
    (n) =>
      !SYSTEM_NOTE_IDS.has(n.id) &&
      n.status !== "superseded" &&
      n.status !== "archived",
  );

  const facts = listFacts(vdb.db, {
    project: normProject ?? undefined,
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

  // 1. Latest unresolved verifications per (target_type, target_id)
  const verSql = `
    WITH latest AS (
      SELECT id, target_type, target_id, status, confidence, issue_kind, detail, evidence_path, checked_at,
             ROW_NUMBER() OVER (PARTITION BY target_type, target_id ORDER BY checked_at DESC, id DESC) AS rn
      FROM verifications
    )
    SELECT l.id, l.target_type, l.target_id, l.status, l.confidence, l.issue_kind, l.detail, l.evidence_path, l.checked_at
    FROM latest l
    LEFT JOIN notes n ON l.target_type = 'note' AND n.id = l.target_id
    LEFT JOIN facts f ON l.target_type = 'fact' AND f.id = l.target_id
    WHERE l.rn = 1
      AND l.status IN ('refresh_requested', 'contradicted', 'drifted', 'disputed', 'stale')
      AND (l.target_type != 'note' OR n.id IS NULL OR (n.is_archived = 0 AND n.status != 'superseded'))
      AND (l.target_type != 'fact' OR f.id IS NULL OR f.valid_until IS NULL)
      ${project ? "AND (l.target_type = 'repo' OR (l.target_type = 'note' AND LOWER(n.project) = ?) OR (l.target_type = 'fact' AND LOWER(f.project) = ?))" : ""}
    ORDER BY l.checked_at DESC, l.id DESC
    LIMIT ?`;

  const verRows = db
    .prepare(verSql)
    .all(...(project ? [project, project, limit * 4] : [limit * 4])) as unknown as RawVerificationRow[];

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
  const handoffRows = db
    .prepare(
      `SELECT id, from_agent, to_agent, summary, created_at
       FROM handoffs
       WHERE status = 'open' ${project ? "AND LOWER(project) = ?" : ""}
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .all(...(project ? [project, limit] : [limit])) as unknown as Array<{
    id: string;
    from_agent: string;
    to_agent: string;
    summary: string;
    created_at: string;
  }>;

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
  const repoRows = db
    .prepare(
      `SELECT repo_root, MAX(indexed_at) AS last_indexed, COUNT(*) AS file_count
       FROM code_files
       GROUP BY repo_root
       HAVING MAX(indexed_at) < ?
       ORDER BY last_indexed ASC
       LIMIT ?`,
    )
    .all(codeCutoffIso, limit) as unknown as Array<{
    repo_root: string;
    last_indexed: string;
    file_count: number;
  }>;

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
    const agedRows = db
      .prepare(
        `WITH latest_ver AS (
           SELECT target_id, status, checked_at,
                  ROW_NUMBER() OVER (PARTITION BY target_id ORDER BY checked_at DESC, id DESC) AS rn
           FROM verifications
           WHERE target_type = 'note'
         )
         SELECT n.id, n.title, n.updated_at
         FROM notes n
         LEFT JOIN latest_ver lv ON lv.target_id = n.id AND lv.rn = 1
         WHERE n.is_archived = 0
           AND n.id NOT IN ('idx-master', 'idx-facts')
           AND n.status NOT IN ('evergreen', 'superseded', 'archived')
           AND n.updated_at < ?
           AND (lv.status IS NULL OR lv.status != 'verified' OR lv.checked_at < ?)
           ${project ? "AND LOWER(n.project) = ?" : ""}
         ORDER BY n.updated_at ASC
         LIMIT ?`,
      )
      .all(
        ...(project ? [noteCutoffIso, noteCutoffIso, project, limit * 2] : [noteCutoffIso, noteCutoffIso, limit * 2]),
      ) as unknown as Array<{ id: string; title: string; updated_at: string }>;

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

export function getVerificationSummary(db: DatabaseSync, limit = 20): VerificationSummary {
  const rows = db
    .prepare(
      `WITH latest AS (
         SELECT id, target_type, target_id, status, confidence, issue_kind, detail, evidence_path, checked_at,
                ROW_NUMBER() OVER (PARTITION BY target_type, target_id ORDER BY checked_at DESC, id DESC) AS rn
         FROM verifications
       )
       SELECT id, target_type, target_id, status, confidence, issue_kind, detail, evidence_path, checked_at
       FROM latest
       WHERE rn = 1
       ORDER BY checked_at DESC, id DESC`,
    )
    .all() as unknown as RawVerificationRow[];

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
    verifiedCount,
    staleCount,
    driftedCount,
    contradictedCount,
    refreshRequestedCount,
    recentIssues,
  };
}
