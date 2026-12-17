import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JobManager } from '../src/core/job-manager.mjs';
import { TaskQueue } from '../src/core/task-queue.mjs';
import { DEFAULT_SHELL, IS_WINDOWS } from '../src/paths.mjs';

test('small job log pages preserve complete large JSON events and Unicode across cursors', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-job-pages-'));
  const queue = new TaskQueue({ concurrency: 3 });
  const manager = new JobManager({ queue, directory: root }); await manager.init();
  try {
    const id = '12345678-1234-4234-8234-123456789abc';
    const record = { id, status: 'completed', log_bytes: 0, max_log_bytes: 1024 * 1024, command_length: 0, command_sha256: '' };
    manager.records.set(id, record);
    const expected = '中文🙂\\\"\n'.repeat(3000);
    await manager.appendLog(record, 'stdout', expected);
    let cursor, text = '', pages = 0, result;
    do {
      result = await manager.read({ job_id: id, cursor, max_bytes: 1024 });
      assert.notEqual(result.cursor, cursor);
      cursor = result.cursor; text += result.events.map(event => event.text).join('');
      assert.ok(++pages < 100);
    } while (result.has_more);
    assert.equal(text, expected);
    assert.ok(pages > 1);
  } finally { await manager.stop(); queue.close(); await rm(root, { recursive: true, force: true }); }
});

test('unwritable job log is reported instead of claiming successful verified output', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-job-log-failure-'));
  const queue = new TaskQueue({ concurrency: 1, waitMs: 10000 });
  const manager = new JobManager({ queue, directory: root }); await manager.init();
  let release;
  const blocker = queue.run(() => new Promise(resolve => { release = resolve; }));
  try {
    const job = await manager.start({ shell: IS_WINDOWS ? 'cmd' : 'sh', cwd: root, timeout_ms: 10000, command: 'echo output', artifacts: [] });
    await mkdir(manager.logPath(job.id));
    release(); await blocker;
    const done = await waitJob(manager, job.id);
    assert.equal(done.status, 'failed'); assert.equal(done.error, 'JOB_LOG_UNAVAILABLE');
    assert.equal(done.exit_code, 0);
  } finally { release(); await manager.stop(); queue.close(); await rm(root, { recursive: true, force: true }); }
});

test('job execution deadline terminates a running command and persists timed_out', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-job-timeout-'));
  const queue = new TaskQueue({ concurrency: 1 });
  const manager = new JobManager({ queue, directory: root }); await manager.init();
  try {
    const job = await manager.start({ shell: DEFAULT_SHELL, cwd: root, timeout_ms: 2000, command: IS_WINDOWS ? "Write-Output 'started'; Start-Sleep -Seconds 60" : "echo started; sleep 60", artifacts: [] });
    const done = await waitJob(manager, job.id);
    assert.equal(done.status, 'timed_out'); assert.equal(done.timed_out, true); assert.equal(done.exit_code, null);
    assert.equal(JSON.parse(await readFile(manager.recordPath(job.id), 'utf8')).status, 'timed_out');
  } finally { await manager.stop(); queue.close(); await rm(root, { recursive: true, force: true }); }
});

async function waitJob(manager, id, statuses = ['completed', 'failed', 'cancelled', 'timed_out', 'interrupted'], timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const job = manager.get(id);
    if (statuses.includes(job.status)) return job;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('job timeout');
}

test('jobs accept >5 minute deadlines, persist logs/artifacts and reconnect by id', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-jobs-'));
  const queue = new TaskQueue({ concurrency: 3, waitMs: 5000 });
  const manager = new JobManager({ queue, directory: path.join(root, 'records') }); await manager.init();
  try {
    const job = await manager.start({ shell: DEFAULT_SHELL, cwd: root, timeout_ms: 360000, max_log_bytes: 1024 * 1024,
      command: IS_WINDOWS
        ? "Write-Output 'job-start'; Start-Sleep -Milliseconds 250; Set-Content -Encoding UTF8 artifact.txt 'done'; Write-Output 'job-done'"
        : "echo job-start; sleep 0.25; printf 'done' > artifact.txt; echo job-done",
      artifacts: ['artifact.txt'] });
    assert.equal(job.timeout_ms, 360000); assert.ok(['queued', 'running'].includes(job.status));
    const done = await waitJob(manager, job.id); assert.equal(done.status, 'completed'); assert.equal(done.exit_code, 0);
    const first = await manager.read({ job_id: job.id, max_bytes: 200 });
    const second = await manager.read({ job_id: job.id, cursor: first.cursor, max_bytes: 65536 });
    const text = [...first.events, ...second.events].map(event => event.text).join('');
    assert.match(text, /job-start/); assert.match(text, /job-done/);
    assert.equal(done.artifacts[0].exists, true); assert.match(await readFile(path.join(root, 'artifact.txt'), 'utf8'), /done/);
    assert.ok(manager.list({}).jobs.some(record => record.id === job.id));
  } finally { await manager.stop(); queue.close(); await rm(root, { recursive: true, force: true }); }
});

test('cancel_job terminates the owned descendant process tree', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-job-cancel-'));
  const marker = path.join(root, 'should-not-exist.txt');
  const queue = new TaskQueue({ concurrency: 3, waitMs: 5000 });
  const manager = new JobManager({ queue, directory: path.join(root, 'records') }); await manager.init();
  try {
    let command;
    if (IS_WINDOWS) {
      const escaped = marker.replaceAll("'", "''");
      const childScript = `Start-Sleep -Seconds 3; [IO.File]::WriteAllText('${escaped}','unexpected')`;
      const encoded = Buffer.from(childScript, 'utf16le').toString('base64');
      command = `$p=Start-Process powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile','-EncodedCommand','${encoded}' -PassThru; Write-Output $p.Id; Start-Sleep -Seconds 60`;
    } else {
      const q = value => `'${value.replaceAll("'", "'\\''")}'`;
      command = `(sleep 3; printf unexpected > ${q(marker)}) & echo $!; sleep 60`;
    }
    const job = await manager.start({ shell: DEFAULT_SHELL, cwd: root, timeout_ms: 600000, max_log_bytes: 1024 * 1024,
      command, artifacts: [] });
    // Concurrent service/tunnel tests also compile Windows Job Object guards.
    // Allow their startup budget, while still requiring an actual descendant
    // before cancelling and verifying that its delayed write never happens.
    const deadline = Date.now() + 15000;
    // Wait until PowerShell actually launches and reports its descendant;
    // status=running is set before spawn and would make this test vacuous.
    let descendantStarted = false;
    while (Date.now() < deadline) {
      const output = await manager.read({ job_id: job.id });
      descendantStarted = output.events.some(event => /\d+/.test(event.text));
      if (descendantStarted) break;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.ok(descendantStarted, 'child process must exist before cancellation');
    const cancelled = await manager.cancel({ job_id: job.id }); assert.equal(cancelled.status, 'cancelled');
    await new Promise(resolve => setTimeout(resolve, 3500));
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
  } finally { await manager.stop(); queue.close(); await rm(root, { recursive: true, force: true }); }
});

test('job logs are capacity bounded and report truncation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-job-log-'));
  const queue = new TaskQueue({ concurrency: 3, waitMs: 5000 });
  const manager = new JobManager({ queue, directory: path.join(root, 'records') }); await manager.init();
  try {
    const job = await manager.start({ shell: DEFAULT_SHELL, cwd: root, timeout_ms: 30000, max_log_bytes: 2048,
      command: IS_WINDOWS ? "$x='x'*500; 1..20 | % { Write-Output $x }" : `"${process.execPath}" -e "const x='x'.repeat(500);for(let i=0;i<20;i++)console.log(x)"`,
      artifacts: [] });
    const done = await waitJob(manager, job.id); assert.equal(done.status, 'completed'); assert.equal(done.log_truncated, true); assert.ok(done.log_bytes <= 2048);
  } finally { await manager.stop(); queue.close(); await rm(root, { recursive: true, force: true }); }
});

test('service restart marks persisted unfinished jobs interrupted without replaying them', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-job-restart-')); const records = path.join(root, 'records');
  try {
    await (await import('node:fs/promises')).mkdir(records, { recursive: true });
    const id = '12345678-1234-4234-8234-123456789abc';
    await writeFile(path.join(records, `${id}.json`), JSON.stringify({ id, status: 'running', created_at: new Date().toISOString(), command_length: 4, command_sha256: '0'.repeat(64), log_bytes: 0, artifacts: [] }), 'utf8');
    const manager = new JobManager({ queue: new TaskQueue({ concurrency: 3 }), directory: records }); await manager.init();
    assert.equal(manager.get(id).status, 'interrupted'); assert.equal(manager.get(id).interrupted, true); assert.equal(manager.get(id).error, 'SERVICE_RESTARTED');
    await manager.stop();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('service shutdown terminates active jobs and records them as interrupted', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-job-shutdown-'));
  const queue = new TaskQueue({ concurrency: 3, waitMs: 5000 });
  const manager = new JobManager({ queue, directory: path.join(root, 'records') }); await manager.init();
  try {
    const job = await manager.start({ shell: DEFAULT_SHELL, cwd: root, timeout_ms: 600000, max_log_bytes: 1024 * 1024, command: IS_WINDOWS ? 'Start-Sleep -Seconds 60' : 'sleep 60', artifacts: [] });
    const deadline = Date.now() + 5000; while (manager.get(job.id).status !== 'running' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 30));
    await manager.stop();
    assert.equal(manager.get(job.id).status, 'interrupted'); assert.equal(manager.get(job.id).error, 'SERVICE_SHUTDOWN');
  } finally { queue.close(); await rm(root, { recursive: true, force: true }); }
});


test('reconnectable jobs share the existing three command execution slots', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-job-slots-'));
  const queue = new TaskQueue({ concurrency: 3, waitMs: 5000 });
  const manager = new JobManager({ queue, directory: path.join(root, 'records') }); await manager.init();
  try {
    const jobs = [];
    for (let i = 0; i < 4; i++) jobs.push(await manager.start({ shell: DEFAULT_SHELL, cwd: root, timeout_ms: 30000, max_log_bytes: 1024 * 1024, command: IS_WINDOWS ? 'Start-Sleep -Milliseconds 1200' : 'sleep 1.2', artifacts: [] }));
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(queue.state.active_count === 3 && queue.state.waiting === 1)) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(queue.state.active_count, 3); assert.equal(queue.state.waiting, 1);
    await Promise.all(jobs.map(job => waitJob(manager, job.id)));
    const drained = Date.now() + 3000; while (Date.now() < drained && (queue.state.active_count || queue.state.waiting)) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(queue.state.active_count, 0); assert.equal(queue.state.waiting, 0);
  } finally { await manager.stop(); queue.close(); await rm(root, { recursive: true, force: true }); }
});

test('start_job rejects a cwd that is a file rather than a directory', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-job-cwd-'));
  const queue = new TaskQueue({ concurrency: 3 }); const manager = new JobManager({ queue, directory: path.join(root, 'records') }); await manager.init();
  try { const file = path.join(root, 'not-a-dir.txt'); await writeFile(file, 'x'); await assert.rejects(manager.start({ shell: DEFAULT_SHELL, cwd: file, timeout_ms: 10000, max_log_bytes: 1024 * 1024, command: 'echo nope', artifacts: [] }), { code: 'INVALID_CWD' }); }
  finally { await manager.stop(); queue.close(); await rm(root, { recursive: true, force: true }); }
});
