import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { powershell, psArgs, terminateProcessTree } from './processes.mjs';
import { IS_WINDOWS, RUNTIME_DIR, defaultDataDir } from '../paths.mjs';
import { httpPort, tunnelError } from './tunnel-config.mjs';

export function tunnelClientPath(env = process.env) {
  if (env.TUNNEL_CLIENT_PATH) return env.TUNNEL_CLIENT_PATH;
  if (IS_WINDOWS) return path.join(env.LOCALAPPDATA || '', 'OpenAI', 'tunnel-client', 'tunnel-client.exe');
  const home = env.HOME || os.homedir() || '';
  const candidates = [
    path.join(home, '.local', 'bin', 'tunnel-client'),
    path.join(defaultDataDir(env), '..', 'tunnel-client', 'tunnel-client'),
    '/usr/local/bin/tunnel-client',
    '/usr/bin/tunnel-client',
  ];
  return candidates.find(candidate => existsSync(candidate)) || 'tunnel-client';
}
export function profileDirectory(env = process.env) {
  // Go's os.UserConfigDir uses APPDATA on Windows (not ~/.config).
  return path.resolve(env.TUNNEL_CLIENT_PROFILE_DIR || path.join(
    process.platform === 'win32' ? env.APPDATA : (env.XDG_CONFIG_HOME || path.join(env.HOME || '', '.config')), 'tunnel-client'));
}

// Output is private to the caller. Never attach it (or child stderr) to errors.
export async function capture(executable, args, { env = process.env, input, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const detached = !IS_WINDOWS;
    const child = spawn(executable, args, { env, detached, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    if (detached && child.pid) child._pgid = child.pid;
    let stdout = '', failed = false;
    const fail = code => {
      if (failed) return;
      failed = true;
      void terminateProcessTree(child).then(() => reject(tunnelError(code)));
    };
    const timer = setTimeout(() => fail('TUNNEL_COMMAND_TIMEOUT'), timeoutMs);
    child.stdin.on('error', () => {}); child.stdin.end(input);
    child.stderr.resume(); child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (stdout.length + chunk.length > 1024 * 1024) fail('TUNNEL_COMMAND_OUTPUT_LIMIT');
      else stdout += chunk;
    });
    child.once('error', () => { clearTimeout(timer); fail('TUNNEL_COMMAND_START_FAILED'); });
    child.once('close', code => { clearTimeout(timer); if (!failed) resolve({ code, stdout }); });
  });
}

function parseEnvFile(text) {
  const values = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) values[key] = value;
  }
  return values;
}

export async function readUserEnvironment(names, env = process.env) {
  if (!names.length) return {};
  if (process.platform !== 'win32') {
    const envFile = env.WINDOWS_COMPUTER_ENV_FILE || path.join(defaultDataDir(env), 'env');
    let text;
    try { text = await readFile(envFile, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw tunnelError('USER_ENVIRONMENT_READ_FAILED'); }
    const parsed = parseEnvFile(text);
    const result = {};
    for (const name of new Set(names)) {
      if (typeof parsed[name] === 'string' && parsed[name].trim()) result[name] = parsed[name];
    }
    return result;
  }
  const result = await capture(powershell, [...psArgs, '-File', path.join(RUNTIME_DIR, 'read-user-env.ps1')],
    { input: JSON.stringify([...new Set(names)]) });
  if (result.code !== 0) throw tunnelError('USER_ENVIRONMENT_READ_FAILED');
  try { return JSON.parse(result.stdout.replace(/^\uFEFF/, '')); }
  catch { throw tunnelError('USER_ENVIRONMENT_READ_FAILED'); }
}

export function cleanTunnelEnvironment(env, keyNames = []) {
  const secretNames = new Set(['OPENAI_API_KEY', ...keyNames].map(key => key.toUpperCase()));
  return Object.fromEntries(Object.entries(env).filter(([key]) => {
    const name = key.toUpperCase();
    return !secretNames.has(name) && !/^(CONTROL_PLANE_|HEALTH_|MCP_|HARPOON_|CLOUDFLARED_|ADMIN_UI_|LOG_)/.test(name)
      && !/^(TUNNEL_CLIENT_(CONFIG|PROFILE|PROFILE_FILE|PROFILE_DIR)|ALLOW_REMOTE_UI|OPEN_WEB_UI)$/.test(name);
  }));
}

export function tunnelInvocation(entry, { env = process.env, userEnv = {}, keyNames = [], mode = 'run', profileFile } = {}) {
  const lookup = (source, name) => Object.entries(source).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1];
  const userKey = lookup(userEnv, entry.apiKeyEnv), inheritedKey = lookup(env, entry.apiKeyEnv);
  const key = typeof userKey === 'string' && userKey.trim() ? userKey : inheritedKey;
  if (typeof key !== 'string' || !key.trim()) throw tunnelError('RUNTIME_KEY_MISSING');
  const childEnv = cleanTunnelEnvironment(env, [...keyNames, entry.apiKeyEnv]);
  childEnv[entry.apiKeyEnv] = key;
  const args = [mode, ...(profileFile ? ['--profile-file', profileFile] : ['--profile', entry.profile, '--profile-dir', profileDirectory(env)]),
    '--control-plane.api-key', `env:${entry.apiKeyEnv}`,
    `--control-plane.organization-id=${entry.organizationId || ''}`,
    '--mcp.server-url', `url=http://127.0.0.1:${httpPort(env)}/mcp,channel=main`,
    '--health.listen-addr', `127.0.0.1:${mode === 'doctor' ? 0 : entry.healthPort}`,
    '--health.unix-socket=', '--health.url-file=', '--pid.file=',
    '--allow-remote-ui=false', '--open-web-ui=false', '--log.level=warn', '--log.http-raw-unsafe=false'];
  if (mode === 'doctor') args.push('--json');
  return { args, env: childEnv };
}
