import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DEFAULT_SHELL, GIT_EXECUTABLE, IS_WINDOWS, PROJECT_ROOT } from '../../src/paths.mjs';

// Local HTTP validation, deliberately not a ChatGPT-originated Tunnel claim.
const outputDir = path.join(PROJECT_ROOT, '.validation');
await mkdir(outputDir, { recursive: true });
const root = await mkdtemp(path.join(outputDir, 'coding-'));
const repository = path.join(root, 'project');
const external = process.env.VALIDATION_EXISTING === '1';
if (!external) await mkdir(repository);
const port = Number(process.env.VALIDATION_PORT || (external ? 8765 : 18769));
const url = `http://127.0.0.1:${port}`;
const delay = process.argv.includes('--long') ? 310 : 1;
const report = { started_at: new Date().toISOString(), transport: 'local-http', root, port,
  chatgpt_tunnel_verified: false, planning_model_behavior_verified: false, requested_seconds: delay };
let server, client;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const connect = async () => {
  client = new Client({ name: 'coding-acceptance', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp')));
};
const call = async (name, args) => {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
};
const git = (...args) => {
  const result = spawnSync(GIT_EXECUTABLE, ['-c', `safe.directory=${repository}`, '-C', repository, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
};
try {
  if (!external) {
    server = spawn(process.execPath, [path.join(PROJECT_ROOT, 'src/server.mjs')], {
      cwd: PROJECT_ROOT, windowsHide: true, stdio: 'ignore', env: { ...process.env,
        WINDOWS_COMPUTER_HTTP_PORT: String(port), WINDOWS_COMPUTER_AUDIT_DIR: path.join(root, 'runtime'),
        WINDOWS_COMPUTER_CHROME_DEVTOOLS_COMMAND: process.execPath,
        WINDOWS_COMPUTER_CHROME_DEVTOOLS_ARGS: JSON.stringify([path.join(PROJECT_ROOT, 'fixtures/fake-chrome-devtools.mjs')]),
        WINDOWS_COMPUTER_CHROME_TOOL_CACHE: path.join(root, 'chrome-tools.json') }
    });
  }
  const deadline = Date.now() + 20000;
  while (true) {
    try { report.health = await (await fetch(url + '/healthz', { signal: AbortSignal.timeout(2000) })).json(); if (report.health.ok) break; } catch {}
    if (Date.now() > deadline) throw new Error('SERVICE_NOT_READY');
    await pause(200);
  }
  await connect();
  report.tools = (await client.listTools()).tools.map(tool => tool.name);
  if (external) {
    const createCommand = IS_WINDOWS
      ? `[IO.Directory]::CreateDirectory('${repository.replaceAll("'", "''")}') | Out-Null; git -C '${repository.replaceAll("'", "''")}' init`
      : `mkdir -p '${repository.replaceAll("'", "'\\''")}' && git -C '${repository.replaceAll("'", "'\\''")}' init`;
    const created = await call('run_command', { command: createCommand, timeout_ms: 10000 });
    assert.equal(created.exit_code, 0);
  }
  await writeFile(path.join(repository, 'calc.mjs'), 'export const multiply = (a, b) => a + b;\n');
  await writeFile(path.join(repository, 'test.mjs'), "import assert from 'node:assert/strict'; import {multiply} from './calc.mjs'; assert.equal(multiply(2,3),6); console.log('tests-ok');\n");
  await writeFile(path.join(repository, 'notes.txt'), 'baseline\n');
  git('init'); git('config', 'user.name', 'MCP validation'); git('config', 'user.email', 'validation@example.invalid');
  git('add', '.'); git('commit', '-m', 'fixture');
  const userText = 'baseline\npre-existing user change\n';
  await writeFile(path.join(repository, 'notes.txt'), userText);
  const before = await call('read_file', { root: repository, path: 'calc.mjs' });
  await call('project_context', { cwd: repository });
  await call('apply_patch', { root: repository, operations: [{ action: 'update', path: 'calc.mjs', expected_sha256: before.version.sha256,
    edits: [{ old_text: 'a + b', new_text: 'a * b' }] }] });
  const jobCommand = IS_WINDOWS
    ? `Write-Output 'started'; Start-Sleep -Seconds ${delay}; & '${process.execPath.replaceAll("'", "''")}' test.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; Set-Content result.txt 'verified'`
    : `echo started; sleep ${delay}; '${process.execPath.replaceAll("'", "'\\''")}' test.mjs && printf 'verified\\n' > result.txt`;
  const job = await call('start_job', { cwd: repository, shell: DEFAULT_SHELL, timeout_ms: 360000,
    command: jobCommand, artifacts: ['result.txt'] });
  report.job_id = job.id;
  await client.close(); client = null;
  console.log(JSON.stringify({ stage: 'disconnected', job_id: job.id, seconds: delay }));
  await pause(500); await connect();
  let cursor, state, log = '', lastProgress = Date.now();
  const jobDeadline = Date.now() + 370000;
  do {
    const result = await call('read_job', { job_id: job.id, cursor, max_bytes: 1024 });
    state = result.job; cursor = result.cursor; log += result.events.map(event => event.text).join('');
    if (Date.now() - lastProgress > 20000) { console.log(JSON.stringify({ stage: state.status, job_id: job.id })); lastProgress = Date.now(); }
    if (Date.now() > jobDeadline) throw new Error('VALIDATION_JOB_TIMEOUT');
    if (['queued', 'running', 'cancelling'].includes(state.status)) await pause(1000);
  } while (['queued', 'running', 'cancelling'].includes(state.status));
  assert.equal(state.status, 'completed'); assert.equal(state.exit_code, 0); assert.match(log, /tests-ok/);
  report.elapsed_job_ms = Date.parse(state.completed_at) - Date.parse(state.started_at);
  if (delay > 300) assert.ok(report.elapsed_job_ms > 300000);
  assert.equal(await readFile(path.join(repository, 'notes.txt'), 'utf8'), userText);
  assert.equal(state.artifacts[0].exists, true);
  const diff = await call('git_diff', { cwd: repository });
  assert.match(diff.diff, /a \* b/); assert.match(diff.diff, /pre-existing user change/);
  git('diff', '--check');
  report.status = await call('git_status', { cwd: repository });
  report.ok = true;
} catch (error) { report.ok = false; report.error = error.message; process.exitCode = 1; }
finally {
  await client?.close().catch(() => {});
  if (server && server.exitCode === null) {
    const exited = new Promise(resolve => server.once('exit', resolve));
    server.kill('SIGTERM'); await exited;
  }
  report.completed_at = new Date().toISOString();
  await writeFile(path.join(root, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: report.ok, report: path.join(root, 'report.json'), error: report.error }));
}
