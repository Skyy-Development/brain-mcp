import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { normalizeObjectSchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { ErrorCode, ListToolsRequestSchema, McpError, type Tool } from "@modelcontextprotocol/sdk/types.js";

const CORE_TOOLS = new Set([
  "vault_brief", "vault_search", "vault_read", "vault_write",
  "vault_patch", "vault_graph", "vault_maintain",
]);

// Each stateless HTTP request creates a fresh server. Cursors must be portable
// between instances and cannot depend on a connection or a previous request.
const EXTENDED_CURSOR = "vault-extensions-v1";

function describeTool(name: string, tool: RegisteredTool): Tool {
  const input = normalizeObjectSchema(tool.inputSchema);
  const output = normalizeObjectSchema(tool.outputSchema);
  const definition: Tool = {
    name,
    title: tool.title,
    description: tool.description,
    inputSchema: input
      ? toJsonSchemaCompat(input, { strictUnions: true, pipeStrategy: "input" }) as Tool["inputSchema"]
      : { type: "object", properties: {} },
    annotations: tool.annotations,
    execution: tool.execution,
    _meta: tool._meta,
  };
  if (output) {
    definition.outputSchema = toJsonSchemaCompat(output, {
      strictUnions: true,
      pipeStrategy: "output",
    }) as Tool["outputSchema"];
  }
  return definition;
}

/** Paginate discovery only. The SDK still validates and dispatches every tools/call. */
export class VaultMcpServer extends McpServer {
  private readonly catalog = new Map<string, RegisteredTool>();

  override registerTool: McpServer["registerTool"] = (name, config, callback) => {
    const tool = super.registerTool(name, config, callback);
    this.catalog.set(name, tool);
    return tool;
  };

  configureToolDiscovery(): void {
    // Clients without pagination support can use the SDK's original list handler.
    if (process.env.VAULT_TOOL_PROFILE === "full") return;

    this.server.setRequestHandler(ListToolsRequestSchema, ({ params }) => {
      const cursor = params?.cursor;
      if (cursor !== undefined && cursor !== EXTENDED_CURSOR) {
        throw new McpError(ErrorCode.InvalidParams, "Invalid tools/list cursor");
      }

      const firstPage = cursor === undefined;
      const tools: Tool[] = [];
      let nextCursor: string | undefined;
      for (const [name, tool] of this.catalog) {
        if (!tool.enabled) continue;
        const core = CORE_TOOLS.has(name);
        if (firstPage && !core) nextCursor = EXTENDED_CURSOR;
        if (core === firstPage) tools.push(describeTool(name, tool));
      }
      return { tools, nextCursor };
    });
  }
}
