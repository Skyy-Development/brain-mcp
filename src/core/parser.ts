import path from "node:path";
import YAML from "yaml";
import { sha256 } from "./fs-atomic.js";
import { estimateTokens } from "./tokens.js";
import {
  NOTE_STATUSES,
  NOTE_TYPES,
  type LinkRelation,
  type NoteFrontmatter,
  type NoteStatus,
  type NoteType,
  type ParsedLink,
  type ParsedNote,
  type SectionNode,
} from "./types.js";

const VALID_TYPES = new Set<string>(NOTE_TYPES);
const VALID_STATUSES = new Set<string>(NOTE_STATUSES);

const TYPE_PREFIX: Record<NoteType, string> = {
  note: "not",
  summary: "sum",
  decision: "adr",
  checkpoint: "chk",
  concept: "con",
  project: "prj",
  log: "log",
};

export function slugify(input: string, maxLen = 48): string {
  const cleaned = input
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen)
    .replace(/-+$/, "");
  return cleaned || "untitled";
}

export function generateNoteId(type: NoteType, title: string, suffix?: string): string {
  const prefix = TYPE_PREFIX[type] ?? "not";
  const slug = slugify(title, 32);
  return suffix ? `${prefix}-${slug}-${suffix}` : `${prefix}-${slug}`;
}

function normalizeNewlines(raw: string): string {
  return raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function inferTypeFromPath(relPath: string): NoteType {
  const p = relPath.toLowerCase();
  if (p.startsWith("04_sessions/")) return "checkpoint";
  if (p.startsWith("05_logs/decisions/")) return "decision";
  if (p.startsWith("05_logs/")) return "log";
  if (p.startsWith("03_knowledge/")) return "concept";
  if (p.startsWith("01_projects/") && p.endsWith("/_overview.md")) return "project";
  return "note";
}

function deriveTldrFromBody(body: string, title: string): string {
  const lines = body.split("\n");
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#") || line.startsWith("```") || line.startsWith("┌") || line.startsWith("╔")) {
      continue;
    }
    const cleaned = line.replace(/^[-*+]\s+/, "").replace(/\s+/g, " ").trim();
    if (cleaned.length >= 12) {
      return cleaned.length > 160 ? `${cleaned.slice(0, 157)}...` : cleaned;
    }
  }
  return title.length > 160 ? `${title.slice(0, 157)}...` : title;
}

export interface SplitFrontmatterResult {
  data: Record<string, unknown>;
  body: string;
  bodyStartLine: number; // 1-indexed line number where body begins in raw file
}

function frontmatterBlock(normalized: string) {
  if (!normalized.startsWith("---\n")) return null;
  const lines = normalized.split("\n");
  // Indented delimiters are legal content inside YAML block scalars.
  const endIdx = lines.findIndex((line, i) => i > 0 && /^(---|\.\.\.)[ \t]*$/.test(line));
  if (endIdx < 0) return null;
  return { yamlText: lines.slice(1, endIdx).join("\n"), lines, endIdx };
}

export function splitFrontmatter(rawContent: string): SplitFrontmatterResult {
  const normalized = normalizeNewlines(rawContent);
  const block = frontmatterBlock(normalized);
  if (!block) return { data: {}, body: normalized, bodyStartLine: 1 };

  const { yamlText, lines, endIdx } = block;
  let data: Record<string, unknown> = {};
  try {
    const parsed = YAML.parse(yamlText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    data = {};
  }

  const bodyLines = lines.slice(endIdx + 1);
  // Strip single leading blank line after frontmatter for clean body indexing
  let offset = 0;
  if (bodyLines.length > 0 && bodyLines[0] === "") {
    offset = 1;
  }

  return {
    data,
    body: bodyLines.slice(offset).join("\n"),
    bodyStartLine: endIdx + 2 + offset,
  };
}

function* outsideFences(lines: string[]): Generator<[number, string]> {
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch && fenceMatch[1]) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0] ?? "`";
        fenceLen = marker.length;
      } else if (
        marker[0] === fenceChar && marker.length >= fenceLen &&
        !line.slice(fenceMatch[0].length).trim()
      ) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;

    yield [i, line];
  }
}

function extractSections(body: string, bodyStartLine: number): SectionNode[] {
  const lines = body.split("\n");
  const rawHeaders: Array<{
    heading: string;
    depth: number;
    lineOffset: number;
  }> = [];

  for (const [i, line] of outsideFences(lines)) {
    const headingMatch = line.match(/^ {0,3}(#{1,6})[ \t]+(.+)$/);
    if (headingMatch && headingMatch[1] && headingMatch[2]) {
      rawHeaders.push({
        depth: headingMatch[1].length,
        heading: headingMatch[2].replace(/[ \t]+#+[ \t]*$/, "").trim(),
        lineOffset: i,
      });
    }
  }

  const sections: SectionNode[] = [];
  const stack: Array<{ depth: number; heading: string }> = [];

  for (let idx = 0; idx < rawHeaders.length; idx++) {
    const cur = rawHeaders[idx]!;
    const next = rawHeaders[idx + 1];
    const endOffset = next ? next.lineOffset - 1 : lines.length - 1;

    while (stack.length > 0 && stack[stack.length - 1]!.depth >= cur.depth) {
      stack.pop();
    }
    stack.push({ depth: cur.depth, heading: cur.heading });
    const headingPath = stack.map((s) => s.heading).join(" > ");

    const sectionLines = lines.slice(cur.lineOffset, endOffset + 1);
    const sectionBody = sectionLines.join("\n").trimEnd();

    sections.push({
      headingPath,
      heading: cur.heading,
      depth: cur.depth,
      ordinal: idx,
      startLine: bodyStartLine + cur.lineOffset,
      endLine: bodyStartLine + endOffset,
      tokenCount: estimateTokens(sectionBody),
      contentHash: sha256(sectionBody),
      body: sectionBody,
    });
  }

  return sections;
}

function extractSummary(sections: SectionNode[], body: string, tldr: string): string {
  const summarySection = sections.find((s) => {
    const h = s.heading.toLowerCase();
    return (
      h === "executive summary" ||
      h === "summary" ||
      h === "tl;dr" ||
      h === "key takeaways" ||
      h === "overview"
    );
  });

  if (summarySection) {
    // Strip the heading line itself
    const withoutHeading = summarySection.body
      .split("\n")
      .slice(1)
      .join("\n")
      .trim();
    if (withoutHeading) return withoutHeading;
  }

  // Fallback: take first 4 non-empty lines from body (excluding headings)
  const fallbackLines: string[] = [];
  for (const raw of body.split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("```")) continue;
    fallbackLines.push(trimmed);
    if (fallbackLines.length >= 4) break;
  }
  return fallbackLines.length > 0 ? fallbackLines.join("\n") : tldr;
}

function extractWikilinks(
  body: string,
  frontmatter: NoteFrontmatter,
): ParsedLink[] {
  const links: ParsedLink[] = [];
  const seen = new Set<string>();

  const pushLink = (targetRef: string, relation: LinkRelation, context: string, alias?: string) => {
    const normTarget = targetRef.trim();
    if (!normTarget) return;
    const key = `${normTarget.toLowerCase()}::${relation}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ targetRef: normTarget, alias, relation, context });
  };

  if (frontmatter.superseded_by) {
    const cleanTarget = frontmatter.superseded_by.replace(/^\[\[|\]\]$/g, "").split("|")[0] ?? "";
    pushLink(cleanTarget, "supersedes", "frontmatter:superseded_by");
  }

  const lines = body.split("\n");
  const wikiRe = /\[\[([^\]|#]+?)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g;

  for (const [, line] of outsideFences(lines)) {
    // Strip inline code spans so `[[example]]` isn't treated as a real edge
    const sanitized = line.replace(/`[^`]*`/g, "");
    wikiRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = wikiRe.exec(sanitized)) !== null) {
      const target = (m[1] ?? "").replace(/\\+$/, "").trim();
      const alias = m[2]?.trim();
      const lowerLine = sanitized.toLowerCase();
      let relation: LinkRelation = "references";
      if (lowerLine.includes("supersede")) relation = "supersedes";
      else if (lowerLine.includes("depends on") || lowerLine.includes("requires")) relation = "depends_on";
      else if (lowerLine.includes("part of")) relation = "part_of";

      const snippet = sanitized.trim().slice(0, 120);
      pushLink(target, relation, snippet, alias);
    }
  }

  return links;
}

export function normalizeTags(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return Array.from(
      new Set(
        raw
          .map((t) => String(t).trim().toLowerCase().replace(/^#/, ""))
          .filter(Boolean),
      ),
    );
  }
  if (typeof raw === "string") {
    return Array.from(
      new Set(
        raw
          .split(/[,\s]+/)
          .map((t) => t.trim().toLowerCase().replace(/^#/, ""))
          .filter(Boolean),
      ),
    );
  }
  return [];
}

export function parseMarkdownNote(
  relativePath: string,
  rawContent: string,
  fileMtimeIso?: string,
): ParsedNote {
  const normalized = normalizeNewlines(rawContent);
  const { data, body, bodyStartLine } = splitFrontmatter(normalized);

  const posixPath = relativePath.split(path.sep).join("/");
  const baseName = path.posix.basename(posixPath, ".md");
  const isArchived = posixPath.startsWith("99_ARCHIVE/");

  const rawType = typeof data.type === "string" ? data.type.toLowerCase() : "";
  const type: NoteType = VALID_TYPES.has(rawType)
    ? (rawType as NoteType)
    : inferTypeFromPath(posixPath);

  const rawStatus = typeof data.status === "string" ? data.status.toLowerCase() : "";
  const status: NoteStatus = VALID_STATUSES.has(rawStatus)
    ? (rawStatus as NoteStatus)
    : isArchived
      ? "archived"
      : "active";

  const sections = extractSections(body, bodyStartLine);
  const firstH1 = sections.find((section) => section.depth === 1)?.heading;
  const title =
    typeof data.title === "string" && data.title.trim()
      ? data.title.trim()
      : firstH1 || baseName.replace(/[_-]+/g, " ");

  const id =
    typeof data.id === "string" && data.id.trim()
      ? data.id.trim()
      : slugify(baseName, 48);

  const project =
    typeof data.project === "string" && data.project.trim()
      ? slugify(data.project.trim(), 48)
      : data.project !== null && posixPath.startsWith("01_PROJECTS/")
        ? (posixPath.split("/")[1] ?? null)
        : null;

  const tldrRaw =
    typeof data.tldr === "string" && data.tldr.trim()
      ? data.tldr.trim()
      : deriveTldrFromBody(body, title);
  const tldr = tldrRaw.length > 200 ? `${tldrRaw.slice(0, 197)}...` : tldrRaw;

  const nowIso = fileMtimeIso ?? new Date().toISOString();
  const created =
    typeof data.created === "string" && data.created.trim()
      ? data.created.trim()
      : nowIso;
  const updated =
    typeof data.updated === "string" && data.updated.trim()
      ? data.updated.trim()
      : nowIso;

  const revNum = Number(data.rev);
  const rev = Number.isInteger(revNum) && revNum > 0 ? revNum : 1;

  const frontmatter: NoteFrontmatter = {
    id,
    title,
    type,
    status,
    project,
    tags: normalizeTags(data.tags),
    tldr,
    created,
    updated,
    author: typeof data.author === "string" && data.author.trim() ? data.author.trim() : "human",
    rev,
    superseded_by:
      typeof data.superseded_by === "string" && data.superseded_by.trim()
        ? data.superseded_by.trim()
        : null,
    expires_at:
      typeof data.expires_at === "string" && data.expires_at.trim()
        ? data.expires_at.trim()
        : null,
  };

  const summary = extractSummary(sections, body, tldr);
  const links = extractWikilinks(body, frontmatter);

  return {
    relativePath: posixPath,
    frontmatter,
    rawContent: normalized,
    body,
    summary,
    sections,
    links,
    tokenCount: estimateTokens(normalized),
    charCount: normalized.length,
    contentHash: sha256(normalized),
    isArchived: isArchived || status === "archived",
  };
}

export function serializeNote(frontmatter: NoteFrontmatter, body: string, previousRaw?: string): string {
  const ordered: Record<string, unknown> = {
    id: frontmatter.id,
    title: frontmatter.title,
    type: frontmatter.type,
    status: frontmatter.status,
    project: frontmatter.project,
    tags: frontmatter.tags,
    tldr: frontmatter.tldr,
    created: frontmatter.created,
    updated: frontmatter.updated,
    author: frontmatter.author,
    rev: frontmatter.rev,
  };
  if (frontmatter.superseded_by) {
    ordered.superseded_by = frontmatter.superseded_by;
  }
  if (frontmatter.expires_at) {
    ordered.expires_at = frontmatter.expires_at;
  }

  const block = previousRaw ? frontmatterBlock(normalizeNewlines(previousRaw)) : null;
  const doc = block ? YAML.parseDocument(block.yamlText) : new YAML.Document(ordered);
  if (block) {
    // Update the existing map so editor-specific keys and comments survive.
    if (doc.errors.length || (doc.contents && !YAML.isMap(doc.contents))) {
      throw new Error("Cannot safely update malformed YAML frontmatter. Repair it before editing this note.");
    }
    for (const [key, value] of Object.entries(ordered)) doc.set(key, value);
    if (!frontmatter.superseded_by) doc.delete("superseded_by");
    if (!frontmatter.expires_at) doc.delete("expires_at");
  }
  const yamlBlock = doc.toString({ lineWidth: 0, defaultStringType: "PLAIN" }).trimEnd();
  const normalized = normalizeNewlines(body);
  return `---\n${yamlBlock}\n---\n\n${normalized}${normalized.endsWith("\n") ? "" : "\n"}`;
}

function findSectionSpan(body: string, heading: string) {
  if (!heading || /[\r\n]/.test(heading)) throw new Error("Expected a single non-empty section heading.");
  const target = heading.toLowerCase();
  // Use the same boundaries as section reads. A nested heading is its own
  // editable section, not part of its parent's replacement text.
  const matches = extractSections(body, 0).filter(
    (section) => section.heading.toLowerCase() === target || section.headingPath.toLowerCase() === target,
  );
  if (matches.length > 1) {
    throw new Error(`Ambiguous heading "${heading}". Specify the full heading path or use replace_block.`);
  }
  const match = matches[0];
  return match && { startIdx: match.startLine, endIdx: match.endLine };
}

/**
 * Surgically replaces an existing heading's content, or appends a new section
 * at the end of the note if it does not yet exist.
 */
export function upsertSectionInBody(
  body: string,
  targetHeading: string,
  newContent: string,
  defaultDepth = 2,
): { body: string; created: boolean } {
  const normalizedBody = normalizeNewlines(body);
  const lines = normalizedBody.split("\n");
  const cleanHeading = targetHeading.replace(/^#{1,6}\s+/, "").trim();
  const cleanContent = normalizeNewlines(newContent).replace(/^\n+|\n+$/g, "");

  const span = findSectionSpan(normalizedBody, cleanHeading);
  if (!span) {
    const hashes = "#".repeat(Math.min(6, Math.max(1, defaultDepth)));
    const trimmed = normalizedBody.trimEnd();
    const addition = `${hashes} ${cleanHeading}\n${cleanContent}`;
    return {
      body: trimmed ? `${trimmed}\n\n${addition}` : addition,
      created: true,
    };
  }

  const nextLines = [
    ...lines.slice(0, span.startIdx + 1),
    ...cleanContent.split("\n"),
    "",
    ...lines.slice(span.endIdx + 1),
  ];

  return {
    body: nextLines.join("\n"),
    created: false,
  };
}

/**
 * Appends new lines/bullets to the end of a specific section (creating it if absent).
 */
export function appendToSectionInBody(
  body: string,
  targetHeading: string,
  addition: string,
  defaultDepth = 2,
): { body: string; created: boolean } {
  const normalizedBody = normalizeNewlines(body);
  const lines = normalizedBody.split("\n");
  const cleanHeading = targetHeading.replace(/^#{1,6}\s+/, "").trim();
  const cleanAddition = normalizeNewlines(addition).replace(/^\n+|\n+$/g, "");

  const span = findSectionSpan(normalizedBody, cleanHeading);
  if (!span) {
    return upsertSectionInBody(normalizedBody, cleanHeading, cleanAddition, defaultDepth);
  }

  // Trim trailing blank lines inside the matched section before inserting
  let insertAfter = span.endIdx;
  while (insertAfter > span.startIdx && (lines[insertAfter] ?? "").trim() === "") {
    insertAfter--;
  }

  const nextLines = [
    ...lines.slice(0, insertAfter + 1),
    ...cleanAddition.split("\n"),
    ...lines.slice(insertAfter + 1),
  ];

  return {
    body: nextLines.join("\n"),
    created: false,
  };
}

/**
 * Exact substring replacement inside a note body (errors if target not found).
 */
export function replaceBlockInBody(
  body: string,
  target: string,
  replacement: string,
): string {
  const normalizedBody = normalizeNewlines(body);
  const normalizedTarget = normalizeNewlines(target);
  const normalizedReplacement = normalizeNewlines(replacement);

  const idx = normalizedBody.indexOf(normalizedTarget);
  if (idx === -1) {
    throw new Error(`Target block not found in note body.`);
  }
  return (
    normalizedBody.slice(0, idx) +
    normalizedReplacement +
    normalizedBody.slice(idx + normalizedTarget.length)
  );
}
