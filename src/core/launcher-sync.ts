/**
 * Packs that "Add to launcher" put on this PC, kept up to date with their world: mods added, removed or updated, files
 * for players, and the join address in the game's server list.
 *
 * - Every pack carries a small marker file with its own id, so an instance is found again after a launcher created it
 *   later (Modrinth App, CurseForge) or the player renamed it.
 * - Only files SeedHost put there, and that are still as SeedHost left them, are ever replaced or removed. Mods the
 *   player added, removed or turned off, and settings the player changed, stay the player's.
 * - An instance the player deleted is forgotten.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { instanceFolders, isLauncherId, launcherEnvironment, LAUNCHER_NAMES, updatePrismVersion, type LauncherId } from './launchers.js';
import { withServer } from './server-list-file.js';

export const PACK_MARKER = 'config/seedhost-pack.json';
const STATE_FILE = 'launcher-packs.json', MAX_PACKS = 200, UNFOUND_MS = 14 * 24 * 60 * 60_000;

export interface SyncedPack {
  id: string;
  serverId: string;
  launcher: LauncherId;
  instance: string;
  addedAt: number;
  /** The instance was seen on this PC at least once. */
  found: boolean;
  /** What SeedHost put in the instance, by path in the game folder → SHA-1. */
  files: Record<string, string>;
  serverName: string;
  address: string | null;
  gameVersion: string;
  loader: string;
  loaderVersion: string;
  /** What the pack was made from last time; the same again means there is nothing to do. */
  signature: string | null;
  syncedAt: number | null;
  problem: string | null;
}
/** What an instance should hold now. */
export interface WantedPack { serverName: string; address: string | null; gameVersion: string; loader: string; loaderVersion: string; files: Array<{ name: string; path: string }> }

const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;
const safeName = (name: string) => !/[\\:\x00-\x1f<>"|?*]/.test(name) && !/^(?:config\/seedhost-pack\.json|servers\.dat)$/i.test(name)
  && name.split('/').every(part => part && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part));

/** Refuse junctions anywhere between the instance and the managed file. */
async function checkedPath(folder: string, name: string): Promise<string> {
  const parts = name.split('/');
  let current = folder;
  for (let i = -1; i < parts.length; i++) {
    if (i >= 0) current = path.join(current, parts[i]!);
    const stat = await lstat(current).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
    if (stat && (stat.isSymbolicLink() || (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()))) throw new Error('A linked or unexpected launcher path was left untouched.');
  }
  return current;
}
export const markerData = (id: string) => Buffer.from(JSON.stringify({ seedhostPack: 1, id, note: 'SeedHost keeps this instance up to date with its world. Delete this file to stop that.' }, null, 2));

export async function readLauncherPacks(root: string): Promise<SyncedPack[]> {
  let raw: unknown;
  try { raw = JSON.parse(await readFile(path.join(root, STATE_FILE), 'utf8')); } catch { return []; }
  const packs = (raw as { packs?: unknown })?.packs;
  if (!Array.isArray(packs)) return [];
  return packs.filter((pack): pack is SyncedPack => Boolean(pack) && text(pack.id, 64) && text(pack.serverId, 64) && isLauncherId(pack.launcher) && text(pack.instance, 200) && Number.isFinite(pack.addedAt)
    && Boolean(pack.files) && typeof pack.files === 'object' && Object.entries(pack.files).every(([name, hash]) => safeName(name) && text(hash, 40))
    && text(pack.serverName, 200) && (pack.address === null || text(pack.address, 300)) && text(pack.gameVersion, 40) && text(pack.loader, 20) && text(pack.loaderVersion, 80)).slice(-MAX_PACKS);
}
export async function writeLauncherPacks(root: string, packs: readonly SyncedPack[]): Promise<void> {
  await mkdir(root, { recursive: true });
  const temp = path.join(root, `${STATE_FILE}.${randomUUID()}.tmp`);
  try { await writeFile(temp, JSON.stringify({ version: 1, packs: packs.slice(-MAX_PACKS) }, null, 1), { mode: 0o600 }); await rename(temp, path.join(root, STATE_FILE)); }
  finally { await rm(temp, { force: true }).catch(() => undefined); }
}

const hashes = new Map<string, string>();
/** SHA-1 of a file, remembered while its size and time stay the same; null when it isn't there. */
export async function fileHash(file: string): Promise<string | null> {
  const stat = await lstat(file).catch(() => null);
  if (!stat?.isFile()) return null;
  const key = `${file}\0${stat.ino}\0${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}`, known = hashes.get(key);
  if (known) return known;
  const hash = createHash('sha1');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  const value = hash.digest('hex');
  if (hashes.size > 5000) hashes.clear();
  hashes.set(key, value);
  return value;
}

/** The game folders on this PC that hold this pack. */
async function locate(pack: SyncedPack, host: ReturnType<typeof launcherEnvironment>): Promise<string[]> {
  const found: string[] = [];
  for (const folder of await instanceFolders(pack.launcher, host)) {
    try {
      const file = await checkedPath(folder, PACK_MARKER);
      if ((await lstat(file)).size > 4096) continue;
      const marker = JSON.parse(await readFile(file, 'utf8'));
      if (marker?.seedhostPack === 1 && marker.id === pack.id) found.push(folder);
    } catch { /* Not a readable, managed instance. */ }
  }
  return found;
}

/** Put a file in place whole: the game or launcher never sees half of it. */
async function place(source: string, target: string): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${randomUUID().slice(0, 8)}.seedhost-tmp`;
  try { await copyFile(source, temp); await rename(temp, target); } finally { await rm(temp, { force: true }).catch(() => undefined); }
}

async function syncFolder(folder: string, pack: SyncedPack, wanted: Map<string, { path: string; hash: string }>) {
  let changed = 0;
  const owned = { ...pack.files }, busy: string[] = [];
  const attempt = async (name: string, run: () => Promise<void>) => {
    try { await run(); changed++; }
    catch (error) { if (['EBUSY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) busy.push(name); else throw error; }
  };
  for (const name of new Set([...Object.keys(owned), ...wanted.keys()])) {
    if (!safeName(name)) throw new Error('Invalid managed file name.');
    await checkedPath(folder, name);
  }
  for (const [name, { path: source, hash }] of wanted) {
    const before = pack.files[name];
    if (before === hash) continue;
    let target = await checkedPath(folder, name);
    let there = await fileHash(target);
    if (there === null && name.startsWith('mods/')) {
      const off = await checkedPath(folder, name + '.disabled');
      const disabled = await fileHash(off);
      if (disabled !== null) { target = off; there = disabled; }
    }
    // A file not previously delivered by this pack stays the player's, even if its bytes match.
    if (there !== (before ?? null)) continue;
    await attempt(name, async () => { await place(source, target); owned[name] = hash; });
  }
  if (!busy.length) for (const [name, hash] of Object.entries(pack.files)) {
    if (wanted.has(name)) continue;
    const target = await checkedPath(folder, name);
    if (await fileHash(target) === hash) await attempt(name, () => rm(target));
    else if (name.startsWith('mods/') && await fileHash(await checkedPath(folder, name + '.disabled')) === hash) await attempt(name, () => rm(target + '.disabled'));
    if (!busy.includes(name)) delete owned[name];
  }
  return { changed, busy, owned };
}

export interface SyncOutcome { pack: SyncedPack; changed: boolean }
/** Bring one pack up to date. Returns null when its instance is gone and the pack should be forgotten. */
export async function syncLauncherPack(pack: SyncedPack, want: WantedPack, signature: string, host = launcherEnvironment()): Promise<SyncOutcome | null> {
  const folders = await locate(pack, host);
  if (!folders.length) {
    if (pack.found || Date.now() - pack.addedAt > UNFOUND_MS) return null;
    return { pack, changed: false }; // The launcher hasn't made it yet.
  }
  if (folders.length !== 1) return { pack: { ...pack, problem: 'Multiple copies of this pack were found. Keep the sync marker in just one.' }, changed: false };
  const versionChanged = pack.gameVersion !== want.gameVersion || pack.loader !== want.loader || pack.loaderVersion !== want.loaderVersion;
  if (versionChanged) {
    const updated = pack.launcher === 'prism' && (await Promise.all(folders.map((folder) => updatePrismVersion(path.dirname(folder), want)))).every(Boolean);
    // Mods for the new version would only stop the old version of the game from starting.
    if (!updated && (pack.gameVersion !== want.gameVersion || pack.loader !== want.loader)) {
      const problem = `The world now uses Minecraft ${want.gameVersion}. Add the pack to ${LAUNCHER_NAMES[pack.launcher]} again.`;
      return { pack: { ...pack, found: true, signature, problem }, changed: pack.problem !== problem };
    }
    // Only the loader's build differs: the instance keeps its own and works.
  }
  const wanted = new Map<string, { path: string; hash: string }>();
  for (const file of want.files) {
    if (!safeName(file.name)) continue;
    const hash = await fileHash(file.path);
    if (hash === null) throw new Error('The world’s mods changed while its launcher pack was being updated.');
    wanted.set(file.name, { path: file.path, hash });
  }
  let owned = pack.files;
  let changed = versionChanged && pack.launcher === 'prism';
  const busy = new Set<string>();
  for (const folder of folders) {
    const result = await syncFolder(folder, pack, wanted);
    owned = result.owned;
    changed ||= result.changed > 0;
    result.busy.forEach((name) => busy.add(name));
    if (want.address && (want.address !== pack.address || want.serverName !== pack.serverName)) {
      const file = await checkedPath(folder, 'servers.dat');
      if (((await lstat(file).catch(() => null))?.size ?? 0) > 8 * 1024 * 1024) throw new Error('The server list is too large.');
      const bytes = await readFile(file).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
      let next: Buffer | null = null;
      try { next = withServer(bytes, { name: want.serverName, address: want.address, oldName: pack.serverName, oldAddress: pack.address }); } catch { /* A list that can't be read stays as it is. */ }
      if (next) { const temp = `${file}.${randomUUID().slice(0, 8)}.seedhost-tmp`; try { await writeFile(temp, next); await rename(temp, file); changed = true; } finally { await rm(temp, { force: true }).catch(() => undefined); } }
    }
  }
  if (busy.size) {
    // The game is open and holds its mods: remember only what is really there, and try again later.
    const files = owned;
    const problem = 'Close the game to finish updating it.';
    return { pack: { ...pack, found: true, files, signature: null, problem }, changed: changed || pack.problem !== problem };
  }
  return { pack: { ...pack, found: true, files: owned, serverName: want.serverName, address: want.address ?? pack.address,
    gameVersion: want.gameVersion, loader: want.loader, loaderVersion: want.loaderVersion, signature, syncedAt: Date.now(), problem: null }, changed: changed || pack.problem !== null };
}
