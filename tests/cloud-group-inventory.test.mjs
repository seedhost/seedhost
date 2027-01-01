import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import path from 'node:path';
import { PremiumService } from '../dist/src/premium/server.js';
import { PremiumClient } from '../dist/src/core/premium-client.js';
import { fixture, vault } from './cloud-fixture.mjs';
import { cloudWithWorld, hour } from './cloud-return-fixture.mjs';

async function accounts(t, hasWorld = false) {
  const f = hasWorld ? await cloudWithWorld(t) : await fixture(t);
  const cloud = f.cloud ?? (await f.openCloud()).cloud;
  const service = new PremiumService({ root: path.join(f.root, 'accounts'), host: '127.0.0.1', port: 0, cloud, devMock: true });
  const { baseUrl } = await service.start(); f.closers.push(service);
  const { store } = service;
  async function client(name) {
    const c = new PremiumClient(path.join(f.root, `${name}-account`), { baseUrl, vault, directoryUser: async () => name });
    await c.signIn(name, randomUUID()); return c;
  }
  const owner = await client('angel');
  const setPlan = status => store.upsertUserSubscription({ username: 'angel', status, selection: { agent: 'none', cloudSync: 'sync_15gb' } });
  setPlan('active');
  return { f, cloud, baseUrl, owner, client, service, store, setPlan };
}

test('A cloud receipt separates this owner’s active groups, reserved transfers and released copies, even with a lapsed plan', async t => {
  const { f, owner, client, setPlan, cloud } = await accounts(t, true);
  const list = await owner.listCloudSnapshots();
  const { entries, releaseGraceMs } = list.groupStorage;
  assert.equal(releaseGraceMs, hour);
  assert.equal(entries.length, 1);
  const [home] = entries;
  assert.equal(home.group, f.group); assert.equal(home.label, 'moss-island');
  assert.equal(home.state, 'serving'); assert.equal(home.address, 'moss-island.play.seedhost.org');
  assert.equal(home.bytes, f.first.cloudBytes); assert.equal(home.reservedBytes, 0);
  assert.equal(home.revisions, f.first.revisions); assert.equal(home.pendingUpload, false);
  assert.equal(list.soloBytes, 0); assert.equal(list.groupBytes, home.bytes);
  assert.equal(list.usedBytes, home.bytes); assert.equal(list.availableBytes, list.quotaBytes - list.usedBytes);
  assert.doesNotMatch(JSON.stringify(entries), /identity|invite|root|custody|certificate|relay|device|token|angel/i);
  assert.equal((await owner.cloudGroups()).releaseGraceMs, hour);
  const other = await client('larch');
  assert.deepEqual((await other.listCloudSnapshots()).groupStorage.entries, []);
  assert.equal((await other.getSubscription()).cloudSync.groupCount, 0);
  setPlan('canceled');
  const lapsed = await owner.listCloudSnapshots();
  assert.equal(lapsed.entitled, false); assert.equal(lapsed.groupStorage.entries[0].purgeAfter, undefined);
  assert.equal((await owner.getSubscription()).cloudSync.groupCount, 1);
  await f.moveBack();
  const after = await owner.listCloudSnapshots();
  const [released] = after.groupStorage.entries;
  assert.equal(released.state, 'released'); assert.equal(released.bytes, home.bytes);
  assert.equal(released.purgeAfter, released.releasedAt + hour); assert.equal(released.address, null, 'old address is reusable');
  assert.equal(after.groupBytes, home.bytes); assert.equal(after.usedBytes, home.bytes); assert.equal(after.reservedBytes, 0);
  assert.equal((await owner.getSubscription()).cloudSync.groupCount, 1, 'a receipt remains discoverable');
  assert.deepEqual((await owner.cloudGroups()).groups, []);
  await cloud.renameOwner('angel', 'larch');
  assert.deepEqual((await owner.listCloudSnapshots()).groupStorage.entries, []);
  assert.deepEqual((await other.listCloudSnapshots()).groupStorage.entries, [released]);
});

test('An ownership change mid-custody-read does not disclose the old address to the old session', async t => {
  const { cloud, f } = await accounts(t, true);
  const relay = cloud.served.get(f.group).host.groupRelay;
  const start = Promise.withResolvers(), done = Promise.withResolvers();
  const read = relay.custody.bind(relay);
  const probe = t.mock.method(relay, 'custody', async () => { start.resolve(); await done.promise; return read(); });
  const response = cloud.ownerGroups('angel');
  try { await start.promise; await cloud.renameOwner('angel', 'birch'); }
  finally { done.resolve(); probe.mock.restore(); }
  assert.deepEqual(await response, []);
  assert.equal((await cloud.ownerGroups('birch'))[0].group, f.group);
});

for (const change of ['sign out', 'lapse']) {
  test(`The groups request rechecks ${change} before replying to a slow custody read`, async t => {
    const { cloud, baseUrl, store, setPlan } = await accounts(t);
    const { token } = store.createSession('angel');
    t.mock.method(cloud, 'ownerGroups', async () => {
      if (change === 'sign out') store.revokeSession(token);
      else setPlan('canceled');
      return [];
    });
    const res = await fetch(baseUrl + '/v1/cloud/groups', { headers: { authorization: 'Bearer ' + token } });
    const data = await res.json();
    assert.equal(res.status, change === 'sign out' ? 401 : 200);
    if (change === 'sign out') assert.equal(data.groups, undefined);
    else { assert.equal(data.entitled, false); assert.equal(data.quotaBytes, 0); }
  });
  test(`A group move never begins after ${change} while the invitation is still on its way`, async t => {
    const { cloud, baseUrl, store, setPlan } = await accounts(t);
    const { token } = store.createSession('angel');
    const begin = t.mock.method(cloud, 'begin', () => ({ state: 'moving' }));
    const started = Promise.withResolvers();
    const resolve = store.resolveSession.bind(store);
    t.mock.method(store, 'resolveSession', (...args) => { started.resolve(); return resolve(...args); });
    const response = Promise.withResolvers();
    const req = request(baseUrl + '/v1/cloud/groups', { method: 'POST', headers: {
      'content-type': 'application/json', authorization: 'Bearer ' + token,
    } }, res => { res.resume(); res.once('end', () => response.resolve(res.statusCode)); });
    req.once('error', response.reject);
    req.setTimeout(10000, () => req.destroy(new Error('No response')));
    try {
      req.write('{"label":"river",'); await started.promise;
      if (change === 'sign out') store.revokeSession(token);
      else setPlan('canceled');
      req.end('"invite":"fixture"}');
      assert.equal(await response.promise, change === 'sign out' ? 401 : 402);
      assert.equal(begin.mock.callCount(), 0);
    } finally { req.destroy(); }
  });
}

test('The client accepts older services and rejects unverified, overreported or mislabeled group details', async t => {
  const { owner } = await accounts(t);
  const legacy = { snapshots: [], usedBytes: 80, groupBytes: 50, soloBytes: 30, reservedBytes: 0 };
  const entry = { group: '1'.repeat(64), label: 'moss', address: 'moss.play.seedhost.org', state: 'serving',
    bytes: 50, reservedBytes: 0, revisions: 1, pendingUpload: false };
  let body = legacy;
  t.mock.method(owner, 'requestJson', async () => structuredClone(body));
  assert.deepEqual(await owner.listCloudSnapshots(), legacy);
  const groupStorage = { owner: 'angel', releaseGraceMs: hour, entries: [entry] };
  body = { ...legacy, groupStorage }; assert.deepEqual(await owner.listCloudSnapshots(), body);
  for (const invalid of [{ owner: 'birch' }, { releaseGraceMs: -1 }, { entries: [entry, entry] }, { entries: null },
    ...[{ state: 'other' }, { address: 'https://elsewhere.invalid' }, { address: 'pine.play.seedhost.org' }, { bytes: 51 },
      { pendingUpload: 'true' }, { reservedBytes: 200 }, { group: 'not a group' }, { label: 'moss.' }, { purgeAfter: 10 },
      { state: 'released', releasedAt: 100, purgeAfter: 10, address: null }].map(values => ({ entries: [{ ...entry, ...values }] }))]) {
    body = { ...legacy, groupStorage: { ...groupStorage, ...invalid } };
    await assert.rejects(owner.listCloudSnapshots(), /account|group|confirm/i, JSON.stringify(invalid));
  }
});

test('Pending bytes appear against the right world without being counted as both held and uploaded', async t => {
  const { owner, f, cloud } = await accounts(t, true);
  const tier = cloud.served.get(f.group).storage;
  const size = f.first.cloudBytes + 9000, id = '2'.repeat(64);
  assert.equal(await tier.admit('', { id, files: [{ hash: 'f'.repeat(64), size }] }), null);
  const list = await owner.listCloudSnapshots(), [row] = list.groupStorage.entries;
  assert.equal(row.bytes, f.first.cloudBytes);
  assert.equal(row.reservedBytes, 9000); assert.equal(list.reservedBytes, 9000);
  assert.equal(list.availableBytes, list.quotaBytes - size);
  tier.releaseAdmission(id);
  assert.equal((await owner.listCloudSnapshots()).reservedBytes, 0);
});
