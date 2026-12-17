import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyTextPatch, readTextFile } from '../src/core/file-tools.mjs';
import { gitDiff, gitStatus, projectContext } from '../src/core/project-context.mjs';
import { runCommandLocal } from '../src/core/processes.mjs';
import { DEFAULT_SHELL, GIT_EXECUTABLE } from '../src/paths.mjs';

function git(root, ...args) {
  const result = spawnSync(GIT_EXECUTABLE, ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(result.stderr || 'git failed');
  return result.stdout;
}

test('structured Git status preserves spaced Unicode paths and rename sources', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-git-paths-'));
  try {
    git(root, 'init'); git(root, 'config', 'user.email', 'test@example.com'); git(root, 'config', 'user.name', 'Test');
    const unborn = await gitStatus({ cwd: root });
    assert.ok(unborn.branch); assert.equal(unborn.head, null);
    await writeFile(path.join(root, '原始 文件.txt'), 'unchanged contents\n');
    git(root, 'add', '.'); git(root, 'commit', '-m', 'base');
    git(root, 'mv', '原始 文件.txt', '重命名 文件.txt');
    await writeFile(path.join(root, '用户 文件.txt'), 'user data');
    const status = await gitStatus({ cwd: root });
    assert.ok(status.changes.some(change => change.path === '用户 文件.txt'));
    assert.ok(status.changes.some(change => change.path === '重命名 文件.txt' && change.original_path === '原始 文件.txt'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('project coding loop preserves pre-existing user changes while editing, testing and inspecting diff', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-project-'));
  try {
    await mkdir(path.join(root, 'src', 'nested'), { recursive: true });
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node test.mjs', build: "node -e \"console.log(123)\"" } }, null, 2));
    await writeFile(path.join(root, 'AGENTS.md'), '# Root rules\nPreserve user changes.\n');
    await writeFile(path.join(root, 'src', 'nested', 'AGENTS.md'), '# Nested rules\nValidate tests.\n');
    await writeFile(path.join(root, 'calc.mjs'), 'export function multiply(a, b) {\n  return a + b;\n}\n');
    await writeFile(path.join(root, 'test.mjs'), "import assert from 'node:assert/strict'; import { multiply } from './calc.mjs'; assert.equal(multiply(2,3), 6); console.log('tests-ok');\n");
    await writeFile(path.join(root, 'notes.txt'), 'baseline\n');
    git(root, 'init'); git(root, 'config', 'user.email', 'test@example.com'); git(root, 'config', 'user.name', 'Test User'); git(root, 'add', '.'); git(root, 'commit', '-m', 'baseline');
    await writeFile(path.join(root, 'notes.txt'), 'baseline\nuser existing change\n');

    const context = await projectContext({ cwd: path.join(root, 'src', 'nested') });
    assert.equal(path.normalize(context.root).toLowerCase(), path.normalize(path.resolve(root)).toLowerCase()); assert.equal(context.agents.length, 2);
    assert.ok(context.entrypoints.some(entry => entry.command === 'npm run test')); assert.ok(context.entrypoints.some(entry => entry.command === 'npm run build'));
    assert.ok(context.git.changes.some(change => change.path === 'notes.txt'));

    const before = await readTextFile({ root, path: 'calc.mjs' });
    await applyTextPatch({ root, operations: [{ path: 'calc.mjs', action: 'update', expected_sha256: before.version.sha256, edits: [{ old_text: 'return a + b;', new_text: 'return a * b;' }] }] });
    const testResult = await runCommandLocal({ shell: DEFAULT_SHELL, command: 'npm test', cwd: root, timeout_ms: 15000, max_output_chars: 10000 });
    assert.equal(testResult.exit_code, 0); assert.match(testResult.stdout, /tests-ok/);
    const diffCheck = await runCommandLocal({ shell: DEFAULT_SHELL, command: 'git diff --check', cwd: root, timeout_ms: 10000, max_output_chars: 10000 });
    assert.equal(diffCheck.exit_code, 0);

    const status = await gitStatus({ cwd: root });
    assert.ok(status.changes.some(change => change.path === 'notes.txt')); assert.ok(status.changes.some(change => change.path === 'calc.mjs'));
    const diff = await gitDiff({ cwd: root, page_size_lines: 20 });
    assert.match(diff.diff, /return a \* b/); assert.match(diff.diff, /user existing change/);
    assert.equal(await readFile(path.join(root, 'notes.txt'), 'utf8'), 'baseline\nuser existing change\n');
  } finally { await rm(root, { recursive: true, force: true }); }
});
