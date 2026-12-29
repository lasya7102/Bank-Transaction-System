const KeyedMutex = require('../src/utils/keyedMutex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('KeyedMutex', () => {
  test('mutual exclusion: 50 tasks on one key never overlap', async () => {
    const m = new KeyedMutex(); let running = 0; let maxRunning = 0; let counter = 0;
    await Promise.all(Array.from({ length: 50 }, () => m.runExclusive(['a'], async () => {
      running++; maxRunning = Math.max(maxRunning, running);
      const read = counter; await sleep(1); counter = read + 1; // a classic lost-update if two ever overlapped
      running--;
    })));
    expect(maxRunning).toBe(1); expect(counter).toBe(50); expect(m.size()).toBe(0);
  });

  test('FIFO: tasks run in the order they arrived', async () => {
    const m = new KeyedMutex(); const order = [];
    await Promise.all([1, 2, 3, 4, 5].map((n) => m.runExclusive(['k'], async () => { await sleep(2); order.push(n); })));
    expect(order).toEqual([1, 2, 3, 4, 5]);
  });

  test('different keys do NOT block each other', async () => {
    const m = new KeyedMutex(); let overlap = false; let inA = false;
    await Promise.all([
      m.runExclusive(['a'], async () => { inA = true; await sleep(30); inA = false; }),
      m.runExclusive(['b'], async () => { await sleep(5); if (inA) overlap = true; }),
    ]);
    expect(overlap).toBe(true);
  });

  test('two keys in opposite order cannot deadlock (keys are always taken in sorted order)', async () => {
    const m = new KeyedMutex(); let done = 0;
    const tasks = Array.from({ length: 60 }, (_, i) => m.runExclusive(i % 2 ? ['a', 'b'] : ['b', 'a'], async () => { await sleep(1); done++; }));
    await Promise.race([Promise.all(tasks), sleep(5000).then(() => { throw new Error('deadlock'); })]);
    expect(done).toBe(60); expect(m.size()).toBe(0);
  });

  test('the lock is released when the task throws', async () => {
    const m = new KeyedMutex();
    await expect(m.runExclusive(['a'], async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(m.size()).toBe(0);
    await expect(m.runExclusive(['a'], async () => 'ok')).resolves.toBe('ok');
  });

  test('a full queue is rejected at once with 503 BUSY (bounded memory), others are unaffected', async () => {
    const m = new KeyedMutex({ maxQueue: 2, timeoutMs: 1000 });
    const release = await m.acquire('a');
    const w1 = m.acquire('a'); const w2 = m.acquire('a');
    const e = await m.acquire('a').catch((x) => x);
    expect(e.statusCode).toBe(503); expect(e.code).toBe('BUSY'); expect(e.retryAfter).toBe(1);
    release(); (await w1)(); (await w2)();
    expect(m.size()).toBe(0);
  });

  test('a waiter that waits too long gets 503 BUSY and is removed from the line', async () => {
    const m = new KeyedMutex({ timeoutMs: 40 });
    const release = await m.acquire('a');
    const t0 = Date.now();
    const e = await m.acquire('a').catch((x) => x);
    expect(e.code).toBe('BUSY'); expect(Date.now() - t0).toBeGreaterThanOrEqual(35);
    release();
    expect(m.size()).toBe(0);                       // the timed-out waiter left nothing behind
    await expect(m.runExclusive(['a'], async () => 1)).resolves.toBe(1);
  });

  test('releasing twice is harmless and does not release someone else\'s lock', async () => {
    const m = new KeyedMutex();
    const r1 = await m.acquire('a'); const next = m.acquire('a');
    r1(); const r2 = await next;
    r1();                                           // stale second release
    let got = false; const third = m.acquire('a').then((r) => { got = true; return r; });
    await sleep(10); expect(got).toBe(false);       // r2 still holds it
    r2(); (await third)();
    expect(m.size()).toBe(0);
  });
});
