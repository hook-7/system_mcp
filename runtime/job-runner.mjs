import { spawn } from 'node:child_process';
import { IS_WINDOWS } from '../src/paths.mjs';
import { resolveShellInvocation, startJobGuard, terminateProcessTree } from '../src/core/processes.mjs';

// On Windows, a separate job handle owns this runner and every descendant.
// On Linux/POSIX, this runner leads a detached process group and forwards signals.
let input = '';
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 200000) process.exit(1);
}
try {
  const args = JSON.parse(input);
  await startJobGuard();
  const invocation = resolveShellInvocation(args);
  const env = IS_WINDOWS ? process.env : { LANG: 'C.UTF-8', ...process.env };
  const child = spawn(invocation.executable, invocation.argv, {
    cwd: args.cwd, env, windowsHide: true, windowsVerbatimArguments: invocation.verbatim, stdio: ['ignore', 'inherit', 'inherit'],
  });
  const stop = () => { void terminateProcessTree(child).finally(() => process.exit(1)); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  child.once('error', () => { process.stderr.write('JOB_START_FAILED\n'); process.exit(1); });
  child.once('exit', code => process.exit(code ?? 1));
} catch {
  process.stderr.write('JOB_START_FAILED\n'); process.exit(1);
}
