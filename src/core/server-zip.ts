import { constants, type BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { lstat, mkdir, open, readdir, rm, rmdir, statfs, type FileHandle, readFile } from 'node:fs/promises';
import path from 'node:path';
import { crc32, createInflateRaw } from 'node:zlib';
import { isUtf8 } from 'node:buffer';
import { centralDirectory, entryData, fabricLaunchLibraries, withFileSource } from './fabric-loader.js';
import { readPropertyValues } from './server-properties.js';

/**
 * Importing a whole server folder from a .zip: a streaming, fail-closed extractor (no paths outside the target, no
 * links, bounded size/file count/compression ratio, every file checked against its CRC-32 and size) and the
 * detection of which Minecraft server the folder holds (loader, version, launch command). Electron-free.
 */

export interface ZipLimits {
  /** Most files (entries) an archive may hold. */
  maxEntries: number;
  /** Most bytes the archive may unpack to. */
  maxTotalBytes: number;
  /** Largest single file. */
  maxEntryBytes: number;
  /** Highest uncompressed:compressed ratio for the archive, and for any file larger than 1 GiB (a "zip bomb" signal). */
  maxRatio: number;
  /** Longest relative file path. Our own decrypted Cloud backups raise it so a backup can always come back. */
  maxNameLength: number;
}
export const DEFAULT_ZIP_LIMITS: ZipLimits = { maxEntries: 250_000, maxTotalBytes: 64 * 1024 ** 3, maxEntryBytes: 16 * 1024 ** 3, maxRatio: 200, maxNameLength: 1024 };
export interface ZipProgress { doneBytes: number; totalBytes: number; doneFiles: number; totalFiles: number }
export interface ExtractOptions {
  limits?: Partial<ZipLimits>;
  onProgress?: (progress: ZipProgress) => void;
  onVerified?: (bytes: number, total: number) => void;
  signal?: AbortSignal;
  reserveBytes?: number;
}

interface Entry { name: string; method: number; flags: number; crc: number; compressedSize: number; size: number; localOffset: number; directory: boolean }

const UNSAFE = (name: string) => new Error(`This .zip has a file name that isn’t allowed: ${JSON.stringify(name.slice(0, 120))}. Nothing was imported. Rename or remove that file, then zip the folder again.`);
const DAMAGED = (detail: string) => new Error(`This .zip looks damaged (${detail}). Zip the folder again.`);
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?:\..*)?$/i;

/** Letters 128–255 of the DOS code page zip names use when they aren't marked as UTF-8 (Explorer, older archivers). */
const CP437 = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';
function decodeName(raw: Buffer, utf8: boolean, extra: Buffer): string {
  // Info-ZIP's Unicode name: only valid while its checksum still matches the plain name beside it.
  for (let at = 0; !utf8 && at + 4 <= extra.length;) {
    const end = at + 4 + extra.readUInt16LE(at + 2);
    if (extra.readUInt16LE(at) === 0x7075 && end <= extra.length && end - at > 9 && extra[at + 4] === 1 && extra.readUInt32LE(at + 5) === (crc32(raw) >>> 0)) return extra.subarray(at + 9, end).toString('utf8');
    at = end;
  }
  if (utf8 || isUtf8(raw)) return raw.toString('utf8');
  return Array.from(raw, (byte) => byte < 0x80 ? String.fromCharCode(byte) : CP437[byte - 0x80]!).join('');
}

/** Every path segment must be a plain, Windows-storable name; the joined path can never leave the target. */
function safeName(raw: string, maxLength = 1024): string {
  // `tar -a -c -f x.zip .` starts every name with ./; Macs store accented letters in two parts.
  const normalized = raw.normalize('NFC').replaceAll('\\', '/').replace(/^(?:\.\/)+(?=.)/, '');
  if (!normalized || normalized.length > maxLength || normalized.includes('\0') || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) throw UNSAFE(raw);
  const parts = normalized.replace(/\/$/, '').split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) || DEVICE.test(part) || part.length > 255) throw UNSAFE(raw);
  }
  return parts.join('/');
}

async function readAt(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(buffer, done, length - done, offset + done);
    if (!bytesRead) break;
    done += bytesRead;
  }
  if (done !== length) throw DAMAGED('it ends early');
  return buffer;
}

/** Central directory, with Zip64 sizes/offsets. Rejects encryption, links and unreadable compression up front. */
async function listEntries(handle: FileHandle, size: number, limits: ZipLimits): Promise<Entry[]> {
  const NOT_ZIP = new Error('This file isn’t a zip SeedHost can open.');
  if (size < 22) throw NOT_ZIP;
  const tailLength = Math.min(size, 22 + 65535);
  const tail = await readAt(handle, size - tailLength, tailLength);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) <= tail.length) { eocd = i; break; }
  if (eocd < 0) throw NOT_ZIP;
  let count = tail.readUInt16LE(eocd + 10), cdSize = tail.readUInt32LE(eocd + 12), cdOffset = tail.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locator = eocd - 20;
    if (locator < 0 || tail.readUInt32LE(locator) !== 0x07064b50) throw DAMAGED('its Zip64 directory is missing');
    const at = Number(tail.readBigUInt64LE(locator + 8));
    if (!Number.isSafeInteger(at) || at + 56 > size) throw DAMAGED('its Zip64 directory is out of range');
    const record = await readAt(handle, at, 56);
    if (record.readUInt32LE(0) !== 0x06064b50) throw DAMAGED('its Zip64 directory is unreadable');
    count = Number(record.readBigUInt64LE(32)); cdSize = Number(record.readBigUInt64LE(40)); cdOffset = Number(record.readBigUInt64LE(48));
  }
  if (count > limits.maxEntries) throw new Error(`This .zip has too many files (${count.toLocaleString('en-US')}; limit ${limits.maxEntries.toLocaleString('en-US')}).`);
  if (!Number.isSafeInteger(cdSize) || !Number.isSafeInteger(cdOffset) || cdOffset + cdSize > size || cdSize > 256 * 1024 ** 2) throw DAMAGED('its file list is out of range');
  const cd = await readAt(handle, cdOffset, cdSize);
  const entries: Entry[] = [];
  let cursor = 0;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > cd.length || cd.readUInt32LE(cursor) !== 0x02014b50) throw DAMAGED('its file list is unreadable');
    const madeBy = cd.readUInt16LE(cursor + 4) >> 8;
    const flags = cd.readUInt16LE(cursor + 8), method = cd.readUInt16LE(cursor + 10), crc = cd.readUInt32LE(cursor + 16);
    let compressedSize = cd.readUInt32LE(cursor + 20), entrySize = cd.readUInt32LE(cursor + 24);
    const nameLength = cd.readUInt16LE(cursor + 28), extraLength = cd.readUInt16LE(cursor + 30), commentLength = cd.readUInt16LE(cursor + 32);
    const external = cd.readUInt32LE(cursor + 38);
    let localOffset = cd.readUInt32LE(cursor + 42);
    if (cursor + 46 + nameLength + extraLength + commentLength > cd.length) throw DAMAGED('its file list is cut short');
    const extra = cd.subarray(cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength);
    const rawName = decodeName(cd.subarray(cursor + 46, cursor + 46 + nameLength), (flags & 0x0800) !== 0, extra);
    cursor += 46 + nameLength + extraLength + commentLength;
    // Zip64 extended information: only the fields whose 32-bit value is saturated are present, in this order.
    for (let at = 0; at + 4 <= extra.length;) {
      const id = extra.readUInt16LE(at), length = extra.readUInt16LE(at + 2);
      const end = at + 4 + length;
      if (end > extra.length) throw DAMAGED('a Zip64 extra field is cut short');
      if (id === 0x0001) {
        let field = at + 4;
        const next = () => { if (field + 8 > end) throw DAMAGED('a Zip64 record is short'); const value = Number(extra.readBigUInt64LE(field)); field += 8; return value; };
        if (entrySize === 0xffffffff) entrySize = next();
        if (compressedSize === 0xffffffff) compressedSize = next();
        if (localOffset === 0xffffffff) localOffset = next();
      }
      at = end;
    }
    const directory = rawName.endsWith('/') || rawName.endsWith('\\');
    const unixType = madeBy === 3 ? (external >>> 16) & 0o170000 : 0;
    if (unixType === 0o120000) throw new Error(`This .zip contains a link (${JSON.stringify(rawName.slice(0, 120))}). Zip the real files instead.`);
    if (unixType && unixType !== 0o100000 && unixType !== 0o040000) throw UNSAFE(rawName);
    if ((external & 0x400) !== 0 && madeBy !== 3) throw new Error(`This .zip contains a Windows link (${JSON.stringify(rawName.slice(0, 120))}). Zip the real files instead.`);
    if (rawName === './' || rawName === '.\\') continue; // The zipped folder itself.
    const name = safeName(rawName, limits.maxNameLength);
    if (directory) { entries.push({ name, method, flags, crc, compressedSize, size: 0, localOffset, directory }); continue; }
    if (flags & 0x1) throw new Error('This .zip is password-protected. Zip it again without a password.');
    if (method !== 0 && method !== 8) throw new Error(`This .zip uses compression SeedHost can’t read${method === 9 ? ' (Deflate64)' : ''}. Zip it again with 7-Zip.`);
    if (!Number.isSafeInteger(entrySize) || !Number.isSafeInteger(compressedSize) || !Number.isSafeInteger(localOffset) || localOffset + 30 > size) throw DAMAGED(`${name} is out of range`);
    if (entrySize > limits.maxEntryBytes) throw new Error(`${name} is over the ${Math.round(limits.maxEntryBytes / 1024 ** 3)} GB per-file limit.`);
    // One nearly empty database or region file is normal; the whole archive's ratio and size are checked before unpacking.
    if (entrySize > 1024 ** 3 && entrySize > Math.max(compressedSize, 1) * limits.maxRatio) throw new Error(`${name} is compressed unusually tightly, like a zip bomb. Nothing was imported.`);
    entries.push({ name, method, flags, crc, compressedSize, size: entrySize, localOffset, directory });
  }
  // Names are unique ignoring case (Windows), and no file may also be used as a folder.
  const files = new Set<string>(), folders = new Set<string>();
  for (const entry of entries) {
    const key = entry.name.toLowerCase();
    const parents = key.split('/').slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join('/'));
    for (const parent of parents) { if (files.has(parent)) throw new Error(`This .zip uses ${JSON.stringify(parent)} as both a file and a folder.`); folders.add(parent); }
    if (entry.directory) { if (files.has(key)) throw new Error(`This .zip uses ${JSON.stringify(entry.name)} as both a file and a folder.`); folders.add(key); continue; }
    if (files.has(key)) throw new Error(`This .zip has the same file twice: ${JSON.stringify(entry.name.slice(0, 120))}.`);
    if (folders.has(key)) throw new Error(`This .zip uses ${JSON.stringify(entry.name)} as both a file and a folder.`);
    files.add(key);
  }
  // Reject overlapping local headers (a classic zip-bomb amplification trick where many entries alias the same payload).
  const byOffset = entries.filter(entry => !entry.directory).sort((a, b) => a.localOffset - b.localOffset);
  for (let i = 1; i < byOffset.length; i++) {
    const prev = byOffset[i - 1]!, curr = byOffset[i]!;
    if (curr.localOffset < prev.localOffset + 30 + prev.compressedSize) {
      throw new Error('This .zip has overlapping entries, like a zip bomb. Nothing was imported.');
    }
  }
  return entries;
}

/**
 * Unpack `archive` into the EMPTY folder `target`. Everything is checked before the first byte is written; a failure
 * part-way removes what was written, so the caller only ever sees a complete, verified folder or an error.
 */
export async function extractZip(archive: string, target: string, options: ExtractOptions = {}): Promise<{ files: number; bytes: number }> {
  const limits: ZipLimits = { ...DEFAULT_ZIP_LIMITS, ...options.limits };
  const info = await lstat(archive, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('Choose an ordinary .zip file, not a link or a folder.');
  target = path.resolve(target);
  const folder = await lstat(target, { bigint: true });
  const journal = unpackJournal(target, folder);
  if (!folder.isDirectory() || folder.isSymbolicLink() || (await readdir(target)).length) throw new Error('The unpack folder must be a new, empty folder');
  const handle = await open(archive, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (revision(opened) !== revision(info)) throw new Error('The .zip changed while it was being opened. Try again.');
    const entries = await listEntries(handle, Number(opened.size), limits);
    const files = entries.filter(entry => !entry.directory);
    const totalBytes = files.reduce((sum, entry) => sum + entry.size, 0);
    const totalCompressed = files.reduce((sum, entry) => sum + entry.compressedSize, 0);
    if (totalBytes > limits.maxTotalBytes) throw new Error(`This .zip unpacks to ${(totalBytes / 1024 ** 3).toFixed(1)} GB, larger than the ${(limits.maxTotalBytes / 1024 ** 3).toFixed(1)} GB limit.`);
    if (totalBytes > 4 * 1024 ** 2 && totalBytes > Math.max(totalCompressed, 1) * limits.maxRatio) {
      throw new Error('This .zip is compressed unusually tightly, like a zip bomb. Nothing was imported.');
    }
    const free = await statfs(target).then(s => Number(s.bavail) * Number(s.bsize)).catch(() => null);
    const needed = totalBytes * 3 + (options.reserveBytes ?? 0); // the unpacked files, the first backup and the server itself
    if (free !== null && free < needed) throw new Error(`Not enough disk space: needs about ${(needed / 1024 ** 3).toFixed(1)} GB, ${(free / 1024 ** 3).toFixed(1)} GB free.`);
    const progress: ZipProgress = { doneBytes: 0, totalBytes, doneFiles: 0, totalFiles: files.length };
    let lastProgressAt = 0;
    const reportProgress = (force = false) => {
      options.signal?.throwIfAborted();
      if (!options.onProgress) return;
      const now = Date.now();
      if (!force && now - lastProgressAt < 50) return;
      lastProgressAt = now;
      options.onProgress({ ...progress });
    };
    reportProgress(true);
    try {
      for (const entry of entries) {
        const destination = path.join(target, ...entry.name.split('/'));
        const relative = path.relative(target, destination);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw UNSAFE(entry.name);
        await journal.check(entry.directory ? destination : path.dirname(destination), true);
        if (entry.directory) continue;
        await extractEntry(handle, Number(opened.size), entry, destination, journal, bytes => { progress.doneBytes += bytes; reportProgress(false); });
        progress.doneFiles++;
        reportProgress(false);
      }
      reportProgress(true);
      await journal.check(target);
      let checked = 0;
      options.onVerified?.(0, totalBytes);
      await journal.verify(files, bytes => {
        options.signal?.throwIfAborted();
        checked += bytes;
        options.onVerified?.(checked, totalBytes);
      }, options.signal);
      const latest = await lstat(archive, { bigint: true }).catch(() => null);
      if (!latest?.isFile() || revision(latest) !== revision(opened)) throw new Error('The .zip changed during unpacking. Choose the server .zip again.');
    } catch (error) {
      await journal.rollback();
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOSPC' || code === 'EDQUOT') {
        throw new Error('Not enough space to unpack this backup or server. Free some space and try again.', { cause: error });
      }
      if (code === 'EACCES' || code === 'EPERM' || code === 'EBUSY' || code === 'EROFS') {
        throw new Error('Could not unpack the files. Check write permission and close any app using them, then try again.', { cause: error });
      }
      throw error;
    }
    return { files: files.length, bytes: totalBytes };
  } finally { await handle.close(); }
}

// Roll back only files this extraction created. The containing folder may be a Cloud restore
// destination: another writer can arrive after the empty-folder check, even during cancellation.
const identity = (info: BigIntStats) => `${info.dev}:${info.ino}:${info.birthtimeNs}`;
const revision = (info: BigIntStats) => `${identity(info)}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
function unpackJournal(root: string, folder: BigIntStats) {
  const digests = new Map<string, string>();
  const key = (dir: string) => process.platform === 'win32' ? dir.toLowerCase() : dir;
  const directories = new Map([[key(root), { dir: root, id: identity(folder) }]]), files = new Map<string, string>();
  const changed = () => new Error('The unpack folder changed. Choose a new, empty folder and try again.');
  async function check(dir: string, create = false): Promise<void> {
    if (dir !== root) await check(path.dirname(dir), create);
    const expected = directories.get(key(dir))?.id;
    if (!expected && create) await mkdir(dir);
    const info = await lstat(dir, { bigint: true }).catch(error => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw changed();
      throw error;
    });
    if (!info.isDirectory() || (expected ? expected !== identity(info) : !create)) throw changed();
    if (!expected) directories.set(key(dir), { dir, id: identity(info) });
  }
  return {
    check,
    async record(file: string, opened: string, digest: string) {
      digests.set(file, digest);
      const info = await lstat(file, { bigint: true });
      if (!info.isFile() || identity(info) !== opened) throw changed();
      files.set(file, revision(info));
    },
    // Validate the files we are about to hand to the importer, not only the bytes
    // supplied to the writer. A later file or progress callback may race an earlier one.
    async verify(entries: Entry[], counted: (bytes: number) => void, signal?: AbortSignal) {
      let next = 0;
      const worker = async () => {
        while (next < entries.length) {
          signal?.throwIfAborted();
          const entry = entries[next++]!;
          const name = path.join(root, ...entry.name.split('/'));
          await check(path.dirname(name));
          const stamp = files.get(name);
          const input = await open(name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(error => {
            if (error.code === 'ENOENT') throw changed();
            throw error;
          });
          try {
            const saved = await input.stat({ bigint: true });
            if (!saved.isFile() || saved.size !== BigInt(entry.size) || revision(saved) !== stamp) throw changed();
            let crc = 0;
            for (let at = 0; at < entry.size; at += 1024 * 1024) {
              const bytes = await readAt(input, at, Math.min(1024 * 1024, entry.size - at));
              crc = crc32(bytes, crc);
              counted(bytes.length);
            }
            if ((crc >>> 0) !== entry.crc || revision(await lstat(name, { bigint: true })) !== stamp) {
              throw new Error('Could not verify the unpacked files. Check the drive and try again.');
            }
          } finally { await input.close(); }
        }
      };
      const running = Array.from({ length: Math.min(6, entries.length) }, worker);
      try { await Promise.all(running); }
      catch (error) { next = entries.length; await Promise.allSettled(running); throw error; }
      // Earlier entries might change while later entries are read back. Check the exact
      // directory membership and final revisions without reading all the bytes twice.
      let children = 0;
      for (const { dir, id } of directories.values()) {
        const info = await lstat(dir, { bigint: true }).catch(() => null);
        if (!info?.isDirectory() || identity(info) !== id) throw changed();
        children += (await readdir(dir)).length;
      }
      if (children !== directories.size - 1 + files.size) throw changed();
      for (const [file, stamp] of files) {
        signal?.throwIfAborted();
        const current = await lstat(file, { bigint: true }).catch(() => null);
        if (!current?.isFile() || stamp !== revision(current)) throw changed();
      }
    },
    async rollback() {
      for (const [file, stamp] of files) {
        try {
          await check(path.dirname(file));
          const current = await lstat(file, { bigint: true });
          if (!current.isFile() || stamp !== revision(current)) continue;
          // Two writes can share a timestamp. Compare against the bytes we sent, never a later snapshot.
          const input = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
          try {
            if (revision(await input.stat({ bigint: true })) !== stamp) continue;
            const hash = createHash('sha256');
            for (let at = 0; at < Number(current.size); at += 1048576) {
              hash.update(await readAt(input, at, Math.min(1048576, Number(current.size) - at)));
            }
            if (hash.digest('hex') !== digests.get(file)) continue;
          } finally { await input.close(); }
          await check(path.dirname(file));
          if (revision(await lstat(file, { bigint: true })) === stamp) await rm(file);
        } catch { /* retain an uncertain or busy file */ }
      }
      for (const { dir } of [...directories.values()].reverse()) {
        if (dir === root) continue;
        try { await check(dir); await rmdir(dir); } catch { /* never recursively remove competing files */ }
      }
    },
  };
}

async function extractEntry(handle: FileHandle, archiveSize: number, entry: Entry, destination: string, journal: ReturnType<typeof unpackJournal>, onBytes: (bytes: number) => void): Promise<void> {
  const header = await readAt(handle, entry.localOffset, 30);
  if (header.readUInt32LE(0) !== 0x04034b50) throw DAMAGED(`${entry.name} has no file header`);
  const start = entry.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  if (start + entry.compressedSize > archiveSize) throw DAMAGED(`${entry.name} is cut short`);
  if (entry.method === 0 && entry.compressedSize !== entry.size) throw DAMAGED(`${entry.name} has an inconsistent size`);
  let written = 0, crc = 0;
  const sent = createHash('sha256');
  // Counts and checks every byte as it streams: an entry that inflates past its recorded size stops at once.
  async function verify(source: AsyncIterable<Buffer>) {
    for await (const chunk of source) {
      written += chunk.length;
      if (written > entry.size) throw DAMAGED(`${entry.name} is bigger than its recorded size`);
      crc = crc32(chunk, crc);
      onBytes(chunk.length);
      for (let offset = 0; offset < chunk.length;) {
        const { bytesWritten } = await out.write(chunk, offset, chunk.length - offset);
        if (!bytesWritten) throw new Error('Could not write the unpacked file');
        sent.update(chunk.subarray(offset, offset + bytesWritten));
        offset += bytesWritten;
      }
    }
  }
  // A FileHandle read stream retains its close listener until the archive closes, even after
  // that entry finishes. Read only this entry's range, on the same verified descriptor.
  async function* compressedBytes() {
    const chunkSize = 1024 * 1024;
    for (let offset = 0; offset < entry.compressedSize; offset += chunkSize) {
      yield await readAt(handle, start + offset, Math.min(chunkSize, entry.compressedSize - offset));
    }
  }
  const out = await open(destination, 'wx', 0o644);
  let opened: string | undefined;
  try {
    opened = identity(await out.stat({ bigint: true }));
    const raw = compressedBytes();
    if (entry.method === 8) {
      await pipeline(raw, createInflateRaw(), verify).catch(error => {
        // A disk or permission error from the destination stream is not a corrupt ZIP.
        if (!['Z_DATA_ERROR', 'Z_BUF_ERROR', 'Z_NEED_DICT'].includes((error as NodeJS.ErrnoException)?.code ?? '')) throw error;
        throw DAMAGED(`${entry.name} could not be decompressed`);
      });
    } else await verify(raw);
    if (written !== entry.size) throw DAMAGED(`${entry.name} has the wrong size`);
    if ((crc >>> 0) !== entry.crc) throw DAMAGED(`${entry.name} failed its checksum`);
  } catch (error) {
    await out.close().catch(() => undefined);
    if (opened) await journal.record(destination, opened, sent.digest('hex')).catch(() => undefined);
    throw error;
  }
  const digest = sent.digest('hex');
  try { await out.close(); }
  catch (error) {
    await journal.record(destination, opened, digest).catch(() => undefined);
    throw error;
  }
  await journal.record(destination, opened, digest);
}

// ------------------------------------------------------------------------------------------- finding the server

const JUNK = (name: string) => name === '__MACOSX' || name === '.DS_Store' || name === 'Thumbs.db' || name === 'desktop.ini';
const SERVER_JAR = /^(?:server|minecraft_server[._].+|(?:paper|purpur|spigot|craftbukkit|folia|pufferfish|leaves)(?:-.+)?|fabric-server-launch(?:er)?|fabric-server-mc\..+|quilt-server-launch(?:er)?|forge-.+|neoforge-.+)\.jar$/i;

class FolderReadError extends Error {}

async function entriesOf(dir: string, required = false) {
  // A missing optional cache is normal. A partial view of the selection is not:
  // silently skipping an unreadable server can make its sibling look like the only one.
  try { return (await readdir(dir, { withFileTypes: true })).filter(entry => !JUNK(entry.name)); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!required && (code === 'ENOENT' || code === 'ENOTDIR')) return [];
    throw new FolderReadError(`Couldn’t read ${path.basename(dir)}. Check the server folder and try again.`, { cause: error });
  }
}
async function isFile(file: string) { return (await lstat(file).catch(() => null))?.isFile() === true; }
async function isDir(dir: string) { const s = await lstat(dir).catch(() => null); return Boolean(s?.isDirectory() && !s.isSymbolicLink()); }

async function looksLikeServer(dir: string): Promise<boolean> {
  const entries = await entriesOf(dir, true);
  if (entries.some(e => e.isFile() && (/^(?:server\.properties|eula\.txt|user_jvm_args\.txt)$/i.test(e.name) || SERVER_JAR.test(e.name)))) return true;
  return await isDir(path.join(dir, 'libraries', 'net', 'minecraftforge')) || await isDir(path.join(dir, 'libraries', 'net', 'neoforged'));
}

async function serverFoldersIn(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await entriesOf(dir, true)) if (entry.isDirectory() && await looksLikeServer(path.join(dir, entry.name))) found.push(entry.name);
  return found;
}

/** The folder that holds the server: `dir` itself, the only server folder in it, or the one folder it wraps (a few levels at most). */
export async function findServerRoot(dir: string): Promise<string> {
  let current = dir;
  for (let depth = 0; depth < 4; depth++) {
    if (await looksLikeServer(current)) return current;
    const entries = await entriesOf(current, true);
    const servers = await serverFoldersIn(current);
    if (servers.length === 1) return path.join(current, servers[0]!);
    if (entries.length !== 1 || !entries[0]!.isDirectory()) return current;
    current = path.join(current, entries[0]!.name);
  }
  return current;
}

// ------------------------------------------------------------------------------------------- detecting the server

export type ImportedLoader = 'vanilla' | 'fabric' | 'quilt' | 'paper' | 'purpur' | 'forge' | 'neoforge';
export interface DetectedServer {
  loader: ImportedLoader;
  /** Minecraft version, or null when the files don't say. */
  gameVersion: string | null;
  /** Launch arguments after the memory flags: `-jar X nogui` or `@libraries/…/win_args.txt nogui`. */
  args: string[];
  /** Mod or plugin .jar files found. */
  mods: number;
}

const GAME_VERSION = /^\d+\.\d+(?:\.\d+)?$/;
async function jarVersion(file: string): Promise<string | null> {
  try {
    return await withFileSource(file, async source => {
      const entries = await centralDirectory(source);
      const json = entries.get('version.json');
      if (json) {
        const parsed = JSON.parse((await entryData(source, json, 1024 * 1024)).toString('utf8').replace(/^\uFEFF/, '')) as { id?: unknown };
        if (typeof parsed.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(parsed.id)) return parsed.id;
      }
      const list = entries.get('META-INF/versions.list');
      if (list) {
        const line = (await entryData(source, list, 64 * 1024)).toString('utf8').split(/\r?\n/).find(Boolean);
        const id = line?.split('\t')[1]?.replace(/-R\d.*$/, '');
        if (id && GAME_VERSION.test(id)) return id;
      }
      return null;
    });
  } catch { return null; }
}
/** Which plugin server a jar is, from its contents (people rename them, usually to server.jar). Null: something else. */
async function pluginPlatform(file: string): Promise<'paper' | 'purpur' | null> {
  return withFileSource(file, async source => {
    const entries = await centralDirectory(source), list = entries.get('META-INF/versions.list');
    const versions = list ? (await entryData(source, list, 64 * 1024)).toString('utf8') : '';
    if (/purpur/i.test(versions) || entries.has('org/purpurmc/purpur/PurpurConfig.class')) return 'purpur';
    const bukkit = /[/\\\t](?:paper|spigot|craftbukkit|folia|pufferfish|leaves)-/i.test(versions) ||
      ['META-INF/patches.list', 'patch.properties', 'patch.json', 'org/bukkit/craftbukkit/Main.class'].some(name => entries.has(name));
    return bukkit ? 'paper' as const : null;
  }).catch(() => null);
}
const versionInName = (name: string) => /(?:^|[-_.])(1\.\d+(?:\.\d+)?|[2-9]\d\.\d+(?:\.\d+)?)(?=[-_.]|\.jar$)/.exec(name)?.[1] ?? null;

async function countJars(dir: string): Promise<number> {
  return (await entriesOf(dir)).filter(e => e.isFile() && /\.jar$/i.test(e.name)).length;
}
/** Version and build numbers compared number by number: 1.9.4 < 1.20.4-496 < 1.20.4-499. */
function byVersion(a: string, b: string): number {
  const parts = (v: string) => v.split(/[^0-9]+/).filter(Boolean).map(Number);
  const x = parts(a), y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d; }
  return 0;
}
async function newestVersionFolder(dir: string): Promise<string | null> {
  const names = (await entriesOf(dir)).filter(e => e.isDirectory()).map(e => e.name);
  return names.sort(byVersion).at(-1) ?? null;
}
/** The local launch target, when the folder's start scripts agree. Never execute a script. */
async function scriptedLaunch(root: string, fileNames: string[], jars: string[]) {
  const runnable = jars.filter(name => !/installer|-shim\.jar$/i.test(name)).sort((a, b) => b.length - a.length);
  const launched = new Set<string>(), installers = new Set<string>();
  for (const script of fileNames.filter(name => /\.(?:bat|cmd|sh|ps1|command)$/i.test(name)).slice(0, 20)) {
    const file = path.join(root, script);
    if (((await lstat(file).catch(() => null))?.size ?? Infinity) > 64 * 1024) continue;
    // A backup, copy or echo command mentioning an old jar is not a launch instruction.
    // Resolve simple, local variable assignments only; never execute a script.
    const variables = new Map<string, string>();
    for (const raw of (await readFile(file, 'utf8').catch(() => '')).split(/\r?\n/)) {
      const line = raw.trim().toLowerCase();
      if (/^(?:@?(?:rem|echo)\b|::|#)/.test(line)) continue;
      const assignment = /^(?:@?set\s+|export\s+)?["']?\$?([a-z_]\w*)\s*=\s*["']?([^"']+?)["']{0,2}$/.exec(line);
      if (assignment) { variables.set(assignment[1]!, assignment[2]!); continue; }
      const arg = /(?:^|\s)-jar\s+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(line);
      if (!arg) {
        // A Forge launcher names its build via @libraries/.../{win,unix}_args.txt, not -jar.
        const command = line.replaceAll('\\', '/');
        if (!/(?:^|[\s/@"'])java(?:\.exe)?["']?\s/.test(command)) continue;
        const installer = /\s["']?@["']?(?:\.\/)?(libraries\/net\/(?:minecraftforge\/forge|neoforged\/(?:neoforge|forge))\/\d[\w.+-]*)\/(?:win|unix)_args\.txt["']?(?=\s|$)/.exec(command);
        if (installer) installers.add(installer[1]!);
        continue;
      }
      const target = (arg[1] ?? arg[2] ?? arg[3]!).replace(/%([a-z_]\w*)%|\$\{([a-z_]\w*)\}|\$([a-z_]\w*)/g,
        (token, batch, braced, shell) => variables.get(batch ?? braced ?? shell) ?? token).replace(/^\.[\\/]/, '');
      const jar = runnable.find(name => name.toLowerCase() === target);
      if (jar) launched.add(jar);
    }
  }
  return { scripted: launched.size === 1 ? [...launched][0]! : null, installer: installers.size === 1 ? [...installers][0]! : null };
}
/** The server jars of a folder, the one it runs first: what its start script names, otherwise the newest version. */
async function jarsInOrder(root: string, fileNames: string[]) {
  const found = fileNames.filter(name => /\.jar$/i.test(name));
  if (!found.length && !await isDir(path.join(root, 'libraries'))) return { jars: found, scripted: null, installer: null };
  const { scripted, installer } = await scriptedLaunch(root, fileNames, found);
  const versions = new Map<string, string>();
  for (const name of found.slice(0, 40)) versions.set(name, versionInName(name) ?? await jarVersion(path.join(root, name)) ?? '');
  const jars = found.sort((a, b) => byVersion(versions.get(b) ?? '', versions.get(a) ?? '') || byVersion(b, a));
  return { jars: scripted ? [scripted, ...jars.filter(name => name !== scripted)] : jars, scripted, installer };
}
/** NeoForge 20.4.x / 21.1.x run Minecraft 1.20.4 / 1.21.1; year-based releases (26.1.x.y) map to 26.1.x. */
function neoforgeGame(version: string): string | null {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  if (!match) return null;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  if (major >= 25) return match[3] && match[3] !== '0' ? `${major}.${minor}.${match[3]}` : `${major}.${minor}`;
  return minor === 0 ? `1.${major}` : `1.${major}.${minor}`;
}

// A mod such as paper-planes.jar or a launcher client's version.jar is not a server,
// even if the filename or the embedded Minecraft version looks like one.
async function rejectAddOn(file: string) {
  const entries = await withFileSource(file, centralDirectory).catch(() => null);
  if (!entries || entries.has('net/minecraft/bundler/Main.class') || entries.has('META-INF/versions.list')) return;
  if (entries.has('net/minecraft/client/main/Main.class')) throw new Error('This is a Minecraft client, not a dedicated server. Choose the whole server folder.');
  if (['fabric.mod.json', 'quilt.mod.json', 'META-INF/mods.toml', 'META-INF/neoforge.mods.toml', 'plugin.yml', 'paper-plugin.yml'].some(name => entries.has(name))) {
    throw new Error(`${path.basename(file)} is a mod or plugin. Add it on the Mods tab, or choose a complete server folder.`);
  }
}

// Check each component before following a launcher-supplied relative path, not only the leaf.
async function requireLaunchFile(root: string, file: string): Promise<string> {
  const parts = file.replaceAll('\\', '/').replace(/^\.\//, '').split('/');
  let current = root;
  for (const [index, part] of parts.entries()) {
    if (!part || /[<>:"|?*\x00-\x1f]|[. ]$/.test(part) || DEVICE.test(part)) throw new Error('The launcher needs a file inside the server folder.');
    current = path.join(current, part);
    const info = await lstat(current).catch(() => null);
    if (index < parts.length - 1 ? !info?.isDirectory() : !info?.isFile() || !info.size) {
      throw new Error(`The server launcher is incomplete. ${part} is missing or empty. Choose a complete server folder.`);
    }
  }
  return current;
}

/** Use the same split launcher's game file for import and Java cache checks. */
export async function configuredLauncherGame(root: string, loader: 'fabric' | 'quilt') {
  const file = path.join(root, `${loader}-server-launcher.properties`);
  const info = await lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return null; });
  if (!info) return null;
  if (!info.isFile() || info.size > 64 * 1024) throw new Error('Check the server launcher properties file.');
  const configured = readPropertyValues(await readFile(file, 'utf8'), ['serverJar']).serverJar;
  return { target: await requireLaunchFile(root, configured ?? 'server.jar'), changedAt: info.ctimeNs };
}

/** What server `root` holds, or a plain-English error saying what is missing. Read-only. `from` words the error. */
export async function detectServer(root: string, from: 'zip' | 'folder' = 'zip'): Promise<DetectedServer> {
  const detected = await detectLaunch(root, from);
  if (detected.args[0] !== '-jar') {
    await requireLaunchFile(root, detected.args[0]!.slice(1));
    return detected;
  }
  const jar = detected.args[1]!;
  await rejectAddOn(path.join(root, jar));
  // Split Fabric and Quilt launchers use the configured serverJar, not the newest old cache.
  if (!/^(fabric|quilt)-server-launch(?:er)?\.jar$/i.test(jar)) return detected;
  const game = await configuredLauncherGame(root, detected.loader === 'fabric' ? 'fabric' : 'quilt');
  const libs = detected.loader === 'fabric' ? (await fabricLaunchLibraries(root, jar))?.files : null;
  if (!game && !libs) return detected;
  for (const lib of libs ?? []) await requireLaunchFile(root, lib);
  const target = game?.target ?? await requireLaunchFile(root, 'server.jar');
  if (target.toLowerCase() === path.join(root, jar).toLowerCase() || !/\.jar$/i.test(target)) throw new Error('Check serverJar in the server launcher properties.');
  await rejectAddOn(target);
  const version = await jarVersion(target) ?? versionInName(path.basename(target));
  return { ...detected, gameVersion: version ?? (path.basename(target).toLowerCase() === 'server.jar' ? detected.gameVersion : null) };
}

async function detectLaunch(root: string, from: 'zip' | 'folder'): Promise<DetectedServer> {
  const entries = await entriesOf(root);
  const fileNames = entries.filter(e => e.isFile()).map(e => e.name);
  const has = (name: string) => fileNames.some(f => f.toLowerCase() === name.toLowerCase());
  const { jars, scripted, installer } = await jarsInOrder(root, fileNames);
  const argsFile = process.platform === 'win32' ? 'win_args.txt' : 'unix_args.txt';
  const mods = await countJars(path.join(root, 'mods')), plugins = await countJars(path.join(root, 'plugins'));
  const vanillaJar = jars.find(name => /^server\.jar$/i.test(name)) ?? jars.find(name => /^minecraft_server[._].+\.jar$/i.test(name));
  const vanillaVersion = async () => {
    if (vanillaJar) { const v = await jarVersion(path.join(root, vanillaJar)) ?? versionInName(vanillaJar); if (v) return v; }
    for (const dir of [path.join(root, '.fabric', 'server'), path.join(root, 'versions'), path.join(root, 'libraries', 'net', 'minecraft', 'server')]) {
      for (const entry of (await entriesOf(dir)).sort((a, b) => byVersion(b.name, a.name))) {
        const v = (GAME_VERSION.test(entry.name) ? entry.name : null) ?? versionInName(entry.name) ?? (/^(\d+\.\d+(?:\.\d+)?)-server\.jar$/.exec(entry.name)?.[1] ?? null);
        if (v) return v;
      }
    }
    for (const entry of await entriesOf(path.join(root, 'cache'))) { const v = /^mojang_(\d+\.\d+(?:\.\d+)?)\.jar$/i.exec(entry.name)?.[1]; if (v) return v; }
    return null;
  };

  // Forge / NeoForge 1.17+: the installer's argument files under libraries/.
  // A specific startup JAR wins over remnants of a previous installation.
  const builds = [
    ['neoforge', path.join(root, 'libraries', 'net', 'neoforged', 'neoforge'), neoforgeGame],
    ['neoforge', path.join(root, 'libraries', 'net', 'neoforged', 'forge'), (v: string) => v.split('-')[0] ?? null],
    ['forge', path.join(root, 'libraries', 'net', 'minecraftforge', 'forge'), (v: string) => v.split('-')[0] ?? null],
  ] as const;
  // Only match actual installed directories. The script never supplies a filesystem path or platform flags.
  if (!scripted && installer) for (const [loader, base, game] of builds) {
    const relative = path.relative(root, base).split(path.sep).join('/');
    if (!installer.startsWith(`${relative}/`)) continue;
    const version = (await entriesOf(base)).find(e => e.isDirectory() && `${relative}/${e.name.toLowerCase()}` === installer)?.name;
    if (version && await isFile(path.join(base, version, argsFile))) {
      return { loader, gameVersion: game(version), args: [`@${relative}/${version}/${argsFile}`, 'nogui'], mods };
    }
  }
  if (!scripted) for (const [loader, base, game] of builds) {
    const version = await newestVersionFolder(base);
    if (version && await isFile(path.join(base, version, argsFile))) {
      const relative = path.relative(root, path.join(base, version, argsFile)).split(path.sep).join('/');
      return { loader, gameVersion: game(version), args: [`@${relative}`, 'nogui'], mods };
    }
  }
  // A start script says which of several servers the folder runs.
  const pick = (match: (name: string) => boolean) => scripted ? [scripted].find(match) : jars.find(match);
  // Older Forge (1.16 and earlier): forge-<mc>-<forge>.jar runs directly.
  const legacyForge = pick(name => /^forge-\d+\.\d+(?:\.\d+)?-[\w.]+?(?:-universal)?\.jar$/i.test(name) && !/installer/i.test(name));
  if (legacyForge) return { loader: 'forge', gameVersion: versionInName(legacyForge) ?? await vanillaVersion(), args: ['-jar', legacyForge, 'nogui'], mods };

  const fabricSingle = pick(name => /^fabric-server-mc\..+\.jar$/i.test(name));
  if (fabricSingle) return { loader: 'fabric', gameVersion: /^fabric-server-mc\.(.+?)-loader\./i.exec(fabricSingle)?.[1] ?? await vanillaVersion(), args: ['-jar', fabricSingle, 'nogui'], mods };
  const fabric = pick(name => /^fabric-server-launch(?:er)?\.jar$/i.test(name));
  if (fabric) return { loader: 'fabric', gameVersion: await vanillaVersion(), args: ['-jar', fabric, 'nogui'], mods };
  const quilt = pick(name => /^quilt-server-launch(?:er)?\.jar$/i.test(name));
  if (quilt) return { loader: 'quilt', gameVersion: await vanillaVersion(), args: ['-jar', quilt, 'nogui'], mods };

  for (const loader of ['purpur', 'paper'] as const) {
    const jar = pick(name => new RegExp(`^${loader}(?:-.+)?\\.jar$`, 'i').test(name));
    if (jar) return { loader, gameVersion: await jarVersion(path.join(root, jar)) ?? versionInName(jar), args: ['-jar', jar, 'nogui'], mods: plugins };
  }
  const bukkitLike = pick(name => /^(?:spigot|craftbukkit|folia|pufferfish|leaves)(?:-.+)?\.jar$/i.test(name));
  if (bukkitLike) return { loader: 'paper', gameVersion: await jarVersion(path.join(root, bukkitLike)) ?? versionInName(bukkitLike), args: ['-jar', bukkitLike, 'nogui'], mods: plugins };

  // A server jar under any other name: the one the start script runs, the usual server.jar, or the only jar there is.
  const renamed = (scripted && await jarVersion(path.join(root, scripted)) ? scripted : undefined) ?? vanillaJar ?? (jars.length === 1 && !/installer/i.test(jars[0]!) && await jarVersion(path.join(root, jars[0]!)) ? jars[0] : undefined);
  if (renamed) {
    const platform = await pluginPlatform(path.join(root, renamed));
    if (platform) return { loader: platform, gameVersion: await jarVersion(path.join(root, renamed)) ?? versionInName(renamed) ?? await vanillaVersion(), args: ['-jar', renamed, 'nogui'], mods: plugins };
    if (renamed !== vanillaJar) return { loader: 'vanilla', gameVersion: await jarVersion(path.join(root, renamed)), args: ['-jar', renamed, 'nogui'], mods: 0 };
  }
  if (vanillaJar) return { loader: 'vanilla', gameVersion: await vanillaVersion(), args: ['-jar', vanillaJar, 'nogui'], mods: 0 };

  // Not runnable: say what the zip (or folder) holds and what is missing.
  const it = from === 'zip' ? 'This .zip' : 'This folder';
  if (has('bedrock_server.exe') || has('bedrock_server')) throw new Error(`${it} holds a Bedrock server. SeedHost runs Java Edition servers; Bedrock players can join one when you turn on “Let Bedrock players join”.`);
  if ((await serverFoldersIn(root)).length > 1) throw new Error(`${it} holds more than one server. Import one server folder at a time.`);
  const world = has('level.dat') || (await Promise.all(entries.filter(e => e.isDirectory()).map(e => isFile(path.join(root, e.name, 'level.dat'))))).some(Boolean);
  const looksServer = has('server.properties') || has('eula.txt');
  if (looksServer) throw new Error(from === 'zip' ? 'No server .jar found. Zip the whole server folder, including its .jar files and libraries folder.' : 'No server .jar found. Choose the whole server folder, including its .jar files and libraries folder.');
  if (world) throw new Error(`${it} holds a world save, not a whole server folder.`);
  if (mods || jars.length || entries.some(e => e.isDirectory() && /^mods$/i.test(e.name))) throw new Error(`${it} holds only mods. Add them on a server’s Mods tab.`);
  throw new Error(`${it} doesn’t look like a Minecraft server folder.`);
}

export type ResolvedImportTarget =
  | { kind: 'zip'; path: string; filename: string; bytes: number }
  | { kind: 'folder'; path: string; filename: string };

/**
 * Turn one picked or dropped path into a `.zip` import or a server folder import.
 * If the user picked any file inside a server folder, walk up to five parent folders.
 * Allow deep dimension or datapack paths to reach the parent of their actual world.
 */
export async function resolveImportTarget(pickedPath: string): Promise<ResolvedImportTarget> {
  const info = await lstat(pickedPath).catch(() => null);
  if (!info || info.isSymbolicLink()) throw new Error('Choose a server .zip, or any file inside a server folder.');
  if (info.isDirectory()) return { kind: 'folder', path: pickedPath, filename: path.basename(pickedPath) };
  if (!info.isFile()) throw new Error('Choose a server .zip, or any file inside a server folder.');
  if (/\.mrpack$/i.test(pickedPath)) throw new Error('For a .mrpack, use Install a modpack.');
  if (/\.zip$/i.test(pickedPath)) return { kind: 'zip', path: pickedPath, filename: path.basename(pickedPath), bytes: info.size };

  // The folder around an archive (often Downloads) is not what was picked. A server's own rotated logs still count.
  if (/\.(?:7z|rar|tar|tgz|tbz2?|txz|(?:tar\.)?(?:gz|xz|bz2|zst))$/i.test(pickedPath) && !/\.log\.gz$/i.test(pickedPath)) {
    throw new Error(`SeedHost can’t open ${path.extname(pickedPath).toLowerCase()} archives. Unpack it first, then choose the unpacked server folder (or a .zip of it).`);
  }
  let cursor = path.dirname(pickedPath);
  const startDir = cursor;
  let markerFallback: string | null = null;
  let depthLimit = 5;
  // Nested namespace paths under a world can be longer than the normal picker walk.
  // Only expand it when the expected world marker exists, never for arbitrary trees.
  const parents = cursor.split(path.sep).reverse();
  const subtree = parents.findIndex(name => /^(dimensions|datapacks)$/i.test(name));
  if (subtree >= 4 && subtree <= 10 && await isFile(path.resolve(cursor, '../'.repeat(subtree + 1), 'level.dat'))) {
    depthLimit = subtree + 2;
  }
  for (let depth = 0; depth <= depthLimit; depth++) {
    const names = (await entriesOf(cursor, true)).filter(e => e.isFile()).map(e => e.name.toLowerCase());
    // A server's settings mark its boundary even if its launcher is missing. Don't import a different parent.
    if (names.includes('server.properties')) return { kind: 'folder', path: cursor, filename: path.basename(cursor) };
    if (names.includes('eula.txt')) markerFallback ??= cursor;
    const parent = path.dirname(cursor);
    const detected = await detectServer(cursor, 'folder').catch(error => {
      if (error instanceof FolderReadError) throw error;
      return null;
    });
    if (detected) {
      // A bundled Minecraft jar can look runnable on its own but has none of the world's saves or settings.
      const leaf = path.basename(cursor).toLowerCase(), container = path.basename(parent).toLowerCase();
      const maven = GAME_VERSION.test(leaf) && container === 'server'
        && /(?:^|\/)libraries\/net\/minecraft\/server$/i.test(parent.split(path.sep).join('/'));
      let owner = leaf === 'cache' && names.some(name => /^mojang_.+\.jar$/.test(name)) ? parent
        : maven ? path.resolve(cursor, '../../../../..')
        : (container === 'versions' && GAME_VERSION.test(leaf)) || (container === '.fabric' && leaf === 'server') ? path.dirname(parent) : null;
      if (!owner && depth === 0 && !markerFallback && /\.jar$/i.test(pickedPath)) {
        for (const loader of ['fabric', 'quilt'] as const) {
          const game = await configuredLauncherGame(parent, loader).catch(() => null);
          if (!game || path.relative(game.target, pickedPath)) continue;
          const active = await detectServer(parent, 'folder').catch(() => null);
          if (active?.loader === loader && /-server-launch(?:er)?\.jar$/i.test(active.args[1] ?? '')) owner = parent;
        }
      }
      const chosen = owner && await looksLikeServer(owner) ? owner : cursor;
      return { kind: 'folder', path: chosen, filename: path.basename(chosen) };
    }
    if (!parent || parent === cursor) break;
    cursor = parent;
  }
  const chosen = markerFallback ?? startDir;
  return { kind: 'folder', path: chosen, filename: path.basename(chosen) };
}
