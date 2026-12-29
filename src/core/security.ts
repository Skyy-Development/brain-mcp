import fs from "node:fs";
import path from "node:path";
import type { SecretPolicy } from "./types.js";

export class SecurityError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "SecurityError";
    this.code = code;
  }
}

export interface SecretFinding {
  kind: string;
  masked: string;
  index: number;
  length: number;
}

const FORBIDDEN_SEGMENTS = new Set([".vault", ".git", ".obsidian", "node_modules"]);

/**
 * Strictly confines any vault file operation inside vaultRoot and forbids
 * touching internal metadata directories (.vault, .git, .obsidian).
 */
export function assertInsideVault(vaultRoot: string, candidatePath: string): string {
  const resolvedRoot = path.resolve(vaultRoot);
  const resolvedTarget = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(resolvedRoot, candidatePath);

  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (
    rel === "" ||
    rel.startsWith("..") ||
    path.isAbsolute(rel)
  ) {
    throw new SecurityError(
      "PATH_TRAVERSAL",
      `Refused path outside vault root: "${candidatePath}"`,
    );
  }

  const segments = rel.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (FORBIDDEN_SEGMENTS.has(seg)) {
      throw new SecurityError(
        "FORBIDDEN_PATH",
        `Refused access to protected directory "${seg}" in path "${rel}"`,
      );
    }
  }

  // Symlink escape guard when target or nearest existing ancestor exists
  let probe = resolvedTarget;
  while (probe.length >= resolvedRoot.length) {
    if (fs.existsSync(probe)) {
      const realProbe = fs.realpathSync(probe);
      const realRoot = fs.existsSync(resolvedRoot)
        ? fs.realpathSync(resolvedRoot)
        : resolvedRoot;
      const realRel = path.relative(realRoot, realProbe);
      if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
        throw new SecurityError(
          "SYMLINK_ESCAPE",
          `Refused symlink escaping vault root: "${candidatePath}"`,
        );
      }
      break;
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  return resolvedTarget;
}

interface SecretRule {
  kind: string;
  regex: RegExp;
}

const SECRET_RULES: SecretRule[] = [
  {
    kind: "PRIVATE_KEY",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{10,}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    kind: "AWS_ACCESS_KEY",
    regex: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    kind: "GITHUB_TOKEN",
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
  },
  {
    kind: "OPENAI_OR_ANTHROPIC_KEY",
    regex: /\b(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{24,})\b/g,
  },
  {
    kind: "GOOGLE_API_KEY",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    kind: "STRIPE_LIVE_KEY",
    regex: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/g,
  },
  {
    kind: "SLACK_TOKEN",
    regex: /\bxox[baprs]-[0-9A-Za-z-]{12,}\b/g,
  },
  {
    kind: "JWT_TOKEN",
    regex: /\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/g,
  },
];

function maskMatch(raw: string): string {
  if (raw.length <= 10) return "***";
  return `${raw.slice(0, 4)}...${raw.slice(-4)}`;
}

export function scanSecrets(content: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const rule of SECRET_RULES) {
    rule.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = rule.regex.exec(content)) !== null) {
      findings.push({
        kind: rule.kind,
        masked: maskMatch(match[0]),
        index: match.index,
        length: match[0].length,
      });
    }
  }
  return findings.sort((a, b) => a.index - b.index);
}

export interface SecretGuardResult {
  content: string;
  findings: SecretFinding[];
  redacted: boolean;
}

export function applySecretPolicy(
  content: string,
  policy: SecretPolicy,
): SecretGuardResult {
  const findings = scanSecrets(content);
  if (findings.length === 0) {
    return { content, findings: [], redacted: false };
  }

  if (policy === "block") {
    const summary = findings
      .map((f) => `${f.kind}(${f.masked})`)
      .join(", ");
    throw new SecurityError(
      "SECRET_DETECTED",
      `Blocked write containing potential secret(s): ${summary}. Remove secrets or set secretPolicy="redact" in .vault/config.toml.`,
    );
  }

  if (policy === "redact") {
    let sanitized = content;
    for (const rule of SECRET_RULES) {
      rule.regex.lastIndex = 0;
      sanitized = sanitized.replace(rule.regex, `[REDACTED:${rule.kind}]`);
    }
    return { content: sanitized, findings, redacted: true };
  }

  return { content, findings, redacted: false };
}
