import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { CrawlTrace } from "../../store/crawler.js";
import type { VaultEngine } from "../../store/engine.js";

export type ToolContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type ToolTextResult = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: ToolContentBlock[];
  _crawl?: CrawlTrace;
};

export interface ToolPackContext {
  server: McpServer;
  engine: VaultEngine;
  readOnly: ToolAnnotations;
  mutating: ToolAnnotations;
  authIdentity: string | null;
  runLogged: (
    action: string,
    detail: string,
    fn: () => Promise<ToolTextResult> | ToolTextResult,
    budgetOrOpts?: number | { budget?: number; jsonOnly?: boolean; project?: string },
  ) => Promise<ToolTextResult>;
}
