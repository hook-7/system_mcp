import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { changeTunnelState, configPath, loadTunnelConfig, upsertTunnel, validateTunnelConfig } from '../src/core/tunnel-config.mjs';
import { profileDirectory, readUserEnvironment, tunnelInvocation } from '../src/core/tunnel-client.mjs';
import { assertPortAvailable, atomicWrite, setupTunnel } from '../ops/setup-tunnel.mjs';
import { manageTunnel } from '../ops/manage-tunnel.mjs';
import { checkTunnels } from '../ops/validation/check-tunnels.mjs';
import { supervise } from '../src/core/service-supervisor.mjs';

const alpha = { profile: 'alpha', healthPort: 28766, apiKeyEnv: 'ALPHA_KEY', organizationId: 'org-alpha', enabled: true };
const beta = { profile: 'beta', healthPort: 28767, apiKeyEnv: 'BETA_KEY', organizationId: 'org-beta', enabled: true };
async function sandbox(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'control-tunnels-'));
  t.after(async () => { if (path.dirname(dir) !== os.tmpdir()) throw Error('UNSAFE_TEST_CLEANUP'); await rm(dir, { recursive: true, force: true }); });
  const env = { LOCALAPPDATA: dir, APPDATA: dir, TUNNEL_CLIENT_PROFILE_DIR: path.join(dir, 'profiles'),
    ALPHA_KEY: 'inherited-alpha', BETA_KEY: 'inherited-beta', CONTROL_PLANE_API_KEY: 'legacy-test-key' };
  return { dir, env, file: configPath(env) };
}
async function saveConfig(env, tunnels) {
  await mkdir(path.dirname(configPath(env)), { recursive: true });
  await writeFile(configPath(env), JSON.stringify({ version: 1, tunnels }));
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, timeout = 3000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (check()) return; await delay(5); }
  throw Error('TEST_TIMEOUT');
}

test('configuration preserves legacy mode, requires explicit files, and respects empty or disabled lists', async t => {
  const { env, file } = await sandbox(t);
  const legacy = await loadTunnelConfig(env);
  assert.equal(legacy.legacy, true); assert.equal(legacy.tunnels[0].healthPort, 8766);
  assert.equal(legacy.tunnels[0].profile, 'windows-computer-control');
  await assert.rejects(loadTunnelConfig({ ...env, WINDOWS_COMPUTER_TUNNELS_CONFIG: file }), { code: 'TUNNELS_CONFIG_MISSING' });
  await saveConfig(env, []); assert.deepEqual((await loadTunnelConfig(env)).tunnels, []);
  await saveConfig(env, [{ ...alpha, enabled: false }]); assert.equal((await loadTunnelConfig(env)).tunnels[0].enabled, false);
  await writeFile(file, '{'); await assert.rejects(loadTunnelConfig(env), { code: 'INVALID_TUNNELS_JSON' });
});

test('invalid and conflicting entries fail before any processes are started', () => {
  for (const tunnels of [[alpha, { ...beta, healthPort: alpha.healthPort }], [alpha, { ...alpha, profile: 'ALPHA', healthPort: 30001 }],
    [{ ...alpha, profile: '../escape' }], [{ ...alpha, apiKeyEnv: 'bad key' }], [{ ...alpha, healthPort: 8765 }],
    [{ ...alpha, healthPort: 0 }], [{ ...alpha, enabled: 'false' }], [{ ...alpha, organizationId: 'org-a\nsecret' }],
    [{ ...alpha, apiKey: 'inline-secret' }]]) assert.throws(() => validateTunnelConfig({ version: 1, tunnels }));
  const first = validateTunnelConfig({ version: 1, tunnels: [{ profile: 'legacy', healthPort: 8766 }] });
  const added = upsertTunnel(first, { profile: 'second' }, 8767);
  assert.equal(added.tunnels[1].healthPort, 8768);
  assert.equal(upsertTunnel(added, { profile: 'SECOND' }, 8767).tunnels[1].healthPort, 8768);
  assert.equal(changeTunnelState(added, 'SECOND', 'disable', 8767).tunnels[1].enabled, false);
  assert.equal(changeTunnelState(added, 'second', 'remove', 8767).tunnels.length, 1);
  assert.throws(() => changeTunnelState(added, 'missing', 'remove', 8767), { code: 'TUNNEL_PROFILE_NOT_FOUND' });
});

test('each child uses its selected key and explicit settings despite global environment contamination', () => {
  const env = { APPDATA: os.tmpdir(), ALPHA_KEY: 'old-alpha', BETA_KEY: 'beta-key', CONTROL_PLANE_API_KEY: 'wrong-default',
    OPENAI_API_KEY: 'unrelated', CONTROL_PLANE_TUNNEL_ID: 'wrong-tunnel', CONTROL_PLANE_ORGANIZATION_ID: 'wrong-org',
    TUNNEL_CLIENT_CONFIG: 'wrong.yaml', TUNNEL_CLIENT_PROFILE_FILE: 'other.yaml', HEALTH_LISTEN_ADDR: '0.0.0.0:9',
    HEALTH_UNIX_SOCKET: 'wrong-socket', MCP_SERVER_URL: 'http://wrong', LOG_FILE: 'wrong-file',
    LOG_HTTP_RAW_UNSAFE: 'true', PATH: 'preserved' };
  const options = { env, userEnv: { ALPHA_KEY: 'fresh-alpha' }, keyNames: ['ALPHA_KEY', 'BETA_KEY'] };
  const a = tunnelInvocation(alpha, options), b = tunnelInvocation(beta, options);
  assert.equal(a.env.ALPHA_KEY, 'fresh-alpha'); assert.equal(b.env.BETA_KEY, 'beta-key');
  assert.deepEqual(Object.keys(a.env).sort(), ['ALPHA_KEY', 'APPDATA', 'PATH']);
  assert.ok(a.args.includes('env:ALPHA_KEY')); assert.ok(b.args.includes('env:BETA_KEY'));
  assert.ok(a.args.includes('--control-plane.organization-id=org-alpha'));
  assert.ok(b.args.includes('--control-plane.organization-id=org-beta'));
  assert.ok(a.args.includes('127.0.0.1:28766')); assert.ok(b.args.includes('127.0.0.1:28767'));
  assert.ok(a.args.includes('url=http://127.0.0.1:8765/mcp,channel=main'));
  assert.ok(a.args.includes('--log.level=warn')); assert.ok(!a.args.some(value => value.startsWith('--log.file')));
  assert.ok(!JSON.stringify(a.args).includes('fresh-alpha'));
  assert.throws(() => tunnelInvocation({ ...alpha, apiKeyEnv: 'MISSING' }, options), { code: 'RUNTIME_KEY_MISSING' });
});

test('Windows credential reader accepts single-name and multi-name JSON arrays without nested dictionary keys', async () => {
  assert.deepEqual(await readUserEnvironment(['CONTROL_TEST_ABSENT_SINGLE_61E2']), {});
  assert.deepEqual(await readUserEnvironment(['CONTROL_TEST_ABSENT_A_61E2', 'CONTROL_TEST_ABSENT_B_61E2']), {});
});

test('Linux credential reader loads requested keys from operator env file when present', { skip: process.platform === 'win32' }, async t => {
  const { dir } = await sandbox(t);
  const envFile = path.join(dir, 'env');
  await writeFile(envFile, '# comment\nALPHA_KEY=from-file\nQUOTED_KEY="quoted-value"\nOTHER=ignored\n', 'utf8');
  const loaded = await readUserEnvironment(['ALPHA_KEY', 'QUOTED_KEY', 'MISSING_KEY'], { WINDOWS_COMPUTER_ENV_FILE: envFile });
  assert.deepEqual(loaded, { ALPHA_KEY: 'from-file', QUOTED_KEY: 'quoted-value' });
});

function fakeClient({ failDoctor = false } = {}) {
  return async (args, settings) => {
    const value = name => args[args.indexOf(name) + 1];
    assert.equal(settings.env.CONTROL_PLANE_API_KEY, 'legacy-test-key');
    if (args[0] === 'init') {
      await writeFile(path.join(value('--profile-dir'), `${value('--profile')}.yaml`),
        `config_version: 1\ncontrol_plane:\n  tunnel_id: "${value('--tunnel-id')}"\n`);
    }
    return { code: args[0] === 'doctor' && failDoctor ? 1 : 0, stdout: 'never log child output' };
  };
}

test('setup retains the legacy tunnel, upserts idempotently, and rolls back doctor/save failures', async t => {
  const { env, file } = await sandbox(t);
  await mkdir(profileDirectory(env), { recursive: true });
  const legacyFile = path.join(profileDirectory(env), 'windows-computer-control.yaml');
  await writeFile(legacyFile, 'original legacy profile');
  const options = { profile: 'second', tunnelId: 'tunnel_test', organizationId: 'org-second' };
  const dependencies = { env, runClient: fakeClient(), readUserEnv: async () => ({}), portAvailable: async () => {} };
  await setupTunnel(options, dependencies);
  const config = await loadTunnelConfig(env);
  assert.deepEqual(config.tunnels.map(entry => [entry.profile, entry.healthPort]), [['windows-computer-control', 8766], ['second', 8767]]);
  assert.equal(await readFile(legacyFile, 'utf8'), 'original legacy profile');
  const profileFile = path.join(profileDirectory(env), 'second.yaml');
  assert.match(await readFile(profileFile, 'utf8'), /organization_id: "org-second"/);
  const before = await readFile(file), beforeProfile = await readFile(profileFile);
  await setupTunnel(options, dependencies); assert.deepEqual(await readFile(file), before);
  await assert.rejects(setupTunnel({ ...options, tunnelId: 'tunnel_changed' }, { ...dependencies, runClient: fakeClient({ failDoctor: true }) }), { code: 'TUNNEL_DOCTOR_FAILED' });
  assert.deepEqual(await readFile(file), before); assert.deepEqual(await readFile(profileFile), beforeProfile);
  await assert.rejects(setupTunnel({ ...options, tunnelId: 'tunnel_changed' }, { ...dependencies,
    save: async (target, content) => { if (target === file) throw Error('TEST_SAVE_FAILED'); await atomicWrite(target, content); } }));
  assert.deepEqual(await readFile(file), before); assert.deepEqual(await readFile(profileFile), beforeProfile);
  assert.ok(!(await readdir(profileDirectory(env))).some(name => name.startsWith('.setup-')));
  assert.ok(!(await readdir(path.dirname(file))).includes('tunnels.json.lock'));
});

test('management enables through doctor and atomically disables or removes without deleting profiles', async t => {
  const { env, file } = await sandbox(t);
  await saveConfig(env, [{ ...alpha, enabled: false }, beta]);
  await mkdir(profileDirectory(env), { recursive: true });
  const profile = path.join(profileDirectory(env), 'alpha.yaml');
  await writeFile(profile, 'config_version: 1\ncontrol_plane:\n  tunnel_id: "tunnel_alpha"\n');
  let doctors = 0;
  const dependencies = { env, readUserEnv: async () => ({ ALPHA_KEY: 'fresh-alpha' }),
    runClient: async (args, settings) => {
      doctors++; assert.equal(args[0], 'doctor'); assert.equal(settings.env.ALPHA_KEY, 'fresh-alpha');
      assert.ok(args.includes('env:ALPHA_KEY'));
      return { code: 0, stdout: '' };
    } };
  await manageTunnel({ profile: 'ALPHA', action: 'enable' }, dependencies);
  assert.equal((await loadTunnelConfig(env)).tunnels[0].enabled, true);
  await manageTunnel({ profile: 'alpha', action: 'disable' }, dependencies);
  assert.equal((await loadTunnelConfig(env)).tunnels[0].enabled, false);
  await manageTunnel({ profile: 'alpha', action: 'remove' }, dependencies);
  assert.deepEqual((await loadTunnelConfig(env)).tunnels.map(entry => entry.profile), ['beta']);
  assert.equal(await readFile(profile, 'utf8'), 'config_version: 1\ncontrol_plane:\n  tunnel_id: "tunnel_alpha"\n');
  assert.equal(doctors, 1);
  const before = await readFile(file);
  await assert.rejects(manageTunnel({ profile: 'beta', action: 'enable' }, { ...dependencies,
    runClient: async () => ({ code: 1, stdout: '' }) }), { code: 'TUNNEL_DOCTOR_FAILED' });
  assert.deepEqual(await readFile(file), before);
});

test('new health ports reject an occupied listener', async t => {
  const server = net.createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await assert.rejects(assertPortAvailable(server.address().port), { code: 'TUNNEL_PORT_IN_USE' });
});

test('deployment checks all enabled tunnels and reject one failed probe or wrong process owner', async t => {
  const { env } = await sandbox(t);
  await saveConfig(env, [alpha, beta, { ...alpha, profile: 'disabled', healthPort: 28768, enabled: false }]);
  const inspect = async () => ({ server_matches: true, supervisor_pid: 10,
    tunnels: [{ profile: 'alpha', pid: 11, process_matches: true }, { profile: 'beta', pid: 12, process_matches: true }] });
  const probed = [];
  const probe = async entry => { probed.push(entry.profile); return { health_ok: true, liveness: true, readiness: true, control_plane_poll: entry.profile !== 'beta' }; };
  const report = await checkTunnels({ env, serverPid: 9, inspect, probe });
  assert.equal(report.ok, false); assert.deepEqual(probed.sort(), ['alpha', 'beta']);
  assert.equal(report.tunnels[0].ok, true); assert.equal(report.tunnels[1].error, 'TUNNEL_NOT_READY');
  assert.equal(report.tunnels[2].status, 'disabled');
  const wrong = await checkTunnels({ env, serverPid: 9, inspect: async () => ({ ...(await inspect()), tunnels: [] }), probe });
  assert.equal(wrong.ok, false); assert.equal(wrong.tunnels[0].error, 'TUNNEL_PROCESS_MISMATCH');
  await saveConfig(env, []); assert.equal((await checkTunnels({ env, serverPid: 9, inspect, probe })).ok, true);
});

test('supervisor isolates missing keys and failed starts, and cancels pending retries on shutdown', async () => {
  let exitServer, starts = 0, healthyStarts = 0, stopped = 0;
  const events = [], abort = new AbortController();
  const server = { pid: 1, outcome: new Promise(resolve => { exitServer = resolve; }) };
  const pending = supervise({ tunnels: [alpha, beta], signal: abort.signal, retryMs: 20,
    launchServer: () => { starts++; return server; }, waitForServer: async () => {},
    launchTunnel: entry => { if (entry.profile === 'alpha') throw Object.assign(Error('private key detail'), { code: 'RUNTIME_KEY_MISSING' }); healthyStarts++; return { pid: 2, outcome: new Promise(() => {}) }; },
    stopChild: async () => { stopped++; }, log: async event => { events.push(event); } });
  await until(() => events.filter(event => event.event === 'retrying').length >= 2);
  abort.abort(); await pending;
  const count = events.length; await delay(50);
  assert.equal(starts, 1); assert.equal(healthyStarts, 1); assert.equal(stopped, 2); assert.equal(events.length, count);
  assert.ok(!JSON.stringify(events).includes('private key detail'));
  exitServer({ code: 0 });
});
