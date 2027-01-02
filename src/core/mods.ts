import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, readdir, rm, rmdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { jarHash, matchesReceipt, ModWrites, type JarReceipt } from './mod-writes.js';
import { validateRelativePath } from './paths.js';
import { writeZip } from './zip.js';
import type { ModSource } from './mod-index.js';
import { assertModInstallComplete, beginModInstall, finishModInstall, modIndexFingerprint, syncModDirectory, syncOpenFlags } from './mod-transaction.js';

import type { ModLoader } from './modrinth.js';
import { NO_HARD_LINK_CODES } from './atomic-fs.js';

export type ModKind = 'server' | 'client';
/** Client-only mods live here inside the managed server, so they travel with snapshots but are never loaded. */
export const CLIENT_PACK_DIR = 'seedhost-client-mods';
/** What else a modpack has only for players (resource and shader packs, game settings), laid out as in their game folder. */
export const CLIENT_FILES_DIR = 'seedhost-client-files';
export interface ModEntry { name: string; size: number; source?: ModSource; fileRevision?: string }

export function serverExtensionsDirName(loader?: ModLoader | null): 'mods' | 'plugins' {
  return loader === 'paper' || loader === 'purpur' ? 'plugins' : 'mods';
}

const MAX_MOD_BYTES = 512 * 1024 ** 2;
const MAX_BATCH = 200;
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

export const isModKind = (value: unknown): value is ModKind => value === 'server' || value === 'client';

/** A single safe `.jar` filename (no separators, no Windows device names, no trailing dots or spaces). */
export function isModName(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 255 || /[\\/]/.test(value) || !/\.jar$/i.test(value)) return false;
  try { return validateRelativePath(value) === value; } catch { return false; }
}

export function modsDirectory(serverDir: string, kind: ModKind, loader?: ModLoader | null): string {
  return path.join(serverDir, kind === 'server' ? serverExtensionsDirName(loader) : CLIENT_PACK_DIR);
}

export async function ordinaryDirectory(directory: string, create: boolean): Promise<boolean> {
  try {
    const stat = await lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Refusing to use ${directory}: it is not an ordinary folder`);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (!create) return false;
    await mkdir(directory);
    return true;
  }
}

/** `.jar` files in the folder, sorted by name. Other files (configs, disabled jars) are left alone and not listed. */
export async function listMods(serverDir: string, kind: ModKind, loader?: ModLoader | null, includeRevision = false): Promise<ModEntry[]> {
  const directory = modsDirectory(serverDir, kind, loader);
  if (!await ordinaryDirectory(directory, false)) return [];
  const mods: ModEntry[] = [];
  for (const name of await readdir(directory)) {
    if (!/\.jar$/i.test(name)) continue;
    const stat = await lstat(path.join(directory, name), { bigint: true });
    if (stat.isFile()) mods.push({ name, size: Number(stat.size),
      ...(includeRevision ? { fileRevision: [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(':') } : {}) });
  }
  return mods.sort((a, b) => a.name.localeCompare(b.name));
}

async function inspectSource(source: string, name = path.basename(source)): Promise<{ name: string; size: number }> {
  if (typeof source !== 'string' || !path.isAbsolute(source)) throw new Error(`Mod paths must be absolute: ${String(source)}`);

  if (!/\.jar$/i.test(name)) throw new Error(`${name} is not a .jar file`);
  if (!isModName(name)) throw new Error(`${name} has a reserved or unsafe file name`);
  const stat = await lstat(source);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`${name} must be a regular file, not a symlink or folder`);
  if (stat.size > MAX_MOD_BYTES) throw new Error(`${name} is larger than 512 MiB`);
  const handle = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const header = Buffer.alloc(4);
    const { bytesRead } = await handle.read(header, 0, 4, 0);
    if (bytesRead !== 4 || !header.equals(ZIP_MAGIC)) throw new Error(`${name} is not a valid jar (it is not a zip archive)`);
  } finally { await handle.close(); }
  return { name, size: stat.size };
}

/**
 * Copy jars into the server's mods folder or the client pack. The whole batch is validated before anything is
 * copied; each copy goes to a temporary name and is published by hard link, so a name is never overwritten and an
 * interrupted copy never leaves a half-written `.jar` for the server to load.
 */
export async function addMods(serverDir: string, kind: ModKind, sources: string[], loader?: ModLoader | null): Promise<string[]> {
  if (!Array.isArray(sources)) throw new Error('Choose at least one .jar file');
  return addModBatch(serverDir, sources.map((source) => ({ kind, source })), undefined, loader);
}

/** Fenced transaction across both folders. Proven ordinary failures roll back; uncertainty requires explicit repair. */
export async function addModBatch(serverDir: string, items: Array<{ kind: ModKind; source: string }>, commit?: () => Promise<void>, loader?: ModLoader | null): Promise<string[]> {
  await assertModInstallComplete(serverDir);
  if (!Array.isArray(items) || !items.length) throw new Error('Choose at least one .jar file');
  if (items.length > MAX_BATCH) throw new Error(`Add at most ${MAX_BATCH} mods at a time`);
  const existing = new Set<string>();
  for (const kind of ['server', 'client'] as const) {
    const directory = modsDirectory(serverDir, kind, loader);
    if (await ordinaryDirectory(directory, false)) {
      for (const name of await readdir(directory)) existing.add(`${kind}:${name.toLowerCase()}`);
    }
  }
  const batch = new Set<string>();
  const inspected = [];
  for (const { kind, source } of items) {
    if (!isModKind(kind)) throw new Error('Mod kind must be server or client');
    const mod = await inspectSource(source);
    const key = `${kind}:${mod.name.toLowerCase()}`;
    if (existing.has(key)) throw new Error(`${mod.name} is already installed. Remove the old copy first to replace it.`);
    if (batch.has(key)) throw new Error(`${mod.name} was chosen twice`);
    batch.add(key);
    // Catalogue installs verify their own published checksums inside commit.
    // Manual additions must compare the staged bytes with the file the player chose.
    inspected.push({ source, kind, ...mod, expectedHash: commit ? undefined : await jarHash(source) });
  }
  const added: string[] = [];
  const staged: Array<{ temporary: string; destination: string; name: string; identity?: JarReceipt }> = [];
  const published: typeof staged = [];
  const created: string[] = [];
  const metadataBefore = commit ? await modIndexFingerprint(serverDir) : null;
  const transaction = await beginModInstall(serverDir, inspected.map(({ kind, name }) => ({ kind, name })));
  let complete = false;
  let commitStarted = false, commitSucceeded = false;
  let publishUncertain = false;
  try {
    for (const mod of inspected) {
      const directory = modsDirectory(serverDir, mod.kind, loader);
      if (!await ordinaryDirectory(directory, false)) { await ordinaryDirectory(directory, true); created.push(directory); }
      const temporary = path.join(directory, `.seedhost-adding-${randomUUID()}.tmp`);
      const entry: (typeof staged)[number] = { temporary, destination: path.join(directory, mod.name), name: mod.name };
      staged.push(entry);
      await copyFile(mod.source, temporary, constants.COPYFILE_EXCL);
      const stagedMod = await inspectSource(temporary, mod.name);
      if (stagedMod.size !== mod.size) throw new Error(`${mod.name} changed during the copy`);
      const handle = await open(temporary, syncOpenFlags('file'));
      let info;
      try { await handle.sync(); info = await handle.stat(); } finally { await handle.close(); }
      entry.identity = { ...info, hash: await jarHash(temporary) };
      if (mod.expectedHash && entry.identity.hash !== mod.expectedHash) throw new Error(`${mod.name} changed during the copy.`);
    }
    for (const mod of staged) {
      publishUncertain = true;
      try {
        await link(mod.temporary, mod.destination);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (!NO_HARD_LINK_CODES.has(code)) throw error;
        await copyFile(mod.temporary, mod.destination, constants.COPYFILE_EXCL);
        const copied = await open(mod.destination, syncOpenFlags('file'));
        try { await copied.sync(); mod.identity = { ...await copied.stat(), hash: mod.identity!.hash }; } finally { await copied.close(); }
        if (!await matchesReceipt(mod.destination, mod.identity)) throw new Error(`${mod.name} failed copy verification. Check Mods before retrying.`);
      }
      published.push(mod);
      publishUncertain = false;
      added.push(mod.name);
    }
    for (const directory of new Set(staged.map((mod) => path.dirname(mod.destination)))) await syncModDirectory(directory);
    commitStarted = !!commit;
    await commit?.();
    commitSucceeded = !!commit;
    await syncModDirectory(serverDir);
    complete = true;
  } catch (error) {
    // A callback may have renamed its index and THEN failed. Never delete jars on an uncertain commit.
    if (commitSucceeded || publishUncertain) throw error;
    if (commitStarted) {
      let metadataAfter;
      try { metadataAfter = await modIndexFingerprint(serverDir); }
      catch (verificationError) { throw new AggregateError([error, verificationError], 'Mod install failed; explicit repair is required'); }
      if (metadataAfter !== metadataBefore) throw error;
    }
    const check = async (mod: (typeof published)[number]) => {
      if (!mod.identity || !await matchesReceipt(mod.destination, mod.identity)) {
        throw new AggregateError([error], 'Mod install rollback ownership is uncertain; explicit repair is required');
      }
    };
    // Check the whole batch first, then guard each unlink against intervening edits.
    if (published.length > 1) for (const mod of published) await check(mod);
    for (const mod of published.reverse()) { await check(mod); await rm(mod.destination); }
    for (const directory of new Set(published.map((mod) => path.dirname(mod.destination)))) await syncModDirectory(directory);
    complete = true;
    throw error;
  } finally {
    for (const mod of staged) await rm(mod.temporary, { force: true });
    for (const directory of new Set(staged.map((mod) => path.dirname(mod.temporary)))) await syncModDirectory(directory);
    for (const directory of created) {
      if (!(await readdir(directory)).length) await rmdir(directory);
    }
    await syncModDirectory(serverDir);
    if (complete) await finishModInstall(serverDir, transaction);
  }
  const writes = ModWrites.current.getStore();
  if (writes) for (const mod of published) if (mod.identity) writes.jars.set(mod.destination, mod.identity);
  return added;
}

export async function removeMod(serverDir: string, kind: ModKind, name: string, loader?: ModLoader | null, beforeRemove?: () => Promise<void>): Promise<void> {
  if (!isModKind(kind) || !isModName(name)) throw new Error('Unsafe mod name');
  if (!(await listMods(serverDir, kind, loader)).some((mod) => mod.name === name)) throw new Error(`${name} is not installed`);
  if (beforeRemove) await beforeRemove();
  const file = path.join(modsDirectory(serverDir, kind, loader), name);
  await rm(file);
  ModWrites.current.getStore()?.jars.set(file, null);
}

/** What the pack's README tells players; anything unknown is worded around. */
export interface ClientPackInfo { name?: string; gameVersion?: string | null; loader?: string | null; loaderVersion?: string | null; address?: string | null }
const LOADER_TITLES: Record<string, string> = { fabric: 'Fabric', quilt: 'Quilt', forge: 'Forge', neoforge: 'NeoForge' };
const oneLine = (value: string) => value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200);

// Leave vanilla controls, accessibility, FOV and their backups to each player.
// Iris presets live under shaderpacks/ and config/, not in these root files.
// A supplied servers.dat is merged separately; its backups and Essential's
// live copy must never be shipped or managed as ordinary pack files.
export const playerSettings = (name: string) =>
  /^(?:options(?:of|shaders)?\.txt|servers\.essential\.dat)(?:[._~-][^/\\]*)?[. ]*$/i.test(name) ||
  /^servers\.dat[._~-][^/\\]*$/i.test(name);

/** Files for players that aren't mods, with their path in a game folder. */
export async function clientFiles(serverDir: string): Promise<Array<{ name: string; path: string }>> {
  const root = path.join(serverDir, CLIENT_FILES_DIR), found: Array<{ name: string; path: string }> = [];
  const walk = async (relative: string): Promise<void> => {
    const entries = await readdir(path.join(root, relative), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (!relative && error.code === 'ENOENT') return [];
      throw new Error('Couldn’t read all client files. Check the folder and try again.', { cause: error });
    });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (playerSettings(name)) continue;
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile()) {
        if (found.length >= 5000) throw new Error('Too many client files. Keep at most 5,000 and try again.');
        found.push({ name, path: path.join(root, ...name.split('/')) });
      }
    }
  };
  await walk('');
  return found;
}

const readmeFor = (info: ClientPackInfo, extras: boolean) => {
  const loader = info.loader ? `${LOADER_TITLES[info.loader] ?? info.loader}${info.loaderVersion ? ' ' + info.loaderVersion : ''}` : null;
  const title = info.name ? `Client mods for ${oneLine(info.name)}` : 'Client mods for this server';
  return `${title}
${'='.repeat(title.length)}

1. ${info.gameVersion || loader ? `Install ${[info.gameVersion ? `Minecraft ${info.gameVersion}` : null, loader].filter(Boolean).join(' with ')}. The server uses exactly this.` : 'Install the same mod loader (Fabric, Forge, NeoForge...) and Minecraft version the server uses.'}
2. Copy every .jar from the "mods" folder in this zip into your game's mods folder:
     Windows: %APPDATA%\\.minecraft\\mods
     macOS:   ~/Library/Application Support/minecraft/mods
     Linux:   ~/.minecraft/mods
   (Launchers such as Prism or CurseForge use the instance's own mods folder instead.)
${extras ? `   Copy the other folders and files in this zip (resource packs, shaders, settings) next to that mods folder.\n` : ''}3. Start the game and join the server ${info.address ? `at this address: ${oneLine(info.address)}` : 'using the address your host shared'}.

Want to take turns hosting this world too?
Get SeedHost (free & open-source): https://seedhost.org/join

Only install mods from people you trust: mods run code on your computer.
Exported by SeedHost (https://seedhost.org).
`;
};

export const SEEDGEN_FILE = /^Distant[ ._+-]*Horizons[ ._+-]*SeedGen/i;
const SHADER_LOADER_FILE = /^(?:iris|oculus)[-_]/i;
/**
 * The mods players are sent. SeedGen works far terrain out on the server, and players get it from there without having
 * SeedGen. Its own drawing code crashes the player's game with a shader on (0.9.1, Distant Horizons 3.3.4 and Iris
 * 1.11.7, measured in singleplayer), so a pack that can run shaders goes out without it.
 */
export function playerMods<T extends { name: string }>(mods: readonly T[]): T[] {
  return mods.some((mod) => SHADER_LOADER_FILE.test(mod.name)) ? mods.filter((mod) => !SEEDGEN_FILE.test(mod.name)) : [...mods];
}

/** Zip the client pack (plus install instructions) for players. The destination must be outside the server folder. */
export async function exportClientPack(serverDir: string, destination: string, info: ClientPackInfo = {}): Promise<{ mods: number; bytes: number }> {
  if (typeof destination !== 'string' || !path.isAbsolute(destination) || !/\.zip$/i.test(destination)) {
    throw new Error('Choose an absolute destination ending in .zip');
  }
  const server = path.resolve(serverDir), target = path.resolve(destination);
  const relative = path.relative(server, target);
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
    throw new Error('Save the client pack outside the server folder, or it would be copied into every snapshot');
  }
  const mods = playerMods(await listMods(serverDir, 'client'));
  const extras = await clientFiles(serverDir);
  if (!mods.length && !extras.length) throw new Error('There are no client mods to export. Add some to the client pack first.');
  const directory = modsDirectory(serverDir, 'client');
  const { bytes } = await writeZip(target, [
    { name: 'README.txt', data: Buffer.from(readmeFor(info, extras.length > 0).replace(/\n/g, '\r\n')) },
    ...mods.map((mod) => ({ name: `mods/${mod.name}`, file: path.join(directory, mod.name) })),
    ...extras.map((extra) => ({ name: extra.name, file: extra.path })),
  ]);
  return { mods: mods.length, bytes };
}
