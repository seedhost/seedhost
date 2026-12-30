import { constants, createReadStream, type BigIntStats } from 'node:fs';
import { copyFile, link, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { ModWrites, matchesReceipt, type JarReceipt } from './mod-writes.js';
import { NO_HARD_LINK_CODES, renameRetryingWindowsLock } from './atomic-fs.js';
import { assertModInstallComplete } from './mod-transaction.js';
import { addMods, CLIENT_PACK_DIR, modsDirectory } from './mods.js';
import { MOD_INDEX_FILE, readModIndex, writeModIndex } from './mod-index.js';
import { fabricLauncherClassPath } from './fabric-loader.js';
import { detectModTarget, type ModLoader, type ModTarget } from './modrinth.js';

/**
 * File-level safety for mod changes: a copy of "the mods that last started" kept inside the world (so it travels
 * with group worlds), an exact undo, and the in-place Fabric Loader swap. Last-working copies are independent of the live folders.
 */

export const LAST_WORKING_DIR = 'seedhost-last-working';
const MANIFEST = 'manifest.json';
const LAUNCHER = 'fabric-server-launch.jar';

export interface ModSetManifest {
  version: 1;
  /** Cheap identity of the set: names and sizes of every mod and loader file. */
  fingerprint: string;
  /** Omitted by older copies. Identifies the actual bytes, not just the names and sizes. */
  contentHash?: string;
  savedAt: number;
  server: string[];
  client: string[];
  loaderFiles: string[];
}

// A folder rename (publishing the staged Undo set) keeps the file identity. Never key
// reuse on size/mtime alone, or trust a filesystem that supplies no inode.
function identity(info: BigIntStats, file: string) {
  return [info.dev, info.ino || file, info.size, info.mtimeNs, info.ctimeNs].join(':');
}

async function jars(directory: string, stamps?: Map<string, string>): Promise<Array<{ name: string; size: number }>> {
  const st = await lstat(directory).catch(() => null);
  if (!st?.isDirectory() || st.isSymbolicLink()) return [];
  const out: Array<{ name: string; size: number }> = [];
  for (const name of (await readdir(directory)).sort()) {
    if (!/\.jar$/i.test(name)) continue;
    const file = path.join(directory, name);
    const entry = await lstat(file, { bigint: true }).catch(() => null);
    if (entry?.isFile() && !entry.isSymbolicLink()) {
      out.push({ name, size: Number(entry.size) });
      stamps?.set(file, identity(entry, file));
    }
  }
  return out;
}

/** The loader files SeedHost manages (its own Fabric launcher + its libraries), relative to the server. */
async function loaderFiles(serverDir: string): Promise<string[]> {
  const classPath = await fabricLauncherClassPath(serverDir);
  return classPath ? [LAUNCHER, ...classPath] : [];
}

async function sizeOf(file: string): Promise<number | null> {
  const st = await lstat(file).catch(() => null);
  return st?.isFile() && !st.isSymbolicLink() ? st.size : null;
}

export async function modSetFingerprint(serverDir: string, loader: ModLoader | null, stamps?: Map<string, string>): Promise<string> {
  const server = await jars(modsDirectory(serverDir, 'server', loader), stamps);
  const client = await jars(modsDirectory(serverDir, 'client', loader), stamps);
  const loaderParts: string[] = [];
  for (const file of await loaderFiles(serverDir)) loaderParts.push(`${file}:${await sizeOf(path.join(serverDir, ...file.split('/')))}`);
  return JSON.stringify([server.map((m) => `${m.name}:${m.size}`), client.map((m) => `${m.name}:${m.size}`), loaderParts]);
}

// Only unchanged polls and the decision to keep an existing backup use this cache.
// Capture and restore always verify actual bytes.
const digests = new Map<string, string>();
async function digest(file: string, cached = false, previous?: string): Promise<string> {
  const stamp = async () => {
    const info = await lstat(file, { bigint: true });
    if (!info.isFile()) throw new Error('A mod file is missing or changed.');
    return identity(info, file);
  };
  const prior = previous ?? await stamp();
  const old = cached && digests.get(prior);
  if (old) return old;
  const stream = createHash('sha256');
  for await (const chunk of createReadStream(file)) stream.update(chunk as Buffer);
  if (prior !== await stamp()) throw new Error('The mod changed while it was being checked.');
  const hash = stream.digest('hex');
  if (digests.size >= 4096) digests.clear();
  digests.set(prior, hash);
  return hash;
}

async function modContents(dir: string, manifest: ModSetManifest, loader: ModLoader | null, captured: boolean, cached = false, stamps?: Map<string, string>) {
  const checks = createHash('sha256');
  for (const kind of ['server', 'client', 'loader'] as const) {
    const root = captured ? path.join(dir, kind) : kind === 'loader' ? dir : modsDirectory(dir, kind, loader);
    for (const name of kind === 'loader' ? manifest.loaderFiles : manifest[kind]) {
      const file = path.join(root, name);
      checks.update(JSON.stringify([kind, name, await digest(file, cached, stamps?.get(file))]));
    }
  }
  return checks.digest('hex');
}

async function fileStamp(file: string): Promise<string | null> {
  const stat = await lstat(file, { bigint: true }).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (stat && !stat.isFile()) throw new Error(`${path.basename(file)} is not an ordinary file.`);
  return stat ? identity(stat, file) : null;
}

/** Temporary rollback stashes can link files we are about to unlink. A lasting Undo copy
 * must be independent: a player or launcher can write new bytes to the original in place. */
export async function captureModSet(serverDir: string, dest: string, loader: ModLoader | null, lasting = false): Promise<ModSetManifest> {
  const capture = async (from: string, to: string) => {
    await mkdir(path.dirname(to), { recursive: true });
    if (!lasting) {
      try { await link(from, to); return; } catch { /* separate volumes */ }
    }
    await copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    if (!lasting && await digest(from) !== await digest(to)) throw new Error('Could not verify the rollback copy. Check disk space and try again.');
  };
  await mkdir(dest, { recursive: true });
  const server = await jars(modsDirectory(serverDir, 'server', loader));
  const client = await jars(modsDirectory(serverDir, 'client', loader));
  for (const mod of server) await capture(path.join(modsDirectory(serverDir, 'server', loader), mod.name), path.join(dest, 'server', mod.name));
  for (const mod of client) await capture(path.join(modsDirectory(serverDir, 'client', loader), mod.name), path.join(dest, 'client', mod.name));
  const files = await loaderFiles(serverDir);
  for (const file of files) await capture(path.join(serverDir, ...file.split('/')), path.join(dest, 'loader', ...file.split('/')));
  const index = await readFile(path.join(serverDir, MOD_INDEX_FILE)).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (index) await writeFile(path.join(dest, MOD_INDEX_FILE), index);
  const manifest: ModSetManifest = { version: 1, fingerprint: await modSetFingerprint(serverDir, loader), savedAt: Date.now(), server: server.map((m) => m.name), client: client.map((m) => m.name), loaderFiles: files };
  if (lasting) {
    manifest.contentHash = await modContents(dest, manifest, loader, true);
    if (manifest.contentHash !== await modContents(serverDir, manifest, loader, false)) throw new Error('The mod files changed during the copy.');
  }
  const text = JSON.stringify(manifest);
  await writeFile(path.join(dest, MANIFEST), text);
  if (await readFile(path.join(dest, MANIFEST), 'utf8') !== text) throw new Error('Could not verify the saved mod list. Check disk space and try again.');
  return manifest;
}

export async function readModSetManifest(dir: string): Promise<ModSetManifest | null> {
  try {
    const value = JSON.parse(await readFile(path.join(dir, MANIFEST), 'utf8')) as ModSetManifest;
    if (value?.version !== 1 || typeof value.fingerprint !== 'string' || !Array.isArray(value.server) || !Array.isArray(value.client) || !Array.isArray(value.loaderFiles)) return null;
    if (value.contentHash !== undefined && (typeof value.contentHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.contentHash))) return null;
    const safe = (name: unknown) => typeof name === 'string' && /^[^\\/:*?"<>|\0]{1,255}$/.test(name) && name !== '.' && name !== '..';
    if (![...value.server, ...value.client].every(safe)) return null;
    if (!value.loaderFiles.every((file) => file === LAUNCHER || /^libraries\/lib-\d{1,3}\.jar$/.test(file))) return null;
    return value;
  } catch { return null; }
}

async function savedIndex(dir: string) {
  const file = path.join(dir, MOD_INDEX_FILE);
  const info = await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (!info) return null; // Legacy sets can predate the index.
  if (!info.isFile()) throw new Error('The saved mod list is not an ordinary file.');
  return readModIndex(dir);
}

/** Revert only files written by this attempt. An unrelated file added or edited while
 * downloading stays put. An occupied rollback target leaves the recovery set intact. */
export async function rollbackModChange(serverDir: string, from: string, loader: ModLoader, writes: ModWrites): Promise<void> {
  await assertModInstallComplete(serverDir);
  const manifest = await readModSetManifest(from);
  if (!manifest) throw new Error('The previous mods could not be read.');
  const indexFile = path.join(serverDir, MOD_INDEX_FILE);
  const checkIndex = async () => {
    const written = writes.indexes.get(indexFile);
    if (written !== undefined && await readFile(indexFile, 'utf8') !== written) throw new Error('The mod list changed.');
  };
  await checkIndex();
  const previous = new Map<string, string>();
  for (const kind of ['server', 'client'] as const) {
    for (const name of manifest[kind]) previous.set(path.join(modsDirectory(serverDir, kind, loader), name), path.join(from, kind, name));
  }
  for (const name of manifest.loaderFiles) previous.set(path.join(serverDir, name), path.join(from, 'loader', name));
  // Check the whole set before changing anything, then check each target again.
  for (const file of writes.jars.keys()) {
    await writes.checkJar(file);
    const saved = previous.get(file);
    if (saved && await sizeOf(saved) === null) throw new Error('A previous mod is missing.');
  }
  for (const file of writes.jars.keys()) {
    const saved = previous.get(file);
    if (!saved) {
      if (await writes.checkJar(file)) await rm(file);
      continue;
    }
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      const expected = await digest(saved);
      await copyFile(saved, temp, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      if (await digest(temp) !== expected) throw new Error('The rollback copy failed verification.');
      if (writes.jars.get(file)) {
        await renameRetryingWindowsLock(temp, file, async () => { await writes.checkJar(file); });
      } else {
        // A missing target may reappear even after our check. Never use a replacing
        // rename here, including on drives which do not support hard links.
        try { await link(temp, file); }
        catch (error) {
          if (!NO_HARD_LINK_CODES.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
          await copyFile(temp, file, constants.COPYFILE_EXCL);
          if (await digest(file) !== expected) throw new Error('The rollback copy failed verification.');
        }
      }
    } finally { await rm(temp, { force: true }).catch(() => undefined); }
  }
  if (writes.indexes.has(indexFile)) {
    const saved = await readFile(path.join(from, MOD_INDEX_FILE), 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    await checkIndex();
    if (saved !== null) await writeModIndex(serverDir, JSON.parse(saved), checkIndex);
    else await rm(indexFile);
  }
}

/**
 * Put a captured set back exactly: the mods folders end up holding precisely the captured jars, and the mod list
 * and SeedHost's Fabric loader files are the captured ones. Other files (configs, worlds) are not touched.
 */
export async function restoreModSet(serverDir: string, from: string, loader: ModLoader | null): Promise<ModSetManifest> {
  const manifest = await readModSetManifest(from);
  if (!manifest) throw new Error('The saved copy of the mods that last worked is missing or damaged');
  const index = await savedIndex(from).catch(cause => {
    throw new Error('The saved mod list is damaged. Restore a backup instead.', { cause });
  });
  const indexFile = path.join(serverDir, MOD_INDEX_FILE), reviewed = await fileStamp(indexFile);
  const checkIndex = async () => {
    if (await fileStamp(indexFile) !== reviewed) throw new Error('The mod list changed during Undo. Check Mods and try again.');
  };
  const stage = path.join(serverDir, `.seedhost-working-${randomUUID()}.tmp`);
  const files = new Map<string, string>();
  const remove: string[] = [];
  for (const kind of ['server', 'client', 'loader'] as const) {
    if (kind === 'loader' && !manifest.loaderFiles.length) continue;
    const dir = kind === 'loader' ? serverDir : modsDirectory(serverDir, kind, loader);
    const names = kind === 'loader' ? manifest.loaderFiles : manifest[kind];
    const keep = new Set(names.map(name => name.toLowerCase()));
    const current = kind === 'loader' ? await loaderFiles(serverDir) : (await jars(dir)).map(mod => mod.name);
    for (const name of current) if (!keep.has(name.toLowerCase())) remove.push(path.join(dir, name));
    for (const name of names) files.set(path.join(dir, name), path.join(kind, name));
  }
  const originals = new Map<string, string | null>();
  for (const file of [...files.keys(), ...remove]) originals.set(file, await fileStamp(file));
  const checkFile = async (file: string) => {
    if (await fileStamp(file) !== originals.get(file)) throw new Error(`${path.basename(file)} changed during Undo. Check Mods and try again.`);
  };
  // A short copy of the last client file must not leave the server half restored.
  const expected = manifest.contentHash ?? await modContents(from, manifest, loader, true);
  await mkdir(stage);
  try {
    for (const rel of files.values()) {
      const temp = path.join(stage, rel);
      await mkdir(path.dirname(temp), { recursive: true });
      await copyFile(path.join(from, rel), temp, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    }
    if (await modContents(stage, manifest, loader, true) !== expected) throw new Error('The saved mods changed or were damaged. Restore a backup instead.');
    await checkIndex();
    if (index?.target && await otherTarget(serverDir, index.target, await targetOf(serverDir), loader)) {
      throw new Error('The Minecraft version or loader changed. Check Mods and try again.');
    }
    for (const file of originals.keys()) await checkFile(file);
    for (const [file, rel] of files) {
      await mkdir(path.dirname(file), { recursive: true });
      await renameRetryingWindowsLock(path.join(stage, rel), file, () => checkFile(file));
    }
    for (const file of remove) { await checkFile(file); await rm(file); }
    if (index) await writeModIndex(serverDir, index, checkIndex);
  } finally { await rm(stage, { recursive: true, force: true }).catch(() => undefined); }
  return manifest;
}

/** Remember the current set as "the mods that last worked", inside the world. Skips when it is already saved. */
export async function rememberWorkingMods(serverDir: string, loader: ModLoader | null): Promise<boolean> {
  const dir = path.join(serverDir, LAST_WORKING_DIR);
  const stamps = new Map<string, string>();
  const fingerprint = await modSetFingerprint(serverDir, loader, stamps);
  const prior = await readModSetManifest(dir);
  const currentIndex = JSON.stringify(await savedIndex(serverDir));
  if (prior?.fingerprint === fingerprint && prior.contentHash &&
      JSON.stringify(await savedIndex(dir).catch(() => undefined)) === currentIndex &&
      prior.contentHash === await modContents(serverDir, prior, loader, false, true, stamps) &&
      prior.contentHash === await modContents(dir, prior, loader, true, true).catch(() => null)) return false;
  const staging = path.join(serverDir, `${LAST_WORKING_DIR}.${randomUUID()}.tmp`);
  const old = path.join(serverDir, `${LAST_WORKING_DIR}.${randomUUID()}.old`);
  // Directory renames can take effect before their acknowledgement is lost.
  const move = async (from: string, to: string) => {
    const before = await lstat(from, { bigint: true });
    try { await renameRetryingWindowsLock(from, to); }
    catch (error) {
      const after = await lstat(to, { bigint: true }).catch(() => null);
      if (!before.ino || !after?.isDirectory() || before.dev !== after.dev || before.ino !== after.ino) throw error;
    }
  };
  try {
    const captured = await captureModSet(serverDir, staging, loader, true);
    if (captured.fingerprint !== fingerprint || JSON.stringify(await savedIndex(staging)) !== currentIndex ||
        JSON.stringify(await savedIndex(serverDir)) !== currentIndex) {
      throw new Error('The mod list changed while saving the working set.');
    }
    const priorDir = await lstat(dir).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    if (priorDir) await move(dir, old);
    try { await move(staging, dir); }
    catch (error) {
      if (priorDir) {
        try { await move(old, dir); }
        catch { throw new Error(`The previous working copy could not be put back. Check ${path.basename(old)}.`, { cause: error }); }
      }
      throw error;
    }
    if (priorDir) await rm(old, { recursive: true, force: true }).catch(() => undefined);
  } finally { await rm(staging, { recursive: true, force: true }).catch(() => undefined); }
  return true;
}

/** Cheap status checks use the layout when a server has lost its explicit target. */
async function targetOf(dir: string): Promise<{ gameVersion: string; loader: ModLoader; mods: string } | null> {
  try {
    const saved = JSON.parse(await readFile(path.join(dir, MOD_INDEX_FILE), 'utf8'));
    const target = saved?.target;
    return typeof target?.gameVersion === 'string' && target.gameVersion
      ? { gameVersion: target.gameVersion, loader: target.loader, mods: JSON.stringify(saved.mods) } : null;
  } catch { return null; }
}

async function otherTarget(serverDir: string, saved: ModTarget, current: ModTarget | null, loader: ModLoader | null) {
  const target = current ?? await detectModTarget(serverDir);
  return (loader !== null && saved.loader !== loader) || (target.loader !== null && target.loader !== saved.loader) ||
    (target.gameVersion !== null && target.gameVersion !== saved.gameVersion);
}

/** Undo is offered when a set that started is saved and the mods differ from it now. `madeFor`: it belongs to another version. */
export async function workingModsUndo(serverDir: string, loader: ModLoader | null): Promise<{ available: boolean; savedAt: number | null; server: string[]; madeFor?: string }> {
  const manifest = await readModSetManifest(path.join(serverDir, LAST_WORKING_DIR));
  if (!manifest) return { available: false, savedAt: null, server: [] };
  const saved = await targetOf(path.join(serverDir, LAST_WORKING_DIR)), current = await targetOf(serverDir);
  if (saved && await otherTarget(serverDir, saved, current, loader)) return { available: false, savedAt: null, server: [], madeFor: saved.gameVersion };
  const stamps = new Map<string, string>();
  const different = Boolean(saved && saved.mods !== current?.mods) || manifest.fingerprint !== await modSetFingerprint(serverDir, loader, stamps) ||
    (!!manifest.contentHash && manifest.contentHash !== await modContents(serverDir, manifest, loader, false, true, stamps));
  return { available: different, savedAt: manifest.savedAt, server: manifest.server };
}

/** Capture the existing target before waiting for an automatic loader download. */
export async function reviewFabricLoader(serverDir: string) {
  const index = await fileStamp(path.join(serverDir, MOD_INDEX_FILE));
  const files = new Map<string, string | null>();
  for (const name of [...(await fabricLauncherClassPath(serverDir) ?? []), LAUNCHER]) {
    const live = path.join(serverDir, name);
    files.set(live, await fileStamp(live));
  }
  return { index, files };
}

/** Swap a freshly downloaded Fabric Loader (launcher + libraries/lib-N.jar) into an existing server. */
export async function applyFabricLoaderFiles(serverDir: string, sourceDir: string, review?: Awaited<ReturnType<typeof reviewFabricLoader>>): Promise<void> {
  const { index, files } = review ?? await reviewFabricLoader(serverDir);
  const next = await fabricLauncherClassPath(sourceDir);
  if (!next) throw new Error('The downloaded Fabric Loader has an unexpected layout');
  for (const file of next) if (await sizeOf(path.join(sourceDir, ...file.split('/'))) === null) throw new Error('The downloaded Fabric Loader is incomplete');
  if (await sizeOf(path.join(sourceDir, LAUNCHER)) === null) throw new Error('The downloaded Fabric Loader is incomplete');
  const runId = randomUUID();
  await mkdir(path.join(serverDir, 'libraries'), { recursive: true });
  const original = new Map(files);
  for (const name of next) {
    const live = path.join(serverDir, name);
    if (!original.has(live)) original.set(live, null); // Never replace an unmanaged library.
  }
  const check = async (file: string, expected: string | null) => {
    if (await fileStamp(file) !== expected) throw new Error(`${path.basename(file)} changed during the loader update.`);
  };
  const staged = new Map<string, JarReceipt>();
  const backups = new Map<string, string>();
  const placed = new Set<string>();
  const temp = (live: string) => `${live}.${runId}.tmp`;
  try {
    for (const name of [...next, LAUNCHER]) {
      const source = path.join(sourceDir, name), live = path.join(serverDir, name);
      const hash = await digest(source);
      await copyFile(source, temp(live), constants.COPYFILE_EXCL);
      if (await digest(temp(live)) !== hash) throw new Error(`${name} failed loader copy verification.`);
      staged.set(live, { ...await lstat(temp(live)), hash });
    }
    for (const [live, stamp] of original) await check(live, stamp);
    await check(path.join(serverDir, MOD_INDEX_FILE), index);
    try {
      for (const [live, stamp] of original) if (stamp) {
        const backup = `${live}.${runId}.bak`;
        // The rename can take effect even if its acknowledgement is lost.
        backups.set(live, backup);
        await renameRetryingWindowsLock(live, backup, () => check(live, stamp));
      }
      for (const live of staged.keys()) {
        placed.add(live);
        await renameRetryingWindowsLock(temp(live), live, () => check(live, null));
      }
      // A subsequent preflight refusal may happen much later. A directory-wide
      // permission to restore the loader would also overwrite later player edits.
      const writes = ModWrites.current.getStore();
      if (writes) for (const live of original.keys()) writes.jars.set(live, staged.get(live) ?? null);
    } catch (error) {
      for (const live of placed) {
        if (await matchesReceipt(live, staged.get(live)!).catch(() => false)) await rm(live, { force: true }).catch(() => undefined);
      }
      for (const [live, backup] of backups) {
        await renameRetryingWindowsLock(backup, live, () => check(live, null)).catch(() => undefined);
      }
      throw error;
    }
    for (const backup of backups.values()) await rm(backup, { force: true }).catch(() => undefined);
  } finally {
    for (const live of original.keys()) await rm(temp(live), { force: true }).catch(() => undefined);
  }
}

/** Move a server mod to the players' mods (and its mod-list entry with it). */
export async function moveModToClient(serverDir: string, name: string, loader: ModLoader | null): Promise<void> {
  const from = path.join(modsDirectory(serverDir, 'server', loader), name);
  const clientDir = path.join(serverDir, CLIENT_PACK_DIR);
  await mkdir(clientDir, { recursive: true });
  const to = path.join(clientDir, name);
  const writes = ModWrites.current.getStore();
  const original = await digest(from);
  // Use the same exclusive, staged and verified publication as a manual client add.
  if (await sizeOf(to) === null) await addMods(serverDir, 'client', [from], loader);
  if (await digest(to) !== original || await digest(from) !== original) {
    throw new Error(`A different ${name} was found. Check both copies before starting.`);
  }
  await rm(from);
  writes?.jars.set(from, null);
  const index = await readModIndex(serverDir);
  const already = index.mods.some((mod) => mod.kind === 'client' && mod.name === name);
  const mods = index.mods.flatMap((mod) => mod.kind === 'server' && mod.name === name ? (already ? [] : [{ ...mod, kind: 'client' as const }]) : [mod]);
  if (JSON.stringify(mods) !== JSON.stringify(index.mods)) await writeModIndex(serverDir, { ...index, mods });
}

/** Delete a server mod jar and its mod-list entry. */
export async function deleteServerMod(serverDir: string, name: string, loader: ModLoader | null): Promise<void> {
  const file = path.join(modsDirectory(serverDir, 'server', loader), name);
  await rm(file, { force: true });
  ModWrites.current.getStore()?.jars.set(file, null);
  const index = await readModIndex(serverDir);
  const mods = index.mods.filter((mod) => !(mod.kind === 'server' && mod.name === name));
  if (mods.length !== index.mods.length) await writeModIndex(serverDir, { ...index, mods });
}
