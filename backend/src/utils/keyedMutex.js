const AppError = require('./AppError');
const metrics = require('./metrics');

const busy = (why) => {
  const e = new AppError(`The system is busy. No money was moved. Please try again. (${why})`, 503, 'BUSY');
  e.retryAfter = 1;
  return e;
};

/**
 * A FIFO queue per key (here: per account id), inside ONE Node process.
 *
 * WHY IT EXISTS: MongoDB never queues conflicting transactions; it aborts one. When 100 transfers hit the
 * same account, 99 would abort and retry, again and again. Making them wait in line in the app, and sending
 * them to the database one at a time, removes almost all of those wasted conflicts.
 *
 * WHAT IT IS NOT: a correctness mechanism. It cannot protect against a second server process. The debit's
 * conditional update and the database transaction remain what keeps the money right, so removing this class
 * would make the system slower under contention, never wrong.
 *
 * It is BOUNDED: a full queue or a wait timeout gives a fast 503 (backpressure) instead of unbounded memory or hanging requests.
 */
class KeyedMutex {
  constructor(options = {}) { this.queues = new Map(); this.options = options; }

  get maxQueue() { return this.options.maxQueue ?? 500; }
  get timeoutMs() { return this.options.timeoutMs ?? 15000; }
  size() { return this.queues.size; } // number of keys currently locked or waited on (0 when idle: no leaks)

  acquire(key) {
    let q = this.queues.get(key);
    if (!q) { this.queues.set(key, { waiters: [] }); return Promise.resolve(this.#releaser(key)); } // free: take it
    if (q.waiters.length >= this.maxQueue) { metrics.inc('lockRejected'); return Promise.reject(busy('queue full')); }

    const startedAt = Date.now();
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (release) => { clearTimeout(waiter.timer); metrics.inc('lockWaits'); metrics.inc('lockWaitMsTotal', Date.now() - startedAt); resolve(release); },
      };
      waiter.timer = setTimeout(() => {
        q.waiters.splice(q.waiters.indexOf(waiter), 1);
        metrics.inc('lockRejected');
        reject(busy('waited too long'));
      }, this.timeoutMs);
      q.waiters.push(waiter);
      metrics.max('maxQueueDepth', q.waiters.length);
    });
  }

  #releaser(key) {
    let released = false;
    return () => {
      if (released) return; released = true;               // releasing twice must be harmless
      const q = this.queues.get(key);
      const next = q.waiters.shift();
      if (next) next.resolve(this.#releaser(key));          // hand the lock straight to the next in line (FIFO)
      else this.queues.delete(key);
    };
  }

  /**
   * Hold ALL keys while fn runs. Keys are taken in sorted order, the same order everywhere, so two callers
   * that need the same pair of accounts can never wait on each other (no deadlock). Always released.
   */
  async runExclusive(keys, fn) {
    const sorted = [...new Set(keys.map(String))].sort();
    const releases = [];
    try {
      for (const key of sorted) releases.push(await this.acquire(key));
      return await fn();
    } finally {
      for (const release of releases.reverse()) release();
    }
  }
}

module.exports = KeyedMutex;
