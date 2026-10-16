import { randomUUID } from 'node:crypto';
import * as z from 'zod/v4';
import { failure, TaskQueue } from './task-queue.mjs';
import { PlaywrightVncClient, vncConfiguration } from './vnc-client.mjs';

const coordinate = z.number().int().min(0).max(32767);
const point = { screenshot_id: z.string().uuid(), x: coordinate, y: coordinate };
const screenshotOption = { return_screenshot: z.boolean().default(true) };
const button = z.enum(['left', 'middle', 'right']).default('left');
const modifiers = { CTRL: 'Control', CONTROL: 'Control', ALT: 'Alt', SHIFT: 'Shift', META: 'Meta', SUPER: 'Meta', WIN: 'Meta' };
const namedKeys = { ENTER: 'Enter', RETURN: 'Enter', ESC: 'Escape', ESCAPE: 'Escape', TAB: 'Tab', SPACE: 'Space',
  BACKSPACE: 'Backspace', DELETE: 'Delete', DEL: 'Delete', INSERT: 'Insert', HOME: 'Home', END: 'End',
  PAGEUP: 'PageUp', PAGEDOWN: 'PageDown', UP: 'ArrowUp', DOWN: 'ArrowDown', LEFT: 'ArrowLeft', RIGHT: 'ArrowRight' };
export function normalizeVncKeys(keys) {
  const normalized = keys.map(key => modifiers[key.toUpperCase()] || namedKeys[key.toUpperCase()] ||
    (/^F([1-9]|1[0-2])$/i.test(key) ? key.toUpperCase() : (/^[\x21-\x7e]$/.test(key) ? key : null)));
  if (normalized.some(key => !key) || new Set(normalized).size !== normalized.length ||
    normalized.slice(0, -1).some(key => !['Control', 'Alt', 'Shift', 'Meta'].includes(key))) throw failure('INVALID_ARGUMENTS');
  return normalized;
}

export class VncController {
  constructor({ configuration = vncConfiguration(), clientFactory = config => new PlaywrightVncClient(config), actionMs = 30_000 } = {}) {
    this.configuration = configuration; this.clientFactory = clientFactory; this.actionMs = actionMs;
    this.client = null; this.status = 'idle'; this.lastError = null; this.size = null; this.frames = new Map();
    this.queue = new TaskQueue({ concurrency: 1, waitMs: 10_000 });
  }
  get state() { return { status: this.status, healthy: !this.lastError && !this.queue.closed, mode: 'on-demand',
    endpoint: new URL(this.configuration.url).origin + new URL(this.configuration.url).pathname, desktop: this.size, last_error: this.lastError, queue: this.queue.state }; }
  invalidate() { this.frames.clear(); this.size = null; }
  async disconnect() {
    const client = this.client; this.client = null; this.invalidate(); this.status = 'idle';
    await client?.close();
  }
  async ensure(signal) {
    if (this.client) {
      try { await this.client.geometry(); return; }
      catch { await this.disconnect(); }
    }
    this.status = 'connecting'; this.client = this.clientFactory(this.configuration);
    await this.client.connect(signal); this.status = 'connected'; this.lastError = null;
  }
  async screenshot() {
    const frame = await this.client.capture();
    if (this.size && (this.size.width !== frame.width || this.size.height !== frame.height)) this.frames.clear();
    this.size = { width: frame.width, height: frame.height };
    const screenshot_id = randomUUID(); this.frames.set(screenshot_id, this.size);
    if (this.frames.size > 64) this.frames.delete(this.frames.keys().next().value);
    return [{ type: 'text', text: JSON.stringify({ target: 'remote-vnc', ...this.size, screenshot_id, timestamp: new Date().toISOString() }) },
      { type: 'image', data: frame.data, mimeType: 'image/png' }];
  }
  async validatePoint(args) {
    const frame = this.frames.get(args.screenshot_id), size = await this.client.geometry();
    if (!frame || frame.width !== size.width || frame.height !== size.height) {
      this.frames.clear(); this.size = size; throw failure('VNC_SCREENSHOT_STALE');
    }
    for (const [x, y] of args.from_x === undefined ? [[args.x, args.y]] : [[args.from_x, args.from_y], [args.to_x, args.to_y]]) {
      if (x >= size.width || y >= size.height) throw failure('VNC_COORDINATES_INVALID');
    }
  }
  async execute(name, args, signal) {
    if (name === 'vnc_status') {
      if (this.client) {
        try { this.size = await this.client.geometry(); }
        catch { await this.disconnect(); this.status = 'faulted'; this.lastError = 'VNC_DISCONNECTED'; }
      }
      return [{ type: 'text', text: JSON.stringify(this.state) }];
    }
    if (name === 'vnc_disconnect') { await this.disconnect(); this.lastError = null; return [{ type: 'text', text: JSON.stringify(this.state) }]; }
    // Validate keys before connecting or issuing any input.
    const keys = name === 'vnc_press_keys' ? normalizeVncKeys(args.keys) : null;
    const operation = new AbortController();
    const combined = AbortSignal.any([operation.signal, ...(signal ? [signal] : [])]);
    let cleanup;
    const abort = () => { cleanup = this.client?.close().catch(() => {}); };
    const timer = setTimeout(() => operation.abort(), this.actionMs);
    combined.addEventListener('abort', abort, { once: true });
    try {
      combined.throwIfAborted();
      await this.ensure(combined); combined.throwIfAborted();
      if (name === 'vnc_screenshot') return await this.screenshot();
      if (args.screenshot_id) await this.validatePoint(args);
      combined.throwIfAborted();
      switch (name) {
        case 'vnc_move_mouse': await this.client.move(args.x, args.y); break;
        case 'vnc_click': await this.client.click(args); break;
        case 'vnc_drag': await this.client.drag(args); break;
        case 'vnc_scroll': await this.client.scroll(args); break;
        case 'vnc_type_text': await this.client.typeText(args.text); break;
        case 'vnc_press_keys': await this.client.pressKeys(keys, args.repeat); break;
        default: throw failure('UNKNOWN_TOOL');
      }
      combined.throwIfAborted(); await this.client.settle(); combined.throwIfAborted();
      if (args.return_screenshot !== false) return await this.screenshot();
      return [{ type: 'text', text: JSON.stringify({ target: 'remote-vnc', ok: true }) }];
    } catch (error) {
      if (['VNC_SCREENSHOT_STALE', 'VNC_COORDINATES_INVALID', 'INVALID_ARGUMENTS'].includes(error.code) && !combined.aborted) throw error;
      await cleanup; await this.disconnect().catch(() => {});
      const code = combined.aborted ? (signal?.aborted ? 'CANCELLED' : 'VNC_TIMEOUT') :
        (error.code?.startsWith('VNC_') ? error.code : error.name === 'TimeoutError' ? 'VNC_CONNECT_TIMEOUT' : 'VNC_UNAVAILABLE');
      this.status = 'faulted'; this.lastError = code; throw failure(code);
    } finally { clearTimeout(timer); combined.removeEventListener('abort', abort); }
  }
  async stop() { this.queue.close(); await this.disconnect(); }
}

export function createVncTools(controller = new VncController()) {
  const definition = (name, description, inputSchema = {}, readOnly = false) => ({ name, title: name.replaceAll('_', ' '),
    description: `Remote VNC desktop (远端 VNC 桌面). ${description}`, inputSchema,
    annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: !readOnly } });
  const definitions = [
    definition('vnc_status', 'Read configuration, connection state, dimensions and last error without launching a client.', {}, true),
    definition('vnc_screenshot', 'Connect on demand and return a PNG of the remote desktop with native pixel dimensions and screenshot_id. Includes browser chrome.', {}, true),
    definition('vnc_move_mouse', 'Move the remote pointer using coordinates and screenshot_id from a VNC screenshot.', { ...point, ...screenshotOption }),
    definition('vnc_click', 'Click the remote desktop. Use screenshot pixel coordinates; stale screenshots are refused.', { ...point, button, clicks: z.number().int().min(1).max(3).default(1), ...screenshotOption }),
    definition('vnc_drag', 'Drag between remote screenshot pixel coordinates.', { screenshot_id: point.screenshot_id, from_x: coordinate, from_y: coordinate, to_x: coordinate, to_y: coordinate,
      button, duration_ms: z.number().int().min(0).max(5000).default(300), ...screenshotOption }),
    definition('vnc_scroll', 'Scroll at remote screenshot coordinates. Positive deltas scroll right/down, in wheel pixels.', { ...point,
      delta_x: z.number().int().min(-12000).max(12000).default(0), delta_y: z.number().int().min(-12000).max(12000).default(0), ...screenshotOption }),
    definition('vnc_type_text', 'Paste Unicode text into the remote focused control via KasmVNC clipboard. REPLACES THE REMOTE CLIPBOARD. Does not press Enter.', {
      text: z.string().min(1).max(20000), ...screenshotOption }),
    definition('vnc_press_keys', 'Send remote keys or a chord, e.g. ["CTRL","L"], ["ENTER"], ["ESCAPE"]. Use vnc_type_text for literal text.', {
      keys: z.array(z.string().min(1).max(20)).min(1).max(8), repeat: z.number().int().min(1).max(20).default(1), ...screenshotOption }),
    definition('vnc_disconnect', 'Close only the project VNC client. Leave SSH forwarding and the remote browser running.'),
  ];
  const names = new Set(definitions.map(tool => tool.name));
  return { definitions, controller, has: name => names.has(name),
    call: (name, args, signal, timing, started = async () => {}) => controller.queue.run(async () => {
      await started(); return controller.execute(name, args, signal);
    }, { signal, timing }) };
}
