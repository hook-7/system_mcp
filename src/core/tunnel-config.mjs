import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PROJECT_ROOT } from '../paths.mjs';

export function tunnelError(code) { return Object.assign(new Error(code), { code }); }
export function httpPort(env = process.env) {
  const port = Number(env.WINDOWS_COMPUTER_HTTP_PORT || 8765);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw tunnelError('INVALID_MCP_PORT');
  return port;
}
export function configPath(env = process.env) {
  return path.resolve(env.WINDOWS_COMPUTER_TUNNELS_CONFIG || path.join(
    env.LOCALAPPDATA || PROJECT_ROOT, 'OpenAI', 'windows-computer-control', 'tunnels.json'));
}
export function legacyTunnel(env = process.env) {
  return { profile: env.WINDOWS_COMPUTER_TUNNEL_PROFILE || 'windows-computer-control',
    healthPort: 8766, apiKeyEnv: 'CONTROL_PLANE_API_KEY', enabled: true };
}

export function validateTunnelConfig(value, port = 8765) {
  if (!value || value.version !== 1 || !Array.isArray(value.tunnels)
      || Object.keys(value).some(key => !['version', 'tunnels'].includes(key))) throw tunnelError('INVALID_TUNNELS_CONFIG');
  const profiles = new Set(), ports = new Set();
  const tunnels = value.tunnels.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
        || Object.keys(entry).some(key => !['profile', 'healthPort', 'apiKeyEnv', 'organizationId', 'enabled'].includes(key))
        || typeof entry.profile !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(entry.profile)
        || !Number.isInteger(entry.healthPort) || entry.healthPort < 1 || entry.healthPort > 65535
        || entry.healthPort === port
        || (entry.apiKeyEnv !== undefined && (typeof entry.apiKeyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry.apiKeyEnv)))
        || (entry.organizationId !== undefined && (typeof entry.organizationId !== 'string' || !/^org-[A-Za-z0-9_-]+$/.test(entry.organizationId)))
        || (entry.enabled !== undefined && typeof entry.enabled !== 'boolean')) throw tunnelError('INVALID_TUNNEL_ENTRY');
    const name = entry.profile.toLowerCase();
    if (profiles.has(name)) throw tunnelError('DUPLICATE_TUNNEL_PROFILE');
    if (ports.has(entry.healthPort)) throw tunnelError('DUPLICATE_TUNNEL_PORT');
    profiles.add(name); ports.add(entry.healthPort);
    return { ...entry, apiKeyEnv: entry.apiKeyEnv ?? 'CONTROL_PLANE_API_KEY', enabled: entry.enabled ?? true };
  });
  return { version: 1, tunnels };
}

export async function loadTunnelConfig(env = process.env) {
  const file = configPath(env), port = httpPort(env);
  let content;
  try { content = await readFile(file, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw tunnelError('TUNNELS_CONFIG_UNREADABLE');
    if (env.WINDOWS_COMPUTER_TUNNELS_CONFIG) throw tunnelError('TUNNELS_CONFIG_MISSING');
    return { ...validateTunnelConfig({ version: 1, tunnels: [legacyTunnel(env)] }, port), file, legacy: true };
  }
  let value;
  try { value = JSON.parse(content.replace(/^\uFEFF/, '')); } catch { throw tunnelError('INVALID_TUNNELS_JSON'); }
  return { ...validateTunnelConfig(value, port), file, legacy: false };
}

export function upsertTunnel(config, options, port = 8765) {
  const previous = config.tunnels.find(entry => entry.profile.toLowerCase() === options.profile?.toLowerCase());
  let healthPort = options.healthPort ?? previous?.healthPort;
  if (healthPort === undefined) {
    const used = new Set([port, ...config.tunnels.map(entry => entry.healthPort)]);
    healthPort = 8766;
    while (used.has(healthPort) && healthPort <= 65535) healthPort++;
  }
  const entry = { ...previous, profile: previous?.profile ?? options.profile, healthPort,
    apiKeyEnv: options.apiKeyEnv ?? previous?.apiKeyEnv ?? 'CONTROL_PLANE_API_KEY', enabled: true };
  if (options.organizationId !== undefined) {
    if (options.organizationId === '') delete entry.organizationId;
    else entry.organizationId = options.organizationId;
  }
  return validateTunnelConfig({ version: 1, tunnels: previous
    ? config.tunnels.map(item => item === previous ? entry : item) : [...config.tunnels, entry] }, port);
}

export function changeTunnelState(config, profile, action, port = 8765) {
  if (typeof profile !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(profile)
      || !['enable', 'disable', 'remove'].includes(action)) throw tunnelError('INVALID_TUNNEL_CHANGE');
  const selected = config.tunnels.find(entry => entry.profile.toLowerCase() === profile.toLowerCase());
  if (!selected) throw tunnelError('TUNNEL_PROFILE_NOT_FOUND');
  const tunnels = action === 'remove'
    ? config.tunnels.filter(entry => entry !== selected)
    : config.tunnels.map(entry => entry === selected ? { ...entry, enabled: action === 'enable' } : entry);
  return validateTunnelConfig({ version: 1, tunnels }, port);
}
