import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { failure } from './task-queue.mjs';
import { PROJECT_ROOT, RUNTIME_DIR } from '../paths.mjs';

export const ROOT = PROJECT_ROOT;
export const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export const psArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

export async function terminateProcessTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise(resolve => {
    const killer = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(resolve, 3000);
    const done = () => { clearTimeout(timer); resolve(); };
    killer.once('error', done); killer.once('close', done);
  });
  // Some restricted Windows tokens cannot enumerate a process tree, even when
  // they can terminate a child they created. The child's job still owns its descendants.
  if (child.exitCode === null) {
    try { child.kill('SIGKILL'); } catch {}
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 3000);
      child.once('close', () => { clearTimeout(timer); resolve(); });
      if (child.exitCode !== null) { clearTimeout(timer); resolve(); }
    });
  }
}

// The guard owns the only job handle. Parent exit or guard death closes the job
// and terminates all owned descendants, including orphaned grandchildren.
export async function startJobGuard() {
  if (process.platform !== 'win32') throw failure('WINDOWS_REQUIRED');
  const guard = spawn(powershell, [...psArgs, '-File', path.join(RUNTIME_DIR, 'job-guard.ps1'), String(process.pid)],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => { guard.kill(); reject(failure('JOB_SETUP_TIMEOUT')); }, 15_000);
    guard.once('error', () => { clearTimeout(timer); reject(failure('JOB_SETUP_FAILED')); });
    guard.once('exit', () => { clearTimeout(timer); reject(failure('JOB_SETUP_FAILED')); });
    guard.stdout.on('data', chunk => {
      text += chunk;
      if (text.includes('JOB_READY')) { clearTimeout(timer); resolve(); }
    });
    guard.stderr.resume();
  });
  return guard;
}

export function runCommand(args, signal) {
  if (signal?.aborted) return Promise.reject(failure('CANCELLED'));
  return new Promise((resolve, reject) => {
    const runner = spawn(process.execPath, [path.join(RUNTIME_DIR, 'command-runner.mjs')], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', cancelled = false, timedOut = false, stopping;
    const stop = () => stopping ||= terminateProcessTree(runner);
    const abort = () => { cancelled = true; void stop(); };
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => { timedOut = true; void stop(); }, args.timeout_ms + 25_000);
    runner.stdin.on('error', () => {});
    runner.stdin.end(JSON.stringify(args));
    runner.stderr.resume(); runner.stdout.setEncoding('utf8');
    runner.stdout.on('data', chunk => {
      output += chunk;
      if (output.length > args.max_output_chars * 12 + 65_536) { timedOut = true; void stop(); }
    });
    runner.once('error', () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(failure('COMMAND_START_FAILED')); });
    runner.once('close', async code => {
      clearTimeout(timer); signal?.removeEventListener('abort', abort); await stopping;
      if (cancelled) return reject(failure('CANCELLED'));
      if (timedOut) return reject(failure('COMMAND_CLEANUP_TIMEOUT'));
      try {
        const message = JSON.parse(output);
        if (code !== 0 || message.error) return reject(failure(message.error || 'COMMAND_FAILED'));
        resolve(message);
      } catch { reject(failure('COMMAND_FAILED')); }
    });
    if (signal?.aborted) abort();
  });
}

export function runCommandLocal(args, signal) {
  if (signal?.aborted) return Promise.reject(failure('CANCELLED'));
  const cwd = args.cwd || process.env.USERPROFILE;
  const preamble = '$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);';
  const executable = args.shell === 'cmd' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe') : powershell;
  const argv = args.shell === 'cmd'
    ? ['/d', '/s', '/c', `"chcp 65001>nul & ${args.command}"`]
    : [...psArgs, '-EncodedCommand', Buffer.from(preamble + args.command, 'utf16le').toString('base64')];
  return new Promise((resolve, reject) => {
    const child = spawn(executable, argv, { cwd, windowsHide: true, windowsVerbatimArguments: args.shell === 'cmd', stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', stdoutTruncated = false, stderrTruncated = false;
    let timedOut = false, cancelled = false, stopping, done = false;
    const stop = () => stopping ||= terminateProcessTree(child);
    const abort = () => { cancelled = true; void stop(); };
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => { timedOut = true; void stop(); }, args.timeout_ms);
    const hardTimer = setTimeout(() => { void stop().finally(() => finish(null, failure('COMMAND_CLEANUP_TIMEOUT'))); }, args.timeout_ms + 10_000);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { const left = args.max_output_chars - stdout.length; stdout += chunk.slice(0, left); stdoutTruncated ||= chunk.length > left; });
    child.stderr.on('data', chunk => { const left = args.max_output_chars - stderr.length; stderr += chunk.slice(0, left); stderrTruncated ||= chunk.length > left; });
    async function finish(code, error) {
      if (done) return; done = true;
      clearTimeout(timer); clearTimeout(hardTimer); signal?.removeEventListener('abort', abort);
      await stopping;
      if (cancelled) return reject(failure('CANCELLED', 'Command cancelled; partial effects may remain.'));
      if (error) return reject(failure(error.code === 'COMMAND_CLEANUP_TIMEOUT' ? error.code : 'COMMAND_START_FAILED'));
      resolve({ shell: args.shell, cwd: path.resolve(cwd), exit_code: timedOut ? null : code, timed_out: timedOut,
        stdout, stderr, stdout_truncated: stdoutTruncated, stderr_truncated: stderrTruncated });
    }
    child.once('error', error => { void finish(null, error); });
    child.once('close', code => { void finish(code); });
    if (signal?.aborted) abort();
  });
}
