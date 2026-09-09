import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const RUNTIME_DIR = path.join(PROJECT_ROOT, 'runtime');
export const OPS_DIR = path.join(PROJECT_ROOT, 'ops');
export const SKILLS_DIR = path.join(PROJECT_ROOT, 'skills');
export const FIXTURES_DIR = path.join(PROJECT_ROOT, 'fixtures');
export const SERVER_ENTRY = path.join(PROJECT_ROOT, 'src', 'server.mjs');