import { copyFile, lstat, mkdir, open, readdir, readFile, rm } from 'node:fs/promises';
import { constants, type BigIntStats, type Stats } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { hasFabricDescriptor } from './fabric-loader.js';
import { rangeSatisfies, readServerMods } from './mod-preflight.js';

/**
 * A singleplayer world the SeedHost mod hands over from inside Minecraft.
 *
 * The mod saves and closes the world, writes `<app data>/SeedHost/world-handoff/<id>.json`, then opens
 * `seedhost://import-world?id=<id>`. The link carries only the id: any web page can open a `seedhost://` link, so a
 * path in the link would let a page point the app at a folder (or a network share) of its choosing. Only a program
 * already running as this user can write the request file.
 */
export const HANDOFF_FOLDER = 'world-handoff';
const HANDOFF_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MAX_REQUEST_BYTES = 512 * 1024;
const MAX_AGE_MS = 24 * 60 * 60_000;
const MAX_MODS = 1000;
const MAX_MOD_BYTES = 512 * 1024 ** 2;
const GAME_VERSION = /^\d{1,2}\.\d{1,2}(?:\.\d{1,2})?$/;
const STALE = 'This world is no longer waiting. In Minecraft, press the SeedHost button again.';

export interface WorldHandoff {
  id: string;
  /** The save folder on this PC. Only ever read. */
  worldDir: string;
  worldName: string;
  gameVersion: string;
  loader: 'fabric';
  /** Mod .jar files the game had loaded. */
  mods: string[];
  /** Local only: included in the desktop's preview stamp, never trusted from the link or request JSON. */
  modRevisions?: (string | null)[];
  /** Local preview only; never supplied by the requesting mod. */
  playerRevision?: string;
  gameMode: 'survival' | 'creative' | 'adventure' | 'spectator' | null;
  difficulty: 'peaceful' | 'easy' | 'normal' | 'hard' | null;
  hardcore: boolean;
}

/** The request id in a `seedhost://import-world?id=…` link, or null. Anything else in the link is ignored. */
export function parseWorldHandoffLink(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || raw.length > 512) return null;
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return null; }
  if (url.protocol.toLowerCase() !== 'seedhost:' || url.hostname.toLowerCase() !== 'import-world') return null;
  const [id, ...other] = url.searchParams.getAll('id').map(value => value.toLowerCase());
  return id && HANDOFF_ID.test(id) && other.every(value => value === id) ? id : null;
}

/** An absolute path on a local drive: no network share, device path or control characters. */
function localPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\x00-\x1f]/.test(value)) return false;
  if (/^[\\/]{2}/.test(value)) return false;
  return process.platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(value) : value.startsWith('/');
}
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | null => allowed.includes(value as T) ? value as T : null;

function parseRequest(text: string, id: string, now: number): WorldHandoff & { createdAt: number } {
  const raw = JSON.parse(text) as Record<string, unknown> | null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(STALE);
  if (raw.format !== 1) throw new Error('Update SeedHost to bring this world over: the SeedHost mod is newer than this app.');
  const createdAt = raw.createdAt;
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt) || createdAt > now + 5 * 60_000 || now - createdAt > MAX_AGE_MS) throw new Error(STALE);
  if (!localPath(raw.worldDir)) throw new Error('This world isn’t in a folder on this PC.');
  if (raw.loader !== 'fabric') throw new Error('Only Fabric worlds can be brought over from Minecraft for now.');
  if (typeof raw.gameVersion !== 'string' || !GAME_VERSION.test(raw.gameVersion)) throw new Error('Only full Minecraft releases can be hosted, not snapshots.');
  const mods = raw.mods === undefined ? [] : raw.mods;
  if (!Array.isArray(mods) || mods.length > MAX_MODS || !mods.every(file => localPath(file) && /\.jar$/i.test(file))) throw new Error('The mod list from Minecraft couldn’t be read. Press the SeedHost button in Minecraft again.');
  const name = typeof raw.worldName === 'string' ? raw.worldName.replace(/§./g, '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100) : '';
  return {
    id, createdAt, worldDir: path.resolve(raw.worldDir), worldName: name || path.basename(raw.worldDir), gameVersion: raw.gameVersion, loader: 'fabric',
    mods: [...new Set((mods as string[]).map(file => path.resolve(file)))],
    gameMode: oneOf(raw.gameMode, ['survival', 'creative', 'adventure', 'spectator']),
    difficulty: oneOf(raw.difficulty, ['peaceful', 'easy', 'normal', 'hard']),
    hardcore: raw.hardcore === true,
  };
}

/** A scanner can briefly hold the file after the mod publishes it. Retry local I/O only, never the import. */
async function requestIO<T>(file: string, original: Stats, work: () => Promise<T>): Promise<T> {
  const delays = [30, 70, 150, 300];
  for (let attempt = 0; ; attempt++) {
    try { return await work(); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EBUSY' && !(process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES'))) throw error;
      if (attempt === delays.length) throw new Error('This world request is busy. In Minecraft, press the SeedHost button again.', { cause: error });
      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
      if (!(await lstat(path.dirname(file)).catch(() => null))?.isDirectory()) throw new Error(STALE);
      const current = await lstat(file).catch(() => null);
      if (!current?.isFile() || current.dev !== original.dev || current.ino !== original.ino || current.size !== original.size || current.mtimeMs !== original.mtimeMs) throw new Error(STALE);
    }
  }
}

/** Read and check one request the mod left in `dir`. Nothing in the world itself is opened beyond checking it is there. */
export async function readWorldHandoff(dir: string, id: string, now = Date.now(), preview = false): Promise<WorldHandoff> {
  if (!HANDOFF_ID.test(id) || !(await lstat(dir).catch(() => null))?.isDirectory()) throw new Error(STALE);
  const file = path.join(dir, `${id}.json`);
  const info = await lstat(file).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink() || info.size > MAX_REQUEST_BYTES) throw new Error(STALE);
  let parsed: ReturnType<typeof parseRequest>;
  try { parsed = parseRequest(await requestIO(file, info, () => readFile(file, 'utf8')), id, now); }
  catch (error) { throw error instanceof SyntaxError ? new Error(STALE) : error; }
  const { createdAt, ...request } = parsed;
  const level = await checkSave(request.worldDir);
  // Rules and mod choices describe the save as it was when Minecraft closed it. Allow coarse disk timestamps.
  if (level.mtimeMs > createdAt + 2000) throw new Error('This world changed since sharing. In Minecraft, press the SeedHost button again.');
  if (preview) request.playerRevision = await previewPlayers(request.worldDir, level);
  if (request.mods.length) {
    request.modRevisions = await Promise.all(request.mods.map(async file => {
      const info = await modFile(file);
      if (info && info.mtimeMs > createdAt + 2000) throw new Error(`${path.basename(file)} changed since sharing. In Minecraft, press the SeedHost button again.`);
      return info ? fileRevision(info) : null;
    }));
  }
  return request;
}

// The selection can disappear or change between preview, confirmation and staging.
async function checkSave(worldDir: string) {
  const world = await lstat(worldDir).catch(() => null);
  if (!world?.isDirectory() || world.isSymbolicLink()) throw new Error('That world’s folder isn’t there any more.');
  const level = await lstat(path.join(worldDir, 'level.dat'), { bigint: true }).catch(() => null);
  if (!level?.isFile() || !level.size) throw new Error('This save is incomplete. Check level.dat in Minecraft before sharing again.');
  return level;
}

/** Forget a request, and any left from earlier days. Never touches a world. */
export async function forgetWorldHandoff(dir: string, id: string | null, now = Date.now()): Promise<void> {
  // A moved or redirected request folder must not turn cleanup into a sweep of another folder.
  if (!(await lstat(dir).catch(() => null))?.isDirectory()) return;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const match = /^(.+)\.json(?:\.tmp)?$/.exec(name);
    if (!match || !HANDOFF_ID.test(match[1]!)) continue;
    const file = path.join(dir, name);
    const info = await lstat(file).catch(() => null);
    if (!info?.isFile()) continue;
    if (match[1] === id) await requestIO(file, info, () => rm(file, { force: true })).catch(() => undefined);
    else if (now - info.mtimeMs > MAX_AGE_MS) await rm(file, { force: true }).catch(() => undefined);
  }
}

// A restore or launcher update can keep both the byte count and last-write time.
function fileRevision(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

// The title and level.dat can be identical after a cloud-folder restore with a different
// inventory. Stamp the top-level player records, not every region on every dialog open.
const PLAYER_DIRS = ['playerdata', 'players', 'advancements', 'stats'];
function playerDigest(files: Array<{ relative: string; revision: string }>) {
  const records = files.filter(file => {
    const parts = file.relative.split(path.sep);
    return file.relative === 'level.dat' || (parts.length === 2 && PLAYER_DIRS.includes(parts[0]!));
  }).map(file => JSON.stringify([file.relative, file.revision])).sort();
  return createHash('sha256').update(JSON.stringify(records)).digest('hex');
}
async function previewPlayers(root: string, level: BigIntStats) {
  const files = [{ relative: 'level.dat', revision: fileRevision(level) }];
  for (const name of PLAYER_DIRS) {
    const folder = path.join(root, name);
    const info = await lstat(folder).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!info) continue;
    if (!info.isDirectory()) throw new Error('Check the player data folder and try again.');
    const names = await readdir(folder);
    if (names.length > 20_000) throw new Error('Too many player files to preview. Import a server folder instead.');
    for (let i = 0; i < names.length; i += 16) {
      await Promise.all(names.slice(i, i + 16).map(async file => {
        const stat = await lstat(path.join(folder, file), { bigint: true });
        if (stat.isFile()) files.push({ relative: path.join(name, file), revision: fileRevision(stat) });
      }));
    }
  }
  return playerDigest(files);
}

async function modFile(file: string) {
  try { return await lstat(file, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Could not check ${path.basename(file)}. Close the launcher and try again.`, { cause: error });
  }
}

interface WorldFile { relative: string; size: number; revision: string }
const isLock = (relative: string) => relative.toLowerCase() === 'session.lock';

async function listWorld(root: string): Promise<{ files: WorldFile[]; folders: string[] }> {
  const files: WorldFile[] = [], folders: string[] = [];
  const walk = async (relative: string): Promise<void> => {
    for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
      const child = relative ? path.join(relative, entry.name) : entry.name;
      if (entry.isSymbolicLink()) throw new Error(`This world contains a link (${child}). Move the real files into the world folder first.`);
      if (entry.isDirectory()) { folders.push(child); await walk(child); continue; }
      if (!entry.isFile() || isLock(child)) continue;
      const info = await lstat(path.join(root, child), { bigint: true });
      files.push({ relative: child, size: Number(info.size), revision: fileRevision(info) });
    }
  };
  await walk('');
  return { files, folders };
}

const OPEN_WORLD = 'This world is still open in Minecraft. Save and quit to the title screen, then try again.';

/** Windows refuses to read a session.lock that a running game holds; Linux lists the lock. The before/after check below backs both up. */
export async function assertWorldClosed(worldDir: string): Promise<void> {
  let handle;
  try {
    handle = await open(path.join(worldDir, 'session.lock'), 'r');
    await handle.read(Buffer.alloc(8), 0, 8, 0);
    if (process.platform === 'linux') {
      // "1: POSIX  ADVISORY  WRITE 4242 00:2f:1234 0 EOF". Only the inode is compared: btrfs reports another device here.
      const { ino } = await handle.stat({ bigint: true }), locks = await readFile('/proc/locks', 'utf8').catch(() => '');
      if (locks.split('\n').some(line => /\bWRITE\b/.test(line) && line.includes(`:${ino} `))) throw new Error('locked');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(OPEN_WORLD, { cause: error });
  } finally { await handle?.close().catch(() => undefined); }
}

/** Copy a closed singleplayer world into `target` (a new folder). Refuses a world that changes while it is copied. */
export async function copyClosedWorld(worldDir: string, target: string, onProgress: (done: { files: number; bytes: number }, total: { files: number; bytes: number }) => void = () => undefined, playerRevision?: string): Promise<{ files: number; bytes: number }> {
  const selected = fileRevision(await checkSave(worldDir));
  await assertWorldClosed(worldDir);
  const before = await listWorld(worldDir);
  if (playerRevision && playerDigest(before.files) !== playerRevision) throw new Error('Player data changed. In Minecraft, press the SeedHost button again.');
  if (before.files.find(file => file.relative.toLowerCase() === 'level.dat')?.revision !== selected) throw new Error('This world changed. In Minecraft, press the SeedHost button again.');
  const total = { files: before.files.length, bytes: before.files.reduce((sum, file) => sum + file.size, 0) };
  await mkdir(target);
  for (const folder of before.folders) await mkdir(path.join(target, folder), { recursive: true });
  const done = { files: 0, bytes: 0 }, staged: WorldFile[] = [];
  const changed = () => new Error('The server copy of this world changed. Try again.');
  for (const file of before.files) {
    const destination = path.join(target, file.relative);
    try { await copyFile(path.join(worldDir, file.relative), destination, constants.COPYFILE_EXCL); }
    catch (error) { throw ['EBUSY', 'EPERM', 'EACCES', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '') ? new Error(OPEN_WORLD, { cause: error }) : error; }
    const info = await lstat(destination, { bigint: true });
    if (!info.isFile() || Number(info.size) !== file.size) {
      const source = await lstat(path.join(worldDir, file.relative), { bigint: true }).catch(() => null);
      if (!source || fileRevision(source) !== file.revision) throw new Error(OPEN_WORLD);
      throw changed();
    }
    staged.push({ ...file, revision: fileRevision(info) });
    done.files++; done.bytes += file.size;
    onProgress(done, total);
  }
  await assertWorldClosed(worldDir);
  const print = (files: WorldFile[]) => files.map(file => `${file.relative}\0${file.revision}`).sort().join('\n');
  const folders = (list: string[]) => list.sort().join('\0');
  const source = await listWorld(worldDir), copy = await listWorld(target);
  if (print(source.files) !== print(before.files) || folders(source.folders) !== folders(before.folders)) throw new Error(OPEN_WORLD);
  if (print(copy.files) !== print(staged) || folders(copy.folders) !== folders(before.folders)) throw changed();
  return total;
}

/**
 * Copy the mods a server can load into `modsDir`: everything the game had, except mods that only run in the players'
 * game. Returns the names left out, and any the game listed that are gone from this PC.
 */
export async function copyServerSideMods(files: readonly string[], modsDir: string, selection?: Pick<WorldHandoff, 'gameVersion' | 'modRevisions'>): Promise<{ copied: number; clientOnly: string[]; missing: string[] }> {
  await mkdir(modsDir, { recursive: true });
  const destination = await lstat(modsDir, { bigint: true });
  if (!destination.isDirectory() || (await readdir(modsDir)).length) throw new Error('Choose an empty server mods folder.');
  const assertDestination = async () => {
    const current = await lstat(modsDir, { bigint: true });
    if (!current.isDirectory() || destination.dev !== current.dev || destination.ino !== current.ino) throw new Error('The server mods folder changed. Try again.');
  };
  const missing: string[] = [], used = new Set<string>();
  const sources: Array<{ file: string; name: string; revision: string; size: bigint }> = [];
  for (const [index, file] of files.entries()) {
    const info = await modFile(file);
    if (selection?.modRevisions && selection.modRevisions[index] !== (info ? fileRevision(info) : null)) {
      throw new Error(`${path.basename(file)} changed. In Minecraft, press the SeedHost button again.`);
    }
    if (!info?.isFile() || info.size > MAX_MOD_BYTES) { missing.push(path.basename(file)); continue; }
    if (!info.size) throw new Error(`${path.basename(file)} is empty. Repair the mod in your launcher, then try again.`);
    let name = path.basename(file);
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${path.basename(file, path.extname(file))}-${n}.jar`;
    used.add(name.toLowerCase());
    sources.push({ file, name, revision: fileRevision(info), size: info.size });
  }
  const staged = new Map<string, string>();
  const changed = () => new Error('The server mods changed. Try again.');
  const checkCopy = async (name: string) => {
    const info = await modFile(path.join(modsDir, name));
    if (!info?.isFile() || fileRevision(info) !== staged.get(name)) throw changed();
  };
  for (const { file, name, size } of sources) {
    await assertDestination();
    const target = path.join(modsDir, name);
    await copyFile(file, target, constants.COPYFILE_EXCL);
    const info = await modFile(target);
    if (!info?.isFile() || info.size !== size) throw changed();
    staged.set(name, fileRevision(info));
  }
  for (const { file, revision } of sources) {
    const info = await lstat(file, { bigint: true }).catch(() => null);
    if (!info?.isFile() || fileRevision(info) !== revision) throw new Error(`${path.basename(file)} changed. Wait for your launcher to finish, then try again.`);
  }
  const clientOnly: string[] = [];
  await assertDestination();
  const mods = (await readServerMods(modsDir)).filter(mod => used.has(mod.file.toLowerCase()));
  const byName = new Map(mods.map(mod => [mod.file, mod]));
  for (const { name } of sources) {
    const mod = byName.get(name);
    // Old Fabric schemas may be opaque to preflight. Do not discard them just because
    // the dependency reader doesn't understand their metadata.
    if (!mod && await hasFabricDescriptor(path.join(modsDir, name))) continue;
    if (!mod?.platforms.includes('fabric')) throw new Error(`${name} is not a readable Fabric mod. Check your launcher profile and share again.`);
    if (selection && mod.environment !== 'client' && mod.depends.some(dep => dep.id === 'minecraft' && rangeSatisfies(selection.gameVersion, dep) === false)) {
      throw new Error(`${name} does not support Minecraft ${selection.gameVersion}. Check your launcher profile and share again.`);
    }
  }
  // A library marked players'-game-only stays when a mod the server runs needs it; Fabric switches it off by itself.
  const needed = new Set(mods.flatMap(mod => mod.environment === 'client' ? [] : mod.depends.map(dep => dep.id)));
  for (const mod of mods) {
    if (mod.environment !== 'client' || mod.provides.some(entry => needed.has(entry.id))) continue;
    await assertDestination();
    await checkCopy(mod.file);
    await rm(path.join(modsDir, mod.file));
    staged.delete(mod.file);
    clientOnly.push(mod.name);
  }
  await assertDestination();
  if ((await readdir(modsDir)).length !== staged.size) throw changed();
  for (const name of staged.keys()) await checkCopy(name);
  return { copied: staged.size, clientOnly, missing };
}
