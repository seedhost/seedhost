import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { createSnapshot } from '../dist/src/core/snapshots.js';
import { downloadCloudSnapshotToFolder, uploadServerSnapshotToCloud } from '../dist/src/core/cloud-sync.js';

// Use real archives and filesystem writes, with a disposable in-memory boundary instead of Premium.
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'a4-cloud-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const storeDir = path.join(root, 'store'), source = path.join(root, 'map');
  await fs.mkdir(path.join(source, 'world'), { recursive: true });
  const level = path.join(source, 'world', 'level.dat');
  await fs.writeFile(level, 'first');
  const first = await createSnapshot(source, storeDir);
  const key = randomBytes(32), uploaded = new Map();
  const client = {
    async getOrCreateSyncKey() { return key; },
    async uploadCloudSnapshot(meta, file) {
      const data = await fs.readFile(file);
      uploaded.set(meta.snapshotId, data);
      return { snapshot: meta, usedBytes: data.length, quotaBytes: 1e6 };
    },
    async downloadCloudSnapshot(id, target) {
      const data = uploaded.get(id);
      await fs.writeFile(target, data);
      return { encrypted: true, game: 'minecraft', sha256: createHash('sha256').update(data).digest('hex') };
    },
  };
  const upload = snapshotId => uploadServerSnapshotToCloud({ client, storeDir, snapshotId, game: 'minecraft', serverId: 'a'.repeat(32), serverName: 'Cloud A' });
  const restore = async cloudSnapshotId => {
    const destinationDir = path.join(root, cloudSnapshotId);
    const result = await downloadCloudSnapshotToFolder({ client, cloudSnapshotId, destinationDir });
    assert.equal(result.fileCount, 1);
    return fs.readFile(path.join(destinationDir, 'world', 'level.dat'), 'utf8');
  };
  await upload(first.id);
  await fs.writeFile(level, 'second');
  const second = await createSnapshot(source, storeDir, first.id);
  return { first, second, upload, restore, uploaded, client };
}

for (const part of ['header', 'tag']) {
  test(`Cloud Sync: a short ${part} write must not upload a broken archive; preserve older backup and retry`, async t => {
    const { first, second, upload, restore, uploaded } = await fixture(t);
    const open = fs.open;
    let injected = false;
    fs.open = async (file, ...args) => {
      const handle = await open(file, ...args);
      if (path.basename(file) === 'world.shsync' && args[0] === 'wx') {
        const write = handle.write.bind(handle);
        handle.write = async (buffer, offset, length, position) => {
          if (!injected && (part === 'tag' ? position != null : position == null)) {
            injected = true;
            return write(buffer, 0, 4, position);
          }
          return write(buffer, offset, length, position);
        };
      }
      return handle;
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(upload(second.id).then(async () => {
        try { await restore(second.id); } catch (error) { t.diagnostic(`upload resolved; actual restore failed: ${error.message}`); }
      }), /short write|incomplete|disk space/i);
    } finally { fs.open = open; syncBuiltinESMExports(); }
    assert.ok(injected);
    assert.equal(uploaded.size, 1);
    assert.equal(await restore(first.id), 'first');
    await upload(second.id);
    assert.equal(await restore(second.id), 'second');
  });
}

test('Cloud Sync: dropped upload leaves last copy readable; retry uploads exact selected revision', async t => {
  const { first, second, upload, restore, client, uploaded } = await fixture(t);
  const send = client.uploadCloudSnapshot;
  client.uploadCloudSnapshot = async () => { throw new Error('upload disconnected'); };
  await assert.rejects(upload(second.id), /upload disconnected/);
  assert.equal(uploaded.size, 1);
  assert.equal(await restore(first.id), 'first');
  client.uploadCloudSnapshot = send;
  const { snapshot } = await upload(second.id);
  assert.equal(snapshot.snapshotId, second.id);
  assert.equal(await restore(second.id), 'second');
});
