import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ChromeProxy } from '../src/core/chrome-devtools-proxy.mjs';
import { ROOT } from '../src/core/processes.mjs';
async function until(check) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) { if (check()) return; await new Promise(r => setTimeout(r, 30)); }
  throw Error('Condition timed out');
}
test('Chrome retries initial failure, refreshes pages and changes, reconnects without replaying actions', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'chrome-recovery-'));
  const marker = path.join(dir, 'state');
  const proxy = new ChromeProxy({ configuration: { command: process.execPath, args: [path.join(ROOT, 'fixtures', 'recoverable-chrome.mjs'), marker] }, retryMs: 50 });
  try {
    proxy.start();
    await until(() => proxy.status === 'connected');
    assert.deepEqual(proxy.tools.map(t => t.name), ['control', 'second']);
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
  const proxy = new ChromeProxy({ configuration: { command: 'nonexistent-chrome-fixture.exe', args: [] }, retryMs: 10 });
  proxy.start();
  await until(() => proxy.reconnects > 0);
  await assert.rejects(proxy.call('anything', {}), { code: 'CHROME_UNAVAILABLE' });
  await proxy.stop();
  assert.equal(proxy.status, 'stopped');
});
