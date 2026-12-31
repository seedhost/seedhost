import assert from 'node:assert/strict';
import test from 'node:test';
import { ServerMetrics } from '../dist/src/core/server-metrics.js';

for (const delay of [100, 45_000, -500]) {
  test(`Dashboard and group viewer stalled process snapshot: ${delay} ms`, async t => {
    const gate = Promise.withResolvers();
    let now = 1000, reads = 0;
    const sampler = new ServerMetrics({ testOnly: { monotonicNow: () => now,
      readProcess: async pid => {
        const snapshot = { pid, identity: 'launch', memoryBytes: (reads + 1) * 1024 * 1024, cpuSeconds: now / 1000, uptimeSeconds: now / 1000 };
        if (++reads === 1) await gate.promise;
        return snapshot;
      } } });
    const burst = Array.from({ length: 24 }, () => sampler.sample(397));
    assert.equal(reads, 1);
    now += delay; gate.resolve();
    const samples = await Promise.all(burst);
    const next = await sampler.sample(397);
    now += 1000;
    const follow = await sampler.sample(397);
    t.diagnostic(`readers=${samples.length}, reads=${reads}, firstMiB=${samples[0].memoryMiB}, nextMiB=${next.memoryMiB}, followCpu=${follow.cpuPercent}`);
    if (delay === 100) {
      assert.equal(reads, 2);
      assert.equal(next.memoryMiB, 1);
      assert.equal(samples[0].error, null);
      return;
    }
    assert.ok(samples.every(sample => sample.error && sample.memoryMiB === null && sample.cpuPercent === null));
    assert.equal(next.memoryMiB, 2);
    assert.equal(next.cpuPercent, null);
    assert.equal(follow.cpuPercent, 100);
    assert.equal(reads, 3);
    assert.equal(sampler.inFlight.size, 0);
  });
}

test('An old read finishing after reset cannot evict the replacement process with the same PID', async () => {
  const gate = Promise.withResolvers();
  let now = 0, reads = 0;
  const sampler = new ServerMetrics({ testOnly: { monotonicNow: () => now, readProcess: async pid => {
    const identity = ++reads === 1 ? 'old' : 'new';
    if (identity === 'old') await gate.promise;
    return { pid, identity, memoryBytes: 4 * 1024 * 1024, cpuSeconds: now / 1000, uptimeSeconds: now / 1000 };
  } } });
  const stale = sampler.sample(93);
  now += 45_000; sampler.reset();
  const fresh = await sampler.sample(93);
  gate.resolve();
  assert.ok((await stale).error);
  assert.deepEqual(await sampler.sample(93), fresh);
  assert.equal(reads, 2);
});
