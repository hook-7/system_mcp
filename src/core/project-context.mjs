import { spawn } from 'node:child_process';
import { access, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { failure } from './task-queue.mjs';

async function capture(executable, argv, cwd, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, argv, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', bytes = 0, truncated = false;
    const collect = (chunk, target) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxBytes) { truncated = true; return; }
      if (target === 'out') stdout += chunk; else stderr += chunk;
    };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => collect(chunk, 'out')); child.stderr.on('data', chunk => collect(chunk, 'err'));
    child.once('error', () => reject(failure('PROCESS_START_FAILED')));
    child.once('close', code => resolve({ code, stdout, stderr, truncated }));
  });
}
async function git(cwd, args, { allowFailure = false, maxBytes } = {}) {
  const result = await capture('git.exe', ['-c', 'core.quotepath=false', '-C', cwd, ...args], cwd, maxBytes);
  if (result.code !== 0 && !allowFailure) throw failure('GIT_FAILED');
  return result;
}
async function exists(file) { try { await access(file); return true; } catch { return false; } }

export async function findGitRoot(cwd) {
  const current = path.resolve(cwd || process.env.USERPROFILE || process.cwd());
  const result = await git(current, ['rev-parse', '--show-toplevel'], { allowFailure: true });
  return result.code === 0 ? path.resolve(result.stdout.trim()) : null;
}

export async function gitStatus(args = {}) {
  const cwd = path.resolve(args.cwd || process.env.USERPROFILE || process.cwd());
  const root = await findGitRoot(cwd);
  if (!root) return { root: null, is_git: false, branch: null, upstream: null, head: null, clean: true, changes: [] };
  const [statusResult, headResult, upstreamResult, branchResult] = await Promise.all([
    git(root, ['status', '--porcelain=v1', '-z']),
    git(root, ['rev-parse', 'HEAD'], { allowFailure: true }),
    git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { allowFailure: true }),
    git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFailure: true }),
  ]);
  if (statusResult.truncated) throw failure('GIT_STATUS_TOO_LARGE');
  const lines = statusResult.stdout.split('\0').filter(Boolean);
  const branch = branchResult.code === 0 ? branchResult.stdout.trim() : null;
  const changes = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const index = line.slice(0, 1), worktree = line.slice(1, 2), raw = line.slice(3);
    const original = /[RC]/.test(index + worktree) ? lines[++i] : null;
    changes.push({ index, worktree, path: raw, original_path: original });
  }
  return { root, is_git: true, branch, upstream: upstreamResult.code === 0 ? upstreamResult.stdout.trim() : null,
    head: headResult.code === 0 ? headResult.stdout.trim() : null, clean: changes.length === 0, changes };
}

async function applicableAgentRules(root, cwd) {
  const result = [];
  const base = root || path.resolve(cwd);
  const target = path.resolve(cwd);
  const relative = path.relative(base, target);
  const parts = relative && !relative.startsWith('..') ? relative.split(path.sep).filter(Boolean) : [];
  const directories = [base];
  let current = base;
  for (const part of parts) { current = path.join(current, part); directories.push(current); }
  for (const directory of directories) {
    const file = path.join(directory, 'AGENTS.md');
    if (!(await exists(file))) continue;
    const text = await readFile(file, 'utf8');
    result.push({ path: file, directory, text: text.slice(0, 32768), truncated: text.length > 32768 });
  }
  return result;
}

async function buildEntrypoints(root) {
  if (!root) return [];
  const entries = [];
  const packageFile = path.join(root, 'package.json');
  if (await exists(packageFile)) {
    try {
      const pkg = JSON.parse((await readFile(packageFile, 'utf8')).replace(/^\uFEFF/, ''));
      for (const [name, command] of Object.entries(pkg.scripts || {})) {
        if (/^(test|build|lint|check|typecheck|type-check|verify|validate)(:|$)/i.test(name)) entries.push({ kind: name, command: `npm run ${name}`, source: packageFile, declared: command });
      }
    } catch {}
  }
  const makefile = path.join(root, 'Makefile');
  if (await exists(makefile)) {
    const text = await readFile(makefile, 'utf8');
    for (const match of text.matchAll(/^([A-Za-z0-9_.-]+):(?:\s|$)/gm)) if (/test|build|lint|check|verify/i.test(match[1])) entries.push({ kind: match[1], command: `make ${match[1]}`, source: makefile, declared: true });
  }
  const cargo = path.join(root, 'Cargo.toml');
  if (await exists(cargo)) entries.push({ kind: 'build', command: 'cargo build', source: cargo, declared: false }, { kind: 'test', command: 'cargo test', source: cargo, declared: false });
  const pyproject = path.join(root, 'pyproject.toml');
  if (await exists(pyproject)) {
    const text = await readFile(pyproject, 'utf8');
    if (/\[tool\.pytest/i.test(text)) entries.push({ kind: 'test', command: 'pytest', source: pyproject, declared: true });
    if (/\[tool\.ruff/i.test(text)) entries.push({ kind: 'lint', command: 'ruff check .', source: pyproject, declared: true });
  }
  const names = await readdir(root).catch(() => []);
  const solution = names.find(name => /\.sln$/i.test(name));
  if (solution) entries.push({ kind: 'build', command: `dotnet build ${solution}`, source: path.join(root, solution), declared: false }, { kind: 'test', command: `dotnet test ${solution}`, source: path.join(root, solution), declared: false });
  return entries;
}

export async function projectContext(args = {}) {
  const cwd = path.resolve(args.cwd || process.env.USERPROFILE || process.cwd());
  const status = await gitStatus({ cwd });
  const root = status.root || cwd;
  return { cwd, root, git: status, agents: await applicableAgentRules(status.root, cwd), entrypoints: await buildEntrypoints(root) };
}

export async function gitDiff(args = {}) {
  const cwd = path.resolve(args.cwd || process.env.USERPROFILE || process.cwd());
  const root = await findGitRoot(cwd);
  if (!root) throw failure('NOT_A_GIT_REPOSITORY');
  const argv = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', `--unified=${Math.max(0, Math.min(args.context_lines ?? 3, 20))}`];
  if (args.staged) argv.push('--cached');
  if (args.pathspec?.length) argv.push('--', ...args.pathspec);
  const result = await git(root, argv, { maxBytes: 12 * 1024 * 1024 });
  const lines = result.stdout.replace(/\r/g, '').split('\n');
  const offset = args.cursor ? Number(args.cursor) : 0;
  if (!Number.isInteger(offset) || offset < 0) throw failure('INVALID_CURSOR');
  const pageSize = Math.max(20, Math.min(args.page_size_lines || 400, 2000));
  const slice = lines.slice(offset, offset + pageSize);
  return { root, staged: !!args.staged, diff: slice.join('\n'), next_cursor: offset + pageSize < lines.length ? String(offset + pageSize) : null,
    total_lines: lines.length, capture_truncated: result.truncated };
}
