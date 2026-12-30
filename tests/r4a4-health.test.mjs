import { randomUUID } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { AddressHealthMonitor, groupHealthTargets, checkPlayitAddress } from '../dist/src/core/address-health.js';

for (const event of ['forget', 'stop', 'replace', 'busy']) {
  test(`Late deletion confirmation after ${event} cannot mark the current group address gone`, async t => {
    const fingerprint = 'b'.repeat(64), id = 'group:' + fingerprint;
    const fresh = () => ({ key: 'a'.repeat(64), record: { agentId: randomUUID(), tunnelId: randomUUID() } });
    let credentials = fresh(), busy = false, calls = 0;
    const flags = [];
    const holder = { sharedAddressCredential: () => credentials, markSharedAddressGone: gone => flags.push(gone) };
    const started = Promise.withResolvers(), resume = Promise.withResolvers();
    const api = async () => {
      if (++calls === 2) { started.resolve(); await resume.promise; }
      return { tunnels: calls > 2 ? [{ id: credentials.record.tunnelId }] : [] };
    };
    const monitor = new AddressHealthMonitor({ timers: false, busy: () => busy,
      targets: async () => groupHealthTargets([{ fingerprint, holder }], api) });
    await monitor.tick(); monitor.wake();
    const confirm = monitor.tick(); await started.promise;
    if (event === 'forget') monitor.forget(id);
    if (event === 'stop') monitor.stop();
    if (event === 'replace') credentials = fresh();
    if (event === 'busy') busy = true;
    resume.resolve(); await confirm;
    t.diagnostic(`flags after ${event}=${JSON.stringify(flags)}, visible deletion=${monitor.isDeleted(id)}`);
    assert.deepEqual(flags, []);
    assert.equal(monitor.isDeleted(id), false);
    busy = false;
    monitor.start(); await monitor.tick(); monitor.stop();
    assert.equal(calls, 3);
    assert.deepEqual(flags, []);
  });
}

for (const change of ['tunnel', 'agent']) {
  test(`Two different ${change} misses are not confirmation of one deletion`, async () => {
    const record = () => ({ agentId: randomUUID(), tunnelId: randomUUID() });
    let target = record(), phase = 0;
    const flags = [];
    const fp = 'a'.repeat(64);
    const holder = { sharedAddressCredential: () => ({ key: 'fixture', record: target }), markSharedAddressGone: value => flags.push(value) };
    const monitor = new AddressHealthMonitor({ timers: false, targets: async () => {
      if (change === 'agent') return [{ id: 'group:' + fp, check: async () => ({ state: 'missing', what: phase ? 'agent' : 'tunnel' }), onDeleted: () => flags.push(true) }];
      return groupHealthTargets([{ fingerprint: fp, holder }], async () => ({ tunnels: [] }));
    } });
    await monitor.tick();
    phase++;
    if (change === 'tunnel') target = record();
    monitor.wake(); await monitor.tick();
    assert.deepEqual(flags, []);
    monitor.wake(); await monitor.tick();
    assert.deepEqual(flags, [true]);
    assert.equal(monitor.deletedPart('group:' + fp), change);
  });
}

test('Wake during a slow check still runs a fresh check instead of waiting for the next five-minute cycle', async t => {
  const held = Promise.withResolvers(), seen = Promise.withResolvers();
  let calls = 0, active = 0, max = 0;
  const monitor = new AddressHealthMonitor({ targets: async () => [{ id: 'own:alpine', check: async () => {
    max = Math.max(max, ++active);
    if (++calls === 1) { seen.resolve(); await held.promise; }
    active--;
    return { state: 'ok' };
  } }] });
  t.after(() => monitor.stop());
  const first = monitor.tick(); await seen.promise;
  monitor.wake(); monitor.wake();
  await wait(25); held.resolve(); await first;
  for (let n = 0; n < 30 && calls < 2; n++) await wait(10);
  assert.equal(calls, 2);
  assert.equal(max, 1);
});

test('Malformed provider entries are not proof a saved tunnel was deleted', async () => {
  const target = { agentId: randomUUID(), tunnelId: randomUUID() };
  for (const row of [null, {}, { id: target.tunnelId, origin: { details: {} } }]) {
    await assert.rejects(checkPlayitAddress(async () => ({ tunnels: [row] }), 'key', target), /Unexpected|unknown/i);
  }
  assert.deepEqual(await checkPlayitAddress(async () => ({ tunnels: [] }), 'key', target), { state: 'missing', what: 'tunnel' });
});

test('A deletion confirmed just before a wake is still announced', async () => {
  let changes = 0;
  const gone = { state: 'missing', what: 'tunnel' }, waiting = Promise.withResolvers(), resume = Promise.withResolvers();
  let round = 0;
  const monitor = new AddressHealthMonitor({ timers: false, onChange: () => { changes++; }, targets: async () => [
    { id: 'first', binding: 'a', check: async () => gone },
    { id: 'second', binding: 'b', check: async () => { if (round === 1) { waiting.resolve(); await resume.promise; } return { state: 'ok' }; } },
  ] });
  await monitor.tick(); round = 1; monitor.wake();
  const confirming = monitor.tick(); await waiting.promise;
  assert.equal(monitor.isDeleted('first'), true);
  monitor.wake(); resume.resolve(); await confirming;
  assert.equal(changes, 1);
});
