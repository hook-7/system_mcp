import { existsSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { IS_WINDOWS } from '../paths.mjs';
import { failure } from './task-queue.mjs';

export function vncConfiguration(env = process.env) {
  const url = new URL(env.WINDOWS_COMPUTER_VNC_URL || 'http://127.0.0.1:16000/vnc.html');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw failure('VNC_CONFIGURATION_INVALID');
  // Fixed by the operator, never supplied in tool arguments. A private context
  // prevents these settings from changing the human viewer's preferences.
  for (const [key, value] of Object.entries({ resize: 'off', shared: 'true', autoconnect: 'true', view_only: 'false',
    clipboard_seamless: 'false', clipboard_up: 'true', clipboard_down: 'false', enable_hidpi: 'false' })) url.searchParams.set(key, value);
  const candidates = IS_WINDOWS ? [
    path.join(env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ] : [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/microsoft-edge',
  ];
  const executablePath = env.WINDOWS_COMPUTER_VNC_BROWSER_PATH || candidates.find(candidate => existsSync(candidate));
  return { url: url.href, executablePath };
}

export class PlaywrightVncClient {
  constructor(configuration) { this.configuration = configuration; this.browser = null; this.page = null; this.keys = new Set(); this.buttons = new Set(); }
  async connect(signal) {
    if (!this.configuration.executablePath || !existsSync(this.configuration.executablePath)) throw failure('VNC_BROWSER_NOT_FOUND');
    signal?.throwIfAborted();
    const deadline = Date.now() + 15_000;
    this.browser = await chromium.launch({ executablePath: this.configuration.executablePath, headless: true, timeout: 15_000 });
    if (signal?.aborted) { await this.close(); throw failure('CANCELLED'); }
    const context = await this.browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
    this.page = await context.newPage();
    this.page.setDefaultTimeout(10_000);
    // Do not retain client console output: the KasmVNC clipboard handler can log text.
    await this.page.goto(this.configuration.url, { waitUntil: 'domcontentloaded', timeout: Math.max(1, deadline - Date.now()) });
    await this.page.waitForFunction(() => document.documentElement.classList.contains('noVNC_connected') &&
      [...document.querySelectorAll('#noVNC_container canvas')].some(canvas => canvas.width > 1 && canvas.height > 1),
    null, { timeout: Math.max(1, deadline - Date.now()) });
    await this.page.locator('#noVNC_setting_resize').evaluate(element => {
      if (element.value !== 'off') throw new Error('VNC_RESIZE_ENABLED');
    });
    await this.page.addStyleTag({ content: '#noVNC_control_bar_anchor, #noVNC_status { display: none !important; }' });
    await this.geometry();
    // KasmVNC registers the screen before the first decoded framebuffer and
    // briefly shows its monitor-identification overlay during that transition.
    await this.page.locator('#noVNC_identify_monitor').waitFor({ state: 'hidden', timeout: Math.max(1, deadline - Date.now()) });
    await this.settle();
  }
  async geometry() {
    if (!this.browser?.isConnected() || !this.page || this.page.isClosed()) throw failure('VNC_DISCONNECTED');
    const size = await this.page.evaluate(() => {
      if (!document.documentElement.classList.contains('noVNC_connected')) return null;
      const canvas = [...document.querySelectorAll('#noVNC_container canvas')].find(item => item.width > 1 && item.height > 1);
      return canvas ? { width: canvas.width, height: canvas.height } : null;
    });
    if (!size) throw failure('VNC_DISCONNECTED');
    if (size.width > 16384 || size.height > 16384) throw failure('VNC_DESKTOP_TOO_LARGE');
    const viewport = this.page.viewportSize();
    if (viewport.width !== size.width || viewport.height !== size.height) await this.page.setViewportSize(size);
    return size;
  }
  async capture() {
    const size = await this.geometry();
    // Capture the compositor: KasmVNC's WebGL canvas does not preserve its
    // drawing buffer, so toDataURL() can silently produce an all-black PNG.
    const data = await this.page.locator('#noVNC_container canvas').first().screenshot({ type: 'png', animations: 'disabled' });
    const after = await this.geometry();
    if (after.width !== size.width || after.height !== size.height) throw failure('VNC_SCREENSHOT_STALE');
    return { ...size, data: data.toString('base64') };
  }
  async point(x, y) {
    const geometry = await this.geometry();
    if (x < 0 || y < 0 || x >= geometry.width || y >= geometry.height) throw failure('VNC_COORDINATES_INVALID');
    const canvas = this.page.locator('#noVNC_container canvas').first();
    await canvas.scrollIntoViewIfNeeded();
    const rect = await canvas.boundingBox();
    if (!rect?.width || !rect?.height) throw failure('VNC_DISCONNECTED');
    return { x: rect.x + x * rect.width / geometry.width, y: rect.y + y * rect.height / geometry.height };
  }
  async move(x, y) { const point = await this.point(x, y); await this.page.mouse.move(point.x, point.y); }
  async click(args) {
    await this.move(args.x, args.y);
    for (let i = 0; i < args.clicks; i++) {
      this.buttons.add(args.button);
      try { await this.page.mouse.down({ button: args.button, clickCount: i + 1 }); }
      finally { await this.page.mouse.up({ button: args.button, clickCount: i + 1 }); this.buttons.delete(args.button); }
    }
  }
  async drag(args) {
    await this.move(args.from_x, args.from_y);
    this.buttons.add(args.button);
    try {
      await this.page.mouse.down({ button: args.button });
      const steps = Math.max(1, Math.ceil(args.duration_ms / 20));
      for (let step = 1; step <= steps; step++) {
        await this.move(args.from_x + (args.to_x - args.from_x) * step / steps, args.from_y + (args.to_y - args.from_y) * step / steps);
        if (args.duration_ms) await new Promise(resolve => setTimeout(resolve, args.duration_ms / steps));
      }
    } finally { await this.page.mouse.up({ button: args.button }); this.buttons.delete(args.button); }
  }
  async scroll(args) {
    await this.move(args.x, args.y);
    // KasmVNC coalesces pointer motion. Let the remote pointer reach the scroll
    // target before sending wheel events (which X11 routes at the pointer).
    await this.page.waitForTimeout(75);
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(args.delta_x), Math.abs(args.delta_y)) / 120));
    let sentX = 0, sentY = 0;
    for (let step = 1; step <= steps; step++) {
      const x = Math.round(args.delta_x * step / steps), y = Math.round(args.delta_y * step / steps);
      await this.page.mouse.wheel(x - sentX, y - sentY); sentX = x; sentY = y;
    }
  }
  async pressKeys(keys, repeat = 1) {
    await this.page.locator('#noVNC_keyboardinput').focus();
    for (let i = 0; i < repeat; i++) {
      try {
        for (const key of keys) { this.keys.add(key); await this.page.keyboard.down(key); }
      } finally {
        for (const key of [...this.keys].reverse()) { await this.page.keyboard.up(key).catch(() => {}); this.keys.delete(key); }
      }
    }
  }
  async typeText(text) {
    // Use the stock client's change handler to send UTF-8 clipboard data, then
    // paste with VNC key events. No OS clipboard access or IME toggling.
    await this.page.locator('#noVNC_clipboard_text').evaluate((element, value) => {
      element.value = value; element.dispatchEvent(new Event('change', { bubbles: true }));
    }, text);
    await this.pressKeys(['Control', 'v']);
  }
  async settle() {
    // Allow the framebuffer stream to acknowledge visible input. An unchanged
    // screen is valid; this delay is bounded and is not an input retry.
    await this.page.waitForTimeout(200);
    await this.geometry();
  }
  async releaseInputs() {
    if (!this.page || this.page.isClosed()) return;
    for (const key of this.keys) await this.page.keyboard.up(key).catch(() => {});
    for (const button of this.buttons) await this.page.mouse.up({ button }).catch(() => {});
    this.keys.clear(); this.buttons.clear();
  }
  async close() {
    await this.releaseInputs().catch(() => {});
    const browser = this.browser; this.browser = null; this.page = null;
    await browser?.close().catch(() => {});
  }
}
