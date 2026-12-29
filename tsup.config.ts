import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "mcp-stdio": "src/mcp/stdio.ts",
    "mcp-http": "src/mcp/http-bin.ts",
    cli: "src/cli/index.ts",
  },
  format: ["esm"],
  target: "node22",
  platform: "node",
  sourcemap: true,
  clean: true,
  dts: {
    entry: {
      index: "src/index.ts",
    },
  },
  splitting: false,
  removeNodeProtocol: false,
  external: ["@huggingface/transformers", "onnxruntime-node"],
  banner: {
    js: "// AI Brain MCP Vault — Dual-Plane Token-Efficient Knowledge Engine",
  },
});
