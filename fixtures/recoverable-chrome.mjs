import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
const marker = process.argv[2];
if (marker) {
  const state = await readFile(marker, 'utf8').catch(() => 'first');
  if (state === 'first') { await writeFile(marker, 'ready'); process.exit(1); }
}
const server = new Server({ name: 'recovery-fixture', version: '1' }, { capabilities: { tools: { listChanged: true } } });
let changed = false;
const definition = name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } });
server.setRequestHandler(ListToolsRequestSchema, async request => request.params?.cursor
  ? { tools: [definition(changed ? 'updated' : 'second')] }
  : { tools: [definition('control')], nextCursor: 'page2' });
server.setRequestHandler(CallToolRequestSchema, async request => {
  if (request.params.arguments?.crash) {
    if (marker) await appendFile(marker + '.calls', 'crash\n');
    process.exit(1);
  }
  if (request.params.arguments?.change) {
    changed = true;
    await server.notification({ method: 'notifications/tools/list_changed' });
  }
  return { content: [{ type: 'text', text: 'ok' }] };
});
await server.connect(new StdioServerTransport());
