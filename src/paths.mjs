import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const IS_WINDOWS = process.platform === 'win32';
export const IS_LINUX = process.platform === 'linux';
export const DEFAULT_SHELL = IS_WINDOWS ? 'powershell' : 'bash';
export const SUPPORTED_SHELLS = ['powershell', 'cmd', 'bash', 'sh'];
export const GIT_EXECUTABLE = IS_WINDOWS ? 'git.exe' : 'git';

export const PROJECT_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const RUNTIME_DIR = path.join(PROJECT_ROOT, 'runtime');
export const OPS_DIR = path.join(PROJECT_ROOT, 'ops');
export const SKILLS_DIR = path.join(PROJECT_ROOT, 'skills');
export const FIXTURES_DIR = path.join(PROJECT_ROOT, 'fixtures');
export const SERVER_ENTRY = path.join(PROJECT_ROOT, 'src', 'server.mjs');

export function defaultDataDir(env = process.env) {
  if (env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, 'OpenAI', 'windows-computer-control');
  if (IS_WINDOWS) return path.join(os.tmpdir(), 'OpenAI', 'windows-computer-control');
  const base = env.XDG_DATA_HOME || path.join(env.HOME || os.homedir() || os.tmpdir(), '.local', 'share');
  return path.join(base, 'openai', 'windows-computer-control');
}

export function defaultHomeDir(env = process.env) {
  return env.USERPROFILE || env.HOME || os.homedir() || process.cwd();
}
