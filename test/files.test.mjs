import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyTextPatch, listFiles, readTextFile, searchText } from '../src/core/file-tools.mjs';

test('concurrent patches cannot overwrite an accepted version, and valid replacement characters round-trip', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-file-concurrency-'));
  try {
    await writeFile(path.join(root, '..notes.txt'), '\uFFFD baseline\n');
    const before = await readTextFile({ root, path: '..notes.txt' });
    const patch = content => applyTextPatch({ root, operations: [{ path: '..notes.txt', action: 'update', expected_sha256: before.version.sha256, content }] });
    const results = await Promise.allSettled([patch('\uFFFD first\n'), patch('second\n')]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.find(result => result.status === 'rejected').reason.code, 'FILE_VERSION_CONFLICT');
    assert.equal(await readFile(path.join(root, '..notes.txt'), 'utf8'), '\uFFFD first\n');
    await assert.rejects(applyTextPatch({ root, operations: [
      { path: 'new.txt', action: 'create', content: 'one' }, { path: 'new.txt', action: 'create', content: 'two' }
    ] }), { code: 'DUPLICATE_PATCH_PATH' });
    await assert.rejects(readFile(path.join(root, 'new.txt')), { code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('file tools handle Chinese paths, BOM/CRLF, pagination, binary files and version conflicts', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-files-'));
  try {
    const dir = path.join(root, '项目 空格'); await mkdir(dir);
    const file = path.join(dir, '示例.txt');
    await writeFile(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('第一行\r\n第二行\r\n第三行', 'utf8')]));
    await writeFile(path.join(dir, 'a.txt'), 'a', 'utf8'); await writeFile(path.join(dir, 'b.txt'), 'b', 'utf8');
    await writeFile(path.join(dir, 'binary.bin'), Buffer.from([0, 1, 2, 3]));

    const firstPage = await listFiles({ root, directory: '.', glob: '**/*.txt', page_size: 2, ignore: [] });
    assert.equal(firstPage.files.length, 2); assert.ok(firstPage.next_cursor);
    const secondPage = await listFiles({ root, directory: '.', glob: '**/*.txt', page_size: 2, cursor: firstPage.next_cursor, ignore: [] });
    assert.ok(secondPage.files.length >= 1);

    const read = await readTextFile({ root, path: '项目 空格/示例.txt', start_line: 2, max_lines: 1 });
    assert.equal(read.text, '第二行'); assert.equal(read.bom, true); assert.equal(read.newline, 'crlf'); assert.match(read.version.sha256, /^[0-9a-f]{64}$/);
    const found = await searchText({ root, directory: '.', glob: '**/*.txt', ignore: [], query: '第二', page_size: 10 });
    assert.equal(found.matches[0].line, 2); assert.equal(found.matches[0].path, '项目 空格/示例.txt');

    await assert.rejects(applyTextPatch({ root, operations: [{ path: '项目 空格/示例.txt', action: 'update', expected_sha256: '0'.repeat(64), edits: [{ old_text: '第二行', new_text: '已修改' }] }] }), { code: 'FILE_VERSION_CONFLICT' });
    const changed = await applyTextPatch({ root, operations: [
      { path: '项目 空格/示例.txt', action: 'update', expected_sha256: read.version.sha256, edits: [{ old_text: '第二行', new_text: '已修改' }] },
      { path: '项目 空格/新增.txt', action: 'create', content: '新文件\n第二行', newline: 'crlf', bom: true },
    ] });
    assert.equal(changed.changes.length, 2);
    const raw = await readFile(file); assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf]); assert.match(raw.toString('utf8'), /已修改\r\n第三行/);

    const created = await readTextFile({ root, path: '项目 空格/新增.txt' });
    await applyTextPatch({ root, operations: [{ path: '项目 空格/新增.txt', action: 'delete', expected_sha256: created.version.sha256 }] });
    await assert.rejects(readTextFile({ root, path: '项目 空格/binary.bin' }), { code: 'FILE_BINARY' });
    await assert.rejects(readTextFile({ root, path: '../outside.txt' }), { code: 'PATH_OUTSIDE_ROOT' });
    await assert.rejects(searchText({ root, directory: '.', glob: '**/*.txt', ignore: [], query: '[', regex: true, page_size: 10 }), { code: 'INVALID_ARGUMENTS' });
    await assert.rejects(readTextFile({ root, path: 'missing.txt' }), { code: 'FILE_NOT_FOUND' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('read_file segments large text files without loading them into one response', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-large-'));
  try {
    await writeFile(path.join(root, 'large.txt'), Array.from({ length: 6000 }, (_, i) => `line-${i + 1}`).join('\n'));
    const value = await readTextFile({ root, path: 'large.txt', start_line: 2500, max_lines: 100 });
    assert.equal(value.start_line, 2500); assert.equal(value.end_line, 2599); assert.equal(value.truncated, true); assert.match(value.text, /^line-2500/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
