import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const port = process.env.WINDOWS_COMPUTER_HTTP_PORT || "8765";
const client = new Client({ name: "chrome-devtools-proxy-check", version: "1.0.0" });
const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));

try {
  await client.connect(transport);
  const listed = await client.listTools();
  const chromeTools = listed.tools.filter(tool => tool.name.startsWith("chrome_devtools_"));
  const listPages = chromeTools.find(tool => tool.name === "chrome_devtools_list_pages");
  if (!listPages) throw new Error("chrome_devtools_list_pages is not exposed by the HTTP MCP.");
  const result = await client.callTool({ name: listPages.name, arguments: {} });
  console.log(JSON.stringify({
    connected: true,
    exposed_chrome_tools: chromeTools.length,
    list_pages_ok: !result.isError,
    returned_content_types: (result.content || []).map(item => item.type),
    error: result.isError ? (result.content || []).filter(item => item.type === "text").map(item => item.text).join("\n") : null,
  }, null, 2));
  if (result.isError) process.exitCode = 1;
} finally {
  await client.close();
}
