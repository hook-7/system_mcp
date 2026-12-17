import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import express from 'express';

const DEFAULT_REDIRECT_URIS = [
  'https://oauth-redirect.googleusercontent.com/r/',
  'https://vertexaisearch.cloud.google.com/oauth-redirect',
  'https://gemini.google.com/oauth/callback',
];
const CODE_TTL_MS = 120_000;
const CSRF_TTL_MS = 600_000;
const MAX_TOKENS = 64;
const RATE_WINDOW_MS = 5 * 60_000;
const RATE_MAX_FAILURES = 15;

function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function sha256Base64Url(value) {
  return createHash('sha256').update(String(value)).digest('base64url');
}

function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function normalizePublicUrl(raw, allowInsecure) {
  if (!raw) return null;
  let parsed;
  try { parsed = new URL(raw); } catch { throw new Error('WINDOWS_COMPUTER_PUBLIC_URL must be a valid URL.'); }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('WINDOWS_COMPUTER_PUBLIC_URL must not contain credentials, query, or hash.');
  }
  if (parsed.protocol !== 'https:' && !(allowInsecure && parsed.protocol === 'http:')) {
    throw new Error('WINDOWS_COMPUTER_PUBLIC_URL must use https://.');
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

function parseRedirectUris(raw) {
  const list = (raw ? raw.split(',') : DEFAULT_REDIRECT_URIS).map(v => v.trim()).filter(Boolean);
  return list.map(entry => {
    const parsed = new URL(entry);
    if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
      throw new Error(`Invalid redirect URI (must be https): ${entry}`);
    }
    return { origin: parsed.origin, pathname: parsed.pathname };
  });
}

function isAllowedRedirectUri(candidate, allowlist) {
  if (typeof candidate !== 'string' || !candidate) return false;
  let parsed;
  try { parsed = new URL(candidate); } catch { return false; }
  if (parsed.hash) return false;
  return allowlist.some(allowed => {
    if (parsed.origin !== allowed.origin) return false;
    if (allowed.pathname.endsWith('/')) return parsed.pathname.startsWith(allowed.pathname) && parsed.pathname.length > allowed.pathname.length;
    return parsed.pathname === allowed.pathname;
  });
}

function parseBasicAuth(header) {
  if (typeof header !== 'string' || !header.startsWith('Basic ')) return null;
  let decoded;
  try { decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8'); } catch { return null; }
  const sep = decoded.indexOf(':');
  if (sep < 0) return null;
  const decodeForm = value => {
    try { return decodeURIComponent(value.replaceAll('+', ' ')); } catch { return value; }
  };
  return { clientId: decodeForm(decoded.slice(0, sep)), clientSecret: decodeForm(decoded.slice(sep + 1)) };
}

export function loadAuthConfig(env = process.env, defaultStorePath = null) {
  const allowInsecure = env.WINDOWS_COMPUTER_ALLOW_INSECURE_PUBLIC_URL === '1';
  const publicUrl = normalizePublicUrl((env.WINDOWS_COMPUTER_PUBLIC_URL || '').trim(), allowInsecure);
  const bearerToken = (env.WINDOWS_COMPUTER_BEARER_TOKEN || '').trim() || null;
  const clientId = (env.WINDOWS_COMPUTER_OAUTH_CLIENT_ID || '').trim() || null;
  const clientSecret = (env.WINDOWS_COMPUTER_OAUTH_CLIENT_SECRET || '').trim() || null;
  const adminPassword = (env.WINDOWS_COMPUTER_OAUTH_ADMIN_PASSWORD || '').trim() || null;

  const hasAnyOAuth = Boolean(clientId || clientSecret || adminPassword);
  if (hasAnyOAuth && !(clientId && clientSecret && adminPassword && publicUrl)) {
    throw new Error('OAUTH_CONFIGURATION_INVALID: OAuth requires WINDOWS_COMPUTER_PUBLIC_URL, WINDOWS_COMPUTER_OAUTH_CLIENT_ID, WINDOWS_COMPUTER_OAUTH_CLIENT_SECRET, and WINDOWS_COMPUTER_OAUTH_ADMIN_PASSWORD.');
  }
  const oauthEnabled = hasAnyOAuth;
  const authEnabled = Boolean(bearerToken || oauthEnabled);
  if (publicUrl && !authEnabled) {
    throw new Error('PUBLIC_AUTH_REQUIRED: WINDOWS_COMPUTER_PUBLIC_URL cannot be configured without OAuth or Bearer token authentication.');
  }

  const redirectUris = oauthEnabled ? parseRedirectUris(env.WINDOWS_COMPUTER_OAUTH_REDIRECT_URIS) : [];
  const accessTtlSec = Math.max(60, Math.min(86400, Number(env.WINDOWS_COMPUTER_OAUTH_ACCESS_TTL_SEC || 3600)));
  const refreshTtlSec = Math.max(3600, Math.min(365 * 86400, Number(env.WINDOWS_COMPUTER_OAUTH_REFRESH_TTL_SEC || 30 * 86400)));
  const storePath = env.WINDOWS_COMPUTER_OAUTH_STORE || defaultStorePath;

  const parsedPublic = publicUrl ? new URL(publicUrl) : null;
  const publicOrigin = parsedPublic ? parsedPublic.origin : null;
  const publicBasePath = parsedPublic ? parsedPublic.pathname.replace(/\/+$/, '') : '';

  return {
    enabled: authEnabled,
    oauthEnabled,
    bearerEnabled: Boolean(bearerToken),
    publicUrl,
    publicOrigin,
    publicBasePath,
    publicHost: parsedPublic ? parsedPublic.hostname : null,
    bearerToken,
    clientId,
    clientSecret,
    adminPassword,
    redirectUris,
    accessTtlSec,
    refreshTtlSec,
    storePath,
  };
}

export class AuthManager {
  constructor(config) {
    this.config = config;
    this.accessTokens = new Map();
    this.refreshTokens = new Map();
    this.authCodes = new Map();
    this.csrfTokens = new Map();
    this.failures = new Map();
    this.persistTail = Promise.resolve();
  }

  get state() {
    return {
      enabled: this.config.enabled,
      oauth_enabled: this.config.oauthEnabled,
      bearer_enabled: this.config.bearerEnabled,
      public_url: this.config.publicUrl,
      active_access_tokens: this.accessTokens.size,
      active_refresh_tokens: this.refreshTokens.size,
    };
  }

  async init() {
    if (!this.config.oauthEnabled || !this.config.storePath) return;
    try {
      const raw = await readFile(this.config.storePath, 'utf8');
      const data = JSON.parse(raw);
      const now = Date.now();
      for (const item of data.access_tokens || []) {
        if (item?.hash && item.expires_at > now) this.accessTokens.set(item.hash, item);
      }
      for (const item of data.refresh_tokens || []) {
        if (item?.hash && item.expires_at > now) this.refreshTokens.set(item.hash, item);
      }
      this.prune();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  prune() {
    const now = Date.now();
    for (const [key, value] of this.accessTokens.entries()) if (value.expires_at <= now) this.accessTokens.delete(key);
    for (const [key, value] of this.refreshTokens.entries()) if (value.expires_at <= now) this.refreshTokens.delete(key);
    for (const [key, value] of this.authCodes.entries()) if (value.expires_at <= now) this.authCodes.delete(key);
    for (const [key, value] of this.csrfTokens.entries()) if (value.expires_at <= now) this.csrfTokens.delete(key);
    while (this.accessTokens.size > MAX_TOKENS) this.accessTokens.delete(this.accessTokens.keys().next().value);
    while (this.refreshTokens.size > MAX_TOKENS) this.refreshTokens.delete(this.refreshTokens.keys().next().value);
  }

  persist() {
    if (!this.config.oauthEnabled || !this.config.storePath) return Promise.resolve();
    this.prune();
    const payload = JSON.stringify({
      version: 1,
      access_tokens: [...this.accessTokens.values()],
      refresh_tokens: [...this.refreshTokens.values()],
    }, null, 2) + '\n';
    const file = this.config.storePath;
    const operation = this.persistTail.catch(() => {}).then(async () => {
      await mkdir(path.dirname(file), { recursive: true });
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, payload, { encoding: 'utf8', mode: 0o600 });
        await chmod(temp, 0o600).catch(() => {});
        await rename(temp, file);
      } finally {
        await rm(temp, { force: true }).catch(() => {});
      }
    });
    this.persistTail = operation;
    return operation;
  }

  checkRateLimit(key) {
    const now = Date.now();
    const recent = (this.failures.get(key) || []).filter(ts => now - ts < RATE_WINDOW_MS);
    if (recent.length) this.failures.set(key, recent);
    else this.failures.delete(key);
    return recent.length < RATE_MAX_FAILURES;
  }

  recordFailure(key) {
    const now = Date.now();
    const recent = (this.failures.get(key) || []).filter(ts => now - ts < RATE_WINDOW_MS);
    recent.push(now);
    this.failures.set(key, recent);
  }

  verifyBearer(header) {
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
    const token = header.slice(7).trim();
    if (!token) return null;
    if (this.config.bearerToken && safeEqual(token, this.config.bearerToken)) {
      return { mode: 'bearer', subject: 'static-bearer' };
    }
    if (this.config.oauthEnabled) {
      const hash = sha256Hex(token);
      const record = this.accessTokens.get(hash);
      if (record && record.expires_at > Date.now()) {
        return { mode: 'oauth', subject: record.client_id, scope: record.scope };
      }
      if (record) this.accessTokens.delete(hash);
    }
    return null;
  }

  middleware() {
    return (req, res, next) => {
      if (!this.config.enabled) return next();
      const verified = this.verifyBearer(req.headers.authorization);
      if (verified) {
        req.mcpAuth = verified;
        return next();
      }
      const resourceMetadataUrl = `${this.config.publicOrigin}/.well-known/oauth-protected-resource${this.config.publicBasePath}/mcp`;
      const wwwAuth = this.config.oauthEnabled
        ? `Bearer realm="mcp", resource_metadata="${resourceMetadataUrl}"`
        : 'Bearer realm="mcp"';
      res.setHeader('WWW-Authenticate', wwwAuth);
      res.status(401).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: valid Bearer token required.' },
        id: null,
      });
    };
  }

  issueTokens(clientId, scope) {
    this.prune();
    const now = Date.now();
    const accessToken = randomToken(32);
    const refreshToken = randomToken(32);
    const accessRecord = {
      hash: sha256Hex(accessToken),
      client_id: clientId,
      scope,
      issued_at: now,
      expires_at: now + this.config.accessTtlSec * 1000,
    };
    const refreshRecord = {
      hash: sha256Hex(refreshToken),
      client_id: clientId,
      scope,
      issued_at: now,
      expires_at: now + this.config.refreshTtlSec * 1000,
    };
    this.accessTokens.set(accessRecord.hash, accessRecord);
    this.refreshTokens.set(refreshRecord.hash, refreshRecord);
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: this.config.accessTtlSec,
      refresh_token: refreshToken,
      scope,
    };
  }

  mount(app) {
    if (!this.config.oauthEnabled) return;
    const { publicUrl, publicBasePath, clientId, clientSecret, adminPassword, redirectUris } = this.config;
    const formParser = express.urlencoded({ extended: false, limit: '64kb' });

    const protectedResourceDoc = {
      resource: `${publicUrl}/mcp`,
      authorization_servers: [publicUrl],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp', 'offline_access'],
    };
    const authServerDoc = {
      issuer: publicUrl,
      authorization_endpoint: `${publicUrl}/oauth/authorize`,
      token_endpoint: `${publicUrl}/oauth/token`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['mcp', 'offline_access'],
    };

    const protectedPaths = new Set([
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
      `/.well-known/oauth-protected-resource${publicBasePath}`,
      `/.well-known/oauth-protected-resource${publicBasePath}/mcp`,
    ]);
    for (const route of protectedPaths) {
      app.get(route, (_req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json(protectedResourceDoc);
      });
    }
    const authServerPaths = new Set([
      '/.well-known/oauth-authorization-server',
      '/.well-known/openid-configuration',
      `/.well-known/oauth-authorization-server${publicBasePath}`,
      `/.well-known/openid-configuration${publicBasePath}`,
    ]);
    for (const route of authServerPaths) {
      app.get(route, (_req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json(authServerDoc);
      });
    }

    const renderAuthorizePage = (params, csrf, errorMessage = '') => {
      const hidden = Object.entries(params)
        .filter(([, value]) => value !== undefined && value !== '')
        .map(([key, value]) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`)
        .join('\n');
      return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize MCP Access</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 16px; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; max-width: 440px; width: 100%; padding: 24px; box-shadow: 0 12px 32px rgba(0,0,0,.35); }
  h1 { margin: 0 0 8px; font-size: 20px; }
  p { margin: 0 0 16px; color: #94a3b8; font-size: 14px; line-height: 1.5; }
  .meta { background: #0f172a; border-radius: 8px; padding: 12px; font-size: 13px; margin-bottom: 16px; word-break: break-all; }
  .meta div { margin: 4px 0; }
  label { display: block; font-size: 13px; margin-bottom: 6px; color: #cbd5e1; }
  input[type=password] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 14px; margin-bottom: 16px; }
  .error { background: #7f1d1d; color: #fecaca; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; }
  .actions { display: flex; gap: 10px; }
  button { flex: 1; padding: 10px 14px; border: 0; border-radius: 8px; font-weight: 600; cursor: pointer; font-size: 14px; }
  .approve { background: #2563eb; color: #fff; }
  .deny { background: #334155; color: #e2e8f0; }
</style>
</head>
<body>
  <form class="card" method="POST" action="${escapeHtml(publicBasePath)}/oauth/authorize">
    <h1>Authorize MCP Connector</h1>
    <p>An application is requesting access to your local MCP server (shell commands, file editing, Git, browser).</p>
    <div class="meta">
      <div><strong>Client ID:</strong> ${escapeHtml(params.client_id)}</div>
      <div><strong>Redirect:</strong> ${escapeHtml(params.redirect_uri)}</div>
      <div><strong>Scope:</strong> ${escapeHtml(params.scope || 'mcp')}</div>
    </div>
    ${errorMessage ? `<div class="error">${escapeHtml(errorMessage)}</div>` : ''}
    ${hidden}
    <input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}">
    <label for="admin_password">Operator Passphrase</label>
    <input id="admin_password" name="admin_password" type="password" autocomplete="current-password" required autofocus>
    <div class="actions">
      <button type="submit" name="decision" value="approve" class="approve">Approve</button>
      <button type="submit" name="decision" value="deny" class="deny" formnovalidate>Deny</button>
    </div>
  </form>
</body>
</html>`;
    };

    // Browsers enforce form-action on the redirect that follows a form POST, so the
    // allowlisted OAuth redirect origins must be permitted or the final 302 is blocked.
    const formActionOrigins = [...new Set(redirectUris.map(entry => entry.origin))].join(' ');
    const setHtmlSecurityHeaders = res => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${formActionOrigins}`);
    };

    const redirectOAuthClient = (res, target) => {
      // Gemini's OAuth relay performs a second cross-origin redirect back to the
      // Gemini app. A 302 directly from this form POST keeps the browser's
      // form-action CSP in force for that whole redirect chain, so use a top-level
      // navigation page for Gemini's relay callback only.
      if (target.hostname === 'oauth-redirect.googleusercontent.com') {
        const href = escapeHtml(target.href);
        return res.status(200).type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="0;url=${href}"><title>Continue to Gemini</title></head>
<body><p>Authorization complete. <a href="${href}">Continue to Gemini</a>.</p></body></html>`);
      }
      return res.redirect(302, target.href);
    };

    const validateAuthorizeParams = raw => {
      const responseType = String(raw.response_type || '');
      const incomingClientId = String(raw.client_id || '');
      const redirectUri = String(raw.redirect_uri || '');
      const scope = String(raw.scope || 'mcp').slice(0, 256);
      const state = raw.state !== undefined ? String(raw.state).slice(0, 8192) : '';
      const resource = raw.resource !== undefined ? String(raw.resource).slice(0, 512) : '';
      const codeChallenge = raw.code_challenge !== undefined ? String(raw.code_challenge).slice(0, 256) : '';
      const codeChallengeMethod = raw.code_challenge_method !== undefined ? String(raw.code_challenge_method) : '';
      if (!safeEqual(incomingClientId, clientId)) return { error: 'invalid_client', status: 400 };
      if (!isAllowedRedirectUri(redirectUri, redirectUris)) return { error: 'invalid_redirect_uri', status: 400 };
      if (responseType !== 'code') return { error: 'unsupported_response_type', redirectUri, state };
      if (codeChallenge && codeChallengeMethod && codeChallengeMethod !== 'S256') {
        return { error: 'invalid_request', redirectUri, state };
      }
      return {
        ok: true,
        params: {
          response_type: responseType,
          client_id: incomingClientId,
          redirect_uri: redirectUri,
          scope,
          state,
          resource,
          code_challenge: codeChallenge,
          code_challenge_method: codeChallenge ? (codeChallengeMethod || 'S256') : '',
        },
      };
    };

    app.get('/oauth/authorize', (req, res) => {
      setHtmlSecurityHeaders(res);
      const validated = validateAuthorizeParams(req.query || {});
      if (!validated.ok) {
        if (validated.redirectUri) {
          const target = new URL(validated.redirectUri);
          target.searchParams.set('error', validated.error);
          if (validated.state) target.searchParams.set('state', validated.state);
          return redirectOAuthClient(res, target);
        }
        return res.status(validated.status || 400).json({ error: validated.error });
      }
      this.prune();
      const csrf = randomToken(24);
      this.csrfTokens.set(csrf, { expires_at: Date.now() + CSRF_TTL_MS });
      res.status(200).type('html').send(renderAuthorizePage(validated.params, csrf));
    });

    app.post('/oauth/authorize', formParser, (req, res) => {
      setHtmlSecurityHeaders(res);
      const body = req.body || {};
      const validated = validateAuthorizeParams(body);
      if (!validated.ok) {
        return res.status(validated.status || 400).json({ error: validated.error });
      }
      const { params } = validated;
      const csrf = String(body.csrf_token || '');
      const csrfEntry = this.csrfTokens.get(csrf);
      this.csrfTokens.delete(csrf);
      if (!csrfEntry || csrfEntry.expires_at <= Date.now()) {
        const nextCsrf = randomToken(24);
        this.csrfTokens.set(nextCsrf, { expires_at: Date.now() + CSRF_TTL_MS });
        return res.status(400).type('html').send(renderAuthorizePage(params, nextCsrf, 'Session expired. Please submit again.'));
      }

      if (body.decision === 'deny') {
        const target = new URL(params.redirect_uri);
        target.searchParams.set('error', 'access_denied');
        if (params.state) target.searchParams.set('state', params.state);
        return redirectOAuthClient(res, target);
      }

      const rateKey = `authorize:${req.socket.remoteAddress || 'local'}`;
      if (!this.checkRateLimit(rateKey)) {
        return res.status(429).json({ error: 'too_many_requests' });
      }

      if (!safeEqual(String(body.admin_password || ''), adminPassword)) {
        this.recordFailure(rateKey);
        const nextCsrf = randomToken(24);
        this.csrfTokens.set(nextCsrf, { expires_at: Date.now() + CSRF_TTL_MS });
        return res.status(401).type('html').send(renderAuthorizePage(params, nextCsrf, 'Invalid operator passphrase.'));
      }

      this.prune();
      const code = randomToken(32);
      this.authCodes.set(sha256Hex(code), {
        client_id: params.client_id,
        redirect_uri: params.redirect_uri,
        scope: params.scope,
        code_challenge: params.code_challenge || null,
        expires_at: Date.now() + CODE_TTL_MS,
      });

      const target = new URL(params.redirect_uri);
      target.searchParams.set('code', code);
      if (params.state) target.searchParams.set('state', params.state);
      return redirectOAuthClient(res, target);
    });

    app.post('/oauth/token', formParser, async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      const rateKey = `token:${req.socket.remoteAddress || 'local'}`;
      if (!this.checkRateLimit(rateKey)) {
        return res.status(429).json({ error: 'too_many_requests' });
      }

      const body = req.body || {};
      const basic = parseBasicAuth(req.headers.authorization);
      const incomingClientId = basic ? basic.clientId : String(body.client_id || '');
      const incomingClientSecret = basic ? basic.clientSecret : String(body.client_secret || '');
      if (!safeEqual(incomingClientId, clientId) || !safeEqual(incomingClientSecret, clientSecret)) {
        this.recordFailure(rateKey);
        res.setHeader('WWW-Authenticate', 'Basic realm="oauth-token"');
        return res.status(401).json({ error: 'invalid_client' });
      }

      const grantType = String(body.grant_type || '');
      if (grantType === 'authorization_code') {
        const code = String(body.code || '');
        const redirectUri = String(body.redirect_uri || '');
        const codeHash = sha256Hex(code);
        const record = this.authCodes.get(codeHash);
        this.authCodes.delete(codeHash);
        if (!record || record.expires_at <= Date.now()
            || !safeEqual(record.client_id, incomingClientId)
            || !safeEqual(record.redirect_uri, redirectUri)) {
          this.recordFailure(rateKey);
          return res.status(400).json({ error: 'invalid_grant' });
        }
        if (record.code_challenge) {
          const verifier = String(body.code_verifier || '');
          if (!verifier || !safeEqual(sha256Base64Url(verifier), record.code_challenge)) {
            this.recordFailure(rateKey);
            return res.status(400).json({ error: 'invalid_grant' });
          }
        }
        const issued = this.issueTokens(record.client_id, record.scope);
        await this.persist();
        return res.status(200).json(issued);
      }

      if (grantType === 'refresh_token') {
        const refreshToken = String(body.refresh_token || '');
        const hash = sha256Hex(refreshToken);
        const record = this.refreshTokens.get(hash);
        if (!record || record.expires_at <= Date.now() || !safeEqual(record.client_id, incomingClientId)) {
          this.recordFailure(rateKey);
          return res.status(400).json({ error: 'invalid_grant' });
        }
        this.refreshTokens.delete(hash);
        const issued = this.issueTokens(record.client_id, record.scope);
        await this.persist();
        return res.status(200).json(issued);
      }

      return res.status(400).json({ error: 'unsupported_grant_type' });
    });
  }
}
