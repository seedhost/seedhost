import test from 'node:test';
import assert from 'node:assert/strict';
import { ServerMetrics } from '../dist/src/core/server-metrics.js';
import { MachineCpu } from '../dist/src/core/host-stats.js';

function counter(pid, cpuSeconds = 1) {
  return { pid, cpuSeconds, memoryBytes: 1048576, uptimeSeconds: 10, identity: `fixture-${pid}` };
}

test('a returning viewer needs a fresh server CPU baseline, just as for whole-machine CPU', async () => {
  let now = 0, cpu = 10;
  const host = new MachineCpu(() => [{ times: { idle: now - cpu * 1000 + 10000, user: cpu * 1000 } }], () => now);
  const metrics = new ServerMetrics({ testOnly: { monotonicNow: () => now, readProcess: async pid => counter(pid, cpu) } });
  assert.equal((await metrics.sample(23)).cpuPercent, null);
  assert.equal(host.sample(), null);
  now += 1805000;
  cpu += 4;
  assert.equal(host.sample(), null);
  assert.equal((await metrics.sample(23)).cpuPercent, null);
  now += 5000;
  cpu += 4;
  assert.equal(host.sample(), 80);
  assert.equal((await metrics.sample(23)).cpuPercent, 80);
});

test('repeated server restarts discard expired process trees instead of retaining every old PID', async () => {
  let now = 0;
  const metrics = new ServerMetrics({ testOnly: { monotonicNow: () => now,
    readProcessTree: async pid => [counter(pid), counter(pid + 1000)] } });
  for (let pid = 1; pid <= 96; pid++) {
    now += 20000;
    const sample = await metrics.sample(pid);
    assert.equal(sample.memoryMiB, 2);
    assert.equal(sample.cpuPercent, null);
  }
  assert.equal(metrics.inFlight.size, 0);
  assert.equal(metrics.previous.size, 1);
});

test('only valid unique PIDs can contribute to a process tree reading', async () => {
  const metrics = new ServerMetrics({ testOnly: {readProcessTree: async pid => [counter(pid), counter(200),
    counter(200), counter(-1), counter(null), counter(0), counter(1.5), counter(0x80000000)]} });
  const sample = await metrics.sample(103);
  assert.equal(sample.processCount, 2);
  assert.equal(sample.memoryMiB, 2);
});

test('nearby PIDs retain independent deltas and a same-PID polling burst still coalesces', async () => {
  let now = 0, reads = 0;
  const metrics = new ServerMetrics({ testOnly: { monotonicNow: () => now,
    readProcess: async pid => { reads++; return counter(pid, now * pid / 1000); } } });
  await Promise.all([metrics.sample(1), metrics.sample(2)]);
  now = 1500;
  const results = await Promise.all([metrics.sample(1), metrics.sample(2), metrics.sample(1)]);
  assert.deepEqual(results.map(r => r.cpuPercent), [100, 200, 100]);
  assert.equal(reads, 4);
});
