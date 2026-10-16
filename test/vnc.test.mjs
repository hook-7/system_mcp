import test from 'node:test';
import assert from 'node:assert/strict';
import * as z from 'zod/v4';
import { VncController, createVncTools, normalizeVncKeys } from '../src/core/vnc-tools.mjs';
import { PlaywrightVncClient, vncConfiguration } from '../src/core/vnc-client.mjs';

const configuration = { url: 'http://127.0.0.1:16000/vnc.html', executablePath: 'test-browser' };
class FakeClient {
  constructor() { this.size = { width: 100, height: 80 }; this.events = []; this.connected = false; }
  async connect() { this.events.push('connect'); this.connected = true; }
  async geometry() { if (!this.connected) throw Object.assign(Error(), { code: 'VNC_DISCONNECTED' }); return { ...this.size }; }
  async capture() { return { ...await this.geometry(), data: 'cG5n' }; }
  async move(x, y) { this.events.push(['move', x, y]); }
  async click(args) { this.events.push(['click', args.x, args.y]); }
  async drag(args) { this.events.push(['drag', args]); }
  async scroll(args) { this.events.push(['scroll', args]); }
  async typeText(text) { this.events.push(['text', text]); }
  async pressKeys(keys, repeat) { this.events.push(['keys', keys, repeat]); }
  async settle() {}
  async close() { this.events.push('release-and-close'); this.connected = false; this.unblock?.(); }
}
function fixture(options = {}) {
  const clients = [];
  const controller = new VncController({ configuration, clientFactory: () => { const client = new FakeClient(); clients.push(client); return client; }, ...options });
  const tools = createVncTools(controller);
  const call = (name, args = {}, signal) => {
    const definition = tools.definitions.find(tool => tool.name === name);
    const parsed = z.object(definition.inputSchema).parse(args);
    return tools.call(name, parsed, signal);
  };
  return { clients, controller, tools, call };
}
const metadata = result => JSON.parse(result[0].text);

test('VNC status is lazy and nine tool schemas distinguish the remote target', async () => {
  const { clients, call, tools, controller } = fixture();
  assert.equal(tools.definitions.length, 9);
  for (const tool of tools.definitions) assert.match(tool.description, /Remote VNC desktop/);
  assert.equal(metadata(await call('vnc_status')).status, 'idle'); assert.equal(clients.length, 0);
  assert.throws(() => call('vnc_click', { screenshot_id: 'bad', x: -1, y: 0 }));
  assert.equal(clients.length, 0); await controller.stop();
});

test('screenshots are images with native coordinates; bounds and resized frames reject input', async () => {
  const { clients, call, controller } = fixture();
  const shot = await call('vnc_screenshot'), frame = metadata(shot);
  assert.equal(shot[1].type, 'image'); assert.equal(shot[1].mimeType, 'image/png');
  assert.deepEqual([frame.width, frame.height], [100, 80]);
  const clicked = await call('vnc_click', { screenshot_id: frame.screenshot_id, x: 99, y: 79 });
  assert.equal(clicked[1].type, 'image'); assert.deepEqual(clients[0].events[1], ['click', 99, 79]);
  await assert.rejects(call('vnc_move_mouse', { screenshot_id: frame.screenshot_id, x: 100, y: 0 }), { code: 'VNC_COORDINATES_INVALID' });
  clients[0].size.width = 101;
  await assert.rejects(call('vnc_click', { screenshot_id: frame.screenshot_id, x: 0, y: 0 }), { code: 'VNC_SCREENSHOT_STALE' });
  assert.equal(clients[0].events.filter(event => Array.isArray(event) && event[0] === 'click').length, 1);
  assert.equal(controller.state.healthy, true); await controller.stop();
});

test('Unicode text and named chords stay distinct; default screenshots can be omitted', async () => {
  const { clients, call, controller } = fixture();
  const text = '英文 English，中文！\n第二行: a+b';
  const result = await call('vnc_type_text', { text, return_screenshot: false });
  assert.equal(result.length, 1); assert.deepEqual(clients[0].events[1], ['text', text]);
  await call('vnc_press_keys', { keys: ['CTRL', 'L'] });
  assert.deepEqual(clients[0].events[2], ['keys', ['Control', 'L'], 1]);
  await assert.rejects(call('vnc_press_keys', { keys: ['Enter', 'a'] }), { code: 'INVALID_ARGUMENTS' });
  assert.deepEqual(normalizeVncKeys(['Escape']), ['Escape']);
  await controller.stop();
});

test('all VNC clients share one queue and cancellation closes/releases without replay', async () => {
  const { clients, call, controller } = fixture();
  const frame = metadata(await call('vnc_screenshot'));
  const abort = new AbortController();
  let began;
  const started = new Promise(resolve => { began = resolve; });
  clients[0].click = async () => { clients[0].events.push('click-started'); began(); await new Promise(resolve => { clients[0].unblock = resolve; }); };
  const action = call('vnc_click', { screenshot_id: frame.screenshot_id, x: 2, y: 3 }, abort.signal);
  await started;
  const pendingStatus = call('vnc_status');
  assert.equal(controller.queue.state.waiting, 1);
  abort.abort();
  await assert.rejects(action, { code: 'CANCELLED' });
  assert.equal(metadata(await pendingStatus).last_error, 'CANCELLED');
  assert.ok(clients[0].events.includes('release-and-close'));
  await call('vnc_screenshot'); assert.equal(clients.length, 2);
  assert.equal(clients[1].events.filter(event => event === 'click-started').length, 0);
  await assert.rejects(call('vnc_click', { screenshot_id: frame.screenshot_id, x: 2, y: 3 }), { code: 'VNC_SCREENSHOT_STALE' });
  await controller.stop();
});

test('disconnect/reconnect preserves the remote browser and rejects old screenshot IDs', async () => {
  const { clients, call, controller } = fixture();
  const frame = metadata(await call('vnc_screenshot'));
  await call('vnc_disconnect'); assert.equal(metadata(await call('vnc_status')).status, 'idle');
  await call('vnc_screenshot'); assert.equal(clients.length, 2);
  await assert.rejects(call('vnc_click', { screenshot_id: frame.screenshot_id, x: 2, y: 3 }), { code: 'VNC_SCREENSHOT_STALE' });
  clients[1].connected = false;
  assert.equal(metadata(await call('vnc_status')).last_error, 'VNC_DISCONNECTED');
  await call('vnc_screenshot'); assert.equal(clients.length, 3);
  await controller.stop();
});

test('configured VNC URL disallows credentials and remote resize is disabled', () => {
  const config = vncConfiguration({ WINDOWS_COMPUTER_VNC_URL: 'http://127.0.0.1:16000/vnc.html' });
  assert.equal(new URL(config.url).searchParams.get('resize'), 'off');
  assert.equal(new URL(config.url).searchParams.get('clipboard_seamless'), 'false');
  assert.throws(() => vncConfiguration({ WINDOWS_COMPUTER_VNC_URL: 'file:///tmp/vnc' }), { code: 'VNC_CONFIGURATION_INVALID' });
  assert.throws(() => vncConfiguration({ WINDOWS_COMPUTER_VNC_URL: 'http://user:secret@localhost/vnc' }), { code: 'VNC_CONFIGURATION_INVALID' });
});

test('adapter maps native pixels into the rendered canvas and releases a failed key chord', async () => {
  const client = new PlaywrightVncClient(configuration), events = [];
  client.geometry = async () => ({ width: 200, height: 100 });
  client.page = { locator: () => ({ first() { return this; }, async scrollIntoViewIfNeeded() {}, async boundingBox() { return { x: 10, y: 20, width: 100, height: 50 }; }, async focus() {} }),
    keyboard: { async down(key) { events.push(['down', key]); if (key === 'l') throw Error('interrupted'); }, async up(key) { events.push(['up', key]); } } };
  assert.deepEqual(await client.point(100, 50), { x: 60, y: 45 });
  await assert.rejects(client.point(200, 50), { code: 'VNC_COORDINATES_INVALID' });
  await assert.rejects(client.pressKeys(['Control', 'l']));
  assert.deepEqual(events, [['down', 'Control'], ['down', 'l'], ['up', 'l'], ['up', 'Control']]);
  assert.equal(client.keys.size, 0);
});

test('VNC action timeout releases the connection and never repeats the timed-out input', async () => {
  const { clients, call, controller } = fixture({ actionMs: 25 });
  await call('vnc_screenshot');
  clients[0].typeText = async () => { clients[0].events.push('text-started'); await new Promise(resolve => { clients[0].unblock = resolve; }); };
  await assert.rejects(call('vnc_type_text', { text: 'once' }), { code: 'VNC_TIMEOUT' });
  assert.ok(clients[0].events.includes('release-and-close'));
  await call('vnc_screenshot');
  assert.equal(clients[1].events.includes('text-started'), false);
  await controller.stop();
});

test('wheel input settles pointer motion, bounds each step and preserves signed total deltas', async () => {
  const client = new PlaywrightVncClient(configuration), events = [];
  client.move = async (x, y) => events.push(['move', x, y]);
  client.page = { async waitForTimeout(ms) { events.push(['wait', ms]); }, mouse: { async wheel(x, y) { events.push(['wheel', x, y]); } } };
  await client.scroll({ x: 20, y: 30, delta_x: -121, delta_y: 480 });
  assert.deepEqual(events.slice(0, 2), [['move', 20, 30], ['wait', 75]]);
  const wheel = events.filter(event => event[0] === 'wheel');
  assert.equal(wheel.length, 4); assert.ok(wheel.every(([, x, y]) => Math.abs(x) <= 120 && Math.abs(y) <= 120));
  assert.equal(wheel.reduce((sum, event) => sum + event[1], 0), -121);
  assert.equal(wheel.reduce((sum, event) => sum + event[2], 0), 480);
});
