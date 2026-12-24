import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { extractZip } from './server-zip.js';
import { readSnapshot } from './snapshots.js';
import { writeZip } from './zip.js';
import type { CloudSnapshotView, PremiumClient } from './premium-client.js';

const MAGIC = Buffer.from('SHSYNC01', 'ascii'); // 8 bytes
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = MAGIC.length + IV_LEN + TAG_LEN;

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

// Backups can be gigabytes, so packing, encrypting and restoring go through temporary files, never memory.

/** Same envelope as `encryptCloudSyncBlob`: magic, IV, tag, ciphertext. */
async function encryptFile(source: string, target: string, key: Buffer): Promise<void> {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const out = await open(target, 'wx', 0o600);
  try {
    await out.write(Buffer.concat([MAGIC, iv, Buffer.alloc(TAG_LEN)]));
    await pipeline(createReadStream(source), cipher, createWriteStream(target, { flags: 'r+', start: HEADER_LEN }));
    await out.write(cipher.getAuthTag(), 0, TAG_LEN, MAGIC.length + IV_LEN);
  } finally { await out.close(); }
}

/** Throws unless every byte is what was uploaded with this key; only then may `target` be used. */
async function decryptFile(source: string, target: string, key: Buffer): Promise<void> {
  const input = await open(source, 'r'), header = Buffer.alloc(HEADER_LEN);
  try { if ((await input.read(header, 0, HEADER_LEN, 0)).bytesRead !== HEADER_LEN) header.fill(0); } finally { await input.close(); }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Invalid encrypted Cloud Sync archive header');
  const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(MAGIC.length, MAGIC.length + IV_LEN));
  decipher.setAuthTag(header.subarray(MAGIC.length + IV_LEN));
  await pipeline(createReadStream(source, { start: HEADER_LEN }), decipher, createWriteStream(target, { flags: 'wx', mode: 0o600 }));
}

async function withScratch<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'seedhost-cloud-'));
  try { return await run(dir); }
  finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined); }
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
  const manifest = await readSnapshot(options.storeDir, options.snapshotId);
  if (!manifest.files.length) throw new Error('Snapshot contains no files to sync');
  const key = await options.client.getOrCreateSyncKey(options.passphrase);
  return withScratch(async (dir) => {
    const zip = path.join(dir, 'world.zip'), sealed = path.join(dir, 'world.shsync');
    await writeZip(zip, manifest.files.map((file) => ({ name: file.path, expected: file, file: path.join(options.storeDir, 'objects', file.hash) })));
    await encryptFile(zip, sealed, key);
    await rm(zip, { force: true });
    const result = await options.client.uploadCloudSnapshot(
      {
        serverId: options.serverId,
        serverName: options.serverName,
        game: options.game,
        snapshotId: options.snapshotId,
        encrypted: true,
        note: options.note ?? null,
      },
      sealed,
    );
    return { ...result, fileCount: manifest.files.length };
  });
}

/**
 * Download an encrypted Cloud Sync snapshot, verify SHA-256, decrypt client-side, and extract safely into `destinationDir`,
 * which must be new or empty.
 */
export async function downloadCloudSnapshotToFolder(options: {
  client: PremiumClient;
  cloudSnapshotId: string;
  destinationDir: string;
  passphrase?: string;
}): Promise<{ fileCount: number; game: 'minecraft' | 'rust'; sha256: string }> {
  return withScratch(async (dir) => {
    const download = path.join(dir, 'world.shsync');
    const dl = await options.client.downloadCloudSnapshot(options.cloudSnapshotId, download);
    let zip = download;
    if (dl.encrypted) {
      zip = path.join(dir, 'world.zip');
      const key = await options.client.getOrCreateSyncKey(options.passphrase);
      try { await decryptFile(download, zip, key); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw new Error('Not enough disk space to restore this backup.');
        throw new Error('Could not decrypt this Cloud Sync backup. If it was uploaded from another PC with a sync passphrase, enter the matching passphrase.');
      }
      await rm(download, { force: true });
    }
    await mkdir(options.destinationDir, { recursive: true });
    // Decrypting proved these are this account's own bytes, so a mostly empty (tightly packed) world is not a zip bomb.
    const { files } = await extractZip(zip, options.destinationDir, dl.encrypted ? { limits: { maxRatio: Number.MAX_SAFE_INTEGER } } : {});
    return { fileCount: files, game: dl.game, sha256: dl.sha256 };
  });
}
