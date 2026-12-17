import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { defaultHomeDir } from '../paths.mjs';
import { failure } from './task-queue.mjs';

const DEFAULT_IGNORES = ['.git/**', 'node_modules/**', '.validation/**'];

function slash(value) { return value.replaceAll('\\', '/'); }
function resolveRoot(root) { return path.resolve(root || defaultHomeDir()); }
function resolveInside(root, relative = '.') {
  const base = resolveRoot(root);
  const target = path.resolve(base, relative);
  const rel = path.relative(base, target);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw failure('PATH_OUTSIDE_ROOT');
  return { base, target, relative: slash(rel || '.') };
}
function matches(value, patterns = []) {
  const normalized = slash(value);
  return patterns.some(pattern => {
    try { return path.matchesGlob(normalized, pattern); } catch { return false; }
  });
}
function ignored(relative, ignores) {
  const value = slash(relative);
  return matches(value, ignores) || value.split('/').some((_, index, parts) => matches(parts.slice(0, index + 1).join('/') + '/**', ignores));
}
async function walk(root, directory, { glob = '**/*', ignore = [], maxEntries = 100000 } = {}) {
  const { base, target } = resolveInside(root, directory || '.');
  const ignores = [...DEFAULT_IGNORES, ...ignore];
  const items = [];
  async function visit(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = slash(path.relative(base, full));
      if (ignored(rel, ignores)) continue;
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile() && matches(rel, [glob])) {
        items.push({ full, rel });
        if (items.length > maxEntries) throw failure('TOO_MANY_FILES');
      }
    }
  }
  await visit(target);
  return items.sort((a, b) => a.rel.localeCompare(b.rel));
}
async function sampleBinary(file) {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    for (let i = 0; i < bytesRead; i++) if (buffer[i] === 0) return true;
    return false;
  } finally { await handle.close(); }
}
async function inspectTextFile(file) {
  const info = await stat(file);
  const hash = createHash('sha256');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const head = Buffer.alloc(3);
  const handle = await open(file, 'r');
  let headBytes = 0;
  try { ({ bytesRead: headBytes } = await handle.read(head, 0, 3, 0)); } finally { await handle.close(); }
  const bom = headBytes >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf;
  let crlf = 0, lf = 0, previous = null;
  try {
    for await (const chunk of createReadStream(file)) {
      hash.update(chunk); decoder.decode(chunk, { stream: true });
      for (const byte of chunk) {
        if (byte === 0) throw failure('FILE_BINARY');
        if (byte === 0x0a) { if (previous === 0x0d) crlf++; else lf++; }
        previous = byte;
      }
    }
    decoder.decode();
  } catch (error) {
    if (error.code === 'FILE_BINARY') throw error;
    if (error instanceof TypeError) throw failure('FILE_NOT_UTF8');
    throw error;
  }
  return { info, bom, newline: crlf && !lf ? 'crlf' : lf && !crlf ? 'lf' : crlf || lf ? 'mixed' : 'none', line_count: crlf + lf + 1, sha256: hash.digest('hex') };
}
function textMetadata(buffer) {
  const bom = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  const body = bom ? buffer.subarray(3) : buffer;
  if (body.includes(0)) throw failure('FILE_BINARY');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body); }
  catch { throw failure('FILE_NOT_UTF8'); }
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/(?<!\r)\n/g) || []).length;
  return { text, bom, newline: crlf && !lf ? 'crlf' : lf && !crlf ? 'lf' : crlf || lf ? 'mixed' : 'none' };
}
function normalizeNewlines(text, mode, original) {
  if (!mode || mode === 'preserve') {
    if (original === 'crlf') return text.replace(/\r?\n/g, '\r\n');
    if (original === 'lf') return text.replace(/\r\n/g, '\n');
    return text;
  }
  return mode === 'crlf' ? text.replace(/\r?\n/g, '\r\n') : text.replace(/\r\n/g, '\n');
}
function page(items, cursor, pageSize) {
  const offset = cursor ? Number(cursor) : 0;
  if (!Number.isInteger(offset) || offset < 0) throw failure('INVALID_CURSOR');
  const size = Math.max(1, Math.min(pageSize || 100, 1000));
  const values = items.slice(offset, offset + size);
  return { values, next_cursor: offset + size < items.length ? String(offset + size) : null, total: items.length };
}

export async function listFiles(args) {
  const files = await walk(args.root, args.directory, args);
  const result = page(files, args.cursor, args.page_size);
  const entries = [];
  for (const item of result.values) {
    const info = await stat(item.full);
    entries.push({ path: item.rel, size: info.size, mtime_ms: info.mtimeMs });
  }
  return { root: resolveRoot(args.root), files: entries, next_cursor: result.next_cursor, total: result.total };
}

export async function searchText(args) {
  const files = await walk(args.root, args.directory, args);
  const offset = args.cursor ? Number(args.cursor) : 0;
  if (!Number.isInteger(offset) || offset < 0) throw failure('INVALID_CURSOR');
  const pageSize = Math.max(1, Math.min(args.page_size || 100, 500));
  const query = args.query;
  let matcher = null;
  if (args.regex) { try { matcher = new RegExp(query, args.case_sensitive ? 'g' : 'gi'); } catch { throw failure('INVALID_ARGUMENTS'); } }
  const needle = args.case_sensitive ? query : query.toLocaleLowerCase();
  const matchesFound = [];
  let seen = 0;
  let hasMore = false;
  for (const item of files) {
    if (await sampleBinary(item.full)) continue;
    const input = createReadStream(item.full, { encoding: 'utf8' });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    let lineNumber = 0;
    for await (const line of lines) {
      lineNumber++;
      let column = -1;
      if (matcher) { matcher.lastIndex = 0; const hit = matcher.exec(line); column = hit ? hit.index : -1; }
      else column = (args.case_sensitive ? line : line.toLocaleLowerCase()).indexOf(needle);
      if (column < 0) continue;
      if (seen++ < offset) continue;
      if (matchesFound.length >= pageSize) { hasMore = true; lines.close(); input.destroy(); break; }
      matchesFound.push({ path: item.rel, line: lineNumber, column: column + 1, preview: line.slice(0, args.preview_chars || 500) });
    }
    if (hasMore) break;
  }
  return { root: resolveRoot(args.root), matches: matchesFound, next_cursor: hasMore ? String(offset + matchesFound.length) : null };
}

export async function readTextFile(args) {
  const { base, target, relative } = resolveInside(args.root, args.path);
  let metadata;
  try { metadata = await inspectTextFile(target); }
  catch (error) { if (error.code === 'ENOENT') throw failure('FILE_NOT_FOUND'); throw error; }
  if (!metadata.info.isFile()) throw failure('FILE_NOT_FOUND');
  const start = Math.max(1, args.start_line || 1);
  const maxLines = Math.max(1, Math.min(args.max_lines || 500, 5000));
  const requestedEnd = args.end_line || start + maxLines - 1;
  const end = Math.min(metadata.line_count, requestedEnd, start + maxLines - 1);
  const values = [];
  if (start <= metadata.line_count) {
    const input = createReadStream(target, { encoding: 'utf8' });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    let lineNumber = 0;
    for await (let line of lines) {
      lineNumber++;
      if (lineNumber === 1 && metadata.bom && line.startsWith('\uFEFF')) line = line.slice(1);
      if (lineNumber >= start && lineNumber <= end) values.push(line);
      if (lineNumber >= end) { lines.close(); input.destroy(); break; }
    }
  }
  const version = { sha256: metadata.sha256, size: metadata.info.size, mtime_ms: metadata.info.mtimeMs };
  return { root: base, path: relative, encoding: 'utf8', bom: metadata.bom, newline: metadata.newline, line_count: metadata.line_count,
    start_line: start, end_line: end, text: values.join(metadata.newline === 'crlf' ? '\r\n' : '\n'), truncated: end < metadata.line_count, version };
}

// Serialize MCP patch transactions so two clients cannot both validate the same
// old version and silently overwrite each other's changes.
let patchTail = Promise.resolve();
export function applyTextPatch(args) {
  const result = patchTail.then(() => applyTextPatchSerial(args));
  patchTail = result.catch(() => {});
  return result;
}
async function applyTextPatchSerial(args) {
  const root = resolveRoot(args.root);
  if (!Array.isArray(args.operations) || !args.operations.length) throw failure('INVALID_ARGUMENTS');
  const prepared = [];
  const targets = new Set();
  for (const operation of args.operations) {
    const { target, relative } = resolveInside(root, operation.path);
    const key = process.platform === 'win32' ? target.toLowerCase() : target;
    if (targets.has(key)) throw failure('DUPLICATE_PATCH_PATH');
    targets.add(key);
    const action = operation.action;
    let exists = true, original = null, originalInfo = null, originalMeta = null, beforeSha = null;
    try { originalInfo = await stat(target); original = await readFile(target); }
    catch (error) { if (error.code === 'ENOENT') exists = false; else throw error; }
    if (exists) {
      if (!originalInfo.isFile()) throw failure('FILE_NOT_FOUND');
      originalMeta = textMetadata(original);
      beforeSha = createHash('sha256').update(original).digest('hex');
    }
    if (action === 'create') {
      if (exists) throw failure('FILE_ALREADY_EXISTS');
      if (typeof operation.content !== 'string') throw failure('INVALID_ARGUMENTS');
    } else if (action === 'update' || action === 'delete') {
      if (!exists) throw failure('FILE_NOT_FOUND');
      if (!operation.expected_sha256 || operation.expected_sha256 !== beforeSha) throw failure('FILE_VERSION_CONFLICT');
    } else throw failure('INVALID_ARGUMENTS');
    let next = null;
    if (action === 'create') next = normalizeNewlines(operation.content, operation.newline || 'lf', 'lf');
    if (action === 'update') {
      let text = originalMeta.text;
      if (Array.isArray(operation.edits) && operation.edits.length) {
        for (const edit of operation.edits) {
          if (typeof edit.old_text !== 'string' || !edit.old_text.length || typeof edit.new_text !== 'string') throw failure('INVALID_ARGUMENTS');
          const first = text.indexOf(edit.old_text);
          if (first < 0) throw failure('PATCH_CONTEXT_MISMATCH');
          if (!edit.replace_all && text.indexOf(edit.old_text, first + edit.old_text.length) >= 0) throw failure('PATCH_AMBIGUOUS');
          text = edit.replace_all ? text.split(edit.old_text).join(edit.new_text) : text.slice(0, first) + edit.new_text + text.slice(first + edit.old_text.length);
        }
      } else if (typeof operation.content === 'string') text = operation.content;
      else throw failure('INVALID_ARGUMENTS');
      next = normalizeNewlines(text, operation.newline || 'preserve', originalMeta.newline);
    }
    let nextBuffer = next === null ? null : Buffer.from(next, 'utf8');
    if (nextBuffer) textMetadata(nextBuffer);
    if (nextBuffer && (operation.bom ?? originalMeta?.bom ?? false)) nextBuffer = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), nextBuffer]);
    prepared.push({ target, relative, action, original, nextBuffer, beforeSha });
  }
  const written = [];
  try {
    for (const item of prepared) {
      // Revalidate immediately before writing, including changes by editors
      // outside this server during preparation of a multi-file patch.
      const current = await readFile(item.target).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if ((current === null ? null : createHash('sha256').update(current).digest('hex')) !== item.beforeSha) throw failure('FILE_VERSION_CONFLICT');
      if (item.action === 'delete') { await rm(item.target); written.push(item); continue; }
      await mkdir(path.dirname(item.target), { recursive: true });
      const temp = `${item.target}.mcp-${process.pid}-${Date.now()}.tmp`;
      await writeFile(temp, item.nextBuffer);
      await rename(temp, item.target);
      written.push(item);
    }
  } catch (error) {
    for (const item of written.reverse()) {
      try { if (item.original === null) await rm(item.target, { force: true }); else await writeFile(item.target, item.original); } catch {}
    }
    throw error;
  }
  const changes = [];
  for (const item of prepared) {
    if (item.action === 'delete') { changes.push({ path: item.relative, action: 'delete', before_sha256: item.beforeSha, after_sha256: null }); continue; }
    const after = await readFile(item.target);
    changes.push({ path: item.relative, action: item.action, before_sha256: item.beforeSha, after_sha256: createHash('sha256').update(after).digest('hex'), size: after.length });
  }
  return { root, changes };
}
