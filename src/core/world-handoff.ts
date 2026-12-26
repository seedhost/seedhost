import { copyFile, lstat, mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { readServerMods } from './mod-preflight.js';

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
  const id = (url.searchParams.get('id') ?? '').toLowerCase();
  return HANDOFF_ID.test(id) ? id : null;
}

/** An absolute path on a local drive: no network share, device path or control characters. */
function localPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\x00-\x1f]/.test(value)) return false;
  if (/^[\\/]{2}/.test(value)) return false;
  return process.platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(value) : value.startsWith('/');
}
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | null => allowed.includes(value as T) ? value as T : null;

function parseRequest(text: string, id: string, now: number): WorldHandoff {
  const raw = JSON.parse(text) as Record<string, unknown> | null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(STALE);
  if (raw.format !== 1) throw new Error('Update Seed Hosting to bring this world over: the SeedHost mod is newer than this app.');
  const createdAt = raw.createdAt;
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt) || createdAt > now + 5 * 60_000 || now - createdAt > MAX_AGE_MS) throw new Error(STALE);
  if (!localPath(raw.worldDir)) throw new Error('This world isn’t in a folder on this PC.');
  if (raw.loader !== 'fabric') throw new Error('Only Fabric worlds can be brought over from Minecraft for now.');
  if (typeof raw.gameVersion !== 'string' || !GAME_VERSION.test(raw.gameVersion)) throw new Error('Only full Minecraft releases can be hosted, not snapshots.');
  const mods = Array.isArray(raw.mods) ? raw.mods : [];
  if (mods.length > MAX_MODS || !mods.every(file => localPath(file) && /\.jar$/i.test(file))) throw new Error('The mod list from Minecraft couldn’t be read. Press the SeedHost button in Minecraft again.');
  const name = typeof raw.worldName === 'string' ? raw.worldName.replace(/§./g, '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100) : '';
  return {
    id, worldDir: path.resolve(raw.worldDir), worldName: name || path.basename(raw.worldDir), gameVersion: raw.gameVersion, loader: 'fabric',
    mods: [...new Set((mods as string[]).map(file => path.resolve(file)))],
    gameMode: oneOf(raw.gameMode, ['survival', 'creative', 'adventure', 'spectator']),
    difficulty: oneOf(raw.difficulty, ['peaceful', 'easy', 'normal', 'hard']),
    hardcore: raw.hardcore === true,
  };
}

/** Read and check one request the mod left in `dir`. Nothing in the world itself is opened beyond checking it is there. */
export async function readWorldHandoff(dir: string, id: string, now = Date.now()): Promise<WorldHandoff> {
  if (!HANDOFF_ID.test(id)) throw new Error(STALE);
  const file = path.join(dir, `${id}.json`);
  const info = await lstat(file).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink() || info.size > MAX_REQUEST_BYTES) throw new Error(STALE);
  let request: WorldHandoff;
  try { request = parseRequest(await readFile(file, 'utf8'), id, now); }
  catch (error) { throw error instanceof SyntaxError ? new Error(STALE) : error; }
  const world = await lstat(request.worldDir).catch(() => null);
  const level = await lstat(path.join(request.worldDir, 'level.dat')).catch(() => null);
  if (!world?.isDirectory() || world.isSymbolicLink() || !level?.isFile()) throw new Error('That world’s folder isn’t there any more.');
  return request;
}

/** Forget a request, and any left from earlier days. Never touches a world. */
export async function forgetWorldHandoff(dir: string, id: string | null, now = Date.now()): Promise<void> {
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const match = /^([a-f0-9-]{36})\.json(?:\.tmp)?$/.exec(name);
    if (!match) continue;
    const file = path.join(dir, name);
    const old = await stat(file).then(info => now - info.mtimeMs > MAX_AGE_MS, () => false);
    if (match[1] === id || old) await rm(file, { force: true }).catch(() => undefined);
  }
}

interface WorldFile { relative: string; size: number; mtimeMs: number }
const isLock = (relative: string) => relative.toLowerCase() === 'session.lock';

async function listWorld(root: string): Promise<{ files: WorldFile[]; folders: string[] }> {
  const files: WorldFile[] = [], folders: string[] = [];
  const walk = async (relative: string): Promise<void> => {
    for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
      const child = relative ? path.join(relative, entry.name) : entry.name;
      if (entry.isSymbolicLink()) throw new Error(`This world contains a link (${child}). Move the real files into the world folder first.`);
      if (entry.isDirectory()) { folders.push(child); await walk(child); continue; }
      if (!entry.isFile() || isLock(child)) continue;
      const info = await lstat(path.join(root, child));
      files.push({ relative: child, size: info.size, mtimeMs: info.mtimeMs });
    }
  };
  await walk('');
  return { files, folders };
}

const OPEN_WORLD = 'This world is still open in Minecraft. Save and quit to the title screen, then try again.';

/** Windows refuses to read a session.lock that a running game holds; Linux lists the lock. The before/after check below backs both up. */
async function assertWorldClosed(worldDir: string): Promise<void> {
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
export async function copyClosedWorld(worldDir: string, target: string, onProgress: (done: { files: number; bytes: number }, total: { files: number; bytes: number }) => void = () => undefined): Promise<{ files: number; bytes: number }> {
  await assertWorldClosed(worldDir);
  const before = await listWorld(worldDir);
  const total = { files: before.files.length, bytes: before.files.reduce((sum, file) => sum + file.size, 0) };
  await mkdir(target);
  for (const folder of before.folders) await mkdir(path.join(target, folder), { recursive: true });
  const done = { files: 0, bytes: 0 };
  for (const file of before.files) {
    try { await copyFile(path.join(worldDir, file.relative), path.join(target, file.relative)); }
    catch (error) { throw ['EBUSY', 'EPERM', 'EACCES', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '') ? new Error(OPEN_WORLD, { cause: error }) : error; }
    done.files++; done.bytes += file.size;
    onProgress(done, total);
  }
  await assertWorldClosed(worldDir);
  const print = (files: WorldFile[]) => files.map(file => `${file.relative}\0${file.size}\0${file.mtimeMs}`).sort().join('\n');
  if (print((await listWorld(worldDir)).files) !== print(before.files)) throw new Error(OPEN_WORLD);
  return total;
}

/**
 * Copy the mods a server can load into `modsDir`: everything the game had, except mods that only run in the players'
 * game. Returns the names left out, and any the game listed that are gone from this PC.
 */
export async function copyServerSideMods(files: readonly string[], modsDir: string): Promise<{ copied: number; clientOnly: string[]; missing: string[] }> {
  await mkdir(modsDir, { recursive: true });
  const missing: string[] = [], used = new Set<string>();
  for (const file of files) {
    const info = await lstat(file).catch(() => null);
    if (!info?.isFile() || info.size > MAX_MOD_BYTES) { missing.push(path.basename(file)); continue; }
    let name = path.basename(file);
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${path.basename(file, path.extname(file))}-${n}.jar`;
    used.add(name.toLowerCase());
    await copyFile(file, path.join(modsDir, name));
  }
  const clientOnly: string[] = [];
  const mods = await readServerMods(modsDir);
  // A library marked players'-game-only stays when a mod the server runs needs it; Fabric switches it off by itself.
  const needed = new Set(mods.flatMap(mod => mod.environment === 'client' ? [] : mod.depends.map(dep => dep.id)));
  for (const mod of mods) {
    if (mod.environment !== 'client' || mod.provides.some(entry => needed.has(entry.id))) continue;
    await rm(path.join(modsDir, mod.file), { force: true });
    clientOnly.push(mod.name);
  }
  return { copied: used.size - clientOnly.length, clientOnly, missing };
}
