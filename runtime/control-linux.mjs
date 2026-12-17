import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const BLOCKED_KEYS = new Set(['WIN', 'WINDOWS', 'META', 'SUPER']);
const KEY_MAP = {
  CTRL: 'Control_L', CONTROL: 'Control_L', ALT: 'Alt_L', SHIFT: 'Shift_L',
  ENTER: 'Return', RETURN: 'Return', TAB: 'Tab', ESC: 'Escape', ESCAPE: 'Escape',
  SPACE: 'space', BACKSPACE: 'BackSpace', DELETE: 'Delete', INSERT: 'Insert',
  HOME: 'Home', END: 'End', PAGEUP: 'Prior', PAGEDOWN: 'Next',
  UP: 'Up', DOWN: 'Down', LEFT: 'Left', RIGHT: 'Right',
  CAPSLOCK: 'Caps_Lock', PRINTSCREEN: 'Print',
};

function findCommand(candidates) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const name of candidates) {
    if (name.includes('/')) {
      if (existsSync(name)) return name;
      continue;
    }
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function runTool(executable, args, { timeout = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(executable, args, { timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout, stderr });
    });
  });
}

function requireX11Tool(name, errorCode = 'INTERACTIVE_SESSION_UNAVAILABLE') {
  if (!process.env.DISPLAY) {
    throw Object.assign(new Error('No DISPLAY environment variable'), { code: errorCode });
  }
  const found = findCommand(Array.isArray(name) ? name : [name]);
  if (!found) {
    throw Object.assign(new Error(`Required desktop tool not found: ${name}`), { code: errorCode });
  }
  return found;
}

function resolveKey(key) {
  const upper = String(key).toUpperCase();
  if (BLOCKED_KEYS.has(upper)) throw Object.assign(new Error('Meta/Super shortcuts are blocked'), { code: 'DESKTOP_ACTION_FAILED' });
  if (KEY_MAP[upper]) return KEY_MAP[upper];
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(upper)) return upper;
  if (upper.length === 1 && /[A-Z0-9]/.test(upper)) return upper.toLowerCase();
  throw Object.assign(new Error(`Unsupported key: ${key}`), { code: 'DESKTOP_ACTION_FAILED' });
}

function parsePngSize(buffer) {
  if (buffer.length < 24 || buffer.toString('ascii', 1, 4) !== 'PNG') {
    throw Object.assign(new Error('Invalid PNG output'), { code: 'DESKTOP_CAPTURE_UNAVAILABLE' });
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

async function readMonitors() {
  const xrandr = requireX11Tool('xrandr');
  const { stdout } = await runTool(xrandr, ['--query']);
  const virtualMatch = stdout.match(/current\s+(\d+)\s+x\s+(\d+)/);
  const monitors = [];
  for (const line of stdout.split('\n')) {
    const match = line.match(/\bconnected\s+(primary\s+)?(\d+)x(\d+)\+(-?\d+)\+(-?\d+)/);
    if (match) {
      monitors.push({
        x: Number(match[4]), y: Number(match[5]),
        width: Number(match[2]), height: Number(match[3]),
        primary: Boolean(match[1]),
      });
    }
  }
  const virtual_screen = virtualMatch
    ? { x: 0, y: 0, width: Number(virtualMatch[1]), height: Number(virtualMatch[2]) }
    : (monitors[0] ? { x: monitors[0].x, y: monitors[0].y, width: monitors[0].width, height: monitors[0].height } : { x: 0, y: 0, width: 0, height: 0 });
  return { virtual_screen, monitors };
}

async function listWindows() {
  const wmctrl = findCommand(['wmctrl']);
  if (wmctrl && process.env.DISPLAY) {
    const { stdout } = await runTool(wmctrl, ['-lp']);
    const windows = [];
    for (const line of stdout.split('\n').filter(Boolean)) {
      const match = line.match(/^(0x[0-9a-fA-F]+)\s+-?\d+\s+(\d+)\s+\S+\s+(.*)$/);
      if (!match) continue;
      const pid = Number(match[2]);
      let processName = null;
      if (pid > 0) {
        try { processName = (await readFile(`/proc/${pid}/comm`, 'utf8')).trim(); } catch {}
      }
      windows.push({ handle: match[1], title: match[3].trim(), process_id: pid, process_name: processName });
    }
    return windows;
  }
  const xdotool = requireX11Tool('xdotool');
  const { stdout } = await runTool(xdotool, ['search', '--onlyvisible', '--name', '.']).catch(() => ({ stdout: '' }));
  const windows = [];
  for (const rawId of stdout.split('\n').map(v => v.trim()).filter(Boolean)) {
    const id = Number(rawId);
    if (!Number.isInteger(id)) continue;
    const title = await runTool(xdotool, ['getwindowname', rawId]).then(r => r.stdout.trim()).catch(() => '');
    if (!title) continue;
    const pid = await runTool(xdotool, ['getwindowpid', rawId]).then(r => Number(r.stdout.trim())).catch(() => 0);
    let processName = null;
    if (pid > 0) {
      try { processName = (await readFile(`/proc/${pid}/comm`, 'utf8')).trim(); } catch {}
    }
    windows.push({ handle: `0x${id.toString(16).toUpperCase()}`, title, process_id: pid, process_name: processName });
  }
  return windows;
}

async function handleAction(action, data = {}) {
  switch (action) {
    case 'wheel_bits':
      return { bits: Number(data.delta) >>> 0 };

    case 'release_inputs': {
      const xdotool = process.env.DISPLAY ? findCommand(['xdotool']) : null;
      if (xdotool) {
        for (const key of data.keys || []) {
          try { await runTool(xdotool, ['keyup', resolveKey(key)]); } catch {}
        }
        if (data.button) {
          const btn = { left: '1', middle: '2', right: '3' }[data.button];
          if (btn) await runTool(xdotool, ['mouseup', btn]).catch(() => {});
        }
      }
      return { released: true };
    }

    case 'launch_application': {
      const target = String(data.path || '');
      const args = (data.arguments || []).map(String);
      const child = spawn(target, args, { detached: true, stdio: 'ignore' });
      await new Promise((resolve, reject) => {
        child.once('error', () => reject(Object.assign(new Error('Launch failed'), { code: 'DESKTOP_ACTION_FAILED' })));
        child.once('spawn', resolve);
      });
      child.unref();
      return { launched: true, process_id: child.pid, path: target };
    }

    case 'open_url': {
      const uri = new URL(String(data.url || ''));
      if (!['http:', 'https:'].includes(uri.protocol)) {
        throw Object.assign(new Error('Only http and https URLs are allowed.'), { code: 'DESKTOP_ACTION_FAILED' });
      }
      const opener = findCommand(['xdg-open', 'wslview']);
      if (!opener) throw Object.assign(new Error('No URL opener available'), { code: 'INTERACTIVE_SESSION_UNAVAILABLE' });
      const child = spawn(opener, [uri.href], { detached: true, stdio: 'ignore' });
      await new Promise((resolve, reject) => {
        child.once('error', () => reject(Object.assign(new Error('Open URL failed'), { code: 'DESKTOP_ACTION_FAILED' })));
        child.once('spawn', resolve);
      });
      child.unref();
      return { opened: true, url: uri.href };
    }

    case 'desktop_state': {
      const xdotool = requireX11Tool('xdotool');
      const { virtual_screen, monitors } = await readMonitors();
      const loc = await runTool(xdotool, ['getmouselocation', '--shell']);
      const x = Number(loc.stdout.match(/^X=(-?\d+)/m)?.[1] || 0);
      const y = Number(loc.stdout.match(/^Y=(-?\d+)/m)?.[1] || 0);
      let handle = '0x0';
      let title = '';
      try {
        const activeId = Number((await runTool(xdotool, ['getactivewindow'])).stdout.trim());
        if (Number.isInteger(activeId) && activeId > 0) {
          handle = `0x${activeId.toString(16).toUpperCase()}`;
          title = (await runTool(xdotool, ['getwindowname', String(activeId)])).stdout.trim();
        }
      } catch {}
      return { virtual_screen, monitors, cursor: { x, y }, foreground_window: { handle, title } };
    }

    case 'list_windows':
      return { windows: await listWindows() };

    case 'focus_window': {
      const xdotool = requireX11Tool('xdotool');
      let targetHandle = data.handle || null;
      if (!targetHandle) {
        const needle = String(data.title_contains || '').toLowerCase();
        const found = (await listWindows()).find(w => w.title.toLowerCase().includes(needle));
        targetHandle = found?.handle || null;
      }
      if (!targetHandle) throw Object.assign(new Error('Window not found'), { code: 'DESKTOP_ACTION_FAILED' });
      const dec = String(parseInt(targetHandle.replace(/^0x/i, ''), 16));
      await runTool(xdotool, ['windowactivate', '--sync', dec]);
      const title = await runTool(xdotool, ['getwindowname', dec]).then(r => r.stdout.trim()).catch(() => '');
      return { focused: true, handle: targetHandle, title };
    }

    case 'move_mouse': {
      const xdotool = requireX11Tool('xdotool');
      await runTool(xdotool, ['mousemove', '--sync', String(data.x), String(data.y)]);
      return { moved: true, x: Number(data.x), y: Number(data.y) };
    }

    case 'click_mouse': {
      const xdotool = requireX11Tool('xdotool');
      if (data.x !== undefined && data.y !== undefined) {
        await runTool(xdotool, ['mousemove', '--sync', String(data.x), String(data.y)]);
      }
      const button = data.button || 'left';
      const btn = { left: '1', middle: '2', right: '3' }[button];
      const clicks = Number(data.clicks || 1);
      await runTool(xdotool, ['click', '--repeat', String(clicks), '--delay', '100', btn]);
      return { clicked: true, button, clicks };
    }

    case 'drag_mouse': {
      const xdotool = requireX11Tool('xdotool');
      if (data.from_x !== undefined && data.from_y !== undefined) {
        await runTool(xdotool, ['mousemove', '--sync', String(data.from_x), String(data.from_y)]);
      }
      const button = data.button || 'left';
      const btn = button === 'right' ? '3' : '1';
      await runTool(xdotool, ['mousedown', btn]);
      try {
        await runTool(xdotool, ['mousemove', '--sync', String(data.to_x), String(data.to_y)]);
      } finally {
        await runTool(xdotool, ['mouseup', btn]).catch(() => {});
      }
      return { dragged: true, to_x: Number(data.to_x), to_y: Number(data.to_y) };
    }

    case 'scroll_mouse': {
      const xdotool = requireX11Tool('xdotool');
      const delta = Number(data.delta);
      const notches = Math.max(1, Math.round(Math.abs(delta) / 120));
      const btn = delta >= 0 ? '4' : '5';
      await runTool(xdotool, ['click', '--repeat', String(notches), btn]);
      return { scrolled: true, delta };
    }

    case 'type_text': {
      const xdotool = requireX11Tool('xdotool');
      const text = String(data.text || '');
      await runTool(xdotool, ['type', '--delay', '0', '--clearmodifiers', '--', text]);
      return { typed: true, characters: text.length };
    }

    case 'press_keys': {
      const xdotool = requireX11Tool('xdotool');
      const resolved = (data.keys || []).map(resolveKey);
      const repeat = Number(data.repeat || 1);
      const chord = resolved.join('+');
      await runTool(xdotool, ['key', '--repeat', String(repeat), '--', chord]);
      return { pressed: true, keys: data.keys, repeat };
    }

    case 'screenshot': {
      const captureTool = requireX11Tool(['maim', 'scrot', 'import'], 'DESKTOP_CAPTURE_UNAVAILABLE');
      const dir = await mkdtemp(path.join(os.tmpdir(), 'mcp-screenshot-'));
      const file = path.join(dir, 'capture.png');
      try {
        const base = path.basename(captureTool);
        let region = null;
        if (data.region) {
          region = data.region;
        } else if (data.monitor_index !== undefined) {
          const { monitors } = await readMonitors();
          if (data.monitor_index >= monitors.length) {
            throw Object.assign(new Error('MONITOR_NOT_FOUND'), { code: 'DESKTOP_ACTION_FAILED' });
          }
          region = monitors[data.monitor_index];
        }
        if (base === 'maim') {
          const args = [];
          if (data.handle) args.push('-i', String(parseInt(data.handle.replace(/^0x/i, ''), 16)));
          else if (region) args.push('-g', `${region.width}x${region.height}+${region.x}+${region.y}`);
          args.push(file);
          await runTool(captureTool, args);
        } else if (base === 'import') {
          const args = ['-window', data.handle || 'root'];
          if (region) args.push('-crop', `${region.width}x${region.height}+${region.x}+${region.y}`);
          args.push(file);
          await runTool(captureTool, args);
        } else {
          const args = [file];
          if (region) args.unshift('-a', `${region.x},${region.y},${region.width},${region.height}`);
          await runTool(captureTool, args);
        }
        const raw = await readFile(file);
        const { width, height } = parsePngSize(raw);
        const outRegion = region
          ? { x: region.x, y: region.y, width: region.width, height: region.height }
          : { x: 0, y: 0, width, height };
        return { data: raw.toString('base64'), width, height, region: outRegion, scale_x: 1, scale_y: 1 };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    default:
      throw Object.assign(new Error(`Unsupported action: ${action}`), { code: 'DESKTOP_ACTION_FAILED' });
  }
}

process.stdout.write('{"ready":true}\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    process.exit(1);
  }
  try {
    const result = await handleAction(String(request.action || ''), request.arguments || {});
    process.stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
  } catch (error) {
    const code = /^[A-Z_]+$/.test(error?.code || '') ? error.code : 'DESKTOP_ACTION_FAILED';
    process.stdout.write(`${JSON.stringify({ id: request.id, error: code })}\n`);
  }
}
