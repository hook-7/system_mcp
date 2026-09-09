import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { powershell, psArgs, terminateProcessTree } from './processes.mjs';
import { RUNTIME_DIR } from '../paths.mjs';
import { failure } from './task-queue.mjs';

export class DesktopWorker {
  constructor() { this.child = null; this.pending = null; this.starting = null; this.restarts = 0; this.stopping = false; }
  get state() { return { status: this.child ? (this.starting ? 'starting' : 'ready') : 'stopped', pid: this.child?.pid || null, restarts: this.restarts }; }
  async start() {
    if (this.stopping) throw failure('SHUTTING_DOWN');
    if (this.starting) return this.starting;
    if (this.child) return;
    this.starting = new Promise((resolve, reject) => {
      const child = spawn(powershell, [...psArgs, '-File', path.join(RUNTIME_DIR, 'control.ps1'), '-Worker'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      this.child = child; this.restarts++;
      let buffer = '', ready = false;
      const timer = setTimeout(() => { reject(failure('DESKTOP_START_TIMEOUT')); void this.reset(); }, 15_000);
      child.stdout.setEncoding('utf8'); child.stderr.resume(); child.stdin.on('error', () => {});
      child.stdout.on('data', chunk => {
        buffer += chunk;
        if (buffer.length > 64 * 1024 * 1024) { void this.reset(); return; }
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          let message;
          try { message = JSON.parse(line); } catch { void this.reset(); return; }
          if (message.ready) { ready = true; clearTimeout(timer); resolve(); continue; }
          if (message.id === this.pending?.id) {
            if (message.error) this.pending.reject(failure(message.error)); else this.pending.resolve(message.result);
          }
        }
      });
      const lost = () => {
        clearTimeout(timer);
        if (this.child === child) { this.child = null; this.pending?.reject(failure('DESKTOP_WORKER_LOST', 'Desktop worker lost; action may be partially completed. Do not replay automatically.')); }
        if (!ready) reject(failure('DESKTOP_START_FAILED'));
      };
      child.once('error', lost); child.once('exit', lost);
    });
    try { await this.starting; } finally { this.starting = null; }
  }
  async reset() {
    const child = this.child; this.child = null;
    await terminateProcessTree(child);
    this.pending?.reject(failure('DESKTOP_WORKER_LOST'));
  }
  async call(action, args, signal) {
    if (signal?.aborted) throw failure('CANCELLED');
    await this.start();
    if (signal?.aborted) throw failure('CANCELLED');
    if (this.pending) throw failure('DESKTOP_BUSY');
    let interrupted;
    try {
      return await new Promise((resolve, reject) => {
        const id = randomUUID();
        const abort = () => { interrupted = 'CANCELLED'; reject(failure('CANCELLED', 'Desktop operation cancelled; partial effects may remain.')); };
        const timer = setTimeout(() => { interrupted = 'DESKTOP_TIMEOUT'; reject(failure('DESKTOP_TIMEOUT')); }, 120_000);
        const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
        this.pending = { id, resolve: value => { cleanup(); resolve(value); }, reject: error => { cleanup(); reject(error); }, cleanup };
        signal?.addEventListener('abort', abort, { once: true });
        this.child.stdin.write(`${JSON.stringify({ id, action, arguments: args })}\n`, error => { if (error) this.pending?.reject(failure('DESKTOP_WORKER_LOST')); });
      });
    } catch (error) {
      if (error.code === 'DESKTOP_WORKER_LOST') interrupted = error.code;
      throw error;
    } finally {
      this.pending?.cleanup(); this.pending = null;
      if (interrupted) {
        await this.reset();
        const keys = action === 'press_keys' ? args.keys : [];
        const button = ['click_mouse', 'drag_mouse'].includes(action) ? args.button : undefined;
        if ((keys?.length || button) && !this.stopping) await this.call('release_inputs', { keys, button }).catch(() => {});
      }
    }
  }
  async stop() { this.stopping = true; await this.reset(); }
}
