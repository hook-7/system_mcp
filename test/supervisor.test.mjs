import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { FIXTURES_DIR, PROJECT_ROOT } from '../src/paths.mjs';
import { terminateProcessTree } from '../src/core/processes.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(check, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await delay(100); }
  throw Error('SUPERVISOR_TEST_TIMEOUT');
}
async function listener() {
  const server = net.createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return server;
}
async function close(server) { if (server.listening) await new Promise(resolve => server.close(resolve)); }
async function json(port, endpoint) {
  try { return await (await fetch(`http://127.0.0.1:${port}/${endpoint}`, { signal: AbortSignal.timeout(1000) })).json(); }
  catch { return null; }
}
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

test('two tunnel processes share MCP, recover independently, restart as a group after MCP loss, and stop cleanly',
  { skip: process.platform !== 'win32' && process.platform !== 'linux', timeout: 90000 }, async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'control-supervisor-'));
    const slots = await Promise.all([listener(), listener(), listener()]);
    const [mcpPort, alphaPort, betaPort] = slots.map(server => server.address().port);
    await close(slots[0]); await close(slots[2]); // Keep alpha occupied to exercise a failed bind.
    const config = path.join(directory, 'tunnels.json');
    await writeFile(config, JSON.stringify({ version: 1, tunnels: [
      { profile: 'alpha', healthPort: alphaPort, apiKeyEnv: 'ALPHA_KEY', organizationId: 'org-alpha' },
      { profile: 'beta', healthPort: betaPort, apiKeyEnv: 'BETA_KEY', organizationId: 'org-beta' },
    ] }));
    const events = [], descendants = new Set();
    let diagnostic = '';
    const child = spawn(process.execPath, [path.join(FIXTURES_DIR, 'multi-tunnel-supervisor.mjs')], {
      cwd: PROJECT_ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...process.env,
        WINDOWS_COMPUTER_TUNNELS_CONFIG: config, WINDOWS_COMPUTER_HTTP_PORT: String(mcpPort),
        WINDOWS_COMPUTER_AUDIT_DIR: directory, WINDOWS_COMPUTER_JOB_DIR: path.join(directory, 'jobs'),
        WINDOWS_COMPUTER_CHROME_TOOL_CACHE: path.join(directory, 'chrome-tools.json'),
        WINDOWS_COMPUTER_CHROME_DEVTOOLS_COMMAND: process.execPath,
        WINDOWS_COMPUTER_CHROME_DEVTOOLS_ARGS: JSON.stringify([path.join(FIXTURES_DIR, 'fake-chrome-devtools.mjs')]),
        ALPHA_KEY: 'old-alpha', BETA_KEY: 'beta-key', CONTROL_PLANE_API_KEY: 'wrong-default',
        CONTROL_PLANE_TUNNEL_ID: 'tunnel_wrong', CONTROL_PLANE_ORGANIZATION_ID: 'org-wrong',
        HEALTH_LISTEN_ADDR: '0.0.0.0:9', MCP_SERVER_URL: 'http://wrong', LOG_HTTP_RAW_UNSAFE: 'true' },
    });
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.on('message', event => events.push({ ...event, at: Date.now() }));
    child.stdout.on('data', chunk => { diagnostic += chunk; }); child.stderr.on('data', chunk => { diagnostic += chunk; });
    t.after(async () => {
      await terminateProcessTree(child); await Promise.all(slots.map(close));
      if (path.dirname(directory) !== os.tmpdir()) throw Error('UNSAFE_TEST_CLEANUP');
      await rm(directory, { recursive: true, force: true });
    });
    const firstBeta = await wait(() => json(betaPort, 'details'));
    descendants.add(firstBeta.descendantPid);
    const firstMcp = await json(mcpPort, 'healthz');
    assert.ok(firstMcp.ok); assert.equal(firstBeta.organization, 'org-beta');
    assert.equal(firstBeta.keyHash, createHash('sha256').update('beta-key').digest('hex'));
    assert.deepEqual(firstBeta.leaked, []);
    await wait(() => events.some(event => event.profile === 'alpha' && event.event === 'retrying'));
    assert.equal((await json(mcpPort, 'healthz')).pid, firstMcp.pid);
    await close(slots[1]);
    const firstAlpha = await wait(() => json(alphaPort, 'details'));
    assert.equal(firstAlpha.target, firstBeta.target);
    assert.equal(firstAlpha.organization, 'org-alpha');
    assert.equal(firstAlpha.keyHash, createHash('sha256').update('fresh-alpha').digest('hex'));
    assert.deepEqual(firstAlpha.leaked, []);
    for (const port of [alphaPort, betaPort]) {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: port, method: 'tools/list', params: {} }) });
      assert.equal(response.status, 200); assert.match(await response.text(), /run_command/);
    }
    const killedAt = Date.now(); process.kill(firstAlpha.pid);
    const restartedAlpha = await wait(async () => { const value = await json(alphaPort, 'details'); return value?.pid !== firstAlpha.pid && value; });
    assert.ok(Date.now() - killedAt >= 4900);
    assert.equal((await json(betaPort, 'details')).pid, firstBeta.pid);
    assert.equal((await json(mcpPort, 'healthz')).pid, firstMcp.pid);
    process.kill(firstMcp.pid);
    const secondMcp = await wait(async () => { const value = await json(mcpPort, 'healthz'); return value?.ok && value.pid !== firstMcp.pid && value; });
    const secondAlpha = await wait(async () => { const value = await json(alphaPort, 'details'); return value?.pid !== restartedAlpha.pid && value; });
    const secondBeta = await wait(async () => { const value = await json(betaPort, 'details'); return value?.pid !== firstBeta.pid && value; });
    descendants.add(secondBeta.descendantPid);
    assert.notEqual(secondMcp.pid, firstMcp.pid);
    await wait(() => !alive(firstBeta.pid) && !alive(firstBeta.descendantPid));
    const retries = events.filter(event => event.profile === 'alpha' && event.event === 'retrying').length;
    process.kill(secondAlpha.pid);
    await wait(() => events.filter(event => event.profile === 'alpha' && event.event === 'retrying').length > retries);
    child.send('stop');
    assert.equal(await exited, 0, diagnostic);
    const pids = new Set([...events.filter(event => event.pid).map(event => event.pid), ...descendants]);
    await wait(() => [...pids].every(pid => !alive(pid)), 10000);
    assert.ok(events.some(event => event.event === 'stopped'));
    assert.ok(!JSON.stringify(events).includes('fresh-alpha'));
    assert.ok(!diagnostic.includes('fresh-alpha'));
  });
