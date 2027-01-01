import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { parseGroupRegistry } from '../dist/src/cloud/group-records.js';
import { randomBytes } from 'node:crypto';
import { DataBackups, restoreDataBackup } from '../dist/src/premium/data-backup.js';
import { vault, eventually } from './cloud-fixture.mjs';
import { cloudWithWorld, hour, json } from './cloud-return-fixture.mjs';

test('An unapproved return to the same group never shortens release grace or deletes any retained revision', async t => {
  const f = await cloudWithWorld(t);
  const before = await f.keys();
  const pc = await f.local(await f.moveBack());
  const stored = await f.registry();
  await assert.rejects(f.cloud.takeOver({ invite: await pc.invite(), label: 'retry', owner: 'angel', approvalTimeoutMs: 0 }), /approve|allowed/i);
  assert.deepEqual(await f.keys(), before);
  assert.deepEqual(await f.registry(), stored);
  assert.equal(f.cloud.ownerBytes('angel'), f.first.cloudBytes, 'the refused return cannot bypass the storage charge');
  assert.equal(f.cloud.resolve('retry'), null);
  assert.equal(pc.home.movedAway, false);
});

test('A verified second stay has separate durable objects; expiry of the first cannot strand the current world', { timeout: 60000 }, async t => {
  const f = await cloudWithWorld(t);
  const old = await f.keys();
  const pc = await f.local(await f.moveBack());
  const incoming = f.cloud.takeOver({ invite: await pc.invite(), label: 'moss-island', owner: 'angel', approvalTimeoutMs: 15000 });
  const [, result] = await Promise.all([pc.approve(), incoming]);
  assert.equal(result.state, 'serving');
  await f.cloud.flushUploads();
  assert.equal((await f.registry()).groups.length, 2, 'one serving and one waiting for the end of grace');
  assert.equal((await f.cloud.ownerGroups('angel')).length, 1);
  const fresh = (await f.keys()).filter(k => !old.includes(k));
  assert.ok(fresh.length >= old.length);
  assert.deepEqual((await f.keys()).filter(k => old.includes(k)), old);
  assert.equal(f.cloud.ownerBytes('angel'), 2 * f.first.cloudBytes, 'count each distinct object prefix once through grace');
  await f.reopen();
  assert.ok(f.cloud.endpointOf(f.group));
  assert.deepEqual(await f.keys(), [...old, ...fresh].sort());
  assert.ok(await f.cloud.evictAll() > 0);
  const clock = Date.now();
  const time = t.mock.method(Date, 'now', () => clock + 2 * hour);
  try { await f.cloud.purgeDue(); } finally { time.mock.restore(); }
  assert.deepEqual(await f.keys(), fresh);
  assert.equal(f.cloud.ownerBytes('angel'), f.first.cloudBytes, 'free only the verified removal');
  assert.equal((await f.registry()).groups.length, 1);
  await f.reopen();
  assert.ok(f.cloud.endpointOf(f.group));
  const home = await f.moveBack('verified-again');
  const recent = (await json(path.join(home, 'relay.json'))).history;
  assert.ok(Array.isArray(recent));
  const revision = (await json(path.join(f.first.root, 'cloud-storage.json')).catch(() => null));
  assert.equal(revision, null, 'old home is gone');
  const objects = path.join(home, 'store', 'objects');
  assert.ok((await Promise.all((await readdir(objects)).filter(x => /^[a-f0-9]{64}$/.test(x))
    .map(x => readFile(path.join(objects, x), 'utf8')))).includes('the owner built a castle'));
});

test('A release timestamp without a completed move cannot authorize destructive cleanup', async t => {
  const f = await cloudWithWorld(t);
  const before = await f.keys(); await f.shutdown();
  const registry = await f.registry();
  registry.groups[0].releasedAt = Date.now() - 2 * hour;
  registry.groups[0].since = Date.now() - 3 * hour;
  await writeFile(f.file, JSON.stringify(registry));
  await assert.rejects(f.openCloud(), /move|releas|verif|confirm/i);
  assert.deepEqual(await f.keys(), before);
  assert.deepEqual(await f.registry(), registry);
  assert.ok((await readFile(path.join(f.first.root, 'ownership.sqlite'))).length > 0);
});

test('A persisted grace deadline survives a change to the default retention window on restart', async t => {
  const f = await cloudWithWorld(t);
  await f.moveBack();
  const before = await f.keys();
  f.options.releaseGraceMs = 0;
  await f.reopen();
  const [row] = (await f.registry()).groups;
  assert.ok(row, 'keep the promised interval');
  assert.equal(row.purgeAfter, row.releasedAt + hour);
  assert.deepEqual(await f.keys(), before);
});

test('The group registry will not alias active homes, retained object keys, folders or invalid deadlines', () => {
  const group = '9'.repeat(64);
  const first = { group, owner: 'owner', label: 'river', root: 'groups/first', since: 100 };
  const released = { ...first, releasedAt: 200, purgeAfter: 500 };
  const home = 'ab61ec6d-2c7b-4e4a-9f16-e3f82c68a412';
  const second = { ...first, root: `groups/${home}`, since: 300, objectHome: home };
  const parse = (groups, version = 2) => parseGroupRegistry(JSON.stringify({ version, groups }));
  assert.deepEqual(parse([first], 1), [first]);
  assert.deepEqual(parse([released, second]), [released, second]);
  for (const invalid of [[first, second], [released, { ...second, objectHome: undefined }], [released, { ...second, objectHome: 'another' }],
    [released, { ...second, root: first.root }], [{ ...released, purgeAfter: 199 }], [{ ...first, purgeAfter: 700 }],
    [{ ...second, releasedAt: 200 }], [{ ...second, objectHome: '../returned' }]]) assert.throws(() => parse(invalid));
  assert.throws(() => parse([second], 1));
});

test('A new approval attempt remains visible during grace and never clears the earlier receipt on timeout', async t => {
  const f = await cloudWithWorld(t, { approvalTimeoutMs: 1200 });
  const pc = await f.local(await f.moveBack());
  const before = await f.keys();
  f.cloud.begin({ label: 'retry', owner: 'angel', invite: await pc.invite() });
  assert.equal((await f.cloud.ownerGroups('angel'))[0]?.state, 'moving');
  await eventually(async () => (await f.cloud.ownerGroups('angel'))[0]?.state === 'failed', 'failed status', 6000);
  assert.deepEqual(await f.keys(), before);
  assert.equal(f.cloud.endpointOf(f.group), null);
  assert.equal((await f.registry()).groups.length, 1);
});

test('An unconfirmed release cannot rotate a verified group backup', async t => {
  const f = await cloudWithWorld(t);
  await f.shutdown();
  const key = randomBytes(32).toString('hex');
  const worker = new DataBackups({ root: f.root, paths: ['cloud'], store: f.disk, key, keep: 1, vault });
  t.after(() => worker.close());
  assert.ok((await worker.backupNow()).uploaded);
  const index = 'backups/server-data/latest.json', before = await f.disk.getObject(index);
  const registry = await f.registry(); registry.groups[0].releasedAt = Date.now();
  await writeFile(f.file, JSON.stringify(registry));
  await assert.rejects(worker.backupNow(), /group.*verif|move|confirmed/i);
  assert.deepEqual(await f.disk.getObject(index), before);
  const restore = path.join(f.root, 'recovery');
  await restoreDataBackup({ root: restore, store: f.disk, key, vault });
  const plan = await json(path.join(restore, 'cloud', 'cloud-groups.json'));
  assert.equal(plan.groups[0].releasedAt, undefined);
});

for (const step of ['reopen', 'rotate']) {
  test(`An object-cleanup marker without a completed move cannot retire a current group: ${step}`, async t => {
    const f = await cloudWithWorld(t);
    const before = await f.keys(); await f.shutdown();
    const worker = new DataBackups({ root: f.root, paths: ['cloud'], key: randomBytes(32).toString('hex'), store: f.disk, vault });
    t.after(() => worker.close());
    const index = 'backups/server-data/latest.json';
    if (step === 'rotate') assert.ok((await worker.backupNow()).uploaded);
    const saved = await f.disk.getObject(index);
    const registry = await f.registry();
    Object.assign(registry.groups[0], { since: Date.now() - 3 * hour, releasedAt: Date.now() - 2 * hour, objectsCleared: true });
    await writeFile(f.file, JSON.stringify(registry));
    if (step === 'rotate') await assert.rejects(worker.backupNow(), /verify|verif|move|release/i);
    else await assert.rejects(f.openCloud(), /confirm|move|release/i);
    assert.deepEqual(await f.registry(), registry);
    assert.deepEqual(await f.disk.getObject(index), saved);
    assert.ok((await readFile(path.join(f.first.root, 'ownership.sqlite'))).length);
    assert.deepEqual((await f.keys()).filter(key => key.startsWith('groups/')), before);
  });
}

test('A self-contained archive restores the newest world during overlapping release grace, without its original bucket', { timeout: 60000 }, async t => {
  const f = await cloudWithWorld(t);
  const pc = await f.local(await f.moveBack());
  const arrival = f.cloud.takeOver({ invite: await pc.invite(), label: 'moss-island', owner: 'angel' });
  await Promise.all([pc.approve(), arrival]);
  await f.cloud.flushUploads();
  assert.ok(await f.cloud.evictAll() > 0);
  const [current] = await f.cloud.groups();
  const { snapshotId } = await f.cloud.served.get(f.group).host.groupRelay.custody();
  const files = (await json(path.join(current.root, 'store', 'snapshots', `${snapshotId}.json`))).files;
  const marker = files.find(item => item.path === 'world.bin');
  assert.ok(marker);
  await f.shutdown();
  const options = { root: f.root, paths: ['cloud'], key: randomBytes(32).toString('hex'), store: f.disk, vault };
  const worker = new DataBackups(options);
  try { assert.ok((await worker.backupNow()).uploaded); } finally { await worker.close(); }
  for (const key of (await f.keys()).filter(k => k.startsWith('groups/'))) await f.disk.deleteObject(key);
  const recovery = path.join(f.root, 'recovery');
  await restoreDataBackup({ ...options, root: recovery });
  const groups = path.join(recovery, 'cloud', 'groups');
  const registry = await json(path.join(recovery, 'cloud', 'cloud-groups.json'));
  assert.equal(registry.groups.length, 2);
  assert.equal(registry.groups.filter(g => !g.releasedAt).length, 1);
  const active = registry.groups.find(g => !g.releasedAt);
  assert.equal(active.objectHome, path.basename(current.root));
  assert.equal(await readFile(path.join(groups, active.objectHome, 'store', 'objects', marker.hash), 'utf8'), 'the owner built a castle');
});
