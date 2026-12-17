import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, readFile, rename, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DEFAULT_SHELL, IS_WINDOWS } from "../src/paths.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 18765;
const URL_BASE = `http://127.0.0.1:${PORT}`;
let serverProcess;
let auditDirectory;
let output = "";

async function waitForHealth() {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${URL_BASE}/healthz`);
      if (response.ok) { const health = await response.json(); if (health.chrome?.status === 'connected') return health; }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`HTTP MCP did not become healthy. Output:\n${output}`);
}

test.before(async () => {
  auditDirectory = await mkdtemp(path.join(tmpdir(), "windows-computer-control-test-"));
  serverProcess = spawn(process.execPath, ["src/server.mjs"], {
    cwd: ROOT,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      WINDOWS_COMPUTER_HTTP_PORT: String(PORT),
      WINDOWS_COMPUTER_HTTP_ALLOWED_HOSTS: "100.100.10.10,yangchao-pc.hs.0-9.fun",
      WINDOWS_COMPUTER_AUDIT_DIR: auditDirectory,
      WINDOWS_COMPUTER_CHROME_DEVTOOLS_COMMAND: process.execPath,
      WINDOWS_COMPUTER_CHROME_DEVTOOLS_ARGS: JSON.stringify([path.join(ROOT, "fixtures", "fake-chrome-devtools.mjs")]),
      WINDOWS_COMPUTER_CHROME_TOOL_CACHE: path.join(auditDirectory, 'chrome-tools.json'),
    },
  });
  serverProcess.stdout.setEncoding("utf8");
  serverProcess.stderr.setEncoding("utf8");
  serverProcess.stdout.on("data", chunk => { output += chunk; });
  serverProcess.stderr.on("data", chunk => { output += chunk; });
  const health = await waitForHealth();
  assert.equal(health.ok, true);
    const packageMetadata = JSON.parse((await readFile(path.join(ROOT, 'package.json'), 'utf8')).replace(/^\uFEFF/, ''));
    assert.equal(health.version, packageMetadata.version);
    assert.equal(health.sessions, 0);
    assert.equal(health.chrome_devtools_tools, 1);
    assert.equal(health.degraded, false);
    assert.deepEqual(health.degraded_components, []);
    assert.equal(health.components.audit.status, 'healthy');
    assert.equal(health.components.chrome.status, 'connected');
    assert.equal(health.components.desktop.status, 'idle');
    assert.equal(health.components.desktop.healthy, true);
    assert.equal(health.components.desktop.mode, 'on-demand');
    assert.equal(health.components.command.status, 'ready');
    assert.equal(health.components.command.healthy, true);
    assert.equal(health.components.command.queue.closed, false);
});

test.after(async () => {
  if (serverProcess && serverProcess.exitCode === null) {
    serverProcess.kill("SIGTERM");
    await new Promise(resolve => serverProcess.once("exit", resolve));
  }
  if (auditDirectory) await rm(auditDirectory, { recursive: true, force: true });
});

async function withClient(run) {
  const client = new Client({ name: "windows-computer-control-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${URL_BASE}/mcp`));
  await client.connect(transport);
  try { return await run(client); } finally { await client.close(); }
}

async function rawMcp(body) {
  return fetch(`${URL_BASE}/mcp`, {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function mcpPayload(response) {
  const body = await response.text();
  const eventData = body.match(/^data: (.+)$/m)?.[1];
  return JSON.parse(eventData || body);
}

async function statusWithHost(host) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port: PORT, path: "/healthz", headers: { host } }, response => {
      response.resume();
      response.once("end", () => resolve(response.statusCode));
    });
    request.once("error", reject);
    request.end();
  });
}

test("advertises native and proxied chrome-devtools tools with safety annotations", async () => {
  await withClient(async client => {
    const result = await client.listTools();
    assert.equal(result.tools.length, 34);
    const names = result.tools.map(tool => tool.name).sort();
    assert.deepEqual(names, [
      "apply_patch", "cancel_job", "chrome_devtools_echo", "click_mouse", "desktop_state", "drag_mouse", "focus_window", "git_diff", "git_status",
      "launch_application", "list_files", "list_jobs", "list_windows", "move_mouse", "open_url", "press_keys", "project_context", "read_file", "read_job",
      "run_command", "screenshot", "scroll_mouse", "search_text", "start_job", "type_text",
      "vnc_click", "vnc_disconnect", "vnc_drag", "vnc_move_mouse", "vnc_press_keys", "vnc_screenshot", "vnc_scroll", "vnc_status", "vnc_type_text",
    ]);
    assert.equal(result.tools.find(tool => tool.name === "screenshot").annotations.readOnlyHint, true);
    assert.equal(result.tools.find(tool => tool.name === "run_command").annotations.destructiveHint, true);
  });
});

test("accepts independent stateless requests without an MCP session id", async () => {
  const listResponse = await rawMcp({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  assert.equal(listResponse.status, 200);
  assert.equal(listResponse.headers.get("mcp-session-id"), null);
  const listPayload = await mcpPayload(listResponse);
  assert.equal(listPayload.result.tools.length, 34);

  const discoveryResponse = await rawMcp({ jsonrpc: "2.0", id: "openai-mcp-discover", method: "server/discover", params: {} });
  assert.equal(discoveryResponse.status, 200);
  const discoveryPayload = await mcpPayload(discoveryResponse);
  assert.equal(discoveryPayload.error.code, -32601);
});

test('VNC discovery and lazy status work over HTTP without a browser; invalid keys are not audited as text', async () => {
  await withClient(async client => {
    const status = await client.callTool({ name: 'vnc_status', arguments: {} });
    assert.equal(status.isError, false);
    assert.equal(JSON.parse(status.content[0].text).status, 'idle');
    const marker = 'VNC_PRIVATE_INPUT_SHOULD_NOT_BE_AUDITED';
    const result = await client.callTool({ name: 'vnc_press_keys', arguments: { keys: [marker] } });
    assert.equal(result.isError, true);
    const text = await readFile(path.join(auditDirectory, 'audit.jsonl'), 'utf8');
    assert.ok(!text.includes(marker));
  });
});

test("keeps Host validation enabled while allowing configured tailnet hosts", async () => {
  assert.equal(await statusWithHost("untrusted.example"), 403);
  assert.equal(await statusWithHost("100.100.10.10:8765"), 200);
  assert.equal(await statusWithHost("yangchao-pc.hs.0-9.fun:8765"), 200);
});

test("advertises and serves multiple MCP skills", async () => {
  const initializeResponse = await rawMcp({
    jsonrpc: "2.0", id: "init", method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "skill-test", version: "1.0.0" } },
  });
  const initializePayload = await mcpPayload(initializeResponse);
  assert.deepEqual(initializePayload.result.capabilities.extensions["io.modelcontextprotocol/skills"], {});
  assert.match(initializePayload.result.instructions, /start with chrome_devtools_\*/);

  const listPayload = await mcpPayload(await rawMcp({ jsonrpc: "2.0", id: 20, method: "skills/list", params: {} }));
  assert.equal(listPayload.result.skills.length, 4);
  assert.deepEqual(listPayload.result.skills.map(skill => skill.frontmatter.name).sort(), ["browser-cdp-first", "planning", "software-engineering", "vnc-visual-control"]);
  const skill = listPayload.result.skills.find(skill => skill.frontmatter.name === "browser-cdp-first");
  assert.ok(skill);
  assert.match(skill.frontmatter.description, /remote VNC visual fallback/);
  assert.match(skill.resources[0].digest, /^sha256:[0-9a-f]{64}$/);

  const getPayload = await mcpPayload(await rawMcp({
    jsonrpc: "2.0", id: 21, method: "skills/get", params: { uri: skill.uri },
  }));
  assert.deepEqual(getPayload.result.skill, skill);

  const readPayload = await mcpPayload(await rawMcp({
    jsonrpc: "2.0", id: 22, method: "resources/read", params: { uri: skill.uri },
  }));
  assert.equal(readPayload.result.contents.length, 1);
  assert.equal(readPayload.result.contents[0].uri, skill.uri);
  assert.match(readPayload.result.contents[0].text, /vnc-visual-control/);
});

test("accepts connector-qualified tool names", async () => {
  const response = await rawMcp({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "windows_computer_control.desktop_state", arguments: {} },
  });
  assert.equal(response.status, 200);
  const payload = await mcpPayload(response);
  assert.equal(payload.id, 2);
  assert.ok(payload.result);
  assert.doesNotMatch(payload.result.content[0].text, /Unknown tool/);
});

test("runs bounded shell commands", async () => {
  await withClient(async client => {
    const shells = IS_WINDOWS ? ["powershell", "cmd"] : ["bash", "sh"];
    for (const shell of shells) {
      const result = await client.callTool({ name: "run_command", arguments: { shell, command: "echo command-ok", timeout_ms: 10_000 } });
      assert.equal(result.isError, false);
      const payload = JSON.parse(result.content[0].text);
      assert.equal(payload.exit_code, 0);
      assert.match(payload.stdout, /command-ok/);
    }
  });
});

test("forwards chrome-devtools tool calls and results", async () => {
  await withClient(async client => {
    const result = await client.callTool({ name: "chrome_devtools_echo", arguments: { message: "hello" } });
    assert.equal(result.isError, false);
    assert.equal(result.content[0].text, "chrome:hello");
  });
});

const codexCheck = IS_WINDOWS
  ? spawnSync('where.exe', ['codex.exe'], { windowsHide: true })
  : spawnSync('which', ['codex']);
test("runs codex non-interactively when installed", { skip: codexCheck.status !== 0 }, async () => {
  await withClient(async client => {
    const command = IS_WINDOWS ? "codex.exe --version" : "codex --version";
    const version = await client.callTool({ name: "run_command", arguments: { command, timeout_ms: 10_000 } });
    assert.equal(version.isError, false);
    assert.match(JSON.parse(version.content[0].text).stdout, /codex-cli/);

  });
});

test('enforces timeout/output bounds', async () => {
  await withClient(async client => {
    const sleepCmd = IS_WINDOWS ? "Start-Sleep -Seconds 2" : "sleep 2";
    const timeout = await client.callTool({ name: "run_command", arguments: { command: sleepCmd, timeout_ms: 200 } });
    assert.equal(JSON.parse(timeout.content[0].text).timed_out, true);

    const outputCmd = IS_WINDOWS ? "Write-Output ('x' * 5000)" : `"${process.execPath}" -e "console.log('x'.repeat(5000))"`;
    const truncated = await client.callTool({ name: "run_command", arguments: { command: outputCmd, max_output_chars: 1000 } });
    assert.equal(JSON.parse(truncated.content[0].text).stdout_truncated, true);
  });
});

test('rejects incomplete coordinates and conflicting screenshot targets without acting', async () => {
  await withClient(async client => {
    for (const [name, args] of [['click_mouse', { x: 10 }], ['drag_mouse', { from_x: 1, to_x: 2, to_y: 3 }], ['screenshot', { handle: '0x123', monitor_index: 0 }]]) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(JSON.parse(result.content[0].text).error, 'INVALID_ARGUMENTS');
    }
  });
});

test('does not audit secrets from unknown tools, invalid input or browser values', async () => {
  const secret = 'secret-marker-please-never-log';
  await withClient(async client => {
    await client.callTool({ name: 'unknown', arguments: { secret } });
    await client.callTool({ name: 'move_mouse', arguments: { x: secret, y: 0 } });
    await client.callTool({ name: 'chrome_devtools_echo', arguments: { message: secret } });
    await client.callTool({ name: 'run_command', arguments: { command: IS_WINDOWS ? `Write-Output '${secret}'` : `printf '%s\\n' '${secret}'` } });
  });
  const log = await readFile(path.join(auditDirectory, 'audit.jsonl'), 'utf8');
  assert.equal(log.includes(secret), false);
  assert.match(log, /execution_ms/);
});

test('cancels an active command on HTTP disconnect and admits the next call', async () => {
  const abort = new AbortController();
  const pending = fetch(`${URL_BASE}/mcp`, {
    method: 'POST', signal: abort.signal,
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 444, method: 'tools/call', params: { name: 'run_command', arguments: { command: IS_WINDOWS ? 'Start-Sleep -Seconds 60' : 'sleep 60' } } }),
  }).then(r => r.text()).catch(() => {});
  for (let i = 0; i < 50; i++) {
    const health = await (await fetch(`${URL_BASE}/healthz`)).json();
    if (health.queues.command.active) break;
    await new Promise(r => setTimeout(r, 100));
  }
  abort.abort(); await pending;
  const start = Date.now();
  await withClient(async client => {
    const result = await client.callTool({ name: 'run_command', arguments: { command: 'echo recovered', timeout_ms: 3000 } });
    assert.equal(result.isError, false); assert.match(result.content[0].text, /recovered/);
  });
  assert.ok(Date.now() - start < 10_000);
});

test("captures desktop state and a PNG screenshot when an interactive desktop is available", async t => {
  await withClient(async client => {
    const state = await client.callTool({ name: "desktop_state", arguments: {} });
    if (state.isError) return t.skip(state.content[0].text);
    assert.ok(JSON.parse(state.content[0].text).virtual_screen);

    const screenshot = await client.callTool({ name: "screenshot", arguments: {} });
    if (screenshot.isError && JSON.parse(screenshot.content[0].text).error === 'DESKTOP_CAPTURE_UNAVAILABLE') return t.skip('Windows display capture is unavailable (RDP display may be suspended).');
    assert.equal(screenshot.isError, false, JSON.stringify(screenshot));
    const image = screenshot.content.find(item => item.type === "image");
    assert.equal(image.mimeType, "image/png");
    assert.ok(image.data.length > 1000);
  });
});

test("rejects invalid tool input through the MCP schema", async () => {
  await withClient(async client => {
    const result = await client.callTool({ name: "move_mouse", arguments: { x: "not-a-number", y: 0 } });
    assert.equal(result.isError, true);
  });
});

test('Chrome child loss leaves HTTP/native tools operational and restores the browser', async () => {
  await withClient(async client => {
    const before = await (await fetch(`${URL_BASE}/healthz`)).json();
    const crash = await client.callTool({ name: 'chrome_devtools_echo', arguments: { message: '__crash__' } });
    assert.equal(crash.isError, true);
    const health = await (await fetch(`${URL_BASE}/healthz`)).json();
    assert.equal(health.ok, true); assert.equal(health.degraded, true);
    assert.equal(health.chrome_devtools_tools, 1);
    assert.ok(health.degraded_components.includes('chrome'));
    assert.equal(health.components.chrome.healthy, false);
    assert.equal(health.components.command.healthy, true);
    // A preceding capture may have faulted on a suspended RDP display. Chrome
    // recovery must preserve that independent component's actual state.
    assert.equal(health.components.desktop.healthy, before.components.desktop.healthy);
    const unavailable = await client.callTool({ name: 'chrome_devtools_echo', arguments: { message: 'not-replayed' } });
    assert.equal(JSON.parse(unavailable.content[0].text).error, 'CHROME_UNAVAILABLE');
    const command = await client.callTool({ name: 'run_command', arguments: { command: 'echo native-alive' } });
    assert.match(command.content[0].text, /native-alive/);
    await waitForHealth();
    const restored = await client.callTool({ name: 'chrome_devtools_echo', arguments: { message: 'restored' } });
    assert.equal(restored.content[0].text, 'chrome:restored');
  });
});

test('audit failure prevents actions, changes health and recovers after repair', async () => {
  const backup = auditDirectory + '-backup';
  await rename(auditDirectory, backup);
  try {
    await writeFile(auditDirectory, 'block-directory');
    await withClient(async client => {
      const result = await client.callTool({ name: 'run_command', arguments: { command: 'echo should-not-execute' } });
      assert.equal(JSON.parse(result.content[0].text).error, 'AUDIT_UNAVAILABLE');
    });
    const failedHealth = await (await fetch(`${URL_BASE}/healthz`)).json();
    assert.equal(failedHealth.audit_healthy, false);
    assert.equal(failedHealth.ok, false);
    assert.equal(failedHealth.components.audit.status, 'unhealthy');
    assert.ok(failedHealth.degraded_components.includes('audit'));
  } finally { await rm(auditDirectory, { force: true }); await rename(backup, auditDirectory); }
  await withClient(client => client.callTool({ name: 'chrome_devtools_echo', arguments: { message: 'audit-recovered' } }));
  const recoveredHealth = await (await fetch(`${URL_BASE}/healthz`)).json();
  assert.equal(recoveredHealth.audit_healthy, true);
  assert.equal(recoveredHealth.components.audit.status, 'healthy');
  assert.equal(recoveredHealth.degraded_components.includes('audit'), false);
});

test("refuses non-loopback listener configuration", async () => {
  const child = spawn(process.execPath, ["src/server.mjs"], {
    cwd: ROOT,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, WINDOWS_COMPUTER_HTTP_HOST: "0.0.0.0", WINDOWS_COMPUTER_HTTP_PORT: "18766" },
  });
  let errorOutput = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { errorOutput += chunk; });
  const exitCode = await new Promise(resolve => child.once("exit", resolve));
  assert.notEqual(exitCode, 0);
  assert.match(errorOutput, /non-loopback listeners are forbidden/);
});

test('coding file tools work through stateless MCP calls with conflict-safe versions', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'mcp-http-files-'));
  try {
    await writeFile(path.join(root, 'hello.txt'), 'one\r\ntwo\r\n', 'utf8');
    const readPayload = await mcpPayload(await rawMcp({ jsonrpc: '2.0', id: 401, method: 'tools/call', params: { name: 'read_file', arguments: { root, path: 'hello.txt', start_line: 1, max_lines: 10 } } }));
    assert.equal(readPayload.result.isError, false);
    const before = JSON.parse(readPayload.result.content[0].text); assert.equal(before.newline, 'crlf');
    const patchPayload = await mcpPayload(await rawMcp({ jsonrpc: '2.0', id: 402, method: 'tools/call', params: { name: 'apply_patch', arguments: { root, operations: [{ path: 'hello.txt', action: 'update', expected_sha256: before.version.sha256, edits: [{ old_text: 'two', new_text: 'changed' }] }] } } }));
    assert.equal(patchPayload.result.isError, false);
    const afterPayload = await mcpPayload(await rawMcp({ jsonrpc: '2.0', id: 403, method: 'tools/call', params: { name: 'read_file', arguments: { root, path: 'hello.txt' } } }));
    assert.match(JSON.parse(afterPayload.result.content[0].text).text, /changed/);
    const conflict = await mcpPayload(await rawMcp({ jsonrpc: '2.0', id: 404, method: 'tools/call', params: { name: 'apply_patch', arguments: { root, operations: [{ path: 'hello.txt', action: 'delete', expected_sha256: before.version.sha256 }] } } }));
    assert.equal(conflict.result.isError, true); assert.match(conflict.result.content[0].text, /FILE_VERSION_CONFLICT/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('start_job survives client/request boundaries and read_job reconnects by id', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'mcp-http-job-'));
  try {
    const command = IS_WINDOWS
      ? "Write-Output 'reconnect-start'; Start-Sleep -Milliseconds 400; Write-Output 'reconnect-done'"
      : "echo reconnect-start; sleep 0.4; echo reconnect-done";
    const startedPayload = await mcpPayload(await rawMcp({ jsonrpc: '2.0', id: 410, method: 'tools/call', params: { name: 'start_job', arguments: { shell: DEFAULT_SHELL, cwd: root, timeout_ms: 360000, command } } }));
    assert.equal(startedPayload.result.isError, false);
    const id = JSON.parse(startedPayload.result.content[0].text).id; assert.match(id, /^[0-9a-f-]{36}$/i);
    let final, events = [], cursor;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const payload = await mcpPayload(await rawMcp({ jsonrpc: '2.0', id: 411, method: 'tools/call', params: { name: 'read_job', arguments: { job_id: id, cursor, max_bytes: 65536 } } }));
      assert.equal(payload.result.isError, false);
      const value = JSON.parse(payload.result.content[0].text); events.push(...value.events); cursor = value.cursor; final = value.job;
      if (['completed', 'failed', 'cancelled', 'timed_out', 'interrupted'].includes(final.status)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(final.status, 'completed'); assert.equal(final.timeout_ms, 360000);
    assert.match(events.map(event => event.text).join(''), /reconnect-start/); assert.match(events.map(event => event.text).join(''), /reconnect-done/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
