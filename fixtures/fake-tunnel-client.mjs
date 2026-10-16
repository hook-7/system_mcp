import http from 'node:http';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);
function option(name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : argv.find(value => value.startsWith(`${name}=`))?.slice(name.length + 1);
}
const profile = option('--profile');
const address = option('--health.listen-addr');
const target = option('--mcp.server-url').split(',')[0].replace(/^url=/, '');
const keyEnv = option('--control-plane.api-key').replace(/^env:/, '');
// Exercise process-tree cleanup with a harmless owned helper on the healthy tunnel.
const descendant = profile === 'beta' ? spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
  { windowsHide: true, stdio: 'ignore' }) : null;
const details = { profile, pid: process.pid, parentPid: process.ppid, target,
  organization: option('--control-plane.organization-id'), address, descendantPid: descendant?.pid,
  keyEnv, keyHash: createHash('sha256').update(process.env[keyEnv] || '').digest('hex'),
  leaked: ['ALPHA_KEY', 'BETA_KEY', 'OPENAI_API_KEY', 'CONTROL_PLANE_API_KEY', 'CONTROL_PLANE_TUNNEL_ID',
    'HEALTH_LISTEN_ADDR', 'MCP_SERVER_URL'].filter(key => key !== keyEnv && process.env[key]) };
const server = http.createServer(async (req, res) => {
  try {
    if (req.url === '/details') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(details)); }
    else if (req.url === '/healthz') res.end('live');
    else if (req.url === '/readyz') res.end('ready');
    else if (req.url === '/mcp') {
      let body = ''; for await (const chunk of req) body += chunk;
      const response = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body });
      res.writeHead(response.status, { 'content-type': response.headers.get('content-type') }); res.end(await response.text());
    } else { res.statusCode = 404; res.end(); }
  } catch { res.statusCode = 503; res.end(); }
});
server.on('error', () => process.exit(1));
server.listen(Number(address.split(':').at(-1)), '127.0.0.1');
