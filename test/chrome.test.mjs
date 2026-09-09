import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ChromeProxy } from '../src/core/chrome-devtools-proxy.mjs';
import { ROOT } from '../src/core/processes.mjs';
async function until(check) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) { if (await check()) return; await new Promise(r => setTimeout(r, 30)); }
  throw Error('Condition timed out');
}
test('Chrome retries initial failure, refreshes pages and changes, reconnects without replaying actions', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'chrome-recovery-'));
  const marker = path.join(dir, 'state');
  const cachePath = path.join(dir, 'chrome-tools.json');
  const proxy = new ChromeProxy({ configuration: { command: process.execPath, args: [path.join(ROOT, 'fixtures', 'recoverable-chrome.mjs'), marker] }, retryMs: 50, cachePath });
  try {
    proxy.start();
    await until(() => proxy.status === 'connected');
    assert.deepEqual(proxy.tools.map(t => t.name), ['control', 'second']);
    await until(async () => JSON.parse(await readFile(cachePath, 'utf8').catch(() => '{"tools":[]}')).tools.length === 2);
    assert.deepEqual(JSON.parse(await readFile(cachePath, 'utf8')).tools.map(t => t.name), ['control', 'second']);
    assert.ok(proxy.reconnects >= 1);
    await proxy.call('control', { change: true });
    await until(() => proxy.tools.some(t => t.name === 'updated'));
    await assert.rejects(proxy.call('control', { crash: true }));
    await until(() => proxy.status === 'connected');
    assert.deepEqual(proxy.tools.map(t => t.name), ['control', 'second']);
    assert.equal(await readFile(marker + '.calls', 'utf8'), 'crash\n');
  } finally { await proxy.stop(); await rm(dir, { recursive: true, force: true }); }
});
test('missing Chrome executable stays degraded and stops retrying on shutdown', async () => {
  const proxy = new ChromeProxy({ configuration: { command: 'nonexistent-chrome-fixture.exe', args: [] }, retryMs: 10, cachePath: null });
  proxy.start();
  await until(() => proxy.reconnects > 0);
  await assert.rejects(proxy.call('anything', {}), { code: 'CHROME_UNAVAILABLE' });
  await proxy.stop();
  assert.equal(proxy.status, 'stopped');
});


test('cached Chrome definitions survive a child outage so outer discovery remains stable', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'chrome-cache-'));
  const cachePath = path.join(dir, 'chrome-tools.json');
  await writeFile(cachePath, JSON.stringify({ version: 1, tools: [{ name: 'cached-tool', description: 'cached', inputSchema: { type: 'object' } }] }), 'utf8');
  const proxy = new ChromeProxy({ configuration: { command: 'nonexistent-chrome-fixture.exe', args: [] }, retryMs: 10, cachePath });
  try {
    assert.deepEqual(proxy.tools.map(tool => tool.name), ['cached-tool']);
    proxy.start();
    await until(() => proxy.reconnects > 0);
    assert.deepEqual(proxy.tools.map(tool => tool.name), ['cached-tool']);
    await assert.rejects(proxy.call('cached-tool', {}), { code: 'CHROME_UNAVAILABLE' });
  } finally { await proxy.stop(); await rm(dir, { recursive: true, force: true }); }
});
