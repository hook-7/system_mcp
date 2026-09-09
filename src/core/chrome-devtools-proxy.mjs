import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { ROOT } from './processes.mjs';
import { failure } from './task-queue.mjs';

export class ChromeProxy {
  constructor({ configuration, retryMs = 1000, connectMs = 30_000, cachePath } = {}) {
    this.configuration = configuration; this.retryMs = retryMs; this.connectMs = connectMs;
    this.cachePath = cachePath === null ? null : (cachePath || process.env.WINDOWS_COMPUTER_CHROME_TOOL_CACHE || path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'OpenAI', 'windows-computer-control', 'chrome-tools.json'));
    this.tools = this.loadCache(); this.client = null; this.transport = null;
    this.status = 'stopped'; this.failures = 0; this.reconnects = 0;
    this.stopped = true; this.timer = null; this.connecting = null;
  }
  get state() { return { status: this.status, tools: this.tools.length, reconnects: this.reconnects }; }
  loadCache() {
    if (!this.cachePath) return [];
    try {
      const cached = JSON.parse(readFileSync(this.cachePath, 'utf8'));
      if (!Array.isArray(cached?.tools) || cached.tools.some(tool => !tool || typeof tool.name !== 'string')) return [];
      return cached.tools;
    } catch { return []; }
  }
  async persistCache(tools) {
    if (!this.cachePath || !tools.length) return;
    await mkdir(path.dirname(this.cachePath), { recursive: true });
    await writeFile(this.cachePath, JSON.stringify({ version: 1, tools }), 'utf8');
  }
  config() {
    if (this.configuration) return this.configuration;
    const configured = process.env.WINDOWS_COMPUTER_CHROME_DEVTOOLS_ARGS;
    const args = configured ? JSON.parse(configured) : ['-y', 'chrome-devtools-mcp@latest', '--autoConnect'];
    if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw failure('CHROME_CONFIGURATION_INVALID');
    return { command: process.env.WINDOWS_COMPUTER_CHROME_DEVTOOLS_COMMAND || 'npx', args };
  }
  start() { if (!this.stopped) return; this.stopped = false; this.connecting = this.connect(); }
  schedule() {
    if (this.stopped || this.timer) return;
    this.status = 'reconnecting';
    const delay = Math.min(30_000, this.retryMs * 2 ** Math.min(this.failures++, 5));
    this.timer = setTimeout(() => { this.timer = null; this.reconnects++; this.connecting = this.connect(); }, delay);
  }
  async refresh(client) {
    const definitions = []; const cursors = new Set(); let cursor;
    do {
      const result = await client.listTools(cursor ? { cursor } : undefined);
      definitions.push(...(result.tools || [])); cursor = result.nextCursor;
      if (cursor && cursors.has(cursor)) throw failure('CHROME_INVALID_PAGINATION');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    if (this.client === client && !this.stopped) {
      this.tools = definitions;
      await this.persistCache(definitions).catch(() => {});
    }
  }
  async connect() {
    if (this.stopped) return;
    this.status = 'connecting';
    let client, transport, deadline;
    try {
      transport = new StdioClientTransport({ ...this.config(), cwd: ROOT, stderr: 'pipe' });
      transport.stderr?.resume();
      client = new Client({ name: 'windows-computer-control-proxy', version: '1.1.0' });
      this.client = client; this.transport = transport;
      client.onclose = () => {
        if (this.client !== client) return;
        this.client = null; this.status = 'disconnected'; this.schedule();
      };
      client.onerror = () => {};
      await Promise.race([(async () => { await client.connect(transport); await this.refresh(client); })(),
        new Promise((_, reject) => { deadline = setTimeout(() => reject(failure('CHROME_CONNECT_TIMEOUT')), this.connectMs); })]);
      if (this.stopped || this.client !== client) throw failure('CHROME_UNAVAILABLE');
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        try { await this.refresh(client); }
        catch { if (this.client === client) { this.client = null; await client.close().catch(() => {}); this.schedule(); } }
      });
      this.status = 'connected'; this.failures = 0;
    } catch {
      if (this.client === client) this.client = null;
      await transport?.close().catch(() => {});
      this.schedule();
    } finally { clearTimeout(deadline); }
  }
  async call(name, args, signal) {
    if (this.status !== 'connected' || !this.client) throw failure('CHROME_UNAVAILABLE', 'Chrome is reconnecting. The operation was not sent.');
    return this.client.callTool({ name, arguments: args }, undefined, { signal });
  }
  async stop() {
    this.stopped = true; clearTimeout(this.timer); this.timer = null;
    const client = this.client; this.client = null;
    await client?.close().catch(() => {});
    await this.transport?.close().catch(() => {});
    await this.connecting;
    this.status = 'stopped';
  }
}
