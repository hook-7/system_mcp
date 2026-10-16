import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROJECT_ROOT } from '../../src/paths.mjs';
import { powershell, psArgs } from '../../src/core/processes.mjs';
import { httpPort, loadTunnelConfig, tunnelError } from '../../src/core/tunnel-config.mjs';
import { capture, cleanTunnelEnvironment, tunnelClientPath } from '../../src/core/tunnel-client.mjs';

async function inspectProcesses({ config, env, serverPid, root }) {
  const result = await capture(powershell, [...psArgs, '-File', fileURLToPath(new URL('./inspect-tunnel-processes.ps1', import.meta.url))],
    { input: JSON.stringify({ serverPid, root, executable: path.resolve(tunnelClientPath(env)),
      tunnels: config.tunnels.filter(entry => entry.enabled) }), timeoutMs: 20000 });
  if (result.code !== 0) throw tunnelError('PROCESS_INSPECTION_FAILED');
  try { return JSON.parse(result.stdout); } catch { throw tunnelError('PROCESS_INSPECTION_FAILED'); }
}
async function probeTunnel(entry, pid, env) {
  const result = await capture(tunnelClientPath(env), ['health', '--port', String(entry.healthPort),
    '--pid', String(pid), '--require-control-plane-poll', '--json'],
  { env: cleanTunnelEnvironment(env), timeoutMs: 15000 });
  let diagnosis;
  try { diagnosis = JSON.parse(result.stdout); } catch { throw tunnelError('TUNNEL_HEALTH_FAILED'); }
  return { liveness: diagnosis.healthz?.ok === true, readiness: diagnosis.readyz?.ok === true,
    control_plane_poll: diagnosis.control_plane_poll?.ok === true, health_ok: result.code === 0 && diagnosis.result === 'ok' };
}

export async function checkTunnels({ env = process.env, serverPid, root = PROJECT_ROOT,
  inspect = inspectProcesses, probe = probeTunnel } = {}) {
  const report = { ok: false, tunnels: [] };
  try {
    const config = await loadTunnelConfig(env);
    report.config = config.file; report.legacy = config.legacy;
    if (!serverPid) {
      const response = await fetch(`http://127.0.0.1:${httpPort(env)}/healthz`, { signal: AbortSignal.timeout(3000) });
      const health = await response.json();
      if (!response.ok || !health.ok || health.server !== 'windows-computer-control') throw tunnelError('MCP_UNHEALTHY');
      serverPid = health.pid;
    }
    let inventory, inspectionError;
    try { inventory = await inspect({ config, env, serverPid, root }); }
    catch { inspectionError = 'PROCESS_INSPECTION_FAILED'; }
    report.supervisor_pid = inventory?.supervisor_pid ?? null;
    report.tunnels = await Promise.all(config.tunnels.map(async entry => {
      const item = { profile: entry.profile, healthPort: entry.healthPort, enabled: entry.enabled };
      if (!entry.enabled) return { ...item, ok: true, status: 'disabled' };
      const process = inventory?.tunnels.find(item => item.profile === entry.profile);
      Object.assign(item, { pid: process?.pid ?? null, process_matches: process?.process_matches === true });
      try {
        if (inspectionError) throw tunnelError(inspectionError);
        if (!item.process_matches || !item.pid) throw tunnelError('TUNNEL_PROCESS_MISMATCH');
        Object.assign(item, await probe(entry, item.pid, env));
        item.ok = item.health_ok && item.liveness && item.readiness && item.control_plane_poll;
        if (!item.ok) item.error = 'TUNNEL_NOT_READY';
      } catch (error) {
        item.ok = false; item.error = /^[A-Z_]+$/.test(error?.code || '') ? error.code : 'TUNNEL_HEALTH_FAILED';
      }
      return item;
    }));
    report.ok = inventory?.server_matches === true && report.tunnels.every(item => item.ok);
    if (!report.ok) report.error = inspectionError || (inventory?.server_matches ? 'TUNNELS_UNHEALTHY' : 'MCP_PROCESS_MISMATCH');
  } catch (error) { report.error = /^[A-Z_]+$/.test(error?.code || '') ? error.code : 'TUNNELS_CHECK_FAILED'; }
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const option = name => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
  const report = await checkTunnels({ serverPid: Number(option('--server-pid')) || undefined, root: option('--root') || PROJECT_ROOT });
  console.log(JSON.stringify(report)); process.exitCode = report.ok ? 0 : 1;
}
