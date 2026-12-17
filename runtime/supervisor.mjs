import { spawn } from 'node:child_process';
import path from 'node:path';
import { ROOT, startJobGuard, terminateProcessTree } from '../src/core/processes.mjs';
import { RotatingLog } from '../src/core/rotating-log.mjs';
import { IS_WINDOWS, SERVER_ENTRY, defaultDataDir } from '../src/paths.mjs';
import { httpPort, loadTunnelConfig, tunnelError } from '../src/core/tunnel-config.mjs';
import { readUserEnvironment, tunnelClientPath, tunnelInvocation } from '../src/core/tunnel-client.mjs';
import { pause, supervise } from '../src/core/service-supervisor.mjs';

const logDir = process.env.WINDOWS_COMPUTER_LOG_DIR || defaultDataDir();
const logger = new RotatingLog(path.join(logDir, 'service.log'));
const parentPid = process.ppid;
const stopping = new AbortController();
const log = event => logger.write(`${new Date().toISOString()} ${JSON.stringify(event)}\n`);

export function launch(executable, args, env = process.env) {
  const detached = !IS_WINDOWS;
  const child = spawn(executable, args, { cwd: ROOT, detached, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
  if (detached && child.pid) child._pgid = child.pid;
  // Do not persist raw child output: tunnel/Chrome diagnostics can include secrets.
  child.stdout.resume(); child.stderr.resume();
  child.outcome = new Promise(resolve => {
    child.once('error', () => resolve({ error: 'PROCESS_START_FAILED' }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return child;
}

export async function waitForHealth(child, signal, env = process.env) {
  const deadline = Date.now() + 30_000;
  const chromeDiscoveryGraceMs = Number(env.WINDOWS_COMPUTER_CHROME_DISCOVERY_GRACE_MS || '15000');
  let nativeReadyAt = null;
  while (!signal.aborted && Date.now() < deadline) {
    if (!child.pid || child.exitCode !== null) throw tunnelError('MCP_START_FAILED');
    try {
      const response = await fetch(`http://127.0.0.1:${httpPort(env)}/healthz`, { signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) });
      const health = await response.json();
      if (response.ok && health.ok && health.server === 'windows-computer-control' && health.pid === child.pid) {
        if (Number(health.chrome_devtools_tools || 0) > 0) return;
        nativeReadyAt ??= Date.now();
        if (Date.now() - nativeReadyAt >= chromeDiscoveryGraceMs) {
          return;
        }
      }
    } catch {}
    await pause(250, signal);
  }
  throw tunnelError('MCP_HEALTH_TIMEOUT');
}

async function main() {
  // Snapshot configuration and credentials once; changes require a restart.
  const config = await loadTunnelConfig();
  const keyNames = config.tunnels.map(entry => entry.apiKeyEnv);
  const userEnv = await readUserEnvironment(config.tunnels.filter(entry => entry.enabled).map(entry => entry.apiKeyEnv));
  const serverEnv = await readUserEnvironment([
    'WINDOWS_COMPUTER_CHROME_DEVTOOLS_COMMAND', 'WINDOWS_COMPUTER_CHROME_DEVTOOLS_ARGS',
    'WINDOWS_COMPUTER_VNC_URL', 'WINDOWS_COMPUTER_VNC_BROWSER_PATH',
    'WINDOWS_COMPUTER_HTTP_ALLOWED_HOSTS', 'WINDOWS_COMPUTER_PUBLIC_URL',
    'WINDOWS_COMPUTER_BEARER_TOKEN', 'WINDOWS_COMPUTER_OAUTH_CLIENT_ID',
    'WINDOWS_COMPUTER_OAUTH_CLIENT_SECRET', 'WINDOWS_COMPUTER_OAUTH_ADMIN_PASSWORD',
    'WINDOWS_COMPUTER_OAUTH_REDIRECT_URIS',
  ]);
  await startJobGuard();
  await log({ event: 'supervisor_starting', profiles: config.tunnels.filter(entry => entry.enabled).map(entry => entry.profile) });
  await supervise({ tunnels: config.tunnels, signal: stopping.signal, log, stopChild: terminateProcessTree,
    launchServer: () => launch(process.execPath, [SERVER_ENTRY], { ...process.env, ...serverEnv }), waitForServer: waitForHealth,
    launchTunnel: entry => {
      const invocation = tunnelInvocation(entry, { userEnv, keyNames });
      return launch(tunnelClientPath(), invocation.args, invocation.env);
    } });
  await logger.flush();
}

// Tests can import helpers without launching the production service.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(ROOT, 'runtime', 'supervisor.mjs')) {
  process.on('SIGINT', () => stopping.abort()); process.on('SIGTERM', () => stopping.abort());
  if (process.env.WINDOWS_COMPUTER_WATCH_PARENT === '1') {
    const watch = setInterval(() => { try { process.kill(parentPid, 0); } catch { clearInterval(watch); stopping.abort(); } }, 1000);
    watch.unref();
  }
  main().then(() => process.exit(0)).catch(async error => {
    await log({ event: 'supervisor_fatal', error: /^[A-Z_]+$/.test(error?.code || '') ? error.code : 'START_FAILED' }).catch(() => {});
    await logger.flush().catch(() => {});
    process.exit(1);
  });
}
