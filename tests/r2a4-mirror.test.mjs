import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { mirrorSnapshotToFolder } from '../dist/src/core/backup-mirror.js';
import { createSnapshot, materializeSnapshot } from '../dist/src/core/snapshots.js';
import { extractZip } from '../dist/src/core/server-zip.js';

async function setup(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r2a4-mirror-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const source = path.join(root, 'source'), storeDir = path.join(root, 'store');
  const mirrorDir = path.join(root, 'external'), offline = mirrorDir + '-offline';
  await fs.mkdir(mirrorDir);
  await fs.mkdir(source);
  const save = async text => {
    await fs.writeFile(path.join(source, 'level.dat'), text);
    return (await createSnapshot(source, storeDir)).id;
  };
  const mirror = snapshotId => mirrorSnapshotToFolder({ serverId: 'a'.repeat(32), serverName: 'Backup', storeDir, snapshotId, mirrorDir, forbiddenRoots: [source, storeDir], retentionCount: 1 });
  const first = await mirror(await save('old bytes'));
  const folder = path.dirname(first.archivePath);
  const latest = await save('new bytes');
  const restore = async (archive, expected) => {
    const fresh = await fs.mkdtemp(path.join(root, 'unpacked-'));
    await extractZip(archive, fresh);
    assert.equal(await fs.readFile(path.join(fresh, 'level.dat'), 'utf8'), expected);
  };
  const retry = async () => {
    await restore(first.archivePath, 'old bytes');
    const result = await mirror(latest);
    await restore(result.archivePath, 'new bytes');
    assert.deepEqual(await fs.readdir(folder), [path.basename(result.archivePath)]);
  };
  return { root, storeDir, mirrorDir, offline, folder, latest, first, restore, retry, publish: () => mirror(latest) };
}

for (const fault of ['before mkdir', 'after publish', 'truncated ZIP', 'replaced folder']) {
  test(`External retention: ${fault} cannot report success or remove the previous good archive`, async t => {
    const f = await setup(t);
    const old = await fs.readFile(f.first.archivePath);
    const mkdir = fs.mkdir, rename = fs.rename;
    let hit = false;
    fs.mkdir = async (dir, ...args) => {
      if (!hit && dir === f.folder && fault === 'before mkdir') {
        hit = true;
        await rename(f.mirrorDir, f.offline);
      }
      return mkdir(dir, ...args);
    };
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (hit || path.dirname(to) !== f.folder || !to.endsWith('.zip')) return;
      hit = true;
      if (fault === 'truncated ZIP') await fs.truncate(to, 4);
      else {
        await rename(f.mirrorDir, f.offline);
        if (fault === 'replaced folder') {
          await mkdir(f.folder, { recursive: true });
          await fs.writeFile(f.first.archivePath, 'other drive');
          await fs.copyFile(path.join(f.offline, path.relative(f.mirrorDir, to)), to);
        }
      }
    };
    syncBuiltinESMExports();
    let answer;
    try { answer = await f.publish().catch(error => error); }
    finally { fs.mkdir = mkdir; fs.rename = rename; syncBuiltinESMExports(); }
    assert.ok(hit);
    const priorExists = await fs.access(f.first.archivePath).then(() => true, () => false);
    t.diagnostic(`success=${!!answer.archivePath}, pruned=${answer.prunedArchives}, old name at chosen path=${priorExists}`);
    assert.ok(answer instanceof Error, 'a missing, changed or truncated destination cannot be successful');
    if (fault === 'replaced folder') {
      assert.equal(await fs.readFile(f.first.archivePath, 'utf8'), 'other drive');
      await rename(f.mirrorDir, f.mirrorDir + '-other');
    }
    if (fault !== 'truncated ZIP') {
      await assert.rejects(fs.stat(f.mirrorDir), { code: 'ENOENT' });
      await rename(f.offline, f.mirrorDir);
    }
    assert.ok((await fs.readFile(f.first.archivePath)).equals(old));
    await materializeSnapshot(f.storeDir, f.latest, path.join(f.root, 'local'));
    assert.equal(await fs.readFile(path.join(f.root, 'local', 'level.dat'), 'utf8'), 'new bytes');
    await f.retry();
  });
}

test('A replaced ZIP at an older name is not the archive selected for pruning', async t => {
  const f = await setup(t);
  const rename = fs.rename;
  let hit = false;
  fs.rename = async (from, to) => {
    await rename(from, to);
    if (!hit && path.dirname(to) === f.folder && to.endsWith('.zip')) {
      hit = true;
      await rename(f.first.archivePath, f.first.archivePath + '.moved');
      await fs.writeFile(f.first.archivePath, 'separate file');
    }
  };
  syncBuiltinESMExports();
  let result;
  try { result = await f.publish(); }
  finally { fs.rename = rename; syncBuiltinESMExports(); }
  assert.ok(hit);
  assert.equal(await fs.readFile(f.first.archivePath, 'utf8'), 'separate file');
  assert.equal(result.prunedArchives, 0);
  await f.restore(f.first.archivePath + '.moved', 'old bytes');
  await f.restore(result.archivePath, 'new bytes');
});

test('An interrupted prune leaves both verified archives available and retry converges to retention', async t => {
  const f = await setup(t);
  const rm = fs.rm;
  fs.rm = async (file, ...args) => {
    if (file === f.first.archivePath) throw Object.assign(new Error('drive busy'), { code: 'EIO' });
    return rm(file, ...args);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(f.publish(), /drive busy/); }
  finally { fs.rm = rm; syncBuiltinESMExports(); }
  const other = (await fs.readdir(f.folder)).filter(name => name !== path.basename(f.first.archivePath));
  assert.equal(other.length, 1);
  await f.restore(path.join(f.folder, other[0]), 'new bytes');
  await f.retry();
});

test('Replacing the selected drive during setup cannot put this world on the replacement media', async t => {
  const f = await setup(t);
  const mkdir = fs.mkdir;
  let swapped = false;
  fs.mkdir = async (dir, ...args) => {
    if (!swapped && dir === f.folder) {
      swapped = true;
      await fs.rename(f.mirrorDir, f.offline);
      await mkdir(f.mirrorDir);
    }
    return mkdir(dir, ...args);
  };
  syncBuiltinESMExports();
  let outcome;
  try { outcome = await f.publish().catch(error => error); }
  finally { fs.mkdir = mkdir; syncBuiltinESMExports(); }
  assert.ok(swapped);
  const files = await fs.readdir(f.mirrorDir, { recursive: true });
  t.diagnostic(`acknowledged=${!!outcome.archivePath}, ZIPs on replacement drive=${files.filter(n => n.endsWith('.zip')).length}`);
  assert.equal(files.some(n => n.endsWith('.zip')), false);
  assert.ok(outcome instanceof Error);
  await fs.rename(f.mirrorDir, f.mirrorDir + '-other');
  await fs.rename(f.offline, f.mirrorDir);
  await f.retry();
});

for (const interruption of ['same timestamp', 'overwrite', 'replace', 'temporary cleanup']) {
  test(`External copy: ${interruption} at publication cannot silently undo a retention guarantee`, async t => {
    const f = await setup(t);
    const rename = fs.rename, rm = fs.rm;
    let published = false, temporary, saved, archive;
    const lstat = fs.lstat;
    fs.lstat = async (name, ...args) => name === archive && args[0]?.bigint ? saved : lstat(name, ...args);
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (published || path.dirname(to) !== f.folder || !to.endsWith('.zip')) return;
      published = true;
      temporary = from;
      if (interruption === 'temporary cleanup') return;
      if (interruption === 'same timestamp') { archive = to; saved = await lstat(to, { bigint: true }); }
      const bytes = await fs.readFile(to);
      bytes[0] ^= 1;
      const before = await fs.stat(to);
      if (interruption === 'replace') await rename(to, to+'.disconnected');
      await fs.writeFile(to, bytes);
      if (interruption === 'replace') await fs.utimes(to, before.atime, before.mtime);
      assert.equal((await fs.stat(to)).size, before.size);
    };
    fs.rm = async (file, ...args) => {
      if (interruption === 'temporary cleanup' && file === temporary) throw Object.assign(Error('No longer accessible'), {code:'EACCES'});
      return rm(file, ...args);
    };
    syncBuiltinESMExports();
    let answer;
    try { answer = await f.publish().catch(error => error); }
    finally { fs.lstat = lstat; fs.rename = rename; fs.rm = rm; syncBuiltinESMExports(); }
    assert.ok(published);
    t.diagnostic(`ok=${!!answer.archivePath}, previous=${await fs.stat(f.first.archivePath).then(()=>true,()=>false)}, result=${answer.message ?? 'published'}`);
    if (interruption === 'temporary cleanup') {
      assert.equal(answer.prunedArchives,1);
      await f.restore(answer.archivePath, 'new bytes');
      return;
    }
    assert.ok(answer instanceof Error);
    await f.restore(f.first.archivePath, 'old bytes');
    const repaired = await f.publish();
    await f.restore(repaired.archivePath,'new bytes');
  });
}
