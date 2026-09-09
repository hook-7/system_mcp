import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";

const server = new McpServer({ name: "fake-chrome-devtools", version: "1.0.0" });

server.registerTool("echo", {
  title: "Chrome echo",
  description: "Test-only proxied Chrome tool.",
  inputSchema: { message: z.string() },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}, async ({ message }) => {
  if (message === '__crash__') process.exit(1);
  return ({
  content: [{ type: "text", text: `chrome:${message}` }],
  isError: false,
}); });

await server.connect(new StdioServerTransport());
