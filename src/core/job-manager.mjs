import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { failure } from './task-queue.mjs';
import { powershell, psArgs, terminateProcessTree } from './processes.mjs';

const DEFAULT_MAX_LOG_BYTES = 20 * 1024 * 1024;

function now() { return new Date().toISOString(); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function safeJobId(value) { if (!/^[0-9a-f-]{36}$/i.test(value || '')) throw failure('JOB_NOT_FOUND'); return value; }

export class JobManager {
  constructor({ queue, directory, maxJobs = 500 } = {}) {
    this.queue = queue;
    this.directory = directory;
    this.maxJobs = maxJobs;
    this.records = new Map();
    this.controllers = new Map();
    this.running = new Map();
    this.logWrites = new Map();
    this.persistWrites = new Map();
    this.stopping = false;
  }
  get state() {
    const counts = {};
    for (const record of this.records.values()) counts[record.status] = (counts[record.status] || 0) + 1;
    return { active: (counts.running || 0) + (counts.queued || 0) + (counts.cancelling || 0), counts };
  }
  async init() {
    await mkdir(this.directory, { recursive: true });
    for (const name of await readdir(this.directory).catch(() => [])) {
      if (!name.endsWith('.json')) continue;
      try {
        const record = JSON.parse(await readFile(path.join(this.directory, name), 'utf8'));
        if (!record?.id) continue;
        if (['queued', 'running', 'cancelling'].includes(record.status)) {
          record.status = 'interrupted'; record.error = 'SERVICE_RESTARTED'; record.completed_at = now();
          await this.persist(record);
        }
        this.records.set(record.id, record);
      } catch {}
    }
    await this.prune();
  }
  recordPath(id) { return path.join(this.directory, `${id}.json`); }
  logPath(id) { return path.join(this.directory, `${id}.log`); }
  async persist(record) {
    const id = record.id;
    const previous = this.persistWrites.get(id) || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const temp = this.recordPath(id) + '.' + randomUUID() + '.tmp';
      await writeFile(temp, JSON.stringify(record, null, 2), 'utf8');
      await (await import('node:fs/promises')).rename(temp, this.recordPath(id));
    });
    this.persistWrites.set(id, next);
    try { await next; } finally { if (this.persistWrites.get(id) === next) this.persistWrites.delete(id); }
  }
  async prune() {
    const finished = [...this.records.values()].filter(r => !['queued', 'running', 'cancelling'].includes(r.status)).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    for (const record of finished.slice(this.maxJobs)) {
      this.records.delete(record.id);
      await Promise.allSettled([(await import('node:fs/promises')).rm(this.recordPath(record.id), { force: true }), (await import('node:fs/promises')).rm(this.logPath(record.id), { force: true })]);
    }
  }
  publicRecord(record) {
    const { command_sha256, ...publicFields } = record;
    return { ...clone(publicFields), command: { length: record.command_length, sha256: command_sha256 } };
  }
  async start(args) {
    if (this.stopping) throw failure('SHUTTING_DOWN');
    const id = randomUUID();
    const cwd = path.resolve(args.cwd || process.env.USERPROFILE || process.cwd());
    const cwdInfo = await stat(cwd).catch(() => { throw failure('INVALID_CWD'); });
    if (!cwdInfo.isDirectory()) throw failure('INVALID_CWD');
    const controller = new AbortController();
    const record = {
      id, status: 'queued', shell: args.shell || 'powershell', cwd, created_at: now(), started_at: null, completed_at: null,
      exit_code: null, timed_out: false, cancelled: false, interrupted: false, error: null,
      timeout_ms: args.timeout_ms, max_log_bytes: args.max_log_bytes || DEFAULT_MAX_LOG_BYTES, log_bytes: 0, log_truncated: false,
      command_length: args.command.length, command_sha256: createHash('sha256').update(args.command).digest('hex'), artifacts_requested: args.artifacts || [], artifacts: [],
    };
    this.records.set(id, record); this.controllers.set(id, controller); await this.persist(record);
    const promise = this.queue.run(() => this.execute(record, args, controller.signal), { signal: controller.signal, timing: {} })
      .catch(async error => {
        if (['completed', 'failed', 'cancelled', 'timed_out', 'interrupted'].includes(record.status)) return;
        if (controller.signal.aborted && this.stopping) { record.status = 'interrupted'; record.interrupted = true; record.error = 'SERVICE_SHUTDOWN'; }
        else { record.status = controller.signal.aborted ? 'cancelled' : 'failed'; record.cancelled = controller.signal.aborted; record.error = controller.signal.aborted ? 'CANCELLED' : (error.code || 'JOB_FAILED'); }
        record.completed_at = now();
        await this.persist(record).catch(() => {});
      }).finally(() => { this.controllers.delete(id); this.running.delete(id); this.logWrites.delete(id); });
    this.running.set(id, promise);
    return this.publicRecord(record);
  }
  shellCommand(args) {
    const preamble = '$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);';
    if ((args.shell || 'powershell') === 'cmd') {
      return { executable: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'), argv: ['/d', '/s', '/c', `"chcp 65001>nul & ${args.command}"`], verbatim: true };
    }
    return { executable: powershell, argv: [...psArgs, '-EncodedCommand', Buffer.from(preamble + args.command, 'utf16le').toString('base64')], verbatim: false };
  }
  async appendLogInternal(record, stream, text) {
    if (!text || record.log_truncated) return;
    for (let index = 0; index < text.length; index += 8192) {
      const line = JSON.stringify({ time: now(), stream, text: text.slice(index, index + 8192) }) + '\n';
      const data = Buffer.from(line, 'utf8');
      const remaining = record.max_log_bytes - record.log_bytes;
      if (remaining <= 0 || data.length > remaining) { record.log_truncated = true; await this.persist(record).catch(() => {}); return; }
      await (await import('node:fs/promises')).appendFile(this.logPath(record.id), data);
      record.log_bytes += data.length;
    }
  }
  appendLog(record, stream, text) {
    const previous = this.logWrites.get(record.id) || Promise.resolve();
    const next = previous.then(() => this.appendLogInternal(record, stream, text)).catch(() => {});
    this.logWrites.set(record.id, next);
    return next;
  }
  async collectArtifacts(record) {
    const output = [];
    for (const requested of record.artifacts_requested) {
      const full = path.isAbsolute(requested) ? requested : path.resolve(record.cwd, requested);
      try { const info = await stat(full); output.push({ path: full, exists: true, size: info.isFile() ? info.size : null, type: info.isDirectory() ? 'directory' : 'file' }); }
      catch { output.push({ path: full, exists: false, size: null, type: null }); }
    }
    record.artifacts = output;
  }
  async execute(record, args, signal) {
    if (signal.aborted) throw failure('CANCELLED');
    record.status = 'running'; record.started_at = now(); await this.persist(record);
    if (signal.aborted) throw failure('CANCELLED');
    const { executable, argv, verbatim } = this.shellCommand(args);
    const child = spawn(executable, argv, { cwd: record.cwd, windowsHide: true, windowsVerbatimArguments: verbatim, stdio: ['ignore', 'pipe', 'pipe'] });
    let stopping = null, timedOut = false, cancelled = false;
    const stop = () => stopping ||= terminateProcessTree(child);
    const abort = () => { cancelled = true; void stop(); };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const timer = setTimeout(() => { timedOut = true; void stop(); }, args.timeout_ms);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { void this.appendLog(record, 'stdout', chunk); });
    child.stderr.on('data', chunk => { void this.appendLog(record, 'stderr', chunk); });
    const outcome = await new Promise(resolve => {
      child.once('error', () => resolve({ error: 'JOB_START_FAILED', code: null }));
      child.once('close', code => resolve({ code, error: null }));
    });
    clearTimeout(timer); signal.removeEventListener('abort', abort); await stopping;
    await this.logWrites.get(record.id)?.catch(() => {});
    record.exit_code = timedOut || cancelled ? null : outcome.code;
    record.timed_out = timedOut; record.cancelled = cancelled; record.completed_at = now();
    if (cancelled && this.stopping) { record.status = 'interrupted'; record.interrupted = true; record.error = 'SERVICE_SHUTDOWN'; }
    else if (cancelled) { record.status = 'cancelled'; record.error = 'CANCELLED'; }
    else if (timedOut) { record.status = 'timed_out'; record.error = 'JOB_TIMEOUT'; }
    else if (outcome.error) { record.status = 'failed'; record.error = outcome.error; }
    else if (outcome.code === 0) record.status = 'completed';
    else { record.status = 'failed'; record.error = 'JOB_EXIT_NONZERO'; }
    await this.collectArtifacts(record); await this.persist(record);
  }
  get(id) { const record = this.records.get(safeJobId(id)); if (!record) throw failure('JOB_NOT_FOUND'); return record; }
  async read(args) {
    const record = this.get(args.job_id);
    const cursor = args.cursor ? Number(args.cursor) : 0;
    if (!Number.isInteger(cursor) || cursor < 0) throw failure('INVALID_CURSOR');
    const maxBytes = Math.max(1024, Math.min(args.max_bytes || 65536, 1024 * 1024));
    const file = this.logPath(record.id);
    let events = [], next = cursor;
    try {
      const info = await stat(file);
      if (cursor > info.size) throw failure('INVALID_CURSOR');
      if (cursor < info.size) {
        const handle = await open(file, 'r');
        try {
          const buffer = Buffer.alloc(Math.min(maxBytes, info.size - cursor));
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, cursor);
          let safe = buffer.subarray(0, bytesRead);
          if (cursor + bytesRead < info.size) {
            const lastNewline = safe.lastIndexOf(0x0a);
            if (lastNewline >= 0) safe = safe.subarray(0, lastNewline + 1);
          }
          next = cursor + safe.length;
          events = safe.toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
        } finally { await handle.close(); }
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return { job: this.publicRecord(record), events, cursor: String(next), has_more: next < record.log_bytes };
  }
  async cancel(args) {
    const record = this.get(args.job_id);
    if (!['queued', 'running', 'cancelling'].includes(record.status)) return this.publicRecord(record);
    record.status = 'cancelling'; await this.persist(record);
    this.controllers.get(record.id)?.abort();
    await this.running.get(record.id)?.catch(() => {});
    return this.publicRecord(this.get(record.id));
  }
  list(args = {}) {
    let jobs = [...this.records.values()].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    if (args.status) jobs = jobs.filter(job => job.status === args.status);
    const offset = args.cursor ? Number(args.cursor) : 0;
    if (!Number.isInteger(offset) || offset < 0) throw failure('INVALID_CURSOR');
    const pageSize = Math.max(1, Math.min(args.page_size || 50, 200));
    return { jobs: jobs.slice(offset, offset + pageSize).map(job => this.publicRecord(job)), next_cursor: offset + pageSize < jobs.length ? String(offset + pageSize) : null, total: jobs.length };
  }
  async stop() {
    this.stopping = true;
    for (const controller of this.controllers.values()) controller.abort();
    await Promise.allSettled([...this.running.values()]);
  }
}