import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fixture, vault } from './cloud-fixture.mjs';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';
import { DataBackups, restoreDataBackup } from '../dist/src/premium/data-backup.js';

const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));
async function active(t) {
  const f = await fixture(t);
  const { cloud } = await f.openCloud();
  await f.takeOver(cloud);
  const registry = path.join(f.cloudRoot, 'cloud-groups.json');
  return { ...f, cloud, registry, ownerName: async () => (await json(registry)).groups[0].owner };
}

test('A partial registry write keeps the previous owner and a retry persists the verified move', async t => {
  const f = await active(t);
  const write = fs.open;
  let hit = false;
  fs.open = async (file, flags, ...args) => {
    const handle = await write(file, flags, ...args);
    if (flags === 'wx' && file.startsWith(f.registry + '.')) {
      const original = handle.writeFile.bind(handle);
      handle.writeFile = async data => { hit = true; await original(Buffer.from(data).subarray(0, -4)); };
    }
    return handle;
  };
  syncBuiltinESMExports();
  try { await assert.rejects(f.cloud.renameOwner('angel', 'ridge'), /complete|saved|drive/i); }
  finally { fs.open = write; syncBuiltinESMExports(); }
  assert.equal(hit, true);
  assert.equal(await f.ownerName(), 'angel');
  assert.equal((await f.cloud.ownerGroups('ridge')).length, 0);
  await f.cloud.renameOwner('angel', 'ridge');
  assert.equal(await f.ownerName(), 'ridge');
  assert.equal((await f.cloud.ownerGroups('ridge')).length, 1);
  assert.equal((await fs.readdir(f.cloudRoot)).filter(name => name.endsWith('.tmp')).length, 0);
});

test('A delayed filesystem cannot publish an older owner over a later rename', async t => {
  const f = await active(t);
  const rename = fs.rename;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let writes = 0;
  fs.rename = async (source, target) => {
    if (target === f.registry && ++writes === 1) { entered.resolve(); await release.promise; }
    return rename(source, target);
  };
  syncBuiltinESMExports();
  try {
    const first = f.cloud.renameOwner('angel', 'ridge');
    await entered.promise;
    const second = f.cloud.renameOwner('ridge', 'river');
    // Yield until a parallel publication would have replaced the first, but don't deadlock a serial writer.
    await Promise.race([second, new Promise(resolve => setTimeout(resolve, 200))]);
    release.resolve();
    await Promise.all([first, second]);
  } finally { release.resolve(); fs.rename = rename; syncBuiltinESMExports(); }
  assert.equal(await f.ownerName(), 'river');
  assert.equal((await f.cloud.ownerGroups('river')).length, 1);
});

test('Backups omit pre-commit group transfers, not pending handoffs or similarly named records', async t => {
  const f = await active(t);
  const dir = path.join(f.cloudRoot, 'groups', `${randomUUID()}.staging`);
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'identity.json'), 'partial');
  await fs.writeFile(path.join(f.cloudRoot, 'notes.staging'), 'keep');
  const options = { vault, root: f.root, paths: ['cloud'], key: randomBytes(32).toString('hex'), store: new LocalDiskObjectStore(path.join(f.root, 'bucket')) };
  const worker = new DataBackups(options);
  try { assert.equal((await worker.backupNow()).uploaded, true); } finally { await worker.close(); }
  const dest = path.join(f.root, 'recovered');
  await restoreDataBackup({ ...options, root: dest });
  const groups = await fs.readdir(path.join(dest, 'cloud/groups'));
  assert.equal(groups.includes(path.basename(dir)), false);
  assert.equal(groups.length, 1);
  assert.equal(await fs.readFile(path.join(dest, 'cloud/notes.staging'), 'utf8'), 'keep');
});
