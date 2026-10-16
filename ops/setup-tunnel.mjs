import { access, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { configPath, httpPort, loadTunnelConfig, tunnelError, upsertTunnel } from '../src/core/tunnel-config.mjs';
import { capture, profileDirectory, readUserEnvironment, tunnelClientPath, tunnelInvocation } from '../src/core/tunnel-client.mjs';

async function existing(file) {
  try { return await readFile(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
export async function atomicWrite(file, content) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, content, { flag: 'wx' }); await rename(temporary, file); }
  finally { await rm(temporary, { force: true }); }
}
async function restore(file, content) {
  if (content === null) await rm(file, { force: true });
  else await atomicWrite(file, content);
}
export async function assertPortAvailable(port) {
  await new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.once('error', () => reject(tunnelError('TUNNEL_PORT_IN_USE')));
    listener.listen({ host: '127.0.0.1', port, exclusive: true }, () => listener.close(resolve));
  });
}

export async function setupTunnel(options, { env = process.env, runClient, readUserEnv = readUserEnvironment,
  portAvailable = assertPortAvailable, save = atomicWrite } = {}) {
  if (!/^tunnel_[A-Za-z0-9]+$/.test(options.tunnelId || '')) throw tunnelError('INVALID_TUNNEL_ID');
  env = { ...env, ...(options.configPath ? { WINDOWS_COMPUTER_TUNNELS_CONFIG: path.resolve(options.configPath) } : {}) };
  runClient ??= (args, settings) => capture(tunnelClientPath(env), args, settings);
  const file = configPath(env), profiles = profileDirectory(env);
  await mkdir(path.dirname(file), { recursive: true });
  let lock;
  try { lock = await open(`${file}.lock`, 'wx'); } catch { throw tunnelError('TUNNELS_CONFIG_LOCKED'); }
  let stage;
  try {
    const originalConfig = await existing(file);
    // setup explicitly creates a new custom file; the runtime never silently falls back.
    let config = originalConfig === null && env.WINDOWS_COMPUTER_TUNNELS_CONFIG
      ? { version: 1, tunnels: [], legacy: false } : await loadTunnelConfig(env);
    if (config.legacy) {
      try { await access(path.join(profiles, `${config.tunnels[0].profile}.yaml`)); }
      catch (error) { if (error.code === 'ENOENT') config = { ...config, tunnels: [] }; else throw error; }
    }
    const updated = upsertTunnel(config, options, httpPort(env));
    const entry = updated.tunnels.find(item => item.profile.toLowerCase() === options.profile.toLowerCase());
    const previous = config.tunnels.find(item => item.profile === entry.profile);
    if (!previous || previous.healthPort !== entry.healthPort) await portAvailable(entry.healthPort);
    const userEnv = await readUserEnv([entry.apiKeyEnv]);
    const keyNames = updated.tunnels.map(item => item.apiKeyEnv);
    // Resolve the selected key before creating or overwriting any profile.
    const invocation = tunnelInvocation(entry, { env, userEnv, keyNames, mode: 'doctor' });
    await mkdir(profiles, { recursive: true });
    stage = await mkdtemp(path.join(profiles, '.setup-'));
    const profileFile = path.join(profiles, `${entry.profile}.yaml`);
    const stagedFile = path.join(stage, `${entry.profile}.yaml`);
    const originalProfile = await existing(profileFile);
    const initialized = await runClient(['init', '--sample', 'sample_mcp_remote_no_auth', '--profile', entry.profile,
      '--profile-dir', stage, '--tunnel-id', options.tunnelId, '--control-plane-api-key-ref', `env:${entry.apiKeyEnv}`,
      '--mcp-server-url', `http://127.0.0.1:${httpPort(env)}/mcp`, '--health-listen-addr', `127.0.0.1:${entry.healthPort}`],
    { env: invocation.env, timeoutMs: 30000 });
    if (initialized.code !== 0) throw tunnelError('TUNNEL_INIT_FAILED');
    if (entry.organizationId) {
      const yaml = await readFile(stagedFile, 'utf8');
      if (!/^control_plane:\s*$/m.test(yaml)) throw tunnelError('INVALID_GENERATED_PROFILE');
      await writeFile(stagedFile, yaml.replace(/^control_plane:[\t ]*\r?$/m,
        `control_plane:\n  organization_id: "${entry.organizationId}"`));
    }
    const doctor = tunnelInvocation(entry, { env, userEnv, keyNames, mode: 'doctor', profileFile: stagedFile });
    const diagnosis = await runClient(doctor.args, { env: doctor.env, timeoutMs: 60000 });
    if (diagnosis.code !== 0) throw tunnelError('TUNNEL_DOCTOR_FAILED');
    const currentProfile = await existing(profileFile), currentConfig = await existing(file);
    if (!equal(currentProfile, originalProfile) || !equal(currentConfig, originalConfig)) throw tunnelError('TUNNELS_CONFIG_CHANGED');
    const profileContent = await readFile(stagedFile);
    let profileWritten = false, configWritten = false;
    try {
      await save(profileFile, profileContent); profileWritten = true;
      await save(file, JSON.stringify(updated, null, 2) + '\n'); configWritten = true;
    } catch (error) {
      if (profileWritten) await restore(profileFile, originalProfile);
      if (configWritten) await restore(file, originalConfig);
      throw error;
    }
    return { ok: true, profile: entry.profile, healthPort: entry.healthPort, config: file,
      profiles: updated.tunnels.map(item => item.profile), doctor: true, restart_required: true };
  } finally {
    // Only remove the staging directory created beneath the selected profile directory.
    try {
      if (stage && path.dirname(stage) === profiles && path.basename(stage).startsWith('.setup-')) await rm(stage, { recursive: true, force: true });
    } finally { await lock.close(); await rm(`${file}.lock`, { force: true }); }
  }
}
function equal(left, right) { return left === null || right === null ? left === right : left.equals(right); }

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    let input = ''; for await (const chunk of process.stdin) input += chunk;
    console.log(JSON.stringify(await setupTunnel(JSON.parse(input))));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: /^[A-Z_]+$/.test(error?.code || '') ? error.code : 'TUNNEL_SETUP_FAILED' }));
    process.exitCode = 1;
  }
}
