import path from 'node:path';
import { loadTunnelConfig } from '../src/core/tunnel-config.mjs';
import { tunnelInvocation } from '../src/core/tunnel-client.mjs';
import { supervise } from '../src/core/service-supervisor.mjs';
import { startJobGuard, terminateProcessTree } from '../src/core/processes.mjs';
import { SERVER_ENTRY, FIXTURES_DIR } from '../src/paths.mjs';
import { launch, waitForHealth } from '../runtime/supervisor.mjs';

const stopping = new AbortController();
process.on('message', message => { if (message === 'stop') stopping.abort(); });
process.on('disconnect', () => stopping.abort());
const config = await loadTunnelConfig();
await startJobGuard();
await supervise({ tunnels: config.tunnels, signal: stopping.signal, stopChild: terminateProcessTree,
  launchServer: () => launch(process.execPath, [SERVER_ENTRY]), waitForServer: waitForHealth,
  launchTunnel: entry => {
    const invocation = tunnelInvocation(entry, { userEnv: { ALPHA_KEY: 'fresh-alpha' }, keyNames: ['ALPHA_KEY', 'BETA_KEY'] });
    return launch(process.execPath, [path.join(FIXTURES_DIR, 'fake-tunnel-client.mjs'), ...invocation.args], invocation.env);
  },
  log: async event => { process.send?.(event); } });
process.send?.({ event: 'stopped' }); process.exit(0);
