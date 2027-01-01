import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir, readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';
import { DataBackups, restoreDataBackup, sealBackupForTest } from '../dist/src/premium/data-backup.js';
import { fixture, vault } from './cloud-fixture.mjs';
import { loadIdentity } from '../dist/src/core/identity-store.js';

// A recovery point needs both the service records and the world files those records describe.
const KEY = randomBytes(32).toString('hex');
async function bucket(t) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'backup-r2-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const store = new LocalDiskObjectStore(dir);
  const keys = async () => { const out = []; const walk = async (d, rel) => { for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) await walk(path.join(d, e.name), r); else out.push(r); } }; await walk(dir, ''); return out; };
  return { store, dir, keys };
}
async function dataRoot(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'backup-data-'));
  const db = new DatabaseSync(path.join(root, 'premium.sqlite'));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE subs(username TEXT, customer TEXT); INSERT INTO subs VALUES (\'angel\', \'cus_marker_42\')');
  // Left open on purpose: the newest rows are still in the WAL, as on a running server.
  await mkdir(path.join(root, 'cloud', 'groups', 'g1', 'store', 'objects'), { recursive: true });
  await mkdir(path.join(root, 'cloud', 'groups', 'g1', 'store', 'snapshots'), { recursive: true });
  await writeFile(path.join(root, 'cloud', 'cloud-groups.json'), JSON.stringify({ groups: [{ label: 'moss-island-marker' }] }));
  await writeFile(path.join(root, 'cloud', 'groups', 'g1', 'relay.json'), '{"name":"Friends"}');
  await writeFile(path.join(root, 'cloud', 'groups', 'g1', 'store', 'snapshots', 's1.json'), '{"files":[]}');
  await writeFile(path.join(root, 'cloud', 'groups', 'g1', 'store', 'objects', 'a'.repeat(64)), Buffer.alloc(4096, 1));
  await writeFile(path.join(root, 'cloud', 'groups', 'g1', 'store', 'objects', 'b'.repeat(64)), 'not in R2 yet');
  await writeFile(path.join(root, 'cloud', 'groups', 'g1', 'cloud-storage.json'), JSON.stringify({ version: 1, uploaded: { ['a'.repeat(64)]: 4096 }, revisions: [], pending: [], problem: null }));
  return { root, db };
}

test('a backup restores the server records exactly, encrypted at rest and without the world files R2 already holds', async t => {
  const r2 = await bucket(t); const d = await dataRoot(t);
  const backups = new DataBackups({ root: d.root, paths: ['premium.sqlite', 'cloud'], store: r2.store, key: KEY });
  const made = await backups.backupNow();
  assert.ok(made.uploaded);
  for (const key of await r2.keys()) {
    const bytes = await readFile(path.join(r2.dir, key));
    for (const marker of ['cus_marker_42', 'moss-island-marker', 'Friends']) assert.ok(!bytes.includes(marker), `${key} must not contain ${marker}`);
  }
  const target = await mkdtemp(path.join(process.env.TMPDIR, 'backup-restore-'));
  t.after(() => rm(target, { recursive: true, force: true, maxRetries: 5 }));
  const restored = await restoreDataBackup({ root: target, store: r2.store, key: KEY });
  assert.ok(restored.files >= 4);
  const db = new DatabaseSync(path.join(target, 'premium.sqlite'), { readOnly: true });
  assert.deepEqual(db.prepare('SELECT customer FROM subs').all().map(r => r.customer), ['cus_marker_42'], 'rows still in the WAL are included');
  db.close();
  assert.equal(await readFile(path.join(target, 'cloud', 'groups', 'g1', 'relay.json'), 'utf8'), '{"name":"Friends"}');
  assert.equal(await readFile(path.join(target, 'cloud', 'groups', 'g1', 'store', 'snapshots', 's1.json'), 'utf8'), '{"files":[]}');
  assert.deepEqual(await readdir(path.join(target, 'cloud', 'groups', 'g1', 'store', 'objects')), ['b'.repeat(64)],
    'files R2 holds come back from R2 on demand; files not uploaded yet are kept in the backup');
});

test('restore refuses to overwrite a live server, a wrong key and a damaged backup', async t => {
  const r2 = await bucket(t); const d = await dataRoot(t);
  await new DataBackups({ root: d.root, paths: ['premium.sqlite', 'cloud'], store: r2.store, key: KEY }).backupNow();
  await assert.rejects(restoreDataBackup({ root: d.root, store: r2.store, key: KEY }), /already has server data/);
  const empty = async () => { const dir = await mkdtemp(path.join(process.env.TMPDIR, 'backup-restore-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };
  await assert.rejects(restoreDataBackup({ root: await empty(), store: r2.store, key: randomBytes(32).toString('hex') }), /could not be decrypted/);
  const latest = JSON.parse((await r2.store.getObject('backups/server-data/latest.json')).toString());
  const blob = await r2.store.getObject(latest.key);
  blob[blob.length - 5] ^= 0xff;
  await r2.store.putObject(latest.key, blob);
  const target = await empty();
  await assert.rejects(restoreDataBackup({ root: target, store: r2.store, key: KEY }), /damaged|could not be decrypted/);
  assert.deepEqual(await readdir(target), [], 'nothing is written from a bad backup');
});

test('a backup that tries to write outside the data folder is refused', async t => {
  const r2 = await bucket(t);
  const evil = sealBackupForTest(KEY, [{ path: '../escaped.txt', data: Buffer.from('x') }]);
  await r2.store.putObject('backups/server-data/evil.shb', evil);
  await r2.store.putObject('backups/server-data/latest.json', Buffer.from(JSON.stringify({ key: 'backups/server-data/evil.shb', history: ['backups/server-data/evil.shb'] })));
  const parent = await mkdtemp(path.join(process.env.TMPDIR, 'backup-evil-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  await assert.rejects(restoreDataBackup({ root: path.join(parent, 'data'), store: r2.store, key: KEY }), /unsafe path/);
  assert.deepEqual(await readdir(parent).then(n => n.filter(x => x !== 'data')), []);
});

test('unchanged records are not uploaded again, and only the newest backups are kept', async t => {
  const r2 = await bucket(t); const d = await dataRoot(t);
  const backups = new DataBackups({ root: d.root, paths: ['premium.sqlite', 'cloud'], store: r2.store, key: KEY, keep: 3 });
  assert.equal((await backups.backupNow()).uploaded, true);
  assert.equal((await backups.backupNow()).uploaded, false, 'nothing changed');
  for (let i = 0; i < 5; i++) {
    d.db.exec(`INSERT INTO subs VALUES ('u${i}', 'cus_${i}')`);
    assert.equal((await backups.backupNow()).uploaded, true);
  }
  const kept = (await r2.keys()).filter(k => k.endsWith('.shb'));
  assert.equal(kept.length, 3);
  const latest = JSON.parse((await r2.store.getObject('backups/server-data/latest.json')).toString());
  assert.equal(latest.history.length, 3);
  assert.ok(kept.includes(latest.key));
});

test('after the server disk is lost, restoring the backup brings every cloud group back and friends can still start', async t => {
  const r2 = await bucket(t);
  // Use the real service's persisted device, not a substitute that lives through disk loss in memory.
  const options = { objectStore: r2.store, quotaFor: () => 15 * 1024 ** 3 };
  const f = await fixture(t, options);
  const device = path.join(f.cloudRoot,'device');
  options.identity = await loadIdentity(device, vault);
  const original = options.identity.fingerprint;
  const first = await f.openCloud();
  await f.takeOver(first.cloud);
  await first.cloud.flushUploads();
  const backups = new DataBackups({ vault, root: f.root, paths: ['cloud'], store: r2.store, key: KEY });
  assert.ok((await backups.backupNow()).uploaded);
  // The disk dies.
  await first.router.close(); await first.cloud.close();
  f.closers.splice(0);
  await rm(f.cloudRoot, { recursive: true, force: true, maxRetries: 5 });
  await restoreDataBackup({ root: f.root, store: r2.store, key: KEY });
  options.identity = await loadIdentity(device, vault);
  assert.equal(options.identity.fingerprint, original);
  const { cloud } = await f.openCloud();
  const [view] = await cloud.groups();
  assert.equal(view.label, 'moss-island');
  assert.equal(view.custody, 'owned');
  await f.friend.startGroup(f.peer.fingerprint, true);
  const dir = (await f.friend.getState()).server.serverDir;
  assert.equal(await readFile(path.join(dir, 'world.bin'), 'utf8'), 'the owner built a castle');
  await f.friend.stopServer();
});

test('a compacted database image, not its free pages, counts against the backup ceiling', async t => {
  let r2 = await bucket(t);
  const source = async churn => {
    const root = await mkdtemp(path.join(process.env.TMPDIR, 'backup-pages-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const db = new DatabaseSync(path.join(root, 'premium.sqlite'));
    try {
      db.exec('CREATE TABLE kept(v TEXT); CREATE TABLE churn(v BLOB)');
      db.prepare('INSERT INTO kept VALUES (?)').run('same rows');
      if (churn) {
        for (let i = 0; i < 64; i++) db.prepare('INSERT INTO churn VALUES (?)').run(randomBytes(64 * 1024));
        db.exec('DELETE FROM churn');
      }
    } finally { db.close(); }
    return root;
  };
  const backup = async (root, maxBytes) => {
    const worker = new DataBackups({ root, store: r2.store, key: KEY, paths: ['premium.sqlite'], vault, maxBytes });
    try { return await worker.backupNow(); } finally { await worker.close(); }
  };
  const ceiling = 1024 * 1024;
  let point;
  for (const churn of [false, true]) {
    r2 = await bucket(t); // Identical compact images would otherwise be deduplicated.
    point = await backup(await source(churn), ceiling);
    const target = await mkdtemp(path.join(process.env.TMPDIR, 'backup-pages-restore-'));
    t.after(() => rm(target, { recursive: true, force: true, maxRetries: 5 }));
    await restoreDataBackup({ root: target, store: r2.store, key: KEY });
    const db = new DatabaseSync(path.join(target, 'premium.sqlite'), { readOnly: true });
    try { assert.equal(db.prepare('SELECT v FROM kept').get().v, 'same rows'); } finally { db.close(); }
  }
  const large = await source(false);
  const db = new DatabaseSync(path.join(large, 'premium.sqlite'));
  try { db.prepare('INSERT INTO churn VALUES (?)').run(randomBytes(2 * ceiling)); } finally { db.close(); }
  await assert.rejects(backup(large, ceiling), /exceed|larger|limit|too/i);
  assert.equal(JSON.parse(await r2.store.getObject('backups/server-data/latest.json')).key, point.key);
  assert.deepEqual((await readdir(large)).filter(f => f.endsWith('.tmp')), []);
});
