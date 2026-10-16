import { mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite } from './setup-tunnel.mjs';
import { changeTunnelState, configPath, httpPort, loadTunnelConfig, tunnelError } from '../src/core/tunnel-config.mjs';
import { capture, readUserEnvironment, tunnelClientPath, tunnelInvocation } from '../src/core/tunnel-client.mjs';

async function existing(file) {
  try { return await readFile(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function manageTunnel(options, { env = process.env, runClient, readUserEnv = readUserEnvironment,
  save = atomicWrite } = {}) {
  env = { ...env, ...(options.configPath ? { WINDOWS_COMPUTER_TUNNELS_CONFIG: path.resolve(options.configPath) } : {}) };
  const file = configPath(env);
  await mkdir(path.dirname(file), { recursive: true });
  let lock;
  try { lock = await open(`${file}.lock`, 'wx'); } catch { throw tunnelError('TUNNELS_CONFIG_LOCKED'); }
  try {
    const original = await existing(file);
    const config = await loadTunnelConfig(env);
    const updated = changeTunnelState(config, options.profile, options.action, httpPort(env));
    const entry = config.tunnels.find(item => item.profile.toLowerCase() === options.profile.toLowerCase());
    let doctor = false;
    if (options.action === 'enable') {
      const keyNames = config.tunnels.map(item => item.apiKeyEnv);
      const userEnv = await readUserEnv([entry.apiKeyEnv]);
      const invocation = tunnelInvocation({ ...entry, enabled: true }, { env, userEnv, keyNames, mode: 'doctor' });
      runClient ??= (args, settings) => capture(tunnelClientPath(env), args, settings);
      const diagnosis = await runClient(invocation.args, { env: invocation.env, timeoutMs: 60000 });
      if (diagnosis.code !== 0) throw tunnelError('TUNNEL_DOCTOR_FAILED');
      doctor = true;
    }
    const current = await existing(file);
    const equal = original === null || current === null ? original === current : original.equals(current);
    if (!equal) throw tunnelError('TUNNELS_CONFIG_CHANGED');
    await save(file, JSON.stringify(updated, null, 2) + '\n');
    return { ok: true, action: options.action, profile: entry.profile, config: file, doctor, restart_required: true };
  } finally {
    await lock.close();
    await rm(`${file}.lock`, { force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    let input = ''; for await (const chunk of process.stdin) input += chunk;
    console.log(JSON.stringify(await manageTunnel(JSON.parse(input))));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: /^[A-Z_]+$/.test(error?.code || '') ? error.code : 'TUNNEL_CHANGE_FAILED' }));
    process.exitCode = 1;
  }
}
