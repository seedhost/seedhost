import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { extractZip } from './server-zip.js';
import { readSnapshot } from './snapshots.js';
import { writeZip } from './zip.js';
import type { CloudUploadReceipt, PremiumClient } from './premium-client.js';
import { reportTransfer, type CloudTransfer } from './cloud-transfer.js';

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
async function encryptFile(source: string, target: string, key: Buffer, zipBytes: number, zipHash: string, transfer?: CloudTransfer): Promise<string> {
  const expected = createHash('sha256');
  let expectedHeader: Buffer;
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const out = await open(target, 'wx', 0o600);
  try {
    // Both metadata writes must complete, even when the filesystem reports a partial
    // write without throwing. A valid upload checksum cannot catch a broken envelope.
    const header = await out.write(Buffer.concat([MAGIC, iv, Buffer.alloc(TAG_LEN)]));
    if (header.bytesWritten !== HEADER_LEN) throw new Error('Cloud Sync backup incomplete. Check free disk space and retry.');
    let written = 0;
    reportTransfer(transfer, 'encrypting', 0, zipBytes);
    const input = createHash('sha256');
    await pipeline(createReadStream(source), async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) { input.update(chunk); yield chunk; }
      if (input.digest('hex') !== zipHash) throw new Error('The backup archive changed before encryption. Nothing was uploaded.');
    }, cipher, async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        expected.update(chunk);
        written += chunk.length;
        reportTransfer(transfer, 'encrypting', written, zipBytes);
        yield chunk;
      }
    }, createWriteStream(target, { flags: 'r+', start: HEADER_LEN }), { signal: transfer?.signal });
    const authTag = cipher.getAuthTag();
    expectedHeader = Buffer.concat([MAGIC, iv, authTag]);
    const tag = await out.write(authTag, 0, TAG_LEN, MAGIC.length + IV_LEN);
    if (tag.bytesWritten !== TAG_LEN) throw new Error('Cloud Sync backup incomplete. Check free disk space and retry.');
  } finally { await out.close(); }
  // A correct service receipt for a damaged local staging file still leaves a broken backup.
  // Compare the final archive with the bytes produced here, without buffering the world.
  const saved = await open(target, 'r');
  try {
    const header = Buffer.alloc(HEADER_LEN), actual = createHash('sha256');
    const failed = new Error('Cloud Sync could not verify the local backup. Check the drive and try again.');
    if ((await saved.stat()).size !== HEADER_LEN + zipBytes ||
        (await saved.read(header, 0, HEADER_LEN, 0)).bytesRead !== HEADER_LEN || !header.equals(expectedHeader)) throw failed;
    const envelope = createHash('sha256').update(header);
    let checked = 0;
    reportTransfer(transfer, 'checking-encryption', 0, zipBytes);
    for await (const chunk of saved.createReadStream({ start: HEADER_LEN, autoClose: false })) {
      actual.update(chunk);
      envelope.update(chunk);
      checked += chunk.length;
      reportTransfer(transfer, 'checking-encryption', checked, zipBytes);
    }
    if (!actual.digest().equals(expected.digest())) throw failed;
    return envelope.digest('hex');
  } finally { await saved.close(); }
}

/** Throws unless every byte is what was uploaded with this key; only then may `target` be used. */
async function decryptFile(source: string, target: string, key: Buffer, transfer?: CloudTransfer): Promise<void> {
  const input = await open(source, 'r'), header = Buffer.alloc(HEADER_LEN);
  try { if ((await input.read(header, 0, HEADER_LEN, 0)).bytesRead !== HEADER_LEN) header.fill(0); } finally { await input.close(); }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Invalid encrypted Cloud Sync archive header');
  const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(MAGIC.length, MAGIC.length + IV_LEN));
  decipher.setAuthTag(header.subarray(MAGIC.length + IV_LEN));
  const total = (await lstat(source)).size - HEADER_LEN;
  let written = 0;
  reportTransfer(transfer, 'decrypting', 0, total);
  await pipeline(createReadStream(source, { start: HEADER_LEN }), decipher, async function* (chunks: AsyncIterable<Buffer>) {
    for await (const chunk of chunks) {
      written += chunk.length;
      reportTransfer(transfer, 'decrypting', written, total);
      yield chunk;
    }
  }, createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal: transfer?.signal });
}

/** Every entry's identity, size and times. Cheap (no file is read) yet changes when anything is replaced, edited, added or removed. */
async function stampTree(root: string): Promise<string> {
  const lines: string[] = [];
  const walk = async (dir: string, relative: string): Promise<void> => {
    const info = await lstat(dir, { bigint: true });
    lines.push(`${relative}/:${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}`);
    const names = (await readdir(dir)).sort();
    const stats = await Promise.all(names.map(name => lstat(path.join(dir, name), { bigint: true })));
    for (const [at, name] of names.entries()) {
      const stat = stats[at]!;
      if (stat.isDirectory() && !stat.isSymbolicLink()) await walk(path.join(dir, name), `${relative}/${name}`);
      else lines.push(`${relative}/${name}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.isFile()}`);
    }
  };
  await walk(root, '');
  return lines.join('\n');
}

async function withScratch<T>(transfer: CloudTransfer | undefined, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'seedhost-cloud-'));
  try { return await run(dir); }
  catch (error) {
    transfer?.signal?.throwIfAborted();
    if (['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      throw new Error('Not enough disk space for Cloud Sync. Free some space and try again.', { cause: error });
    }
    throw error;
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined); }
}

/**
 * Pack a verified SeedHost snapshot (Minecraft or save-only Rust), encrypt client-side with AES-256-GCM,
 * and upload it to SeedHost Cloud Sync (15 GB / 50 GB).
 */
export async function uploadServerSnapshotToCloud(options: {
  client: PremiumClient;
  account?: { username: string | null; baseUrl: string };
  serverId: string;
  serverName: string;
  game: 'minecraft' | 'rust';
  storeDir: string;
  snapshotId: string;
  note?: string | null;
  automatic?: boolean;
  passphrase?: string;
  transfer?: CloudTransfer;
}): Promise<CloudUploadReceipt & { fileCount: number }> {
  // Reading the manifest, packing and sealing may span a sign-out and sign-in, even to the same name.
  const generation = options.client.accountGeneration;
  const { transfer } = options;
  reportTransfer(transfer, 'preparing');
  const phrase = options.passphrase?.trim();
  if (phrase && (options.note?.includes(phrase) || options.serverName.includes(phrase))) {
    throw new Error('Keep the passphrase out of the backup label and server name. These are not encrypted.');
  }
  const checkAccount = () => {
    transfer?.signal?.throwIfAborted();
    if (generation !== options.client.accountGeneration) throw new Error('Cloud account changed. Try again.');
  };
  const manifest = await readSnapshot(options.storeDir, options.snapshotId);
  checkAccount();
  if (!manifest.files.length) throw new Error('Snapshot contains no files to sync');
  const keyMode = options.passphrase?.trim() ? 'passphrase' : 'device';
  if (options.automatic && keyMode !== 'device') throw new Error('Automatic backups use this PC’s Cloud Sync key.');
  const key = await options.client.getOrCreateSyncKey(options.passphrase, options.account);
  checkAccount();
  return withScratch(transfer, async (dir) => {
    const zip = path.join(dir, 'world.zip'), sealed = path.join(dir, 'world.shsync');
    const total = manifest.files.reduce((sum, file) => sum + file.size, 0);
    reportTransfer(transfer, 'packing', 0, total);
    const entries = manifest.files.map(file => ({ name: file.path, expected: file, file: path.join(options.storeDir, 'objects', file.hash) }));
    const { bytes, sha256 } = await writeZip(zip, entries, {
      signal: transfer?.signal,
      onPacked: done => reportTransfer(transfer, 'packing', done, total),
      onVerified: (done, size) => reportTransfer(transfer, 'checking-archive', done, size),
    });
    checkAccount();
    // Compressed size is known now. Count the authenticated envelope too; never evict a good backup to make room.
    await options.client.checkCloudCapacity?.(bytes + HEADER_LEN, transfer?.signal);
    checkAccount();
    if (!sha256) throw new Error('The backup archive is missing its verification record.');
    const expectedSha256 = await encryptFile(zip, sealed, key, bytes, sha256, transfer);
    await rm(zip, { force: true });
    checkAccount();
    const result = await options.client.uploadCloudSnapshot(
      {
        serverId: options.serverId,
        serverName: options.serverName,
        game: options.game,
        snapshotId: options.snapshotId,
        encrypted: true, keyMode, expectedSha256,
        // A second PC or a regenerated local key must not prune this PC's automatic copies.
        // Never derive a public identifier from a passphrase.
        ...(options.automatic ? { autoSeries: createHmac('sha256', key).update(`seedhost-auto-v1:${options.serverId}`).digest('hex').slice(0, 32) } : {}),
        note: options.note ?? null,
      },
      sealed, options.account, transfer,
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
  transfer?: CloudTransfer;
}): Promise<{ fileCount: number; game: 'minecraft' | 'rust'; sha256: string; verifyUnchanged: () => Promise<void> }> {
  const generation = options.client.accountGeneration;
  const { transfer } = options;
  reportTransfer(transfer, 'preparing');
  const checkAccount = () => {
    transfer?.signal?.throwIfAborted();
    if (generation !== options.client.accountGeneration) throw new Error('Cloud account changed. Try again.');
  };
  return withScratch(transfer, async (dir) => {
    checkAccount();
    const download = path.join(dir, 'world.shsync');
    const dl = await options.client.downloadCloudSnapshot(options.cloudSnapshotId, download, transfer);
    checkAccount();
    let zip = download;
    if (dl.encrypted) {
      zip = path.join(dir, 'world.zip');
      const key = await options.client.getOrCreateSyncKey(options.passphrase);
      checkAccount();
      try { await decryptFile(download, zip, key, transfer); }
      catch (error) {
        transfer?.signal?.throwIfAborted();
        if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw new Error('Not enough disk space to restore this backup.');
        throw new Error('Could not decrypt this Cloud Sync backup. If it was uploaded from another PC with a sync passphrase, enter the matching passphrase.');
      }
      await rm(download, { force: true });
    }
    checkAccount();
    await mkdir(options.destinationDir, { recursive: true });
    // Decrypting proved these are this account's own bytes, so a mostly empty (tightly packed) world is not a zip bomb.
    const { files } = await extractZip(zip, options.destinationDir, {
      ...(dl.encrypted ? { limits: { maxRatio: Number.MAX_SAFE_INTEGER, maxNameLength: 65535 } } : {}),
      signal: transfer?.signal,
      onProgress: p => reportTransfer(transfer, 'unpacking', p.doneBytes, p.totalBytes),
      onVerified: (done, total) => reportTransfer(transfer, 'verifying', done, total),
    });
    checkAccount();
    // Verification above covered these exact files. Anything that touches the folder afterwards, such as other
    // programs or a slow network call before the restore, must stop the restore instead of being published.
    const sealed = await stampTree(options.destinationDir);
    checkAccount();
    const verifyUnchanged = async () => {
      if (await stampTree(options.destinationDir).catch(() => null) !== sealed) {
        throw new Error('The unpacked backup changed before it could be restored, so nothing was added. Your worlds and the Cloud backup are untouched. Try the restore again.');
      }
    };
    return { fileCount: files, game: dl.game, sha256: dl.sha256, verifyUnchanged };
  });
}
