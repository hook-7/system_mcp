export function failure(code, message = code) {
  return Object.assign(new Error(message), { code });
}

export class TaskQueue {
  constructor({ limit = 32, waitMs = 30_000, concurrency = 1 } = {}) {
    if (!Number.isInteger(limit) || limit < 0) throw new RangeError('limit must be a non-negative integer');
    if (!Number.isFinite(waitMs) || waitMs < 0) throw new RangeError('waitMs must be a non-negative number');
    if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError('concurrency must be a positive integer');
    this.limit = limit;
    this.waitMs = waitMs;
    this.concurrency = concurrency;
    this.pending = [];
    this.activeCount = 0;
    this.closed = false;
  }
  get state() {
    return {
      active: this.activeCount > 0,
      active_count: this.activeCount,
      concurrency: this.concurrency,
      waiting: this.pending.length,
      closed: this.closed,
    };
  }
  run(task, { signal, timing = {} } = {}) {
    if (this.closed) return Promise.reject(failure('SHUTTING_DOWN'));
    if (signal?.aborted) return Promise.reject(failure('CANCELLED'));
    if (this.activeCount >= this.concurrency && this.pending.length >= this.limit) return Promise.reject(failure('QUEUE_FULL'));
    const enqueued = performance.now();
    return new Promise((resolve, reject) => {
      const entry = { task, signal, timing, resolve, reject, enqueued };
      const remove = code => {
        const index = this.pending.indexOf(entry);
        if (index < 0) return;
        this.pending.splice(index, 1);
        entry.cleanup();
        reject(failure(code));
      };
      const abort = () => remove('CANCELLED');
      const timer = setTimeout(() => remove('QUEUE_EXPIRED'), this.waitMs);
      entry.cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
      signal?.addEventListener('abort', abort, { once: true });
      this.pending.push(entry);
      this.drain();
    });
  }
  drain() {
    while (!this.closed && this.activeCount < this.concurrency) {
      const entry = this.pending.shift();
      if (!entry) return;
      entry.cleanup();
      const started = performance.now();
      entry.timing.queue_ms = Math.round(started - entry.enqueued);
      this.activeCount++;
      void this.execute(entry, started);
    }
  }
  async execute(entry, started) {
    try {
      if (entry.signal?.aborted) throw failure('CANCELLED');
      entry.resolve(await entry.task());
    } catch (error) { entry.reject(error); }
    finally {
      entry.timing.execution_ms = Math.round(performance.now() - started);
      this.activeCount--;
      this.drain();
    }
  }
  close() {
    this.closed = true;
    for (const entry of this.pending.splice(0)) {
      entry.cleanup(); entry.reject(failure('SHUTTING_DOWN'));
    }
  }
}