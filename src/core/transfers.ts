import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, rm, statfs } from 'node:fs/promises';
import path from 'node:path';
import type { TLSSocket } from 'node:tls';
import { connectPeer, DIRECT_RECEIPTS, readBinaryFrame, readFrame, writeBinaryFrame, writeFrame, type PeerIdentity } from './peer-transport.js';
import { assertSafeStore, loadManifest, parseManifest, syncDirectory, type SnapshotManifest, DAMAGED_FOLDER, STORE_DAMAGED } from './snapshots.js';
import { sameOffer, type TransferOffer } from './ownership.js';
import { placeNewFile, renameRetryingWindowsLock } from './atomic-fs.js';
export type { TransferOffer } from './ownership.js';

export interface TransferPeer { fingerprint: string; host: string; port: number }
export interface ReceiveOptions {
  recordDecline?: (offer: TransferOffer, attempt: string) => Promise<string>;
  /** Local recovery guard. Reject a different offer before reading or publishing any repair data. */
  expectedOffer?: TransferOffer;
  /** Read-only fetch to repair an already-acknowledged claim. Never grants custody. */
  expectedReplica?: Pick<TransferOffer, 'source' | 'snapshotId'>;
  /** Free space that must remain on the receiving volume after the transfer. Default 1 GiB. */
  reserveBytes?: number;
  /** Interval (ms) between Protocol v3 `need-progress` heartbeats while verifying pre-existing objects. Default 20000 ms (0 disables). */
  needProgressIntervalMs?: number;
}
/**
 * 2 = base64 JSON chunks (0.9.x), 3 = raw binary chunks (1.0.x), 4 = protocol 3 plus `need-progress` heartbeats and
 * `need-batch` requests (1.0.6+). A 1.0.5 sender accepts exactly one `need` answer, so a receiver only uses the
 * protocol 4 frames when the sender's hello says 4, and a sender only says 4 when the other side announced it.
 */
export type TransferProtocolVersion = 2 | 3 | 4;
export interface SendOptions {
  beforeComplete?: (attempt?: string) => Promise<void>;
  directReceipts?: boolean;
  preface?: unknown;
  /** Protocol 2 = base64 JSON chunks (0.9.x compatible); Protocol 3 = raw 256 KiB binary chunks (zero base64 overhead). */
  protocolVersion?: TransferProtocolVersion;
}
type FileEntry = SnapshotManifest['files'][number];

const PROTOCOL_VERSION = 2;
const PROTOCOL_VERSION_V3 = 3;
const PROTOCOL_VERSION_V4 = 4;
const CHUNK_BYTES = 65536;
const V3_CHUNK_BYTES = 262144;
const VERIFY_CHUNK_BYTES = 262144;
const IO_CONCURRENCY = 8;
const MAX_FRAME_BYTES = 1048576;
const NEED_BATCH_SIZE = 12000;
const DEFAULT_NEED_PROGRESS_INTERVAL_MS = 20000;
const MAX_NEED_PROGRESS_FRAMES = 1800;
const MAX_MANIFEST_BYTES = 64 * 1024 ** 2;
/** The same number a .zip import accepts: map renderers and modpacks go well past 65,536 files. */
const MAX_FILE_ENTRIES = 250_000;
const MAX_OBJECT_BYTES = 16 * 1024 ** 3;
const MAX_TOTAL_BYTES = 128 * 1024 ** 3;
const DEFAULT_RESERVE_BYTES = 1024 ** 3;
/** Transfer-only whole-frame deadlines include disk/backpressure waits. Never reset on trickle traffic.
 * Each awaited write/read is bounded; no whole-world deadline (worlds may be 128 GiB).
 * Relay prefaces, initial admission and error replies keep the ordinary 5 s control budget. */
const SLOW_PHASE_TIMEOUT_MS = 120000;
const FILES_FRAME_OVERHEAD = Buffer.byteLength(JSON.stringify({ type: 'files', files: [] }));

async function mapLimit<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index]!);
    }
  });
  try { await Promise.all(runners); }
  catch (error) {
    // The transfer owns staging until the last in-flight publication or read has ended.
    cursor = items.length;
    await Promise.allSettled(runners);
    throw error;
  }
  return results;
}

function hex(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error('Invalid lowercase SHA256 id/hash/fingerprint');
}
function fields(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) throw new Error('Invalid transfer fields');
}
function validateOffer(value: unknown, snapshotId: string): TransferOffer | undefined {
  if (value === null) return undefined;
  fields(value, ['id', 'lineage', 'source', 'target', 'generation', 'snapshotId']);
  for (const key of ['id', 'lineage', 'source', 'target']) {
    const item = value[key];
    if (typeof item !== 'string' || !item.length || item.length > 128 || /[\u0000-\u001f\u007f]/u.test(item)) throw new Error('Invalid ownership offer identifier');
  }
  hex(value.snapshotId);
  if (value.snapshotId !== snapshotId || typeof value.generation !== 'number' || !Number.isSafeInteger(value.generation) || value.generation < 1) {
    throw new Error('Invalid ownership offer revision/generation');
  }
  return { id: value.id as string, lineage: value.lineage as string, source: value.source as string, target: value.target as string,
    generation: value.generation, snapshotId: value.snapshotId };
}
async function writeTransferFrame(socket: TLSSocket, value: unknown): Promise<void> {
  await writeFrame(socket, value, SLOW_PHASE_TIMEOUT_MS);
}
async function frame(socket: TLSSocket, timeoutMs = SLOW_PHASE_TIMEOUT_MS): Promise<Record<string, unknown>> {
  const value: unknown = await readFrame(socket, undefined, timeoutMs);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid transfer frame');
  const message = value as Record<string, unknown>;
  if (message.type === 'error') throw new Error(`Peer transfer rejected: ${String(message.message).slice(0, 512)}`);
  return message;
}
async function safeOpen(filename: string) {
  const before = await lstat(filename, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile()) throw new Error('Unsafe object link or file type');
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = await handle.stat({ bigint: true });
    if (!actual.isFile() || actual.ino !== before.ino || actual.dev !== before.dev) throw new Error('Object changed while opening');
    return { handle, actual };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
function objectStamp(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

class DamagedObject extends Error {
  constructor(message: string, readonly stamp: string) { super(message); }
}

/** Quarantine only the damaged file we checked. Another receiver can publish a repair
 * during download, directory creation or a Windows sharing-violation retry. The caller
 * always uses no-clobber publication and verifies whichever file won. */
async function setAsideUnchanged(store: string, file: string, stamp: string): Promise<void> {
  const folder = path.join(store, DAMAGED_FOLDER);
  await mkdir(folder, { recursive: true });
  const replaced = new Error('Another receiver changed this file');
  try {
    await renameRetryingWindowsLock(file, path.join(folder, `${path.basename(file)}.${randomUUID().slice(0, 8)}`), async () => {
      const current = await lstat(file, { bigint: true });
      if (!current.isFile() || objectStamp(current) !== stamp) throw replaced;
    });
  } catch (error) {
    if (error !== replaced && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function verifyFile(filename: string, expected: { hash: string; size: number }): Promise<string> {
  const { handle, actual } = await safeOpen(filename);
  try {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of handle.createReadStream({ highWaterMark: VERIFY_CHUNK_BYTES, autoClose: false })) {
      size += chunk.length;
      if (size > expected.size) throw new DamagedObject('Object integrity length mismatch', objectStamp(actual));
      hash.update(chunk);
    }
    if (size !== expected.size || hash.digest('hex') !== expected.hash) throw new DamagedObject('Object integrity hash/length mismatch', objectStamp(actual));
    const stamp = objectStamp(actual);
    if (objectStamp(await handle.stat({ bigint: true })) !== stamp) throw new Error('Object changed while verifying');
    return stamp;
  } finally { await handle.close(); }
}
/** Unique objects of one revision, with the per-object and total policy limits. */
function objectsOf(files: FileEntry[]) {
  if (files.length > MAX_FILE_ENTRIES) throw new Error('Manifest file count limit exceeded');
  const objects = new Map<string, { hash: string; size: number }>();
  let total = 0;
  for (const file of files) {
    if (file.size > MAX_OBJECT_BYTES) throw new Error('Object byte limit exceeded');
    const prior = objects.get(file.hash);
    if (prior && prior.size !== file.size) throw new Error('Conflicting object lengths');
    if (!prior) {
      total += file.size;
      if (total > MAX_TOTAL_BYTES) throw new Error('Total object byte limit exceeded');
    }
    objects.set(file.hash, { hash: file.hash, size: file.size });
  }
  return objects;
}
/** Split file entries into `files` frames that each fit the one-MiB frame limit. */
function fileBatches(files: FileEntry[]): FileEntry[][] {
  const batches: FileEntry[][] = [];
  let current: FileEntry[] = [], bytes = FILES_FRAME_OVERHEAD;
  for (const file of files) {
    const size = Buffer.byteLength(JSON.stringify(file), 'utf8') + 1;
    if (FILES_FRAME_OVERHEAD + size > MAX_FRAME_BYTES) throw new Error('File entry metadata exceeds the one-MiB frame limit');
    if (bytes + size > MAX_FRAME_BYTES) { batches.push(current); current = []; bytes = FILES_FRAME_OVERHEAD; }
    current.push(file);
    bytes += size;
  }
  if (current.length) batches.push(current);
  return batches;
}
async function readFileEntries(socket: TLSSocket, count: number): Promise<unknown[]> {
  const files: unknown[] = [];
  let metadataBytes = 0;
  while (files.length < count) {
    const batch = await frame(socket);
    fields(batch, ['type', 'files']);
    if (batch.type !== 'files' || !Array.isArray(batch.files) || !batch.files.length) throw new Error('Invalid manifest file batch');
    if (files.length + batch.files.length > count) throw new Error('Manifest file count mismatch');
    metadataBytes += Buffer.byteLength(JSON.stringify(batch.files), 'utf8');
    if (metadataBytes > MAX_MANIFEST_BYTES) throw new Error('Snapshot metadata 64-MiB limit exceeded');
    files.push(...batch.files);
  }
  return files;
}
const gib = (bytes: bigint) => `${(Number(bytes) / 1024 ** 3).toFixed(2)} GiB`;
async function requireFreeSpace(directory: string, needed: number, reserve: number): Promise<void> {
  const stat = await statfs(directory, { bigint: true });
  const free = stat.bavail * stat.bsize;
  if (free < BigInt(needed) + BigInt(reserve)) {
    throw new Error(`Insufficient disk space on the receiving PC: this world needs ${gib(BigInt(needed))} plus a ${gib(BigInt(reserve))} free-space reserve, but only ${gib(free)} is available there`);
  }
}

/** Preflight the materialized copy as well as transfer bytes, on its actual destination volume. */
export async function requireFreeSpaceFor(directory: string, neededBytes: number, reserveBytes = DEFAULT_RESERVE_BYTES): Promise<void> {
  if (!Number.isSafeInteger(neededBytes) || neededBytes < 0) throw new RangeError('neededBytes must be a non-negative safe integer');
  if (!Number.isSafeInteger(reserveBytes) || reserveBytes < 0) throw new RangeError('reserveBytes must be a non-negative safe integer');
  let probe = path.resolve(directory);
  for (;;) {
    try { await requireFreeSpace(probe, neededBytes, reserveBytes); return; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(probe);
      if (parent === probe) throw error;
      probe = parent;
    }
  }
}

/**
 * On an error from sending: the receiver was never told the transfer is complete, so it can't have taken the world.
 * Without it, whether the receiver took the world is unknown.
 */
export const NOT_TAKEN = 'TRANSFER_NOT_TAKEN';
const notTaken = (error: unknown) => Object.assign(error instanceof Error ? error : new Error(String(error)), { notTaken: NOT_TAKEN });

export interface SendResult { snapshot: SnapshotManifest; filesSent: number; bytesSent: number; ownershipAccepted: boolean; declineProof?: string }

/**
 * Dial a pinned peer and send a snapshot. `preface` is an optional first frame (the relay uses it to select an
 * operation); everything after it is the ordinary transfer protocol.
 */
export async function sendSnapshotToPeer(identity: PeerIdentity, peer: TransferPeer, storeDir: string,
  snapshotId: string, offer?: TransferOffer, { preface, beforeComplete, directReceipts, protocolVersion = PROTOCOL_VERSION_V3 }: SendOptions = {}): Promise<SendResult> {
  const prepared = await prepareSend(storeDir, snapshotId, offer).catch((error) => { throw notTaken(error); });
  const socket = await connectPeer(identity, peer.fingerprint, peer.host, peer.port, directReceipts);
  try {
    if (preface !== undefined) await writeFrame(socket, preface);
    return await sendPrepared(socket, prepared, beforeComplete, protocolVersion);
  } finally { socket.destroy(); }
}

/** Send a snapshot over an already pinned socket, in either connection direction. The caller owns the socket. */
export async function sendSnapshot(socket: TLSSocket, storeDir: string, snapshotId: string, offer?: TransferOffer, beforeComplete?: () => Promise<void>, options: { protocolVersion?: TransferProtocolVersion } = {}): Promise<SendResult> {
  return sendPrepared(socket, await prepareSend(storeDir, snapshotId, offer), beforeComplete, options.protocolVersion ?? PROTOCOL_VERSION);
}

async function prepareSend(storeDir: string, snapshotId: string, offer?: TransferOffer) {
  hex(snapshotId);
  await assertSafeStore(storeDir);
  const manifestStat = await lstat(path.join(storeDir, 'snapshots', `${snapshotId}.json`));
  if (manifestStat.size > MAX_MANIFEST_BYTES) throw new Error('Snapshot metadata 64-MiB limit exceeded');
  const snapshot = await loadManifest(storeDir, snapshotId);
  const validated = validateOffer(offer ?? null, snapshotId);
  // Only the head revision is sent. The receiver can materialize it alone, so history never grows a transfer.
  return { storeDir, snapshotId, snapshot, offer: validated, batches: fileBatches(snapshot.files), objects: objectsOf(snapshot.files) };
}

async function sendPrepared(socket: TLSSocket, { storeDir, snapshotId, snapshot, offer, batches, objects }: Awaited<ReturnType<typeof prepareSend>>, beforeComplete?: (attempt?: string) => Promise<void>, protocolVersion: TransferProtocolVersion = PROTOCOL_VERSION): Promise<SendResult> {
  {
    let completing = false;
    try {
    const version = protocolVersion === PROTOCOL_VERSION_V4 || protocolVersion === PROTOCOL_VERSION_V3 ? protocolVersion : PROTOCOL_VERSION;
    const chunkBytes = version >= PROTOCOL_VERSION_V3 ? V3_CHUNK_BYTES : CHUNK_BYTES;
    await writeTransferFrame(socket, { type: 'snapshot', version, snapshotId, parentId: snapshot.parentId,
      fileCount: snapshot.files.length, offer: offer ?? null });
    for (const files of batches) await writeTransferFrame(socket, { type: 'files', files });
    // The receiver re-verifies objects it already holds before answering, which can take a while on large stores.
    // Accept periodic `need-progress` heartbeats (resetting the phase deadline) and 0+ `need-batch` frames before final `need`.
    const requested = new Set<string>();
    let progressFrames = 0;
    for (;;) {
      const request = await frame(socket, SLOW_PHASE_TIMEOUT_MS);
      if (request.type === 'need-progress') {
        fields(request, ['type']);
        if (++progressFrames > MAX_NEED_PROGRESS_FRAMES) throw new Error('Too many missing-object progress heartbeats');
        continue;
      }
      fields(request, ['type', 'hashes']);
      if ((request.type !== 'need' && request.type !== 'need-batch') || !Array.isArray(request.hashes)) {
        throw new Error('Invalid missing-object request');
      }
      if (request.type === 'need-batch' && request.hashes.length === 0) {
        throw new Error('Invalid empty missing-object batch');
      }
      if (requested.size + request.hashes.length > objects.size) {
        throw new Error('Missing-object request count exceeds advertised objects');
      }
      for (const hash of request.hashes) {
        hex(hash);
        if (!objects.has(hash) || requested.has(hash)) throw new Error('Unadvertised or duplicate requested object');
        requested.add(hash);
      }
      if (request.type === 'need') break;
    }
    let filesSent = 0, bytesSent = 0;
    for (const hash of requested) {
      const object = objects.get(hash)!;
      const { handle } = await safeOpen(path.join(storeDir, 'objects', hash));
      try {
        await writeTransferFrame(socket, { type: 'object', hash, size: object.size });
        const digest = createHash('sha256');
        let size = 0;
        for await (const chunk of handle.createReadStream({ highWaterMark: chunkBytes, autoClose: false })) {
          const buf = chunk as Buffer;
          size += buf.length;
          if (size > object.size) throw new Error('Source object integrity length mismatch');
          digest.update(buf);
          if (version >= PROTOCOL_VERSION_V3) {
            await writeBinaryFrame(socket, buf, SLOW_PHASE_TIMEOUT_MS);
          } else {
            await writeTransferFrame(socket, { type: 'chunk', data: buf.toString('base64') });
          }
        }
        if (size !== object.size || digest.digest('hex') !== hash) throw new Error('Source object integrity hash/length mismatch');
        await writeTransferFrame(socket, { type: 'object-end', hash });
        filesSent++;
        bytesSent += size;
      } finally { await handle.close(); }
    }
    // Receiver callbacks cannot accept authority before complete. Fence cancellation durably first.
    completing = true;
    const attempt = offer && beforeComplete && socket.alpnProtocol === DIRECT_RECEIPTS ? randomUUID() : undefined;
    await beforeComplete?.(attempt);
    await writeTransferFrame(socket, { type: 'complete', snapshotId, filesSent, bytesSent, attempt });
    const ack = await frame(socket, SLOW_PHASE_TIMEOUT_MS);
    const hasProof = attempt && ack.ownershipAccepted === false && ack.declineProof !== undefined;
    fields(ack, ['type', 'snapshotId', 'filesSent', 'bytesSent', 'ownershipAccepted', ...(hasProof ? ['declineProof'] : [])]);
    if (hasProof) hex(ack.declineProof);
    if (ack.type !== 'ack' || ack.snapshotId !== snapshotId || ack.filesSent !== filesSent || ack.bytesSent !== bytesSent ||
        typeof ack.ownershipAccepted !== 'boolean') throw new Error('Snapshot acknowledgment id/counters mismatch');
    if (ack.ownershipAccepted && !offer) throw new Error('Ownership acknowledgment without a transfer offer');
    return { snapshot, filesSent, bytesSent, ownershipAccepted: ack.ownershipAccepted,
      ...(hasProof ? { declineProof: ack.declineProof as string } : {}) };
    } catch (error) { throw completing ? error : notTaken(error); }
  }
}

export async function receiveSnapshot(socket: TLSSocket, authenticatedFingerprint: string, storeDir: string,
  onSnapshot?: (snapshot: SnapshotManifest, source: string, offer: TransferOffer | undefined, verifyCopy: () => Promise<void>) => Promise<boolean | void>,
  options: ReceiveOptions = {}): Promise<void> {
  let staging: string | undefined;
  const pendingFlushes = new Set<Promise<void>>();
  let flushError: unknown;
  try {
    const reserveBytes = options.reserveBytes ?? DEFAULT_RESERVE_BYTES;
    if (!Number.isSafeInteger(reserveBytes) || reserveBytes < 0) throw new RangeError('reserveBytes must be a non-negative safe integer');
    const needProgressIntervalMs = options.needProgressIntervalMs ?? DEFAULT_NEED_PROGRESS_INTERVAL_MS;
    if (!Number.isSafeInteger(needProgressIntervalMs) || needProgressIntervalMs < 0) throw new RangeError('needProgressIntervalMs must be a non-negative safe integer');
    hex(authenticatedFingerprint);
    const raw = socket.getPeerCertificate().raw;
    if (!raw || createHash('sha256').update(raw).digest('hex') !== authenticatedFingerprint) throw new Error('Authenticated source fingerprint mismatch');
    // All metadata is validated in memory before any filesystem write.
    const hello = await frame(socket, 5000); // The transport gate refuses unpinned TLS before any application frame.
    fields(hello, ['type', 'version', 'snapshotId', 'parentId', 'fileCount', 'offer']);
    if (hello.type !== 'snapshot') throw new Error('Invalid snapshot transfer metadata');
    if (hello.version !== PROTOCOL_VERSION && hello.version !== PROTOCOL_VERSION_V3 && hello.version !== PROTOCOL_VERSION_V4) {
      throw new Error(`Unsupported transfer protocol version ${String(hello.version).slice(0, 32)}; both peers must run the same SeedHost alpha`);
    }
    const version = hello.version;
    hex(hello.snapshotId);
    if (hello.parentId !== null) hex(hello.parentId);
    if (typeof hello.fileCount !== 'number' || !Number.isSafeInteger(hello.fileCount) || hello.fileCount < 0) throw new Error('Invalid manifest file count');
    if (hello.fileCount > MAX_FILE_ENTRIES) throw new Error('Manifest file count limit exceeded');
    const offer = validateOffer(hello.offer, hello.snapshotId);
    if (options.expectedReplica && (offer || options.expectedReplica.source !== authenticatedFingerprint ||
        options.expectedReplica.snapshotId !== hello.snapshotId)) {
      throw new Error('The group copy changed before repair. Keep this world and retry.');
    }
    if (options.expectedOffer && (options.expectedOffer.source !== authenticatedFingerprint || !sameOffer(offer, options.expectedOffer))) {
      throw new Error('The original handoff changed. Keep the original copy and check your backups.');
    }
    const entries = await readFileEntries(socket, hello.fileCount);
    const snapshot = parseManifest({ version: 1, id: hello.snapshotId, parentId: hello.parentId, files: entries }, hello.snapshotId);
    const objects = objectsOf(snapshot.files);
    await assertSafeStore(storeDir);
    await mkdir(storeDir, { recursive: true });
    // Parallel SHA-256 verification of pre-existing objects preserves fail-closed integrity while cutting wait times on large modpacks.
    const uniqueObjects = [...objects.values()];
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let heartbeatInFlight: Promise<void> = Promise.resolve();
    let verifying = true;
    if (version === PROTOCOL_VERSION_V4 && uniqueObjects.length > 0 && needProgressIntervalMs > 0) {
      let sendingBeat = false;
      heartbeatTimer = setInterval(() => {
        if (!verifying || sendingBeat || socket.destroyed) return;
        sendingBeat = true;
        heartbeatInFlight = writeTransferFrame(socket, { type: 'need-progress' })
          .catch(() => undefined)
          .finally(() => { sendingBeat = false; });
      }, needProgressIntervalMs);
      heartbeatTimer.unref?.();
    }
    const verified = new Map<string, string>();
    let missingFlags: boolean[];
    const damaged = new Map<string, string>();
    try {
      missingFlags = await mapLimit(uniqueObjects, IO_CONCURRENCY, async (object) => {
        try {
          verified.set(object.hash, await verifyFile(path.join(storeDir, 'objects', object.hash), object));
          return false;
        } catch (error) {
          // A damaged copy here (a failing drive, a power cut) is fetched again; it is set aside once the good one arrived.
          if (error instanceof DamagedObject) { damaged.set(object.hash, error.stamp); return true; }
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          return true;
        }
      });
    } finally {
      verifying = false;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      await heartbeatInFlight;
    }
    const hashes: string[] = [];
    let neededBytes = 0;
    for (let i = 0; i < uniqueObjects.length; i++) {
      if (missingFlags[i]) {
        hashes.push(uniqueObjects[i]!.hash);
        neededBytes += uniqueObjects[i]!.size;
      }
    }
    if (neededBytes > 0) await requireFreeSpace(storeDir, neededBytes, reserveBytes);
    staging = await mkdtemp(path.join(storeDir, '.transfer-'));
    await mkdir(path.join(staging, 'objects'));
    // Older senders read exactly one `need` frame (bounded by the 1 MiB frame limit, as in 1.0.5).
    if (version !== PROTOCOL_VERSION_V4 || hashes.length <= NEED_BATCH_SIZE) {
      await writeTransferFrame(socket, { type: 'need', hashes });
    } else {
      for (let offset = 0; offset < hashes.length; offset += NEED_BATCH_SIZE) {
        const slice = hashes.slice(offset, offset + NEED_BATCH_SIZE);
        const isLast = offset + NEED_BATCH_SIZE >= hashes.length;
        await writeTransferFrame(socket, { type: isLast ? 'need' : 'need-batch', hashes: slice });
      }
    }
    let filesSent = 0, bytesSent = 0;
    for (const hash of hashes) {
      if (flushError !== undefined) throw flushError;
      const object = objects.get(hash)!;
      const start = await frame(socket);
      fields(start, ['type', 'hash', 'size']);
      if (start.type !== 'object' || start.hash !== hash || start.size !== object.size) throw new Error('Unexpected object header');
      const handle = await open(path.join(staging, 'objects', hash), 'wx');
      let size = 0;
      const digest = createHash('sha256');
      let handedToFlush = false;
      try {
        if (version >= PROTOCOL_VERSION_V3) {
          while (size < object.size) {
            const chunk = await readBinaryFrame(socket, V3_CHUNK_BYTES, SLOW_PHASE_TIMEOUT_MS);
            if (!chunk.length || chunk.length > V3_CHUNK_BYTES) throw new Error('Invalid object chunk');
            size += chunk.length;
            if (size > object.size) throw new Error('Incoming object integrity length exceeds manifest');
            digest.update(chunk);
            let offset = 0;
            while (offset < chunk.length) {
              const written = await handle.write(chunk, offset, chunk.length - offset);
              if (!written.bytesWritten) throw new Error('Failed to write incoming object');
              offset += written.bytesWritten;
            }
          }
          const end = await frame(socket);
          fields(end, ['type', 'hash']);
          if (end.type !== 'object-end' || end.hash !== hash || size !== object.size || digest.digest('hex') !== hash) {
            throw new Error('Incoming object integrity hash/length mismatch');
          }
        } else {
          for (;;) {
            const part = await frame(socket);
            if (part.type === 'object-end') {
              fields(part, ['type', 'hash']);
              if (part.hash !== hash || size !== object.size || digest.digest('hex') !== hash) throw new Error('Incoming object integrity hash/length mismatch');
              break;
            }
            fields(part, ['type', 'data']);
            if (part.type !== 'chunk' || typeof part.data !== 'string' || !part.data.length || part.data.length > 87384) throw new Error('Invalid object chunk');
            const chunk = Buffer.from(part.data, 'base64');
            if (chunk.length > CHUNK_BYTES || chunk.toString('base64') !== part.data || !chunk.length) throw new Error('Invalid canonical base64 chunk');
            size += chunk.length;
            if (size > object.size) throw new Error('Incoming object integrity length exceeds manifest');
            digest.update(chunk);
            let offset = 0;
            while (offset < chunk.length) {
              const written = await handle.write(chunk, offset, chunk.length - offset);
              if (!written.bytesWritten) throw new Error('Failed to write incoming object');
              offset += written.bytesWritten;
            }
          }
        }
        // Flush staged files concurrently (bounded) so per-file fsyncs don't stall network reads; all finish before complete/publish.
        while (pendingFlushes.size >= IO_CONCURRENCY) {
          await Promise.race(pendingFlushes);
          if (flushError !== undefined) throw flushError;
        }
        handedToFlush = true;
        const flushJob = (async () => {
          try {
            await handle.sync();
          } finally { await handle.close(); }
        })().catch((error) => { if (flushError === undefined) flushError = error; });
        pendingFlushes.add(flushJob);
        void flushJob.finally(() => pendingFlushes.delete(flushJob));
      } finally {
        if (!handedToFlush) await handle.close();
      }
      filesSent++;
      bytesSent += size;
    }
    const complete = await frame(socket);
    const attempt = socket.alpnProtocol === DIRECT_RECEIPTS && options.recordDecline && offer ? complete.attempt : undefined;
    fields(complete, ['type', 'snapshotId', 'filesSent', 'bytesSent', ...(attempt !== undefined ? ['attempt'] : [])]);
    if (attempt !== undefined && (typeof attempt !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(attempt))) {
      throw new Error('Invalid direct completion identifier');
    }
    if (complete.type !== 'complete' || complete.snapshotId !== snapshot.id || complete.filesSent !== filesSent || complete.bytesSent !== bytesSent) {
      throw new Error('Transfer completion id/counters mismatch');
    }
    // Every staged file must be durably synced and closed before any object is linked into the published store.
    await Promise.all([...pendingFlushes]);
    if (flushError !== undefined) throw flushError;
    const objectsDir = path.join(storeDir, 'objects'), snapshotsDir = path.join(storeDir, 'snapshots');
    await mkdir(objectsDir, { recursive: true });
    await mkdir(snapshotsDir, { recursive: true });
    await mapLimit(hashes, IO_CONCURRENCY, async (hash) => {
      const target = path.join(objectsDir, hash), incoming = path.join(staging!, 'objects', hash);
      const damagedStamp = damaged.get(hash);
      if (damagedStamp !== undefined) {
        // Do not displace even the broken original until the replacement is verified on disk.
        await verifyFile(incoming, objects.get(hash)!);
        await setAsideUnchanged(storeDir, target, damagedStamp);
      }
      await placeNewFile(incoming, target);
    });
    if (hashes.length) await syncDirectory(objectsDir);
    // The stream digest covers the network, not the bytes that landed on disk. A hard
    // link can publish the same damaged inode. Check every new or changed object before
    // exposing a manifest or calling the ownership callback; keep delta reads cheap.
    const checkObjects = () => mapLimit(uniqueObjects, IO_CONCURRENCY, async (object) => {
      const file = path.join(objectsDir, object.hash);
      const stamp = verified.get(object.hash);
      if (stamp !== undefined) {
        const stat = await lstat(file, { bigint: true });
        if (stat.isFile() && objectStamp(stat) === stamp) return;
      }
      verified.set(object.hash, await verifyFile(file, object));
    });
    await checkObjects();
    const stagedManifest = path.join(staging, `${snapshot.id}.json`);
    const manifestHandle = await open(stagedManifest, 'wx');
    try { await manifestHandle.writeFile(JSON.stringify(snapshot)); await manifestHandle.sync(); }
    finally { await manifestHandle.close(); }
    const targetManifest = path.join(snapshotsDir, `${snapshot.id}.json`);
    const fresh = await placeNewFile(stagedManifest, targetManifest);
    let published: SnapshotManifest;
    let manifestStamp = objectStamp(await lstat(targetManifest, { bigint: true }));
    try { published = await loadManifest(storeDir, snapshot.id); }
    catch (error) {
      // A lost ACK may be retried against a damaged receiver record. Preserve it
      // only after verifying the replacement; never move a link or an unreadable file.
      if (fresh || (error as NodeJS.ErrnoException).code !== STORE_DAMAGED) throw error;
      if (await readFile(stagedManifest, 'utf8') !== JSON.stringify(snapshot)) throw new Error('Staged manifest integrity mismatch');
      await setAsideUnchanged(storeDir, targetManifest, manifestStamp);
      await placeNewFile(stagedManifest, targetManifest);
      manifestStamp = objectStamp(await lstat(targetManifest, { bigint: true }));
      published = await loadManifest(storeDir, snapshot.id);
    }
    if (JSON.stringify(published) !== JSON.stringify(snapshot)) throw new Error('Published manifest integrity mismatch');
    await syncDirectory(snapshotsDir);
    // Publishing, repairing, and flushing the manifest can take time. Don't transfer custody if
    // those bytes disappeared in the meantime. Only changed objects need a second full hash.
    const verifyCopy = async () => {
      await checkObjects();
      const currentStamp = objectStamp(await lstat(targetManifest, { bigint: true }));
      if (currentStamp !== manifestStamp) {
        // A concurrent publisher can legitimately replace the same manifest or unlink a staging name.
        const current = await loadManifest(storeDir, snapshot.id);
        if (JSON.stringify(current) !== JSON.stringify(snapshot) || objectStamp(await lstat(targetManifest, { bigint: true })) !== currentStamp) {
          throw new Error('Published manifest changed during transfer');
        }
      }
    };
    await verifyCopy();
    let decision: boolean | void = undefined;
    if (onSnapshot) {
      let approvalTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Bound the wait, not the callback's side effects: durable authority cannot be rolled back here.
        decision = await Promise.race([
          onSnapshot(snapshot, authenticatedFingerprint, offer, verifyCopy),
          new Promise<never>((_, reject) => {
            approvalTimer = setTimeout(() => reject(new Error(
              'Snapshot approval timed out after 120000ms; callback may still complete; ownership requires explicit reconciliation',
            )), SLOW_PHASE_TIMEOUT_MS);
          }),
        ]);
      } finally { clearTimeout(approvalTimer); }
    }
    // A callback that *returns* (rather than throws or times out) has given a definitive answer. `false` means it
    // committed nothing, which is what lets the sender safely cancel its offer.
    const ownershipAccepted = offer !== undefined && decision === true;
    // Persist even if the connection closed while the receiver was deciding. A thrown
    // or timed-out callback can still activate later; it never gets a refusal receipt.
    const declineProof = decision === false && offer && attempt && options.recordDecline
      ? await options.recordDecline(offer, attempt) : undefined;
    await writeTransferFrame(socket, { type: 'ack', snapshotId: snapshot.id, filesSent, bytesSent, ownershipAccepted, declineProof });
    socket.end();
  } catch (error) {
    if (!socket.destroyed) await writeFrame(socket, { type: 'error', message: error instanceof Error ? error.message.slice(0, 512) : 'Snapshot transfer failed' }).catch(() => {});
    socket.destroy();
    throw error;
  } finally {
    await Promise.allSettled([...pendingFlushes]);
    if (staging) await rm(staging, { recursive: true, force: true });
  }
}
