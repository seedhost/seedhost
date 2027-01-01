import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadIdentity } from '../dist/src/core/identity-store.js';
import { createServerVault } from '../dist/src/cloud/server-vault.js';
import { PremiumStore } from '../dist/src/premium/store.js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';
import { DataBackups, restoreDataBackup, sealBackupForTest } from '../dist/src/premium/data-backup.js';
import { CloudHome } from '../dist/src/cloud/cloud-home.js';
import { fixture, vault, SUFFIX } from './cloud-fixture.mjs';

const index = 'backups/server-data/latest.json';
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const missing = async file => assert.rejects(readFile(file), { code: 'ENOENT' });
async function records(t) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR || tmpdir(), 'group-records-'));
  const store = new LocalDiskObjectStore(dir), key = randomBytes(32).toString('hex');
  const f = await fixture(t, { objectStore: store, quotaFor: () => 1024 ** 3 });
  const { cloud, router } = await f.openCloud();
  await f.takeOver(cloud);
  await cloud.flushUploads();
  await cloud.evictAll();
  await router.close(); await cloud.close(); f.closers.length = 0;
  const registry = path.join(f.cloudRoot, 'cloud-groups.json');
  const [record] = (await json(registry)).groups;
  const device = path.join(f.cloudRoot, 'device', 'identity.json');
  const { keyPem, certPem, fingerprint } = f.cloudIdentity;
  await mkdir(path.dirname(device), { recursive: true });
  await writeFile(device, JSON.stringify({ version: 1, certPem, fingerprint, encryptedKey: vault.encrypt(keyPem).toString('base64') }));
  const db = new DatabaseSync(path.join(f.root, 'premium.sqlite'));
  db.exec('CREATE TABLE fixture(id INTEGER PRIMARY KEY); INSERT INTO fixture VALUES(10)'); db.close();
  const options = { store, key, vault, root: f.root, paths: ['premium.sqlite', 'cloud'], keep: 1 };
  const backups = new DataBackups(options);
  t.after(async () => { await backups.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  assert.equal((await backups.backupNow()).uploaded, true);
  const good = await store.getObject(index);
  return { ...f, store, key, backups, options, good, registry, device, record };
}

test('An incomplete group never displaces the last restorable archive, even after a worker restart', async t => {
  const f = await records(t);
  const { store, record, good, options, registry, device } = f;
  const local = name => path.join(record.root, name);
  const identity = local('identity.json'), members = local('relay.json'), ledger = local('ownership.sqlite');
  const saved = await json(registry), sealed = await json(identity), roster = await json(members);
  const storage = await json(local('cloud-storage.json'));
  const current = storage.revisions.at(-1).id;
  for (const [what, file, replace] of [
    ['missing registry', registry], ['entire cloud folder missing', f.cloudRoot], ['missing device', device],
    ['bad group registry', registry, { ...saved, groups: [{ ...record, group: 'unknown' }] }],
    ['duplicate group', registry, { ...saved, groups: [record, record] }],
    ['missing group key', identity], ['wrong certificate', identity, await json(device)],
    ['damaged sealed key', identity, { ...sealed, encryptedKey: (await json(device)).encryptedKey }],
    ['missing members', members], ['invalid member list', members, { ...roster, trusted: ['bad'] }],
    ['missing ledger', ledger], ['not a ledger', ledger, { status: 'owned' }],
    ['missing durable object index', local('cloud-storage.json')],
    ['corrupt world manifest', local(`store/snapshots/${current}.json`), { version: 1, id: current, files: [] }],
  ]) {
    await t.test(what, async () => {
      const held = path.join(f.root, randomUUID());
      await rename(file, held);
      const restarted = new DataBackups(options);
      try {
        if (replace !== undefined) await writeFile(file, JSON.stringify(replace));
        await assert.rejects(restarted.backupNow(), /cloud|group|ledger|member|records|identity|manifest/i);
        assert.deepEqual(await store.getObject(index), good);
      } finally {
        await restarted.close();
        if (replace !== undefined) await rm(file, { force: true });
        await rename(held, file);
      }
    });
  }
  const dest = path.join(f.root, 'recovery');
  await restoreDataBackup({ ...options, root: dest });
  const read = file => readFile(path.join(dest, path.relative(f.root, file)));
  for (const file of [members, identity, device, registry]) assert.deepEqual(await read(file), await readFile(file));
  const recovered = new DatabaseSync(path.join(dest, path.relative(f.root, ledger)), { readOnly: true });
  try { assert.equal(JSON.parse(recovered.prepare('SELECT data FROM ownership').get().data).snapshotId, current); }
  finally { recovered.close(); }
});

test('Restore checks group relationships before publishing anything, including with a separately selected archive', async t => {
  const f = await records(t);
  const dest = path.join(f.root, 'recovered');
  const object = 'backups/server-data/legacy.shb';
  const files = await Promise.all(['premium.sqlite', 'cloud/device/identity.json', 'cloud/cloud-groups.json'].map(async name =>
    ({ path: name, data: await readFile(path.join(f.root, name)) })));
  await f.store.putObject(object, sealBackupForTest(f.key, files));
  await assert.rejects(restoreDataBackup({ ...f.options, root: dest, object }), /group|identity|records/i);
  await missing(path.join(dest, 'premium.sqlite'));
  assert.deepEqual(await readdir(dest).catch(() => []), []);
  const wrong = { ...vault, decrypt: () => { throw new Error('wrong vault'); } };
  await assert.rejects(restoreDataBackup({ ...f.options, root: dest, vault: wrong }), /group|identity|vault|key/i);
  assert.deepEqual(await readdir(dest).catch(() => []), []);
  await restoreDataBackup({ ...f.options, root: dest });
  assert.equal((await json(path.join(dest, 'cloud/cloud-groups.json'))).groups[0].group, f.record.group);
});

test('Cloud startup rejects an incomplete registry instead of forgetting rows and reusing their addresses', async t => {
  const f = await records(t);
  const damaged = JSON.stringify({ version: 1, groups: [{ ...f.record, group: '' }] });
  await writeFile(f.registry, damaged);
  const cloud = new CloudHome(f.cloudRoot, { identity: f.cloudIdentity, vault, suffix: SUFFIX });
  try {
    await assert.rejects(cloud.open(), /cloud group/i);
    assert.equal(cloud.resolve(f.record.label), null);
    assert.equal(await readFile(f.registry, 'utf8'), damaged);
  } finally { await cloud.close(); }
});

test('A referenced home with missing authority files stays offline and is not initialized as new', async t => {
  const f = await records(t);
  for (const name of ['identity.json', 'relay.json', 'ownership.sqlite']) {
    await t.test(name, async () => {
      const file = path.join(f.record.root, name), held = path.join(f.root, randomUUID());
      await rename(file, held);
      const cloud = new CloudHome(f.cloudRoot, { identity: f.cloudIdentity, vault, suffix: SUFFIX, objectStore: f.store });
      try {
        await cloud.open();
        assert.equal(cloud.resolve(f.record.label), null);
        assert.equal((await cloud.groups())[0].serving, false);
        await missing(file);
      } finally {
        await cloud.close(); await rm(file, { force: true }); await rename(held, file);
      }
    });
  }
});

test('Cloud startup cannot treat a missing registry with existing groups as a fresh installation', async t => {
  const f = await records(t);
  await rm(f.registry);
  const cloud = new CloudHome(f.cloudRoot, { identity: f.cloudIdentity, vault, suffix: SUFFIX });
  try {
    await assert.rejects(cloud.open(), /registry|group list/i);
    await missing(f.registry);
    assert.equal((await json(path.join(f.record.root, 'identity.json'))).fingerprint, f.record.group);
  } finally { await cloud.close(); }
});

test('The service restore command requires the matching vault and its real Premium database before publishing', async t => {
  const root = await mkdtemp(path.join(process.env.TMPDIR || tmpdir(), 'cloud-record-cli-'));
  const bucket = path.join(root, 'bucket'), target = path.join(root, 'target'), source = path.join(root, 'source');
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const store = new LocalDiskObjectStore(bucket), key = randomBytes(32).toString('hex');
  const secret = randomBytes(32).toString('hex');
  const vault = createServerVault(secret);
  const identity = await loadIdentity(path.join(source, 'cloud', 'device'), vault);
  const backup = async (paths) => {
    const worker = new DataBackups({ root: source, paths, store, key, vault });
    try { assert.equal((await worker.backupNow()).uploaded, true); } finally { await worker.close(); }
  };
  const cli = (vaultKey) => promisify(execFile)(process.execPath, ['dist/src/premium/cli.js', '--root', target, '--restore-data-backup'], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: process.env.TMPDIR, SEEDHOST_CLOUD_GROUPS: '1',
      SEEDHOST_CLOUD_VAULT_KEY: vaultKey, SEEDHOST_BACKUP_KEY: key, SEEDHOST_BACKUP_DIR: bucket }, timeout: 15_000,
  });
  await backup(['cloud']);
  await assert.rejects(cli(secret), /premium database/i);
  assert.deepEqual(await readdir(target).catch(() => []), []);
  const db = new PremiumStore(source);
  await db.open();
  try { await backup(['premium.sqlite', 'cloud']); } finally { db.close(); }
  await assert.rejects(cli(randomBytes(32).toString('hex')), /vault/i);
  assert.deepEqual(await readdir(target).catch(() => []), []);
  const result = await cli(secret);
  assert.match(result.stdout, /Restored 2 files/);
  assert.equal(result.stdout.includes(secret), false);
  assert.equal((await loadIdentity(path.join(target, 'cloud', 'device'), vault)).fingerprint, identity.fingerprint);
});

test('A missing service device cannot be silently recreated for existing groups', async t => {
  const root = await mkdtemp(path.join(process.env.TMPDIR || tmpdir(), 'existing-cloud-device-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const device = path.join(root, 'device');
  await assert.rejects(loadIdentity(device, vault, { requireExisting: true }), /restore|recovery/i);
  await missing(path.join(device, 'identity.json'));
  const original = await loadIdentity(device, vault);
  assert.equal((await loadIdentity(device, vault, { requireExisting: true })).fingerprint, original.fingerprint);
});
