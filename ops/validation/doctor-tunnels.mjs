import { loadTunnelConfig } from '../../src/core/tunnel-config.mjs';
import { capture, readUserEnvironment, tunnelClientPath, tunnelInvocation } from '../../src/core/tunnel-client.mjs';

const report = { ok: false, tunnels: [] };
try {
  const config = await loadTunnelConfig();
  const keyNames = config.tunnels.filter(entry => entry.enabled).map(entry => entry.apiKeyEnv);
  const userEnv = await readUserEnvironment(keyNames);
  for (const entry of config.tunnels.filter(entry => entry.enabled)) {
    const item = { profile: entry.profile, ok: false };
    try {
      const invocation = tunnelInvocation(entry, { userEnv, keyNames, mode: 'doctor' });
      const result = await capture(tunnelClientPath(), invocation.args, { env: invocation.env, timeoutMs: 60000 });
      item.ok = result.code === 0;
      if (!item.ok) item.error = 'TUNNEL_DOCTOR_FAILED';
    } catch (error) { item.error = /^[A-Z_]+$/.test(error?.code || '') ? error.code : 'TUNNEL_DOCTOR_FAILED'; }
    report.tunnels.push(item);
  }
  report.ok = report.tunnels.every(item => item.ok);
} catch (error) { report.error = /^[A-Z_]+$/.test(error?.code || '') ? error.code : 'TUNNEL_DOCTOR_FAILED'; }
console.log(JSON.stringify(report)); process.exitCode = report.ok ? 0 : 1;
