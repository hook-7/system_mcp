import { appendFile, mkdir, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

export class RotatingLog {
  constructor(file, { maxBytes = 10 * 1024 * 1024, history = 5 } = {}) {
    this.file = file; this.maxBytes = maxBytes; this.history = history;
    this.tail = Promise.resolve(); this.healthy = true;
  }
  write(line) {
    const operation = this.tail.catch(() => {}).then(async () => {
      try {
        await mkdir(path.dirname(this.file), { recursive: true });
        const size = await stat(this.file).then(s => s.size, e => { if (e.code === 'ENOENT') return 0; throw e; });
        if (size && size + Buffer.byteLength(line) > this.maxBytes) {
          await unlink(`${this.file}.${this.history}`).catch(e => { if (e.code !== 'ENOENT') throw e; });
          for (let i = this.history - 1; i >= 1; i--) {
            await rename(`${this.file}.${i}`, `${this.file}.${i + 1}`).catch(e => { if (e.code !== 'ENOENT') throw e; });
          }
          await rename(this.file, `${this.file}.1`);
        }
        await appendFile(this.file, line, 'utf8');
        this.healthy = true;
      } catch (error) { this.healthy = false; throw error; }
    });
    this.tail = operation;
    return operation;
  }
  async flush() { await this.tail.catch(() => {}); }
}
