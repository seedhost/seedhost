import { crc32, deflateRaw, inflateRawSync } from 'node:zlib';
import { promisify } from 'node:util';
import { constants, createReadStream } from 'node:fs';
import { lstat, open, rename, rm, stat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';

const deflateRawAsync = promisify(deflateRaw);
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?:\..*)?$/i;

export interface ZipEntry {
  /** Name inside the archive, using forward slashes. */
  name: string;
  /** Exactly one of `file` (a path to read) or `data`. */
  file?: string;
  data?: Buffer;
  /** For snapshot mirrors, verify the exact bytes being packed and read back the staged ZIP. */
  expected?: { size: number; hash: string };
}

const MAX_ENTRIES = 250_000; // What the importer accepts.
/** Sizes and offsets from here on do not fit the classic format and are written as Zip64. */
const ZIP64_AT = 0xffffffff;
/** Larger files are copied in pieces, uncompressed, instead of being held in memory. */
const STREAM_AT = 256 * 1024 ** 2;

export interface WriteZipOptions {
  /** Refuse to write a larger archive. */
  maxArchiveBytes?: number;
  signal?: AbortSignal;
  /** Uncompressed bytes packed so far; a large file advances one chunk at a time. */
  onPacked?: (bytes: number) => void;
  onVerified?: (bytes: number, total: number) => void;
  /** Lower thresholds, for tests. */
  zip64At?: number;
  streamAt?: number;
}

const zip64Extra = (values: number[]): Buffer => {
  if (!values.length) return Buffer.alloc(0);
  const extra = Buffer.alloc(4 + values.length * 8);
  extra.writeUInt16LE(0x0001, 0);
  extra.writeUInt16LE(values.length * 8, 2);
  values.forEach((value, index) => extra.writeBigUInt64LE(BigInt(value), 4 + index * 8));
  return extra;
};

function dosDateTime(date: Date): { time: number; day: number } {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    day: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

/**
 * Write a standard deflate ZIP (UTF-8 names; Zip64 only where the classic format has no room) through a temporary file that is renamed into place only
 * after it is complete and flushed, so an interrupted export never leaves a truncated archive at `destination`.
 */
export async function writeZip(destination: string, entries: ZipEntry[], options: WriteZipOptions = {}): Promise<{ bytes: number; sha256?: string }> {
  if (!entries.length || entries.length > MAX_ENTRIES) throw new Error('A zip needs 1–250,000 entries');
  const zip64At = options.zip64At ?? ZIP64_AT, streamAt = options.streamAt ?? STREAM_AT, maxArchiveBytes = options.maxArchiveBytes ?? Infinity;
  const names = new Set<string>();
  for (const entry of entries) {
    if (!entry.name || entry.name.startsWith('/') || entry.name.includes('\\') || entry.name.split('/').some((part) => part === '..' || part === '')) {
      throw new Error(`Unsafe zip entry name: ${JSON.stringify(entry.name)}`);
    }
    if (names.has(entry.name.toLowerCase())) throw new Error(`Duplicate zip entry name: ${entry.name}`);
    names.add(entry.name.toLowerCase());
    if ((entry.file === undefined) === (entry.data === undefined)) throw new Error('Each zip entry needs exactly one of file or data');
  }
  const digest = entries.some(entry => entry.expected) ? createHash('sha256') : null;
  const temporary = `${destination}.${randomUUID()}.tmp`;
  const handle = await open(temporary, 'wx');
  let offset = 0, packed = 0;
  const central: Buffer[] = [];
  try {
    // `FileHandle.write` may legally complete short (quota, antivirus filter, network volume). Advance by the bytes
    // actually written and fail loudly, so a truncated archive is never renamed into place and reported as success.
    const write = async (buffer: Buffer) => {
      options.signal?.throwIfAborted();
      if (offset + buffer.length > maxArchiveBytes) throw new Error('The archive is larger than allowed');
      digest?.update(buffer);
      let written = 0;
      while (written < buffer.length) {
        const { bytesWritten } = await handle.write(buffer, written, buffer.length - written);
        if (!bytesWritten) throw new Error(`Zip write made no progress after ${offset + written} bytes`);
        written += bytesWritten;
      }
      offset += written;
    };
    for (const entry of entries) {
      options.signal?.throwIfAborted();
      let data: Buffer | null = null, large: { size: number; checksum: number } | null = null, modified: Date;
      if (entry.file !== undefined) {
        const info = entry.expected ? await lstat(entry.file) : await stat(entry.file);
        if (entry.expected && (!info.isFile() || info.size !== entry.expected.size)) {
          throw new Error(`Backup integrity check failed for ${entry.name}`);
        }
        const input = await open(entry.file, entry.expected ? constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) : 'r');
        try {
          if (info.size > streamAt) {
            // The header comes first and holds the checksum, so the file is read once for that and once to be copied.
            const hash = createHash('sha256');
            let size = 0, checksum = 0;
            for await (const chunk of input.createReadStream({ start: 0, autoClose: false })) {
              options.signal?.throwIfAborted();
              size += (chunk as Buffer).length;
              checksum = crc32(chunk as Buffer, checksum);
              hash.update(chunk as Buffer);
            }
            if (size !== info.size) throw new Error(`${entry.name} changed while it was being packed`);
            if (entry.expected && hash.digest('hex') !== entry.expected.hash) throw new Error(`Backup integrity check failed for ${entry.name}`);
            large = { size, checksum: checksum >>> 0 };
          } else data = await input.readFile();
        } finally { await input.close(); }
        if (data && data.length !== info.size) throw new Error(`${entry.name} changed while it was being packed`);
        modified = info.mtime;
      } else {
        data = entry.data!;
        modified = new Date();
      }
      if (data && entry.expected && (data.length !== entry.expected.size || createHash('sha256').update(data).digest('hex') !== entry.expected.hash)) {
        throw new Error(`Backup integrity check failed for ${entry.name}`);
      }
      const compressed = data ? await deflateRawAsync(data, { level: 6 }) : null;
      const body = data && compressed ? (compressed.length >= data.length ? data : compressed) : null;
      const method = body && body === compressed ? 8 : 0;
      const checksum = large ? large.checksum : crc32(data!) >>> 0;
      const size = large ? large.size : data!.length, packedSize = body ? body.length : size;
      const bigSize = size >= zip64At || packedSize >= zip64At;
      const localExtra = zip64Extra(bigSize ? [size, packedSize] : []);
      const name = Buffer.from(entry.name, 'utf8');
      const { time, day } = dosDateTime(modified);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(bigSize ? 45 : 20, 4);
      local.writeUInt16LE(0x0800, 6); // UTF-8 names
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(day, 12);
      local.writeUInt32LE(checksum, 14);
      local.writeUInt32LE(bigSize ? ZIP64_AT : packedSize, 18);
      local.writeUInt32LE(bigSize ? ZIP64_AT : size, 22);
      local.writeUInt16LE(name.length, 26);
      local.writeUInt16LE(localExtra.length, 28);
      const headerOffset = offset;
      await write(Buffer.concat([local, name, localExtra]));
      if (body) await write(body);
      else {
        const input = await open(entry.file!, entry.expected ? constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) : 'r');
        let copied = 0, again = 0;
        try {
          for await (const chunk of input.createReadStream({ start: 0, autoClose: false })) {
            copied += (chunk as Buffer).length;
            again = crc32(chunk as Buffer, again);
            await write(chunk as Buffer);
            options.onPacked?.(packed + copied);
          }
        }
        finally { await input.close(); }
        if (copied !== size || again >>> 0 !== checksum) throw new Error(`${entry.name} changed while it was being packed`);
      }
      packed += size;
      if (body) options.onPacked?.(packed);
      const bigOffset = headerOffset >= zip64At;
      const extra = zip64Extra([...(bigSize ? [size, packedSize] : []), ...(bigOffset ? [headerOffset] : [])]);
      const record = Buffer.alloc(46);
      record.writeUInt32LE(0x02014b50, 0);
      record.writeUInt16LE(extra.length ? 45 : 20, 4);
      record.writeUInt16LE(extra.length ? 45 : 20, 6);
      record.writeUInt16LE(0x0800, 8);
      record.writeUInt16LE(method, 10);
      record.writeUInt16LE(time, 12);
      record.writeUInt16LE(day, 14);
      record.writeUInt32LE(checksum, 16);
      record.writeUInt32LE(bigSize ? ZIP64_AT : packedSize, 20);
      record.writeUInt32LE(bigSize ? ZIP64_AT : size, 24);
      record.writeUInt16LE(name.length, 28);
      record.writeUInt16LE(extra.length, 30);
      record.writeUInt32LE(bigOffset ? ZIP64_AT : headerOffset, 42);
      central.push(record, name, extra);
    }
    const directory = Buffer.concat(central);
    const directoryOffset = offset;
    await write(directory);
    const zip64 = entries.length >= 0xffff || directory.length >= zip64At || directoryOffset >= zip64At;
    if (zip64) {
      const at = offset, record = Buffer.alloc(56), locator = Buffer.alloc(20);
      record.writeUInt32LE(0x06064b50, 0);
      record.writeBigUInt64LE(44n, 4);
      record.writeUInt16LE(45, 12);
      record.writeUInt16LE(45, 14);
      record.writeBigUInt64LE(BigInt(entries.length), 24);
      record.writeBigUInt64LE(BigInt(entries.length), 32);
      record.writeBigUInt64LE(BigInt(directory.length), 40);
      record.writeBigUInt64LE(BigInt(directoryOffset), 48);
      locator.writeUInt32LE(0x07064b50, 0);
      locator.writeBigUInt64LE(BigInt(at), 8);
      locator.writeUInt32LE(1, 16);
      await write(Buffer.concat([record, locator]));
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(zip64 ? 0xffff : entries.length, 8);
    end.writeUInt16LE(zip64 ? 0xffff : entries.length, 10);
    end.writeUInt32LE(zip64 ? ZIP64_AT : directory.length, 12);
    end.writeUInt32LE(zip64 ? ZIP64_AT : directoryOffset, 16);
    await write(end);
    await handle.sync();
    await handle.close();
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  try {
    const staged = digest ? await lstat(temporary, { bigint: true }) : null;
    const expected = digest?.digest();
    let checked = 0;
    const readBack = async (file: string) => {
      const actual = createHash('sha256');
      for await (const chunk of createReadStream(file)) {
        options.signal?.throwIfAborted();
        actual.update(chunk);
        checked += chunk.length;
        options.onVerified?.(checked, 2 * offset);
      }
      return actual.digest();
    };
    if (expected) {
      // Compare the whole file, including headers and central directory, without buffering a world in memory.
      options.onVerified?.(0, 2 * offset);
      if (!(await readBack(temporary)).equals(expected)) throw new Error('Backup ZIP verification failed on the destination drive');
    }
    options.signal?.throwIfAborted();
    await rename(temporary, destination);
    // A sync tool or removable drive can replace the filename as it is published. A same-size
    // substitute is not the file just read back. ctime alone can change on a normal rename.
    if (staged && expected) {
      // A same-tick overwrite can preserve all metadata. Verify before allowing retention to prune the last good copy.
      const actual = await readBack(destination);
      const published = await lstat(destination, { bigint: true });
      if (!actual.equals(expected) || !published.isFile() || published.dev !== staged.dev || published.ino !== staged.ino ||
          published.mtimeNs !== staged.mtimeNs || published.size !== staged.size) {
        throw new Error('The ZIP changed while it was being saved. Check the drive and try again.');
      }
    }
    return { bytes: offset, ...(expected ? { sha256: expected.toString('hex') } : {}) };
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export interface ReadZipEntry {
  name: string;
  data: Buffer;
}

export interface ReadZipOptions {
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  maxArchiveBytes?: number;
}

/**
 * Read a standard ZIP archive safely into memory with strict entry-count, size, path-traversal, and CRC-32 checks.
 * Supports stored (0) and deflate (8) entries; rejects encrypted, Zip64, and unsafe relative names.
 */
export async function readZip(archivePath: string, options: ReadZipOptions = {}): Promise<ReadZipEntry[]> {
  const maxEntries = options.maxEntries ?? 4096;
  const maxEntryBytes = options.maxEntryBytes ?? 64 * 1024 * 1024;
  const maxTotalBytes = options.maxTotalBytes ?? 256 * 1024 * 1024;
  const maxArchiveBytes = options.maxArchiveBytes ?? 256 * 1024 * 1024;
  const st = await lstat(archivePath);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error('Archive must be an ordinary file, not a symlink');
  if (st.size < 22 || st.size > maxArchiveBytes) throw new Error('Archive size is outside supported bounds');
  const handle = await open(archivePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let buf: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== st.size) throw new Error('Archive changed while opening');
    buf = Buffer.alloc(info.size);
    let readTotal = 0;
    while (readTotal < info.size) {
      const { bytesRead } = await handle.read(buf, readTotal, info.size - readTotal, readTotal);
      if (!bytesRead) break;
      readTotal += bytesRead;
    }
    if (readTotal !== info.size) throw new Error('Archive read was truncated');
  } finally {
    await handle.close();
  }
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the end (max 64 KiB comment).
  const minEocd = Math.max(0, buf.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) { eocdOffset = i; break; }
    }
  }
  if (eocdOffset < 0) throw new Error('Not a valid ZIP archive (missing end of central directory)');
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error('Zip64 archives are not supported');
  if (entryCount > maxEntries) throw new Error(`Archive contains too many entries (limit ${maxEntries})`);
  if (cdOffset + cdSize > eocdOffset) throw new Error('Corrupt ZIP central directory bounds');

  const entries: ReadZipEntry[] = [];
  const seen = new Set<string>();
  let cursor = cdOffset;
  let totalUncompressed = 0;
  for (let index = 0; index < entryCount; index++) {
    if (cursor + 46 > cdOffset + cdSize || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Corrupt ZIP central directory record');
    }
    const versionMadeBy = buf.readUInt16LE(cursor + 4) >> 8;
    const flags = buf.readUInt16LE(cursor + 8);
    if ((flags & 0x1) !== 0) throw new Error('Encrypted ZIP entries are not supported');
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttr = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    if (cursor + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) throw new Error('Truncated ZIP central directory entry');
    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    const unixType = versionMadeBy === 3 ? (externalAttr >>> 16) & 0o170000 : 0;
    if (unixType === 0o120000 || (versionMadeBy !== 3 && (externalAttr & 0x400) !== 0)) {
      throw new Error(`Unsafe ZIP symlink entry: ${JSON.stringify(rawName)}`);
    }
    if (unixType && unixType !== 0o100000 && unixType !== 0o040000) {
      throw new Error(`Unsafe ZIP entry type: ${JSON.stringify(rawName)}`);
    }

    // Directory entries end with '/'.
    if (rawName.endsWith('/')) continue;
    if (
      !rawName || rawName.startsWith('/') || rawName.includes('\\') || rawName.includes('\0')
      || /^[A-Za-z]:/.test(rawName)
      || rawName.split('/').some(part => !part || part === '.' || part === '..' || WINDOWS_DEVICE_NAME.test(part) || /[<>:"|?*\x00-\x1f]/.test(part))
    ) {
      throw new Error(`Unsafe ZIP entry path: ${JSON.stringify(rawName)}`);
    }
    const lower = rawName.toLowerCase();
    if (seen.has(lower)) throw new Error(`Duplicate ZIP entry: ${rawName}`);
    seen.add(lower);
    if (uncompressedSize > maxEntryBytes) throw new Error(`ZIP entry ${rawName} exceeds size limit`);
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxTotalBytes) throw new Error('Archive exceeds uncompressed size limit');

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Corrupt local header for ${rawName}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) throw new Error(`Truncated data for ${rawName}`);
    const compressed = buf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = compressed; // A view: big modpacks store jars uncompressed, and a copy would double the memory.
    } else if (method === 8) {
      const bound = Math.min(uncompressedSize, maxEntryBytes);
      data = inflateRawSync(compressed, { maxOutputLength: Math.max(1, bound) });
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${rawName}`);
    }
    if (data.length !== uncompressedSize) throw new Error(`Size mismatch for ZIP entry ${rawName}`);
    if ((crc32(data) >>> 0) !== expectedCrc) throw new Error(`CRC-32 integrity check failed for ZIP entry ${rawName}`);
    entries.push({ name: rawName, data });
  }
  return entries;
}
