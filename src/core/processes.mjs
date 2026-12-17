import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { failure } from './task-queue.mjs';
import { DEFAULT_SHELL, IS_LINUX, IS_WINDOWS, PROJECT_ROOT, RUNTIME_DIR, defaultHomeDir } from '../paths.mjs';

export const ROOT = PROJECT_ROOT;
export const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export const psArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

function readLinuxProcStat(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = raw.lastIndexOf(')');
    if (closeParen < 0) return null;
    const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
    const ppid = Number(fields[1]);
    const pgid = Number(fields[2]);
    if (!Number.isInteger(ppid) || !Number.isInteger(pgid)) return null;
    return { ppid, pgid };
  } catch {
    return null;
  }
}

function collectLinuxTree(rootPid) {
  const pids = new Set([rootPid]);
  const pgids = new Set();
  const childrenByParent = new Map();
  const pgidByPid = new Map();
  try {
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      const info = readLinuxProcStat(pid);
      if (!info) continue;
      pgidByPid.set(pid, info.pgid);
      const list = childrenByParent.get(info.ppid);
      if (list) list.push(pid);
      else childrenByParent.set(info.ppid, [pid]);
    }
  } catch {}
  const queue = [rootPid];
  while (queue.length) {
    const current = queue.shift();
    const pgid = pgidByPid.get(current);
    if (pgid && pgid > 0) pgids.add(pgid);
    for (const childPid of childrenByParent.get(current) || []) {
      if (!pids.has(childPid)) {
        pids.add(childPid);
        queue.push(childPid);
      }
    }
  }
  return { pids, pgids };
}

function signalPid(target, signal) {
  try { process.kill(target, signal); } catch {}
}

export function resolveShellInvocation(args) {
  const shell = args.shell || DEFAULT_SHELL;
  if (shell === 'bash') {
    const executable = IS_WINDOWS ? 'bash' : (['/bin/bash', '/usr/bin/bash'].find(candidate => existsSync(candidate)) || 'bash');
    return { shell, executable, argv: ['-c', args.command], verbatim: false };
  }
  if (shell === 'sh') {
    const executable = IS_WINDOWS ? 'sh' : (existsSync('/bin/sh') ? '/bin/sh' : 'sh');
    return { shell, executable, argv: ['-c', args.command], verbatim: false };
  }
  if (shell === 'cmd') {
    if (!IS_WINDOWS) throw failure('COMMAND_START_FAILED');
    return {
      shell,
      executable: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),
      argv: ['/d', '/s', '/c', `"chcp 65001>nul & ${args.command}"`],
      verbatim: true,
    };
  }
  if (shell === 'powershell') {
    const preamble = '$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);';
    const encoded = Buffer.from(preamble + args.command, 'utf16le').toString('base64');
    if (IS_WINDOWS) {
      return { shell, executable: powershell, argv: [...psArgs, '-EncodedCommand', encoded], verbatim: false };
    }
    const pwsh = ['/usr/bin/pwsh', '/usr/local/bin/pwsh', '/snap/bin/pwsh'].find(candidate => existsSync(candidate)) || 'pwsh';
    return { shell, executable: pwsh, argv: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], verbatim: false };
  }
  throw failure('COMMAND_START_FAILED');
}

export async function terminateProcessTree(child) {
  if (!child?.pid) return;
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  if (IS_WINDOWS) {
    if (alreadyExited) return;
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
    return;
  }

  if (alreadyExited && (!child._pgid || child._pgidCleaned)) return;
  const myPgid = IS_LINUX ? readLinuxProcStat(process.pid)?.pgid : null;
  const knownPgids = new Set();
  if (child._pgid && child._pgid !== myPgid) knownPgids.add(child._pgid);

  const sendToTree = signal => {
    const tree = IS_LINUX ? collectLinuxTree(child.pid) : { pids: new Set([child.pid]), pgids: new Set() };
    for (const pgid of tree.pgids) {
      if (pgid !== myPgid) knownPgids.add(pgid);
    }
    for (const pgid of knownPgids) signalPid(-pgid, signal);
    for (const pid of tree.pids) signalPid(pid, signal);
  };

  sendToTree('SIGTERM');
  if (!alreadyExited && child.exitCode === null && child.signalCode === null) {
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 250);
      child.once('close', () => { clearTimeout(timer); resolve(); });
      if (child.exitCode !== null || child.signalCode !== null) { clearTimeout(timer); resolve(); }
    });
  }
  sendToTree('SIGKILL');
  if (child._pgid) child._pgidCleaned = true;
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 3000);
      child.once('close', () => { clearTimeout(timer); resolve(); });
      if (child.exitCode !== null || child.signalCode !== null) { clearTimeout(timer); resolve(); }
    });
  }
}

// On Windows, the guard owns the only job handle so parent exit or guard death
// terminates all owned descendants. On Linux/POSIX, child trees are isolated in
// process groups and cleaned up via terminateProcessTree (and systemd cgroups).
export async function startJobGuard() {
  if (!IS_WINDOWS) {
    if (process.platform === 'linux' || process.platform === 'darwin') return null;
    throw failure('WINDOWS_REQUIRED');
  }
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
    const detached = !IS_WINDOWS;
    const runner = spawn(process.execPath, [path.join(RUNTIME_DIR, 'command-runner.mjs')], { detached, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    if (detached && runner.pid) runner._pgid = runner.pid;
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

export function runCommandLocal(args, signal, { detached = !IS_WINDOWS } = {}) {
  if (signal?.aborted) return Promise.reject(failure('CANCELLED'));
  const cwd = args.cwd || defaultHomeDir();
  let invocation;
  try { invocation = resolveShellInvocation(args); }
  catch (error) { return Promise.reject(error); }
  const env = IS_WINDOWS ? process.env : { LANG: 'C.UTF-8', ...process.env };
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.executable, invocation.argv, {
      cwd, env, detached, windowsHide: true, windowsVerbatimArguments: invocation.verbatim, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (detached && child.pid) child._pgid = child.pid;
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
      resolve({ shell: invocation.shell, cwd: path.resolve(cwd), exit_code: timedOut ? null : code, timed_out: timedOut,
        stdout, stderr, stdout_truncated: stdoutTruncated, stderr_truncated: stderrTruncated });
    }
    child.once('error', error => { void finish(null, error); });
    child.once('close', code => { void finish(code); });
    if (signal?.aborted) abort();
  });
}
