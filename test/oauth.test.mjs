import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FIXTURES_DIR, PROJECT_ROOT, SERVER_ENTRY } from '../src/paths.mjs';
import { loadAuthConfig } from '../src/core/oauth.mjs';

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function startServer(port, dir, extraEnv = {}) {
  let output = '';
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: PROJECT_ROOT,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      WINDOWS_COMPUTER_HTTP_PORT: String(port),
      WINDOWS_COMPUTER_AUDIT_DIR: dir,
      WINDOWS_COMPUTER_JOB_DIR: path.join(dir, 'jobs'),
      WINDOWS_COMPUTER_CHROME_TOOL_CACHE: path.join(dir, 'chrome-tools.json'),
      WINDOWS_COMPUTER_CHROME_DEVTOOLS_COMMAND: process.execPath,
      WINDOWS_COMPUTER_CHROME_DEVTOOLS_ARGS: JSON.stringify([path.join(FIXTURES_DIR, 'fake-chrome-devtools.mjs')]),
      ...extraEnv,
    },
  });
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (response.ok) {
        const health = await response.json();
        if (health.ok) return { child, health };
      }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  child.kill('SIGKILL');
  throw new Error(`Server did not start:\n${output}`);
}

async function stopServer(child) {
  if (child && child.exitCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM');
    await exited;
  }
}

test('loadAuthConfig enforces fail-closed rules for public URLs and partial OAuth settings', () => {
  assert.throws(() => loadAuthConfig({ WINDOWS_COMPUTER_PUBLIC_URL: 'https://mcp.example.com' }), /PUBLIC_AUTH_REQUIRED/);
  assert.throws(() => loadAuthConfig({ WINDOWS_COMPUTER_PUBLIC_URL: 'http://mcp.example.com', WINDOWS_COMPUTER_BEARER_TOKEN: 'secret' }), /must use https/);
  assert.throws(() => loadAuthConfig({
    WINDOWS_COMPUTER_PUBLIC_URL: 'https://mcp.example.com',
    WINDOWS_COMPUTER_OAUTH_CLIENT_ID: 'cid',
  }), /OAUTH_CONFIGURATION_INVALID/);
  const ok = loadAuthConfig({
    WINDOWS_COMPUTER_PUBLIC_URL: 'https://mcp.example.com/',
    WINDOWS_COMPUTER_OAUTH_CLIENT_ID: 'cid',
    WINDOWS_COMPUTER_OAUTH_CLIENT_SECRET: 'csec',
    WINDOWS_COMPUTER_OAUTH_ADMIN_PASSWORD: 'pass',
  });
  assert.equal(ok.publicUrl, 'https://mcp.example.com');
  assert.equal(ok.publicHost, 'mcp.example.com');
  assert.equal(ok.oauthEnabled, true);
});

test('Gemini Enterprise OAuth 2.0 flow (PKCE S256, Basic/Post client auth, refresh rotation, persistence) and Bearer auth work end-to-end', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mcp-oauth-test-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const publicUrl = 'https://mcp.example.com/wsl';
  const redirectUri = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-abcdef123456';
  const longState = 'S'.repeat(1400);
  const authEnv = {
    WINDOWS_COMPUTER_PUBLIC_URL: publicUrl,
    WINDOWS_COMPUTER_OAUTH_CLIENT_ID: 'gemini-client-1',
    WINDOWS_COMPUTER_OAUTH_CLIENT_SECRET: 'super-secret-client-value',
    WINDOWS_COMPUTER_OAUTH_ADMIN_PASSWORD: 'operator-passphrase-123',
    WINDOWS_COMPUTER_BEARER_TOKEN: 'static-bearer-token-xyz',
  };

  let running = await startServer(port, dir, authEnv);
  t.after(async () => {
    await stopServer(running.child);
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Discovery metadata (RFC 9728 + RFC 8414 with subpath)
  const resourceMeta = await (await fetch(`${base}/.well-known/oauth-protected-resource/wsl/mcp`)).json();
  assert.equal(resourceMeta.resource, `${publicUrl}/mcp`);
  assert.deepEqual(resourceMeta.authorization_servers, [publicUrl]);

  const authMeta = await (await fetch(`${base}/.well-known/oauth-authorization-server/wsl`)).json();
  assert.equal(authMeta.authorization_endpoint, `${publicUrl}/oauth/authorize`);
  assert.equal(authMeta.token_endpoint, `${publicUrl}/oauth/token`);
  assert.ok(authMeta.code_challenge_methods_supported.includes('S256'));

  // 2. Unauthenticated MCP calls fail closed with 401 + WWW-Authenticate
  const unauth = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get('www-authenticate') || '', /resource_metadata="https:\/\/mcp\.example\.com\/\.well-known\/oauth-protected-resource\/wsl\/mcp"/);

  // 3. Static Bearer token works
  const bearerRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer static-bearer-token-xyz',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  });
  assert.equal(bearerRes.status, 200);
  assert.match(await bearerRes.text(), /run_command/);

  // 4. Open redirect is rejected
  const badRedirect = await fetch(`${base}/oauth/authorize?response_type=code&client_id=gemini-client-1&redirect_uri=${encodeURIComponent('https://evil.example/cb')}`);
  assert.equal(badRedirect.status, 400);

  // 5. Full 3LO OAuth Authorization Code + PKCE S256 flow (including long Gemini state & subpath form action)
  const codeVerifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-verifier';
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const authUrl = `${base}/oauth/authorize?response_type=code&client_id=gemini-client-1&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent('mcp offline_access')}&resource=${encodeURIComponent(`${publicUrl}/mcp`)}&state=${longState}&code_challenge=${codeChallenge}&code_challenge_method=S256`;
  const authPageRes = await fetch(authUrl);
  assert.equal(authPageRes.status, 200);
  const html = await authPageRes.text();
  assert.match(html, /action="\/wsl\/oauth\/authorize"/);
  assert.match(authPageRes.headers.get('content-security-policy') || '', /form-action 'self'[^;]*https:\/\/oauth-redirect\.googleusercontent\.com/);
  const csrf = html.match(/name="csrf_token" value="([^"]+)"/)?.[1];
  assert.ok(csrf);

  // Wrong passphrase is rejected with 401
  const wrongPass = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      response_type: 'code',
      client_id: 'gemini-client-1',
      redirect_uri: redirectUri,
      scope: 'mcp offline_access',
      resource: `${publicUrl}/mcp`,
      state: longState,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      csrf_token: csrf,
      admin_password: 'wrong-password',
      decision: 'approve',
    }),
  });
  assert.equal(wrongPass.status, 401);
  const retryCsrf = (await wrongPass.text()).match(/name="csrf_token" value="([^"]+)"/)?.[1];
  assert.ok(retryCsrf);

  // Valid passphrase issues single-use authorization code
  const approved = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      response_type: 'code',
      client_id: 'gemini-client-1',
      redirect_uri: redirectUri,
      scope: 'mcp offline_access',
      resource: `${publicUrl}/mcp`,
      state: longState,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      csrf_token: retryCsrf,
      admin_password: 'operator-passphrase-123',
      decision: 'approve',
    }),
  });
  // Gemini's oauth-redirect.googleusercontent.com relay uses a 200 HTML meta-refresh page
  // so form-action CSP does not block Gemini's secondary cross-origin redirect.
  assert.equal(approved.status, 200);
  const approvedHtml = await approved.text();
  const rawRefreshHref = approvedHtml.match(/http-equiv="refresh" content="0;url=([^"]+)"/)?.[1];
  assert.ok(rawRefreshHref);
  const location = new URL(rawRefreshHref.replaceAll('&amp;', '&'));
  assert.equal(location.origin + location.pathname, redirectUri);
  assert.equal(location.searchParams.get('state'), longState);
  const code = location.searchParams.get('code');
  assert.ok(code);

  // Exchange authorization code using HTTP Basic Auth + PKCE code_verifier
  const basicAuth = Buffer.from('gemini-client-1:super-secret-client-value').toString('base64');
  const tokenRes = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${basicAuth}` },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }),
  });
  assert.equal(tokenRes.status, 200);
  const tokens = await tokenRes.json();
  assert.equal(tokens.token_type, 'Bearer');
  assert.ok(tokens.access_token && tokens.refresh_token);

  // Code replay must fail
  const replay = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${basicAuth}` },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }),
  });
  assert.equal(replay.status, 400);

  // OAuth token grants MCP access, and token store contains ONLY hashes (no plaintext tokens)
  const mcpRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${tokens.access_token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
  });
  assert.equal(mcpRes.status, 200);

  const persisted = await readFile(path.join(dir, 'oauth-tokens.json'), 'utf8');
  assert.equal(persisted.includes(tokens.access_token), false);
  assert.equal(persisted.includes(tokens.refresh_token), false);

  // 6. Refresh token rotation using client_secret_post AND survival across server restart
  await stopServer(running.child);
  running = await startServer(port, dir, authEnv);

  const refreshedRes = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: 'gemini-client-1',
      client_secret: 'super-secret-client-value',
      refresh_token: tokens.refresh_token,
    }),
  });
  assert.equal(refreshedRes.status, 200);
  const refreshed = await refreshedRes.json();
  assert.ok(refreshed.access_token && refreshed.refresh_token !== tokens.refresh_token);

  const afterRestartMcp = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${refreshed.access_token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }),
  });
  assert.equal(afterRestartMcp.status, 200);
});
