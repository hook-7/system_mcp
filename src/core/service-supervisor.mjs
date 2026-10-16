import { setMaxListeners } from 'node:events';

export function pause(ms, signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

async function outcomeOrAbort(child, signal) {
  if (signal.aborted) return;
  let abort;
  try {
    return await Promise.race([child.outcome, new Promise(resolve => {
      abort = () => resolve(); signal.addEventListener('abort', abort, { once: true });
    })]);
  } finally { signal.removeEventListener('abort', abort); }
}

// Launch callbacks are synchronous: cancellation cannot race an unregistered spawn.
export async function supervise({ tunnels, launchServer, launchTunnel, waitForServer, stopChild, signal,
  log = async () => {}, retryMs = 5000 }) {
  const record = async event => { try { await log(event); } catch {} };
  const errorCode = error => /^[A-Z_]+$/.test(error?.code || '') ? error.code : 'PROCESS_START_FAILED';
  while (!signal.aborted) {
    const generation = new AbortController();
    const cycleSignal = AbortSignal.any([signal, generation.signal]);
    setMaxListeners(Math.max(10, tunnels.length + 5), cycleSignal);
    const children = new Set(), stopping = new Map();
    const stop = child => {
      if (!stopping.has(child)) stopping.set(child, Promise.resolve().then(() => stopChild(child)));
      return stopping.get(child);
    };
    let workers = [];
    const worker = async entry => {
      while (!cycleSignal.aborted) {
        let child;
        try {
          child = launchTunnel(entry); children.add(child);
          await record({ component: 'tunnel', profile: entry.profile, event: 'starting', pid: child.pid });
          const result = await outcomeOrAbort(child, cycleSignal);
          if (result) await record({ component: 'tunnel', profile: entry.profile, event: 'exited', ...result });
        } catch (error) {
          await record({ component: 'tunnel', profile: entry.profile, event: 'error', error: errorCode(error) });
        } finally {
          if (child) { await stop(child); children.delete(child); stopping.delete(child); }
        }
        if (!cycleSignal.aborted) {
          await record({ component: 'tunnel', profile: entry.profile, event: 'retrying', delay_ms: retryMs });
          await pause(retryMs, cycleSignal);
        }
      }
    };
    try {
      const server = launchServer(); children.add(server);
      void server.outcome.then(() => generation.abort());
      await waitForServer(server, cycleSignal);
      if (!cycleSignal.aborted) {
        await record({ component: 'mcp', event: 'ready', pid: server.pid });
        workers = tunnels.filter(entry => entry.enabled).map(worker);
        const result = await outcomeOrAbort(server, signal);
        if (result) await record({ component: 'mcp', event: 'exited', ...result });
      }
    } catch (error) {
      if (!signal.aborted) await record({ component: 'mcp', event: 'error', error: errorCode(error) });
    } finally {
      generation.abort();
      await Promise.allSettled([...children].map(stop));
      await Promise.all(workers);
    }
    await pause(retryMs, signal);
  }
}
