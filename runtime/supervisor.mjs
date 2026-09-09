import { spawn } from 'node:child_process';
import path from 'node:path';
import { ROOT, startJobGuard, terminateProcessTree } from '../src/core/processes.mjs';
import { RotatingLog } from '../src/core/rotating-log.mjs';
import { SERVER_ENTRY } from '../src/paths.mjs';

const logDir = process.env.WINDOWS_COMPUTER_LOG_DIR || path.join(process.env.LOCALAPPDATA || ROOT, 'OpenAI', 'windows-computer-control');
const logger = new RotatingLog(path.join(logDir, 'service.log'));
const port = process.env.WINDOWS_COMPUTER_HTTP_PORT || '8765';
const healthUrl = `http://127.0.0.1:${port}/healthz`;
const chromeDiscoveryGraceMs = Number(process.env.WINDOWS_COMPUTER_CHROME_DISCOVERY_GRACE_MS || '15000');
const profile = process.env.WINDOWS_COMPUTER_TUNNEL_PROFILE || 'windows-computer-control';
const tunnelClient = process.env.TUNNEL_CLIENT_PATH || path.join(process.env.LOCALAPPDATA || '', 'OpenAI', 'tunnel-client', 'tunnel-client.exe');
const parentPid = process.ppid;
const stopping = new AbortController();
const children = new Set();
const log = message => logger.write(`${new Date().toISOString()} ${message}\n`);

function launch(executable, args, label) {
  const child = spawn(executable, args, { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  children.add(child);
  // Do not persist raw child output: tunnel/Chrome diagnostics can include secrets.
  child.stdout.resume(); child.stderr.resume();
  child.outcome = new Promise(resolve => {
    child.once('error', () => resolve({ label, error: 'PROCESS_START_FAILED' }));
    child.once('exit', (code, signal) => resolve({ label, code, signal }));
  });
  return child;
}

async function pause(ms) {
  if (stopping.signal.aborted) return;
  await new Promise(resolve => {
    const done = () => { clearTimeout(timer); stopping.signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    stopping.signal.addEventListener('abort', done, { once: true });
  });
}

async function waitForHealth(child) {
  const deadline = Date.now() + 30_000;
  let nativeReadyAt = null;
  while (!stopping.signal.aborted && Date.now() < deadline) {
    if (!child.pid || child.exitCode !== null) throw new Error('MCP_START_FAILED');
    try {
      const response = await fetch(healthUrl, { signal: AbortSignal.any([stopping.signal, AbortSignal.timeout(2000)]) });
      const health = await response.json();
      if (response.ok && health.ok && health.server === 'windows-computer-control' && health.pid === child.pid) {
        if (Number(health.chrome_devtools_tools || 0) > 0) return;
        nativeReadyAt ??= Date.now();
        if (Date.now() - nativeReadyAt >= chromeDiscoveryGraceMs) {
          await log('Chrome tool discovery grace expired; tunnel starting with native tools only').catch(() => {});
          return;
        }
      }
    } catch {}
    await pause(250);
  }
  throw new Error('MCP_HEALTH_TIMEOUT');
}

async function stopChildren() {
  await Promise.allSettled([...children].map(child => terminateProcessTree(child)));
  children.clear();
}

async function main() {
  await startJobGuard();
  await log('Supervisor starting');
  while (!stopping.signal.aborted) {
    try {
      if (!process.env.CONTROL_PLANE_API_KEY) throw new Error('RUNTIME_KEY_MISSING');
      const server = launch(process.execPath, [SERVER_ENTRY], 'mcp');
      await waitForHealth(server);
      if (stopping.signal.aborted) break;
      const tunnel = launch(tunnelClient, ['run', '--profile', profile], 'tunnel');
      await log('MCP ready; tunnel starting');
      const outcome = await Promise.race([server.outcome, tunnel.outcome]);
      await log(`Process stopped ${JSON.stringify(outcome)}`);
    } catch (error) {
      await log(`Supervisor error: ${/^[A-Z_]+$/.test(error.message) ? error.message : 'START_FAILED'}`).catch(() => {});
    } finally { await stopChildren(); }
    await pause(5000);
  }
  await logger.flush();
  process.exit(0);
}

async function shutdown() { if (stopping.signal.aborted) return; stopping.abort(); await stopChildren(); }
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
if (process.env.WINDOWS_COMPUTER_WATCH_PARENT === '1') {
  const watch = setInterval(() => { try { process.kill(parentPid, 0); } catch { clearInterval(watch); void shutdown(); } }, 1000);
  watch.unref();
}
main().catch(async () => { await log('Supervisor fatal').catch(() => {}); process.exit(1); });
