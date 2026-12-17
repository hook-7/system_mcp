import { readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IS_WINDOWS, PROJECT_ROOT } from '../../src/paths.mjs';
import { powershell, psArgs } from '../../src/core/processes.mjs';
import { httpPort, loadTunnelConfig, tunnelError } from '../../src/core/tunnel-config.mjs';
import { capture, cleanTunnelEnvironment, tunnelClientPath } from '../../src/core/tunnel-client.mjs';

async function readLinuxProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const [cmdlineRaw, statusRaw] = await Promise.all([
      readFile(`/proc/${pid}/cmdline`),
      readFile(`/proc/${pid}/status`, 'utf8'),
    ]);
    const argv = cmdlineRaw.toString('utf8').split('\0').filter(Boolean);
    const ppid = Number(statusRaw.match(/^PPid:\s+(\d+)/m)?.[1] || 0);
    const exe = await readlink(`/proc/${pid}/exe`).catch(() => null);
    const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => null);
    return { pid, ppid, argv, exe, cwd };
  } catch {
    return null;
  }
}

function hasScriptArg(proc, scriptPath) {
  if (!proc?.argv?.length) return false;
  const expected = path.resolve(scriptPath);
  return proc.argv.some(arg => {
    if (arg === expected) return true;
    if (proc.cwd && !path.isAbsolute(arg)) {
      try { return path.resolve(proc.cwd, arg) === expected; } catch { return false; }
    }
    return false;
  });
}

function hasProfileArg(argv, profile) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--profile' && argv[i + 1] === profile) return true;
    if (argv[i] === `--profile=${profile}`) return true;
  }
  return false;
}

async function linuxLoopbackListenerPids() {
  const portToInodes = new Map();
  try {
    const table = await readFile('/proc/net/tcp', 'utf8');
    for (const line of table.split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 10 || parts[3] !== '0A') continue;
      const [hexIp, hexPort] = parts[1].split(':');
      if (hexIp !== '0100007F') continue;
      const port = parseInt(hexPort, 16);
      const inode = parts[9];
      if (!portToInodes.has(port)) portToInodes.set(port, new Set());
      portToInodes.get(port).add(inode);
    }
  } catch {
    throw tunnelError('PROCESS_INSPECTION_FAILED');
  }
  const inodeToPids = new Map();
  const entries = await readdir('/proc');
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const fds = await readdir(`/proc/${pid}/fd`).catch(() => []);
    for (const fd of fds) {
      const target = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => '');
      const match = target.match(/^socket:\[(\d+)\]$/);
      if (!match) continue;
      const inode = match[1];
      if (!inodeToPids.has(inode)) inodeToPids.set(inode, new Set());
      inodeToPids.get(inode).add(pid);
    }
  }
  const portToPids = new Map();
  for (const [port, inodes] of portToInodes.entries()) {
    const pids = new Set();
    for (const inode of inodes) {
      for (const pid of inodeToPids.get(inode) || []) pids.add(pid);
    }
    portToPids.set(port, [...pids]);
  }
  return portToPids;
}

async function inspectProcessesLinux({ config, env, serverPid, root }) {
  const server = await readLinuxProcess(serverPid);
  const supervisor = server ? await readLinuxProcess(server.ppid) : null;
  const serverMatches = hasScriptArg(server, path.join(root, 'src', 'server.mjs'));
  const supervisorMatches = hasScriptArg(supervisor, path.join(root, 'runtime', 'supervisor.mjs'));
  const enabledTunnels = config.tunnels.filter(entry => entry.enabled);
  const portToPids = enabledTunnels.length ? await linuxLoopbackListenerPids() : new Map();
  const expectedExe = tunnelClientPath(env);
  const expectedExeResolved = path.isAbsolute(expectedExe) ? path.resolve(expectedExe) : null;
  const tunnels = [];
  for (const entry of enabledTunnels) {
    const pids = portToPids.get(entry.healthPort) || [];
    const proc = pids.length === 1 ? await readLinuxProcess(pids[0]) : null;
    const exeMatches = Boolean(proc && (expectedExeResolved ? proc.exe === expectedExeResolved : path.basename(proc.exe || '') === path.basename(expectedExe)));
    const owned = Boolean(serverMatches && supervisorMatches && proc && hasProfileArg(proc.argv, entry.profile)
      && exeMatches && proc.ppid === supervisor.pid);
    tunnels.push({ profile: entry.profile, pid: proc?.pid ?? null, process_matches: owned });
  }
  return {
    supervisor_pid: supervisor?.pid ?? null,
    server_matches: Boolean(serverMatches && supervisorMatches),
    tunnels,
  };
}

async function inspectProcesses({ config, env, serverPid, root }) {
  if (!IS_WINDOWS) return inspectProcessesLinux({ config, env, serverPid, root });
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
