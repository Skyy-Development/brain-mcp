import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import type { EmbeddingProvider, SecretPolicy, VaultConfig } from "./types.js";

export const DEFAULT_CONFIG_TOML = `# AI Brain MCP Vault Configuration
# Generated automatically by \`vault init\`. Safe to customize.

[budgets]
default_brief_tokens = 800
default_search_tokens = 900
default_read_tokens = 1200

[security]
# "block" | "redact" | "warn"
secret_policy = "block"

[search]
# "none" (default: zero-AI multi-query FTS5 + HippoRAG graph, ~2ms) | "onnx" (opt-in local MiniLM)
embedding_provider = "none"
embedding_model = "Xenova/all-MiniLM-L6-v2"

[lifecycle]
compact_after_days = 14
near_duplicate_threshold = 0.72
auto_regen_index = true

[server]
http_host = "127.0.0.1"
http_port = 4173
`;

export function resolveVaultRoot(explicitRoot?: string): string {
  if (explicitRoot) return path.resolve(explicitRoot);
  if (process.env.VAULT_ROOT) return path.resolve(process.env.VAULT_ROOT);
  return path.resolve(process.cwd(), "vault");
}

interface RawTomlConfig {
  budgets?: {
    default_brief_tokens?: number;
    default_search_tokens?: number;
    default_read_tokens?: number;
  };
  security?: {
    secret_policy?: string;
  };
  search?: {
    embedding_provider?: string;
    embedding_model?: string;
  };
  lifecycle?: {
    compact_after_days?: number;
    near_duplicate_threshold?: number;
    auto_regen_index?: boolean;
  };
  server?: {
    http_host?: string;
    http_port?: number;
  };
}

function asSecretPolicy(val: unknown): SecretPolicy {
  if (val === "block" || val === "redact" || val === "warn") return val;
  return "block";
}

function asEmbeddingProvider(val: unknown): EmbeddingProvider {
  if (val === "onnx") return "onnx";
  return "none";
}

export function loadVaultConfig(explicitRoot?: string): VaultConfig {
  const vaultRoot = resolveVaultRoot(explicitRoot);
  const stateDir = path.join(vaultRoot, ".vault");
  const configPath = path.join(stateDir, "config.toml");

  let parsed: RawTomlConfig = {};
  if (fs.existsSync(configPath)) {
    try {
      const raw = fs.readFileSync(configPath, "utf8");
      parsed = parseToml(raw) as unknown as RawTomlConfig;
    } catch {
      parsed = {};
    }
  }

  const envSecret = process.env.VAULT_SECRET_POLICY;
  const envPort = process.env.VAULT_HTTP_PORT
    ? Number.parseInt(process.env.VAULT_HTTP_PORT, 10)
    : process.env.PORT
      ? Number.parseInt(process.env.PORT, 10)
      : undefined;
  const envEmbed = process.env.VAULT_EMBEDDINGS;

  return {
    vaultRoot,
    stateDir,
    dbPath: path.join(stateDir, "index.db"),
    defaultBriefTokens: parsed.budgets?.default_brief_tokens ?? 800,
    defaultSearchTokens: parsed.budgets?.default_search_tokens ?? 900,
    defaultReadTokens: parsed.budgets?.default_read_tokens ?? 1200,
    secretPolicy: asSecretPolicy(envSecret ?? parsed.security?.secret_policy),
    compactAfterDays: parsed.lifecycle?.compact_after_days ?? 14,
    nearDuplicateThreshold: parsed.lifecycle?.near_duplicate_threshold ?? 0.72,
    httpHost: process.env.VAULT_HTTP_HOST ?? parsed.server?.http_host ?? "127.0.0.1",
    httpPort: Number.isFinite(envPort)
      ? (envPort as number)
      : (parsed.server?.http_port ?? 4173),
    autoRegenIndex: parsed.lifecycle?.auto_regen_index ?? true,
    embeddingProvider: asEmbeddingProvider(envEmbed ?? parsed.search?.embedding_provider),
    embeddingModel:
      process.env.VAULT_EMBEDDING_MODEL ??
      parsed.search?.embedding_model ??
      "Xenova/all-MiniLM-L6-v2",
  };
}
