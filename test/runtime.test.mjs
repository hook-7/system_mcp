import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TaskQueue } from '../src/core/task-queue.mjs';
import { RotatingLog } from '../src/core/rotating-log.mjs';
import { runCommand } from '../src/core/processes.mjs';
import { DesktopWorker } from '../src/core/desktop-worker.mjs';
import { DEFAULT_SHELL, IS_WINDOWS } from '../src/paths.mjs';

test('bounded queues reject overflow, expiry and cancellation without executing stale work', async () => {
  const queue = new TaskQueue({ limit: 2, waitMs: 50 });
  let release, executions = 0;
  const active = queue.run(() => new Promise(r => { release = r; }));
  const controller = new AbortController();
  const cancelled = assert.rejects(queue.run(() => executions++, { signal: controller.signal }), { code: 'CANCELLED' });
  const expired = assert.rejects(queue.run(() => executions++), { code: 'QUEUE_EXPIRED' });
  await assert.rejects(queue.run(() => executions++), { code: 'QUEUE_FULL' });
  controller.abort(); await cancelled; await expired;
  release(); await active;
  assert.equal(executions, 0);
  assert.equal(await queue.run(() => 42), 42);
});

test('bounded queue executes up to the configured concurrency', async () => {
  const queue = new TaskQueue({ concurrency: 3, limit: 8, waitMs: 1000 });
  let running = 0, maxRunning = 0;
  const tasks = Array.from({ length: 6 }, (_, index) => queue.run(async () => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    await new Promise(resolve => setTimeout(resolve, 75));
    running--;
    return index;
  }));
  assert.equal(queue.state.active, true);
  assert.equal(queue.state.active_count, 3);
  assert.equal(queue.state.concurrency, 3);
  assert.equal(queue.state.waiting, 3);
  assert.deepEqual(await Promise.all(tasks), [0, 1, 2, 3, 4, 5]);
  assert.equal(maxRunning, 3);
  assert.deepEqual(queue.state, { active: false, active_count: 0, concurrency: 3, waiting: 0, closed: false });
  queue.close();
  assert.equal(queue.state.closed, true);
});
test('log rotation serializes writers, bounds history and recovers after write failure', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'control-log-'));
  try {
    const logger = new RotatingLog(path.join(dir, 'audit'), { maxBytes: 50, history: 5 });
    await Promise.all(Array.from({ length: 50 }, (_, n) => logger.write(JSON.stringify({ n }) + '\n')));
    const files = await readdir(dir); assert.ok(files.length <= 6);
    const entries = [];
    for (const file of files) for (const line of (await readFile(path.join(dir, file), 'utf8')).trim().split('\n')) entries.push(JSON.parse(line).n);
    assert.equal(new Set(entries).size, entries.length); assert.ok(entries.includes(49));
    const blocked = path.join(dir, 'blocked'); await writeFile(blocked, 'file');
    const broken = new RotatingLog(path.join(blocked, 'audit'));
    await assert.rejects(broken.write('x')); assert.equal(broken.healthy, false);
    await rm(blocked); await broken.write('ok'); assert.equal(broken.healthy, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('command capture drains large output with bounded retained memory and UTF-8', async () => {
  const start = process.memoryUsage().heapUsed;
  const flood = IS_WINDOWS
    ? "$s='x'*8192;for($i=0;$i -lt 4096;$i++){[Console]::Out.Write($s);[Console]::Error.Write($s)}"
    : `"${process.execPath}" -e "const s='x'.repeat(8192);for(let i=0;i<4096;i++){process.stdout.write(s);process.stderr.write(s)}"`;
  const result = await runCommand({ shell: DEFAULT_SHELL, command: flood, timeout_ms: 30_000, max_output_chars: 1000 });
  assert.equal(result.exit_code, 0); assert.equal(result.stdout.length, 1000); assert.equal(result.stderr.length, 1000);
  assert.equal(result.stdout_truncated, true); assert.equal(result.stderr_truncated, true);
  assert.ok(process.memoryUsage().heapUsed - start < 24 * 1024 * 1024);
  const unicodeCmd = IS_WINDOWS ? "Write-Output '中文🙂'" : "printf '中文🙂\\n'";
  const unicode = await runCommand({ shell: DEFAULT_SHELL, command: unicodeCmd, timeout_ms: 5000, max_output_chars: 1000 });
  assert.match(unicode.stdout, /中文🙂/);
});

test('worker reuses its process, converts wheel bits and recovers after process loss', async () => {
  const worker = new DesktopWorker();
  try {
    worker.recordFailure('DESKTOP_WORKER_LOST');
    assert.equal(worker.state.last_error, 'DESKTOP_WORKER_LOST');
    assert.match(worker.state.last_failure_at, /^\d{4}-\d{2}-\d{2}T/);
    for (const [delta, bits] of [[120, 120], [-120, 4294967176], [0, 0]]) assert.equal((await worker.call('wheel_bits', { delta })).bits, bits);
    assert.equal(worker.state.last_error, null);
    assert.equal(worker.state.restarts, 1);
    await worker.reset();
    assert.equal((await worker.call('wheel_bits', { delta: -1 })).bits, 4294967295);
    assert.equal(worker.state.restarts, 2);
  } finally { await worker.stop(); }
});

test('command cancellation kills owned descendants and prevents delayed effects', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'control-cancel-'));
  const marker = path.join(dir, 'should-not-exist');
  const pidFile = path.join(dir, 'child-pid');
  let command;
  if (IS_WINDOWS) {
    const descendant = `Start-Sleep -Seconds 4;[IO.File]::WriteAllText('${marker.replaceAll("'", "''")}','unexpected')`;
    const encoded = Buffer.from(descendant, 'utf16le').toString('base64');
    command = `$p=Start-Process powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile','-EncodedCommand','${encoded}' -PassThru;[IO.File]::WriteAllText('${pidFile.replaceAll("'", "''")}',$p.Id);Start-Sleep -Seconds 60`;
  } else {
    const q = value => `'${value.replaceAll("'", "'\\''")}'`;
    command = `(sleep 4; printf unexpected > ${q(marker)}) & echo $! > ${q(pidFile)}; sleep 60`;
  }
  const controller = new AbortController();
  try {
    const pending = assert.rejects(runCommand({ shell: DEFAULT_SHELL, command, timeout_ms: 10_000, max_output_chars: 1000 }, controller.signal), { code: 'CANCELLED' });
    for(let i=0;i<100;i++){if(await readFile(pidFile,'utf8').catch(()=>null))break;await new Promise(r=>setTimeout(r,50));}
    assert.ok(await readFile(pidFile,'utf8'));
    controller.abort();await pending;
    await new Promise(r=>setTimeout(r,4200));
    await assert.rejects(readFile(marker),{code:'ENOENT'});
  } finally { controller.abort();await rm(dir,{recursive:true,force:true}); }
});
