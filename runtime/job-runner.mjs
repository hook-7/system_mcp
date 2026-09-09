import { spawn } from 'node:child_process';
import path from 'node:path';
import { startJobGuard, powershell, psArgs } from '../src/core/processes.mjs';

// A separate job handle owns this runner and every descendant. Killing only the
// runner is sufficient even when the caller cannot enumerate its process tree.
let input = '';
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 200000) process.exit(1);
}
try {
  const args = JSON.parse(input);
  await startJobGuard();
  const cmd = args.shell === 'cmd';
  const executable = cmd ? path.join(process.env.SystemRoot, 'System32', 'cmd.exe') : powershell;
  const preamble = '$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);';
  const argv = cmd ? ['/d', '/s', '/c', `"chcp 65001>nul & ${args.command}"`]
    : [...psArgs, '-EncodedCommand', Buffer.from(preamble + args.command, 'utf16le').toString('base64')];
  const child = spawn(executable, argv, {
    cwd: args.cwd, windowsHide: true, windowsVerbatimArguments: cmd, stdio: ['ignore', 'inherit', 'inherit']
  });
  child.once('error', () => { process.stderr.write('JOB_START_FAILED\n'); process.exit(1); });
  child.once('exit', code => process.exit(code ?? 1));
} catch {
  process.stderr.write('JOB_START_FAILED\n'); process.exit(1);
}
