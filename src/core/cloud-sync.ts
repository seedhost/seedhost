import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { durableWriteFile } from './atomic-fs.js';
import { readSnapshot } from './snapshots.js';
import { readZip, writeZip, type ZipEntry } from './zip.js';
import type { CloudSnapshotView, PremiumClient } from './premium-client.js';

const MAGIC = Buffer.from('SHSYNC01', 'ascii'); // 8 bytes
const IV_LEN = 12;
const TAG_LEN = 16;

export function encryptCloudSyncBlob(plain: Buffer, key: Buffer): Buffer {
  if (key.length !== 32) throw new Error('Cloud Sync encryption key must be 32 bytes (AES-256-GCM)');
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([MAGIC, iv, tag, ciphertext]);
}

export function decryptCloudSyncBlob(envelope: Buffer, key: Buffer): Buffer {
  if (key.length !== 32) throw new Error('Cloud Sync decryption key must be 32 bytes (AES-256-GCM)');
  if (envelope.length < MAGIC.length + IV_LEN + TAG_LEN || !envelope.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('Invalid encrypted Cloud Sync archive header');
  }
  const iv = envelope.subarray(MAGIC.length, MAGIC.length + IV_LEN);
  const tag = envelope.subarray(MAGIC.length + IV_LEN, MAGIC.length + IV_LEN + TAG_LEN);
  const ciphertext = envelope.subarray(MAGIC.length + IV_LEN + TAG_LEN);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export async function packSnapshotToZipBuffer(storeDir: string, snapshotId: string): Promise<{ zipBytes: Buffer; fileCount: number }> {
  const manifest = await readSnapshot(storeDir, snapshotId);
  if (!manifest.files.length) throw new Error('Snapshot contains no files to sync');
  const tmpFile = path.join(os.tmpdir(), `seedhost-sync-${randomUUID()}.zip`);
  try {
    const entries: ZipEntry[] = manifest.files.map((file) => ({
      name: file.path,
      expected: file,
      file: path.join(storeDir, 'objects', file.hash),
    }));
    await writeZip(tmpFile, entries, { maxArchiveBytes: 2 ** 31 - 1 }); // It is read into memory next.
    const zipBytes = await readFile(tmpFile);
    return { zipBytes, fileCount: manifest.files.length };
  } finally {
    await rm(tmpFile, { force: true }).catch(() => undefined);
  }
}

export async function extractZipBufferSafely(zipBytes: Buffer, destinationDir: string): Promise<{ fileCount: number }> {
  const tmpFile = path.join(os.tmpdir(), `seedhost-restore-${randomUUID()}.zip`);
  try {
    await durableWriteFile(tmpFile, zipBytes);
    const entries = await readZip(tmpFile, {
      maxEntries: 16384,
      maxEntryBytes: 128 * 1024 * 1024,
      maxTotalBytes: 512 * 1024 * 1024,
      maxArchiveBytes: 256 * 1024 * 1024,
    });
    const baseResolved = path.resolve(destinationDir);
    await mkdir(baseResolved, { recursive: true });
    for (const entry of entries) {
      const target = path.resolve(baseResolved, entry.name);
      if (!target.startsWith(baseResolved + path.sep)) {
        throw new Error(`Unsafe path in cloud snapshot archive: ${entry.name}`);
      }
      await mkdir(path.dirname(target), { recursive: true });
      await durableWriteFile(target, entry.data, { ensureDir: true });
    }
    return { fileCount: entries.length };
  } finally {
    await rm(tmpFile, { force: true }).catch(() => undefined);
  }
}

/**
 * Pack a verified SeedHost snapshot (Minecraft or save-only Rust), encrypt client-side with AES-256-GCM,
 * and upload it to SeedHost Cloud Sync (15 GB / 50 GB).
 */
export async function uploadServerSnapshotToCloud(options: {
  client: PremiumClient;
  serverId: string;
  serverName: string;
  game: 'minecraft' | 'rust';
  storeDir: string;
  snapshotId: string;
  note?: string | null;
  passphrase?: string;
}): Promise<{ snapshot: CloudSnapshotView; usedBytes: number; quotaBytes: number; fileCount: number }> {
  const { zipBytes, fileCount } = await packSnapshotToZipBuffer(options.storeDir, options.snapshotId);
  const key = await options.client.getOrCreateSyncKey(options.passphrase);
  const encrypted = encryptCloudSyncBlob(zipBytes, key);
  const result = await options.client.uploadCloudSnapshot(
    {
      serverId: options.serverId,
      serverName: options.serverName,
      game: options.game,
      snapshotId: options.snapshotId,
      encrypted: true,
      note: options.note ?? null,
    },
    encrypted,
  );
  return { ...result, fileCount };
}

/**
 * Download an encrypted Cloud Sync snapshot, verify SHA-256, decrypt client-side, and extract safely into `destinationDir`.
 */
export async function downloadCloudSnapshotToFolder(options: {
  client: PremiumClient;
  cloudSnapshotId: string;
  destinationDir: string;
  passphrase?: string;
}): Promise<{ fileCount: number; game: 'minecraft' | 'rust'; sha256: string }> {
  const dl = await options.client.downloadCloudSnapshot(options.cloudSnapshotId);
  let zipBytes = dl.bytes;
  if (dl.encrypted) {
    const key = await options.client.getOrCreateSyncKey(options.passphrase);
    try {
      zipBytes = decryptCloudSyncBlob(dl.bytes, key);
    } catch {
      throw new Error('Could not decrypt this Cloud Sync backup. If it was uploaded from another PC with a sync passphrase, enter the matching passphrase.');
    }
  }
  const { fileCount } = await extractZipBufferSafely(zipBytes, options.destinationDir);
  return { fileCount, game: dl.game, sha256: dl.sha256 };
}
