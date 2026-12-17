import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";

import { ChromeProxy } from './core/chrome-devtools-proxy.mjs';
import { createCodingTools } from './core/coding-tools.mjs';
import { DesktopWorker } from './core/desktop-worker.mjs';
import { JobManager } from './core/job-manager.mjs';
import { AuthManager, loadAuthConfig } from './core/oauth.mjs';
import { TaskQueue, failure } from './core/task-queue.mjs';
import { RotatingLog } from './core/rotating-log.mjs';
import { SkillRegistry } from './core/skill-registry.mjs';
import { createVncTools } from './core/vnc-tools.mjs';
import { runCommand, startJobGuard } from './core/processes.mjs';
import { DEFAULT_SHELL, PROJECT_ROOT, SKILLS_DIR, SUPPORTED_SHELLS, defaultDataDir } from './paths.mjs';

const ROOT = PROJECT_ROOT;
const packageMetadata = JSON.parse((await readFile(path.join(ROOT, "package.json"), "utf8")).replace(/^\uFEFF/, ""));
const SERVER = { name: "windows-computer-control", version: packageMetadata.version };
const AUDIT_DIR = process.env.WINDOWS_COMPUTER_AUDIT_DIR || defaultDataDir();
const AUDIT_FILE = path.join(AUDIT_DIR, "audit.jsonl");
const JOB_DIR = process.env.WINDOWS_COMPUTER_JOB_DIR || path.join(AUDIT_DIR, "jobs");
const HOST = process.env.WINDOWS_COMPUTER_HTTP_HOST || "127.0.0.1";
const PORT = Number(process.env.WINDOWS_COMPUTER_HTTP_PORT || "8765");
const EXTRA_ALLOWED_HOSTS = (process.env.WINDOWS_COMPUTER_HTTP_ALLOWED_HOSTS || "")
  .split(",").map(value => value.trim()).filter(Boolean);
const CONNECTOR_TOOL_PREFIX = "windows_computer_control.";

const SkillsListRequestSchema = z.object({
  method: z.literal("skills/list"),
  params: z.object({ cursor: z.string().optional() }).optional(),
});
const SkillsGetRequestSchema = z.object({
  method: z.literal("skills/get"),
  params: z.object({ uri: z.string() }),
});

if (HOST !== "127.0.0.1") throw new Error("WINDOWS_COMPUTER_HTTP_HOST must be 127.0.0.1; non-loopback listeners are forbidden.");
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error("WINDOWS_COMPUTER_HTTP_PORT must be an integer from 1 to 65535.");

const authConfig = loadAuthConfig(process.env, path.join(AUDIT_DIR, 'oauth-tokens.json'));
const authManager = new AuthManager(authConfig);
const requestContext = new AsyncLocalStorage();
const desktopQueue = new TaskQueue({ concurrency: 1 });
const commandQueue = new TaskQueue({ concurrency: 3, waitMs: 10_000 });
const desktopWorker = new DesktopWorker();
const chrome = new ChromeProxy();
const auditLog = new RotatingLog(AUDIT_FILE);
const jobManager = new JobManager({ queue: commandQueue, directory: JOB_DIR });
const codingTools = createCodingTools(jobManager);
const vncTools = createVncTools();
const skillRegistry = await new SkillRegistry({ root: SKILLS_DIR }).load();
const shutdownController = new AbortController();
const startedAt = Date.now();
await startJobGuard();
await authManager.init();
await jobManager.init();
chrome.start();

const toolDefinitions = [
  {
    name: "desktop_state", title: "Read desktop state", description: "Read virtual-screen bounds, cursor position, and the foreground window before acting.",
    inputSchema: {}, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "screenshot", title: "Capture desktop screenshot", description: "Capture the desktop, a window, monitor, or region as PNG. Optional scaling returns coordinate mapping; monitor indexes follow desktop_state.monitors.",
    inputSchema: {
      handle: z.string().regex(/^(0x)?[0-9a-fA-F]+$/).optional(), monitor_index: z.number().int().min(0).optional(),
      region: z.object({ x: z.number().int(), y: z.number().int(), width: z.number().int().min(1), height: z.number().int().min(1) }).optional(),
      max_width: z.number().int().min(1).max(32768).optional(), max_height: z.number().int().min(1).max(32768).optional(),
    }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "list_windows", title: "List desktop windows", description: "List visible top-level windows with stable handles, titles, process IDs, and executable names.",
    inputSchema: {}, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "focus_window", title: "Focus a window", description: "Restore and focus a visible window. Prefer the exact handle returned by list_windows.",
    inputSchema: { handle: z.string().optional().describe("Hex handle such as 0x12345."), title_contains: z.string().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "move_mouse", title: "Move the mouse", description: "Move the mouse cursor to absolute virtual-desktop coordinates.",
    inputSchema: { x: z.number().int(), y: z.number().int() }, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "click_mouse", title: "Click the mouse", description: "Click at the current cursor position, or move to x/y first. Verify consequential clicks with a screenshot.",
    inputSchema: { button: z.enum(["left", "right", "middle"]).default("left"), clicks: z.number().int().min(1).max(3).default(1), x: z.number().int().optional(), y: z.number().int().optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "drag_mouse", title: "Drag the mouse", description: "Drag from the current cursor position, or optional from_x/from_y, to an absolute destination.",
    inputSchema: { button: z.enum(["left", "right"]).default("left"), from_x: z.number().int().optional(), from_y: z.number().int().optional(), to_x: z.number().int(), to_y: z.number().int(), duration_ms: z.number().int().min(0).max(5000).default(300) },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "scroll_mouse", title: "Scroll the mouse", description: "Scroll vertically at the cursor. Positive delta scrolls up; negative scrolls down. 120 is one notch.",
    inputSchema: { delta: z.number().int().min(-12000).max(12000) }, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "type_text", title: "Type text", description: "Type Unicode text into the focused control using Windows input events. Text is not stored in the audit log.",
    inputSchema: { text: z.string().max(20000) }, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "press_keys", title: "Press keyboard keys", description: "Press a key or chord. Examples: [\"CTRL\",\"L\"], [\"ALT\",\"TAB\"], [\"ENTER\"].",
    inputSchema: { keys: z.array(z.string()).min(1).max(8), repeat: z.number().int().min(1).max(20).default(1) },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "launch_application", title: "Launch an application", description: "Launch an executable or registered application directly, without a command shell. Arguments are passed as an array.",
    inputSchema: { path: z.string().min(1), arguments: z.array(z.string()).max(64).default([]) }, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "open_url", title: "Open a web URL", description: "Open an http or https URL in the user's default browser. Other URI schemes are rejected.",
    inputSchema: { url: z.string().min(1) }, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "run_command", title: "Run a command", description: "Run a bounded, non-interactive shell command (PowerShell/CMD on Windows; bash/sh/pwsh on Linux) as the logged-in user. Interactive programs such as the Codex TUI are unsupported; use non-interactive commands such as codex exec.",
    inputSchema: {
      shell: z.enum(SUPPORTED_SHELLS).default(DEFAULT_SHELL), command: z.string().min(1).max(20000),
      cwd: z.string().optional().describe("Existing local working directory. Defaults to the current user's home directory."),
      timeout_ms: z.number().int().min(100).max(300000).default(60000), max_output_chars: z.number().int().min(1000).max(500000).default(100000),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
];
toolDefinitions.push(...codingTools.definitions);
toolDefinitions.push(...vncTools.definitions);

function chromeDefinitions() {
  return chrome.tools.map(tool => ({ ...tool, name: 'chrome_devtools_' + tool.name, title: 'Chrome DevTools: ' + (tool.title || tool.name) }));
}
function isChromeTool(name) { return chrome.tools.some(tool => 'chrome_devtools_' + tool.name === name); }

function textContent(value) {
  return [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }];
}

function sanitizedArgs(name, args) {
  const safe = { ...args };
  if (["type_text", "vnc_type_text"].includes(name) && typeof safe.text === "string") safe.text = { length: safe.text.length, sha256: createHash("sha256").update(safe.text).digest("hex") };
  if (name === 'vnc_press_keys') return { key_count: safe.keys?.length, repeat: safe.repeat };
  if (name === "launch_application" && Array.isArray(safe.arguments)) safe.arguments = { count: safe.arguments.length };
  if (["run_command", "start_job"].includes(name) && typeof safe.command === "string") safe.command = { length: safe.command.length, sha256: createHash("sha256").update(safe.command).digest("hex") };
  if (name === "apply_patch" && Array.isArray(safe.operations)) safe.operations = safe.operations.map(operation => ({ path: operation.path, action: operation.action, expected_sha256: operation.expected_sha256 || null, has_content: typeof operation.content === "string", edits: operation.edits?.length || 0 }));
  if (name === "search_text" && typeof safe.query === "string") safe.query = { length: safe.query.length, sha256: createHash("sha256").update(safe.query).digest("hex") };
  if (name.startsWith('chrome_devtools_')) return { proxied: "chrome-devtools", argument_keys: Object.keys(safe).sort() };
  if (name === "open_url" && typeof safe.url === "string") {
    try { const u = new URL(safe.url); safe.url = `${u.protocol}//${u.host}${u.pathname}`; } catch { safe.url = "invalid"; }
  }
  return safe;
}

async function audit(name, args, ok, detail = '', timing = {}) {
  const context = requestContext.getStore() || {};
  const event = {
    timestamp: new Date().toISOString(), transport: 'streamable-http', session_id: null,
    request_id: context.requestId || null, source: context.source || 'loopback', auth_mode: context.authMode || 'none', tool: name,
    arguments: sanitizedArgs(name, args), ok, detail, chrome_state: chrome.status, chrome_reconnects: chrome.reconnects, ...timing,
  };
  try { await auditLog.write(JSON.stringify(event) + '\n'); }
  catch { throw failure('AUDIT_UNAVAILABLE'); }
}

function validateArguments(name, args) {
  if (name === 'click_mouse' && (args.x === undefined) !== (args.y === undefined)) throw failure('INVALID_ARGUMENTS', 'x and y must be provided together.');
  if (name === 'drag_mouse' && (args.from_x === undefined) !== (args.from_y === undefined)) throw failure('INVALID_ARGUMENTS', 'from_x and from_y must be provided together.');
  if (name === 'screenshot' && [args.handle, args.monitor_index, args.region].filter(v => v !== undefined).length > 1) throw failure('INVALID_ARGUMENTS', 'Choose one capture target.');
}

async function callTool(name, args = {}, signal, timing) {
  if (vncTools.has(name)) return vncTools.call(name, args, signal, timing, () => audit(name, args, null, 'started', timing));
  if (name === "open_url") {
    const u = new URL(args.url);
    if (!["http:", "https:"].includes(u.protocol)) throw new Error("Only http and https URLs are allowed.");
  }
  if (name === "focus_window" && !args.handle && !args.title_contains) throw new Error("Either handle or title_contains is required.");
  if (name === "launch_application") {
    const executable = path.posix.basename(String(args.path || "").replaceAll("\\", "/")).toLowerCase().replace(/\.exe$/, "");
    const blocked = new Set(["cmd", "powershell", "pwsh", "wt", "wsl", "bash", "sh", "zsh", "dash", "fish", "python", "python3", "py", "node", "deno", "bun", "ruby", "perl", "wscript", "cscript", "mshta", "rundll32", "reg", "regedit"]);
    if (blocked.has(executable)) throw new Error(`Launching command or script interpreters is blocked: ${executable}`);
  }

  if (codingTools.has(name)) {
    await audit(name, args, null, 'started', timing);
    const started = performance.now();
    const result = await codingTools.call(name, args);
    timing.execution_ms = Math.round(performance.now() - started);
    return textContent(result);
  }

  const queue = name === 'run_command' ? commandQueue : desktopQueue;
  const result = await queue.run(async () => {
    await audit(name, args, null, 'started', timing);
    if (signal.aborted) throw failure('CANCELLED');
    return name === 'run_command' ? runCommand(args, signal) : desktopWorker.call(name, args, signal);
  }, { signal, timing });
  if (name === 'screenshot') {
    const { data, ...metadata } = result;
    return [...textContent(metadata), { type: 'image', data, mimeType: 'image/png' }];
  }
  return textContent(result);
}

function createServer() {
  const server = new Server(SERVER, {
    capabilities: {
      tools: {},
      resources: {},
      extensions: { "io.modelcontextprotocol/skills": {} },
    },
    instructions: "Use the bundled software-engineering skill for code work and the planning skill only when the user explicitly asks to plan before editing. Prefer structured project/file/Git/job tools over shell text manipulation when they fit. For Chrome/browser tasks, start with chrome_devtools_*. For the configured remote browser's visual surfaces, use the vnc-visual-control skill and vnc_* tools, starting with vnc_screenshot. Native Windows desktop tools target the local host, not the remote browser. Verify outcomes, preserve existing user changes, respect host-required confirmations, and stay within the user's requested scope.",
  });

  server.setRequestHandler(SkillsListRequestSchema, async request => skillRegistry.list(request.params?.cursor));

  server.setRequestHandler(SkillsGetRequestSchema, async request => skillRegistry.get(request.params.uri));

  server.setRequestHandler(ReadResourceRequestSchema, async request => skillRegistry.read(request.params.uri));

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      ...toolDefinitions.map(definition => ({
        name: definition.name,
        title: definition.title,
        description: definition.description,
        inputSchema: z.toJSONSchema(z.object(definition.inputSchema), { target: "draft-7" }),
        annotations: definition.annotations,
      })),
      ...chromeDefinitions(),
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request.params.name;
    const incomingArgs = request.params.arguments || {};
    const context = requestContext.getStore();
    const signal = AbortSignal.any([extra.signal, context?.signal, shutdownController.signal].filter(Boolean));
    const timing = {};
    let args = {}, known = false;
    try {
      if (isChromeTool(name)) {
        known = true; args = incomingArgs;
        await audit(name, args, null, 'started');
        const started = performance.now();
        const result = await chrome.call(name.slice('chrome_devtools_'.length), args, signal);
        timing.execution_ms = Math.round(performance.now() - started);
        await audit(name, args, !result.isError, result.isError ? 'CHROME_TOOL_ERROR' : 'completed', timing).catch(() => {});
        return result;
      }
      const definition = toolDefinitions.find(tool => tool.name === name);
      if (!definition) throw failure('UNKNOWN_TOOL');
      known = true;
      const parsed = z.object(definition.inputSchema).safeParse(incomingArgs);
      if (!parsed.success) throw failure('INVALID_ARGUMENTS');
      args = parsed.data;
      validateArguments(name, args);
      const content = await callTool(name, args, signal, timing);
      await audit(name, args, true, 'completed', timing).catch(() => {});
      return { content, isError: false };
    } catch (error) {
      const code = signal.aborted ? 'CANCELLED' : (/^[A-Z_]+$/.test(error.code || '') ? error.code : 'TOOL_FAILED');
      await audit(known ? name : 'unknown', args, false, code, timing).catch(() => {});
      return { content: textContent({ error: code, message: code === 'CANCELLED' || code === 'DESKTOP_WORKER_LOST' || name.startsWith('vnc_') ? 'Operation failed or interrupted; partial effects may remain. Do not replay input automatically. Inspect vnc_status and get a fresh screenshot.' : code }), isError: true };
    }
  });
  return server;
}

function jsonRpcError(res, status, message) {
  res.status(status).json({ jsonrpc: "2.0", error: { code: status === 400 ? -32000 : -32603, message }, id: null });
}

function normalizeConnectorToolNames(body) {
  const messages = Array.isArray(body) ? body : [body];
  for (const message of messages) {
    const name = message?.method === "tools/call" ? message.params?.name : null;
    if (typeof name === "string" && name.startsWith(CONNECTOR_TOOL_PREFIX)) {
      message.params.name = name.slice(CONNECTOR_TOOL_PREFIX.length);
    }
  }
  return body;
}

function healthSnapshot() {
  const shuttingDown = shutdownController.signal.aborted;
  const chromeState = chrome.state;
  const desktopState = desktopWorker.state;
  const desktopQueueState = desktopQueue.state;
  const commandQueueState = commandQueue.state;
  const desktopStatus = desktopState.last_error ? 'faulted' : (desktopState.status === 'stopped' ? 'idle' : desktopState.status);
  const components = {
    audit: { status: auditLog.healthy ? 'healthy' : 'unhealthy', healthy: auditLog.healthy, critical: true },
    chrome: { status: chromeState.status, healthy: chromeState.status === 'connected', critical: false, tools: chromeState.tools, reconnects: chromeState.reconnects },
    desktop: {
      status: desktopStatus, healthy: !shuttingDown && !desktopState.last_error && !desktopQueueState.closed, critical: false, mode: 'on-demand',
      worker_status: desktopState.status, pid: desktopState.pid, restarts: desktopState.restarts, last_error: desktopState.last_error,
      last_failure_at: desktopState.last_failure_at, queue: desktopQueueState,
    },
    command: { status: shuttingDown || commandQueueState.closed ? 'stopped' : 'ready', healthy: !shuttingDown && !commandQueueState.closed, critical: true, queue: commandQueueState },
    jobs: { status: shuttingDown ? 'stopping' : 'ready', healthy: !shuttingDown, critical: false, ...jobManager.state },
    vnc: { ...vncTools.controller.state, critical: false },
  };
  const degradedComponents = Object.entries(components).filter(([, state]) => !state.healthy).map(([name]) => name);
  return {
    ok: !shuttingDown && components.audit.healthy && components.command.healthy, server: SERVER.name, version: SERVER.version, pid: process.pid,
    transport: 'streamable-http-stateless', sessions: 0, chrome_devtools_tools: chrome.tools.length,
    auth: authManager.state,
    degraded: degradedComponents.length > 0, degraded_components: degradedComponents, components,
    chrome: chromeState, desktop_worker: desktopState, queues: { desktop: desktopQueueState, command: commandQueueState }, audit_healthy: auditLog.healthy,
    uptime_ms: Date.now() - startedAt,
  };
}

const app = createMcpExpressApp({
  host: HOST,
  allowedHosts: [...new Set(["127.0.0.1", "localhost", "[::1]", ...(authConfig.publicHost ? [authConfig.publicHost] : []), ...EXTRA_ALLOWED_HOSTS])],
});

app.get("/healthz", (_req, res) => {
  res.json(healthSnapshot());
});

authManager.mount(app);
const requireMcpAuth = authManager.middleware();

app.post("/mcp", requireMcpAuth, async (req, res) => {
  const disconnected = new AbortController();
  const onClose = () => { if (!res.writableFinished) disconnected.abort(); };
  res.once('close', onClose);
  const responseEnded = new Promise(resolve => { res.once('finish', resolve); res.once('close', resolve); });
  const server = createServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  try {
    await server.connect(transport);
    const context = { requestId: randomUUID(), sessionId: null, source: req.socket.remoteAddress || "loopback", authMode: req.mcpAuth?.mode || 'none', signal: disconnected.signal };
    const body = normalizeConnectorToolNames(req.body);
    await requestContext.run(context, () => transport.handleRequest(req, res, body));
  } catch (error) {
    console.error("MCP POST failed");
    if (!res.headersSent) jsonRpcError(res, 500, "Internal MCP server error.");
  } finally {
    if (!res.writableFinished && !res.destroyed) await responseEnded;
    res.removeListener('close', onClose);
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
});

for (const method of ["get", "delete"]) {
  app[method]("/mcp", requireMcpAuth, (_req, res) => {
    jsonRpcError(res, 405, "Method not allowed for stateless Streamable HTTP.");
  });
}

const httpServer = app.listen(PORT, HOST, () => {
  console.log(`Windows Computer Control MCP listening on http://${HOST}:${PORT}/mcp`);
});

let stopping = false;
async function shutdown() {
  if (stopping) return; stopping = true;
  shutdownController.abort(); desktopQueue.close(); commandQueue.close();
  const forcedExit = setTimeout(() => process.exit(1), 10_000);
  await Promise.allSettled([new Promise(resolve => httpServer.close(resolve)), jobManager.stop(), desktopWorker.stop(), chrome.stop(), vncTools.controller.stop()]);
  await auditLog.flush();
  clearTimeout(forcedExit); process.exit(0);
}
httpServer.on('error', () => { void shutdown(); });
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
