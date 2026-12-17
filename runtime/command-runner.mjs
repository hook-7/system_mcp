import { startJobGuard, runCommandLocal } from '../src/core/processes.mjs';

const controller = new AbortController();
process.on('SIGINT', () => controller.abort());
process.on('SIGTERM', () => controller.abort());

let input = '';
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 200_000) process.exit(1);
}
try {
  const args = JSON.parse(input);
  await startJobGuard();
  const result = await runCommandLocal(args, controller.signal, { detached: false });
  process.stdout.write(JSON.stringify(result), () => process.exit(0));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: /^[A-Z_]+$/.test(error.code || '') ? error.code : 'COMMAND_FAILED' }), () => process.exit(1));
}
