import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PremiumService } from '../src/premium/server.js';
import { PremiumClient } from '../src/core/premium-client.js';
import {
  decryptCloudSyncBlob,
  downloadCloudSnapshotToFolder,
  encryptCloudSyncBlob,
  uploadServerSnapshotToCloud,
} from '../src/core/cloud-sync.js';
import { createSnapshot } from '../src/core/snapshots.js';

async function makeTempDir(prefix: string): Promise<string> {
  const base = process.env.TMPDIR || path.join(os.tmpdir(), 'seedhost-test-scratch');
  await mkdir(base, { recursive: true });
  return mkdtemp(path.join(base, prefix));
}

test('Cloud Sync encrypts snapshots client-side (AES-256-GCM), uploads to Premium backend, and restores verbatim on another folder', async () => {
  const dir = await makeTempDir('cloud-sync-');
  const serviceRoot = path.join(dir, 'service');
  const clientRoot = path.join(dir, 'client');
  const worldDir = path.join(dir, 'world');
  const storeDir = path.join(dir, 'store');
  const restoreDir = path.join(dir, 'restored');

  const service = new PremiumService({ root: serviceRoot, devMock: true });
  try {
    const { baseUrl } = await service.start();
    const client = new PremiumClient(clientRoot, { baseUrl });
    await client.signIn('builder', 'pass1234');
    await client.checkout({ agent: 'none', cloudSync: 'sync_15gb' });

    // Create a local Minecraft world snapshot
    await mkdir(path.join(worldDir, 'world'), { recursive: true });
    await writeFile(path.join(worldDir, 'server.properties'), 'motd=Cloud Synced SMP\nserver-port=25565\n');
    await writeFile(path.join(worldDir, 'world', 'level.dat'), 'LEVEL-DAT-BINARY');
    const snap = await createSnapshot(worldDir, storeDir, null);

    // Upload encrypted snapshot to Cloud Sync
    const up = await uploadServerSnapshotToCloud({
      client,
      serverId: '1'.repeat(32),
      serverName: 'Cloud Synced SMP',
      game: 'minecraft',
      storeDir,
      snapshotId: snap.id,
      note: 'Before nether boss fight',
    });
    assert.equal(up.fileCount, 2);
    assert.equal(up.snapshot.encrypted, true);
    assert.ok(up.usedBytes > 0);

    // Verify the stored bytes on the server are truly encrypted (not plaintext level.dat or ZIP PK header)
    const rawOnServer = await service.objectStore.getObject(
      service.store.getCloudSnapshot('builder', up.snapshot.id)!.objectKey,
    );
    assert.ok(rawOnServer);
    assert.equal(rawOnServer!.subarray(0, 8).toString('ascii'), 'SHSYNC01');
    assert.equal(rawOnServer!.includes(Buffer.from('LEVEL-DAT-BINARY')), false);

    // Download, verify SHA-256, decrypt, and extract into restoreDir
    const dl = await downloadCloudSnapshotToFolder({
      client,
      cloudSnapshotId: up.snapshot.id,
      destinationDir: restoreDir,
    });
    assert.equal(dl.fileCount, 2);
    assert.equal(await readFile(path.join(restoreDir, 'world', 'level.dat'), 'utf8'), 'LEVEL-DAT-BINARY');
    assert.match(await readFile(path.join(restoreDir, 'server.properties'), 'utf8'), /Cloud Synced SMP/);

    // Verify wrong key fails decryption cleanly
    const badKey = Buffer.alloc(32, 7);
    const enc = encryptCloudSyncBlob(Buffer.from('secret'), Buffer.alloc(32, 3));
    assert.throws(() => decryptCloudSyncBlob(enc, badKey));
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});
