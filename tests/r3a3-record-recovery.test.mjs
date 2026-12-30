import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DataBackups, restoreDataBackup } from '../dist/src/premium/data-backup.js';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';

async function records(t) {
  const home = await fs.mkdtemp(path.join(tmpdir(), 'record-retry-'));
  const root = path.join(home, 'restore'), source = path.join(home, 'data');
  await fs.mkdir(root); await fs.mkdir(path.join(source, 'cloud', 'group'), { recursive: true });
  const key = randomBytes(32).toString('hex'), store = new LocalDiskObjectStore(path.join(home, 'bucket'));
  const db = new DatabaseSync(path.join(source, 'premium.sqlite'));
  const backups = new DataBackups({ root: source, store, key, paths: ['premium.sqlite', 'cloud'] });
  t.after(async () => { await backups.close(); db.close(); await fs.rm(home, { recursive: true, force: true, maxRetries: 5 }); });
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE records(marker TEXT); INSERT INTO records VALUES ('current A');");
  await fs.writeFile(path.join(source, 'cloud', 'group', 'relay.json'), 'world A');
  await fs.writeFile(path.join(root, 'unrelated'), 'do not touch B');
  const made = await backups.backupNow();
  const restore = () => restoreDataBackup({ root, key, store });
  const verify = async () => {
    assert.equal((await restore()).key, made.key);
    const copy = new DatabaseSync(path.join(root, 'premium.sqlite'), { readOnly: true });
    try { assert.equal(copy.prepare('SELECT marker FROM records').get().marker, 'current A'); } finally { copy.close(); }
    assert.equal(await fs.readFile(path.join(root, 'cloud', 'group', 'relay.json'), 'utf8'), 'world A');
    assert.equal(await fs.readFile(path.join(root, 'unrelated'), 'utf8'), 'do not touch B');
  };
  return { root, restore, verify };
}

// Intercept only the selected I/O in this test process. The database, store, key and target are disposable.
async function fault(name, hook, run) {
  const original = fs[name];
  fs[name] = (...args) => hook(original, ...args);
  syncBuiltinESMExports();
  try { return await run(); } finally { fs[name] = original; syncBuiltinESMExports(); }
}
const noSpace = () => Object.assign(new Error('publication disk full'), { code: 'ENOSPC' });
for (const when of ['first', 'second', 'after second rename']) {
  test(`server recovery: ${when} publication failure is retryable in the same folder`, async t => {
    const { root, restore, verify } = await records(t);
    let fired = false;
    const name = when === 'first' ? 'premium.sqlite' : 'cloud';
    await fault('rename', async (rename, from, to) => {
      if (!fired && to === path.join(root, name)) {
        fired = true;
        if (when === 'after second rename') await rename(from, to);
        throw noSpace();
      }
      return rename(from, to);
    }, () => assert.rejects(restore(), /publication disk full/));
    assert.ok(fired);
    const left = await fs.readdir(root);
    t.diagnostic(`after ${when}: ${left.join(', ')}`);
    assert.deepEqual(left, ['unrelated']);
    await verify();
  });
}

for (const name of ['cloud', 'premium.sqlite', 'premium.sqlite-wal', 'premium.sqlite-shm', 'premium.sqlite-journal']) {
  test(`server recovery: an occupied ${name} must survive and prevent a mixed restore`, async t => {
    const { root, restore, verify } = await records(t);
    const existing = path.join(root, name);
    await fs.writeFile(existing, 'older data B');
    await assert.rejects(restore(), /already has server data/);
    assert.equal(await fs.readFile(existing, 'utf8'), 'older data B');
    assert.deepEqual((await fs.readdir(root)).sort(), [name, 'unrelated'].sort());
    await fs.unlink(existing);
    await verify();
  });
}

test('server recovery: a live file appearing during staging is not replaced', async t => {
  const { root, restore, verify } = await records(t);
  const occupied = path.join(root, 'premium.sqlite');
  let fired = false;
  const result = await fault('writeFile', async (write, target, ...args) => {
    await write(target, ...args);
    if (path.basename(target) === 'relay.json') { fired = true; await write(occupied, 'live user B', { flag: 'wx' }); }
  }, () => restore().catch(error => error));
  assert.ok(fired);
  t.diagnostic(`new occupant: ${result.message || 'reported success'}, size now=${(await fs.stat(occupied)).size}`);
  assert.equal((await fs.stat(occupied)).size, Buffer.byteLength('live user B'));
  assert.equal(await fs.readFile(occupied, 'utf8'), 'live user B');
  assert.match(result.message, /already has server data/);
  await fs.unlink(occupied);
  await verify();
});

test('server recovery: staged data damaged on disk cannot report success', async t => {
  const { root, restore, verify } = await records(t);
  let fired = false;
  const result = await fault('writeFile', async (write, target, ...args) => {
    await write(target, ...args);
    if (path.basename(target) === 'relay.json') { fired = true; await write(target, 'world B'); }
  }, () => restore().catch(error => error));
  assert.ok(fired);
  t.diagnostic(`same-size staged damage: ${result.message || 'reported success'}`);
  assert.match(result.message || '', /damaged|changed|verify/);
  assert.deepEqual(await fs.readdir(root), ['unrelated']);
  await verify();
});

test('a staging folder replaced during a failed restore never gets recursively deleted', async t => {
  const { root, restore } = await records(t);
  let staging;
  const result = await fault('writeFile', async (write, target, ...args) => {
    if (path.basename(target) !== 'premium.sqlite') return write(target, ...args);
    staging = path.dirname(target);
    await fs.rename(staging, path.join(root, 'set-aside'));
    await fs.mkdir(staging);
    await write(path.join(staging, 'unrelated'), 'B acquired this directory');
    throw noSpace();
  }, () => restore().catch(error => error));
  assert.ok(staging);
  assert.match(result.message, /publication disk full/);
  assert.equal(await fs.readFile(path.join(staging, 'unrelated'), 'utf8'), 'B acquired this directory');
});

test('a new file in the rollback slot must not be overwritten or erased', async t => {
  const { root, restore } = await records(t);
  let slot;
  const result = await fault('rename', async (rename, from, to) => {
    if (to === path.join(root, 'cloud')) {
      slot = path.join(path.dirname(from), 'premium.sqlite');
      await fs.writeFile(slot, 'unrelated B', { flag: 'wx' });
      throw noSpace();
    }
    return rename(from, to);
  }, () => restore().catch(error => error));
  assert.ok(slot);
  assert.match(result.message, /rollback/i);
  assert.equal(await fs.readFile(slot, 'utf8'), 'unrelated B');
  const copy = new DatabaseSync(path.join(root, 'premium.sqlite'), { readOnly: true });
  try { assert.equal(copy.prepare('SELECT marker FROM records').get().marker, 'current A'); } finally { copy.close(); }
});

for (const interference of ['blocked rollback', 'new occupant', 'in-place edit']) {
  test(`server recovery: preserve evidence and identify incomplete rollback after ${interference}`, async t => {
    const { root, restore } = await records(t);
    const first = path.join(root, 'premium.sqlite');
    let fired = false;
    const result = await fault('rename', async (rename, from, to) => {
      if (to === path.join(root, 'cloud')) {
        fired = true;
        if (interference === 'new occupant') await rename(first, path.join(root, 'moved'));
        if (interference !== 'blocked rollback') await fs.writeFile(first, 'replacement B');
        throw noSpace();
      }
      if (interference === 'blocked rollback' && from === first) throw Error('rollback disk busy');
      return rename(from, to);
    }, () => restore().catch(error => error));
    assert.ok(fired);
    assert.match(result.message, /rollback|roll back/i);
    assert.match(result.message, /publication disk full/);
    const kept = (await fs.readdir(root)).find(name => name.startsWith('.seedhost-restore-'));
    assert.ok(kept);
    assert.equal(await fs.readFile(path.join(root, kept, 'cloud', 'group', 'relay.json'), 'utf8'), 'world A');
    if (interference !== 'blocked rollback') assert.equal(await fs.readFile(first, 'utf8'), 'replacement B');
    assert.equal(await fs.readFile(path.join(root, 'unrelated'), 'utf8'), 'do not touch B');
    await assert.rejects(restore(), /already has server data/);
  });
}
