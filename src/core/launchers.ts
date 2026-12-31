/**
 * "Add to launcher": put a world's client pack into a Minecraft launcher on this PC as a new instance.
 *
 * Each launcher takes a pack its own way, and none of them documents one common way:
 * - Modrinth App installs an `.mrpack` given on its command line.
 * - Prism Launcher shows any complete folder in its instances folder, so the instance is built beside it and renamed in.
 * - The Minecraft Launcher needs the loader's version file and a profile that points at a game folder of its own
 *   (what Fabric's own installer writes). Fabric and Quilt only: Forge and NeoForge need their installer run first.
 * - CurseForge has no way in from outside: the pack is saved as the zip it imports, and the person picks it there.
 * Nothing that is already in a launcher is changed by an add: a second add makes a second instance. Packs added here
 * are kept up to date afterwards by launcher-sync.ts.
 * The new instance shows the server photo, except in CurseForge: its import format has no place for a picture.
 */
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir, totalmem } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { NO_HARD_LINK_CODES } from './atomic-fs.js';
import { isLoaderVersion } from './fabric-loader.js';
import { isGameVersion, type ModLoader } from './modrinth.js';
import { compareGameVersions } from './server-upgrade.js';
import { javaOptionsCollector } from './server-optimize.js';
import { writeZip } from './zip.js';

const run = promisify(execFile);

export const LAUNCHER_IDS = ['modrinth', 'prism', 'minecraft', 'curseforge'] as const;
export type LauncherId = typeof LAUNCHER_IDS[number];
export const isLauncherId = (value: unknown): value is LauncherId => typeof value === 'string' && (LAUNCHER_IDS as readonly string[]).includes(value);
export const LAUNCHER_NAMES: Record<LauncherId, string> = { modrinth: 'Modrinth App', prism: 'Prism Launcher', minecraft: 'Minecraft Launcher', curseforge: 'CurseForge' };

/** Everything a player's game needs for one world: files on this PC with their place in a game folder. */
// Complete durable local registration before the launcher can see or open the new instance.
type RegisterPack = (instance: string) => Promise<void>;

export interface LauncherPack {
  name: string;
  gameVersion: string;
  loader: ModLoader;
  loaderVersion: string;
  files: Array<{ name: string; path: string }>;
  /** Small files SeedHost makes for the instance itself (its marker, the server list). */
  extra?: Array<{ name: string; data: Buffer }>;
  /** The server photo as a PNG; without one the launcher shows its own picture. */
  icon?: Buffer | null;
}

export interface LauncherEnvironment {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  home: string;
  totalMiB: number;
  cores: number;
  /** Start a program and leave it running. */
  open: (command: string, args: string[]) => Promise<void>;
  isRunning: (names: readonly string[]) => Promise<boolean>;
  fetchJson: (url: string) => Promise<unknown>;
}

async function openDetached(command: string, args: string[]): Promise<void> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(ELECTRON_|NODE_OPTIONS$|CHROME_DESKTOP$)/.test(key)));
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', env, cwd: homedir() });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

async function anyRunning(names: readonly string[]): Promise<boolean> {
  try {
    const { stdout } = process.platform === 'win32'
      ? await run('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 10_000, maxBuffer: 8 * 1024 * 1024 })
      : await run('ps', ['-eo', 'comm='], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
    const running = stdout.toLowerCase().split(/\r?\n/).map((line) => line.replace(/^"([^"]*)".*$/, '$1').trim());
    return names.some((name) => running.includes(name.toLowerCase()));
  } catch { throw new Error('Couldn’t check whether Minecraft Launcher is closed. Try again.'); }
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000), headers: { 'user-agent': 'SeedHost (github.com/seedhost/seedhost)' } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > 1024 * 1024) throw new Error('The answer is larger than expected');
  return JSON.parse(text);
}

export function launcherEnvironment(overrides: Partial<LauncherEnvironment> = {}): LauncherEnvironment {
  return { platform: process.platform, env: process.env, home: homedir(), totalMiB: Math.floor(totalmem() / 1048576), cores: availableParallelism(),
    open: openDetached, isRunning: anyRunning, fetchJson, ...overrides };
}

// ---------------------------------------------------------------------------------------------- finding them

// An unreadable profile is not a deleted one: reporting it missing drops its registration.
function missingProfile(error: NodeJS.ErrnoException): false {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
  throw new Error('The launcher profiles could not be read. Close the launcher to retry.', { cause: error });
}
const isFile = (file: string, profile = false) => lstat(file).then((stat) => stat.isFile() || stat.isSymbolicLink(), profile ? missingProfile : () => false);
const isFolder = (folder: string) => lstat(folder).then((stat) => stat.isDirectory() || stat.isSymbolicLink(), missingProfile);
async function first(paths: Array<string | null>, test: (candidate: string) => Promise<boolean>): Promise<string | null> {
  for (const candidate of paths) if (candidate && path.isAbsolute(candidate) && await test(candidate)) return candidate;
  return null;
}
const under = (base: string | undefined, ...parts: string[]) => base ? path.join(base, ...parts) : null;
const onPath = (host: LauncherEnvironment, ...names: string[]) => [...(host.env.PATH ?? '').split(path.delimiter), '/usr/bin', '/usr/local/bin', path.join(host.home, '.local', 'bin')]
  .filter(Boolean).flatMap((folder) => names.map((name) => path.join(folder, name)));
const flatpak = (host: LauncherEnvironment, id: string) => [path.join(host.home, '.local/share/flatpak/exports/bin', id), path.join('/var/lib/flatpak/exports/bin', id)];

/** `command` starts it (null: found, but SeedHost can't start it); `data` is the folder it keeps its instances or profiles in. */
interface Found { command: string | null; args: string[]; data: string | null }

/**
 * Linux can hold two copies of a launcher, each with its own folder. The pack has to land in the copy that gets opened:
 * one that has both, else a folder that is in use, for the person to open themselves.
 */
async function sameCopy(copies: Array<[commands: string[], data: string]>, inUse: (folder: string) => Promise<boolean>): Promise<Found | null> {
  let unopened: Found | null = null;
  for (const [commands, data] of copies) {
    if (!await inUse(data)) continue;
    const command = await first(commands, isFile);
    if (command) return { command, args: [], data };
    unopened ??= { command: null, args: [], data };
  }
  return unopened;
}

async function findLauncher(id: LauncherId, host: LauncherEnvironment): Promise<Found | null> {
  const windows = host.platform === 'win32', { env, home } = host;
  const programs = [env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs'), env.ProgramFiles, env['ProgramFiles(x86)']].filter((value): value is string => Boolean(value));
  if (id === 'modrinth') {
    if (windows) {
      const command = await first([under(env.LOCALAPPDATA, 'Modrinth App', 'Modrinth App.exe'), ...programs.map((base) => path.join(base, 'Modrinth App', 'Modrinth App.exe'))], isFile);
      return command ? { command, args: [], data: null } : null;
    }
    const sandboxed = await first(flatpak(host, 'com.modrinth.ModrinthApp'), isFile);
    // The Flatpak can only read its own folder, so the pack is handed over there.
    if (sandboxed) return { command: sandboxed, args: [], data: path.join(home, '.var/app/com.modrinth.ModrinthApp/data') };
    const command = await first(onPath(host, 'ModrinthApp', 'modrinth-app'), isFile);
    return command ? { command, args: [], data: null } : null;
  }
  if (id === 'prism') {
    const set = (folder: string) => isFile(path.join(folder, 'prismlauncher.cfg'), true);
    if (!windows) return sameCopy([[flatpak(host, 'org.prismlauncher.PrismLauncher'), path.join(home, '.var/app/org.prismlauncher.PrismLauncher/data/PrismLauncher')],
      [onPath(host, 'prismlauncher'), path.join(env.XDG_DATA_HOME || path.join(home, '.local/share'), 'PrismLauncher')]], set);
    const command = await first([...programs.map((base) => path.join(base, 'PrismLauncher', 'prismlauncher.exe')), path.join(home, 'scoop/apps/prismlauncher/current/prismlauncher.exe')], isFile);
    // A portable copy keeps everything beside its program.
    const portable = command && await isFile(path.join(path.dirname(command), 'portable.txt'), true) ? path.dirname(command) : null;
    const data = await first([portable, under(env.APPDATA, 'PrismLauncher')], set);
    return data ? { command, args: [], data } : null;
  }
  if (id === 'minecraft') {
    const used = async (folder: string) => (await profileFiles(folder)).length > 0;
    if (!windows) return sameCopy([[onPath(host, 'minecraft-launcher'), path.join(home, '.minecraft')], [flatpak(host, 'com.mojang.Minecraft'), path.join(home, '.var/app/com.mojang.Minecraft/.minecraft')]], used);
    const data = await first([under(env.APPDATA, '.minecraft')], used);
    if (!data) return null;
    const command = await first([...programs.map((base) => path.join(base, 'Minecraft Launcher', 'MinecraftLauncher.exe')), 'C:\\XboxGames\\Minecraft Launcher\\Content\\Minecraft.exe'], isFile);
    // The Microsoft Store version has no program file to start; Windows opens it by its app id.
    return command ? { command, args: [], data } : { command: under(env.SystemRoot, 'explorer.exe'), args: ['shell:AppsFolder\\Microsoft.4297127D64EC6_8wekyb3d8bbwe!Minecraft'], data };
  }
  const command = windows ? await first(programs.flatMap((base) => [path.join(base, 'CurseForge Windows', 'CurseForge.exe'), path.join(base, 'CurseForge', 'CurseForge.exe')]), isFile) : null;
  const data = await first([path.join(home, 'curseforge', 'minecraft', 'Instances'), path.join(home, 'Documents', 'curseforge', 'minecraft', 'Instances')], isFolder);
  return command || data ? { command, args: [], data } : null;
}

const PROFILE_FILES = ['launcher_profiles_microsoft_store.json', 'launcher_profiles.json'];
async function profileFiles(folder: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of PROFILE_FILES) if (await isFile(path.join(folder, name), true)) found.push(path.join(folder, name));
  return found;
}

export interface LauncherView { id: LauncherId; name: string; installed: boolean; /** Why it can't take this pack; null when it can. */ reason: string | null }
const canTake = (id: LauncherId, loader: ModLoader | null) => id === 'minecraft' && (loader === 'forge' || loader === 'neoforge') ? 'Can’t take Forge or NeoForge packs' : null;

/** Every launcher SeedHost knows, the ones on this PC first. */
export async function listLaunchers(loader: ModLoader | null, host = launcherEnvironment()): Promise<LauncherView[]> {
  const views = await Promise.all(LAUNCHER_IDS.map(async (id): Promise<LauncherView> => {
    const installed = Boolean(await findLauncher(id, host).catch(() => null));
    return { id, name: LAUNCHER_NAMES[id], installed, reason: installed ? canTake(id, loader) : 'Not on this PC' };
  }));
  return [...views.filter((view) => view.installed && !view.reason), ...views.filter((view) => view.installed && view.reason), ...views.filter((view) => !view.installed)];
}

// ---------------------------------------------------------------------------------------------- the game's memory

/**
 * Memory and Java options for the game itself. More than 8 GB makes the game stutter rather than run better, and the PC
 * keeps half for everything else. ZGC cleans up memory without freezing the picture; it needs a recent Java (Minecraft
 * 1.20.5 and newer brings one), room to work and spare CPU threads.
 */
export function clientJava(gameVersion: string, mods: number, host: Pick<LauncherEnvironment, 'totalMiB' | 'cores'> & Partial<Pick<LauncherEnvironment, 'env'>>): { memoryMiB: number; args: string[] } {
  const wanted = mods >= 80 ? 8192 : mods >= 25 ? 6144 : 4096;
  const memoryMiB = Math.max(2048, Math.min(8192, wanted, Math.floor(host.totalMiB / 2 / 512) * 512));
  const recent = compareGameVersions(gameVersion, '1.20.5') >= 0, java25 = compareGameVersions(gameVersion, '26.1') >= 0;
  const args = !javaOptionsCollector(host.env ?? {}) && recent && memoryMiB >= 4096 && host.cores >= 6 ? ['-XX:+UseZGC', ...(java25 ? ['-XX:+UseCompactObjectHeaders'] : ['-XX:+ZGenerational'])] : [];
  return { memoryMiB, args };
}

// ---------------------------------------------------------------------------------------------- adding a pack

export interface LauncherResult {
  launcher: LauncherId;
  launcherName: string;
  /** The new instance's name in that launcher. */
  instance: string;
  /** done: it is there; handed: the launcher is installing it now; pick: the person imports `file` there. */
  state: 'done' | 'handed' | 'pick';
  opened: boolean;
  file: string | null;
}

/** A name every file system and launcher accepts. */
export function instanceName(name: string): string {
  const clean = name.replace(/[\u0000-\u001f\u007f<>:"/\\|?*!#%&{}$@`'=+]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[. ]+|[. ]+$/g, '').slice(0, 60).trim();
  return `${clean || 'Server'} (SeedHost)`;
}
function freeName(wanted: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((name) => name.toLowerCase()));
  for (let i = 1; ; i++) { const name = i === 1 ? wanted : `${wanted} ${i}`; if (!used.has(name.toLowerCase())) return name; }
}

// A filesystem can finish publication and then report an error. Capture the identity
// before the caller's last checks, never add a new wait between those checks and rename.
export async function prepareLauncherRename(staged: string, file: string) {
  const before = await lstat(staged, { bigint: true });
  return async () => {
    try { await rename(staged, file); }
    catch (error) {
      const moved = await lstat(staged).then(() => false, (e: NodeJS.ErrnoException) => e.code === 'ENOENT');
      const after = moved && await lstat(file, { bigint: true }).catch(() => null);
      if (!after || !before.ino || before.dev !== after.dev || before.ino !== after.ino ||
          before.size !== after.size || before.mtimeNs !== after.mtimeNs) throw error;
    }
  };
}

/** Never overwrite a file that appeared while preparing the download or launcher copy. */
export async function publishNewLauncherFile(staged: string, file: string, allowCopy = true): Promise<void> {
  try { await link(staged, file); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (code === 'EEXIST') throw error;
    const [from, to] = await Promise.all([staged, file].map(name => lstat(name, { bigint: true }).catch(() => null)));
    if (from?.isFile() && from.ino && from.dev === to?.dev && from.ino === to.ino) return;
    if (!allowCopy || !NO_HARD_LINK_CODES.has(code)) throw error;
    // On exFAT/FAT the file may be visible while copying, but an existing name still wins.
    await copyFile(staged, file, constants.COPYFILE_EXCL);
  }
}

async function fileRevision(file: string): Promise<string> {
  const info = await lstat(file, { bigint: true });
  if (!info.isFile()) throw new Error('The launcher file changed. Try again.');
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

// An instance or its containing library can be replaced while registration is waiting.
async function watchDirectory(folder: string, follow = false) {
  const inspect = follow ? stat : lstat;
  const original = await inspect(folder, { bigint: true });
  if (!original.isDirectory()) throw new Error('The launcher folder is linked or changed. Try again.');
  return async () => {
    const current = await inspect(folder, { bigint: true }).catch(() => null);
    return current?.isDirectory() && current.dev === original.dev && current.ino === original.ino;
  };
}

async function verifyCopies(copied: Map<string, string>): Promise<void> {
  for (const [file, revision] of copied) {
    if (await fileRevision(file).catch(() => null) !== revision) throw new Error('The launcher instance changed while it was being added. Try again.');
  }
}

// A launcher or player may have written into the folder by the time registration or publication fails.
async function undoCopies(folder: string, copied: Map<string, string>): Promise<void> {
  const dirs = new Set([folder]);
  for (const [file, revision] of copied) {
    for (let dir = path.dirname(file); dir !== folder && !dirs.has(dir); dir = path.dirname(dir)) dirs.add(dir);
    if (await fileRevision(file).catch(() => null) === revision) await rm(file).catch(() => undefined);
  }
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) await rmdir(dir).catch(() => undefined);
}

async function copyInto(folder: string, pack: Pick<LauncherPack, 'files' | 'extra'>, copied?: Map<string, string>): Promise<void> {
  for (const file of [...pack.files, ...(pack.extra ?? [])]) {
    if (/[\\:\0]/.test(file.name) || file.name.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('Invalid file in the client pack.');
    const target = path.join(folder, ...file.name.split('/'));
    const inside = path.relative(folder, target);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) throw new Error(`Unsafe path in the client pack: ${file.name}`);
    await mkdir(path.dirname(target), { recursive: true });
    if ('data' in file) await writeFile(target, file.data, { flag: 'wx' }); else await copyFile(file.path, target, constants.COPYFILE_EXCL);
    if (copied) copied.set(target, await fileRevision(target));
  }
}

const PRISM_LOADERS: Partial<Record<ModLoader, string>> = { fabric: 'net.fabricmc.fabric-loader', quilt: 'org.quiltmc.quilt-loader', forge: 'net.minecraftforge', neoforge: 'net.neoforged' };

async function prismFolders(data: string) {
  const settings = await readFile(path.join(data, 'prismlauncher.cfg'), 'utf8').catch(error => {
    throw new Error('Prism settings could not be read. Close Prism Launcher and try again.', { cause: error });
  });
  return (key: string, standard: string) => path.resolve(data, new RegExp(`^${key}=(.*)$`, 'm').exec(settings)?.[1]?.trim().replace(/^"(.*)"$/, '$1').replace(/\\\\/g, '\\') || standard);
}

async function addToPrism(data: string, pack: LauncherPack, host: LauncherEnvironment, register?: RegisterPack): Promise<string> {
  const folder = await prismFolders(data);
  const instances = folder('InstanceDir', 'instances');
  await mkdir(instances, { recursive: true });
  const name = freeName(instanceName(pack.name), await readdir(instances));
  const java = packJava(pack, host);
  // Built where Prism builds its own, then renamed in: it never sees half an instance.
  const staging = path.join(instances, '.tmp', `seedhost-${randomUUID()}`);
  const copied = new Map<string, string>();
  await mkdir(path.join(staging, 'minecraft'), { recursive: true });
  const sameStage = await watchDirectory(staging);
  try {
    await copyInto(path.join(staging, 'minecraft'), pack, copied);
    const manifest = path.join(staging, 'mmc-pack.json');
    await writeFile(manifest, JSON.stringify({ formatVersion: 1, components: [{ uid: 'net.minecraft', version: pack.gameVersion, important: true }, { uid: PRISM_LOADERS[pack.loader]!, version: pack.loaderVersion }] }, null, 4), { flag: 'wx' });
    copied.set(manifest, await fileRevision(manifest));
    await register?.(name);
    const current = await prismFolders(data);
    if (current('InstanceDir', 'instances') !== instances || !await sameStage()) throw new Error('Prism’s instance folder changed. Try again.');
    // Prism finds a picture by its file name in the icons folder. A missing picture is no reason to fail the pack.
    let iconKey = 'default';
    if (pack.icon) {
      const key = `seedhost_${createHash('sha256').update(pack.icon).digest('hex').slice(0, 16)}`, icons = current('IconsDir', 'icons');
      const stored = await mkdir(icons, { recursive: true }).then(() => writeFile(path.join(icons, `${key}.png`), pack.icon!, { flag: 'wx' }))
        .then(() => true, (error: NodeJS.ErrnoException) => error.code === 'EEXIST');
      if (stored) iconKey = key;
    }
    const config = path.join(staging, 'instance.cfg');
    await writeFile(config, ['[General]', 'ConfigVersion=1.2', 'InstanceType=OneSix', `name=${name}`, `iconKey=${iconKey}`, 'notes=Added by SeedHost', 'OverrideMemory=true', 'MinMemAlloc=1024', `MaxMemAlloc=${java.memoryMiB}`,
      ...(java.args.length ? ['OverrideJavaArgs=true', `JvmArgs=${java.args.join(' ')}`] : []), ''].join('\n'), { flag: 'wx' });
    copied.set(config, await fileRevision(config));
    const publish = await prepareLauncherRename(staging, path.join(instances, name));
    await verifyCopies(copied);
    if (!await sameStage() || (await prismFolders(data))('InstanceDir', 'instances') !== instances) throw new Error('Prism’s instance folder changed. Try again.');
    await publish();
  } catch (error) {
    // The player can edit a pending import. Never recursively sweep the path after registration.
    if (await sameStage()) await undoCopies(staging, copied);
    throw error;
  }
  return name;
}

type PrismVersion = { gameVersion: string; loader: string; loaderVersion: string };

/** Move a Prism instance only if it still uses the versions we put there. */
export async function updatePrismVersion(instance: string, to: PrismVersion, from: PrismVersion, check?: () => Promise<void>): Promise<boolean> {
  const file = path.join(instance, 'mmc-pack.json'), loader = PRISM_LOADERS[to.loader as ModLoader];
  try {
    const original = await readFile(file, 'utf8');
    const value = JSON.parse(original) as { components?: Array<{ uid?: unknown; version?: unknown }> };
    if (!loader || !Array.isArray(value.components)) return false;
    const loaders = new Set<unknown>(Object.values(PRISM_LOADERS));
    const game = value.components.filter(part => part?.uid === 'net.minecraft');
    const active = value.components.filter(part => loaders.has(part?.uid));
    if (game.length !== 1 || active.length !== 1) return false;
    const matches = (target: PrismVersion) => game[0]!.version === target.gameVersion
      && active[0]!.uid === PRISM_LOADERS[target.loader as ModLoader] && active[0]!.version === target.loaderVersion;
    if (matches(to)) return true; // Retry after a partial sync.
    if (!matches(from)) return false;
    // Prism works out the components in between (such as Fabric's mappings) again by itself.
    const kept = value.components.filter((part) => part?.uid !== 'net.minecraft' && !loaders.has(part?.uid) && part?.uid !== 'net.fabricmc.intermediary' && part?.uid !== 'org.lwjgl3' && part?.uid !== 'org.lwjgl');
    const next = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(next, JSON.stringify({ ...value, components: [{ uid: 'net.minecraft', version: to.gameVersion, important: true }, { uid: loader, version: to.loaderVersion }, ...kept] }, null, 4));
      const publish = await prepareLauncherRename(next, file);
      await check?.();
      if (!(await lstat(file)).isFile() || await readFile(file, 'utf8') !== original) return false;
      await publish();
    }
    finally { await rm(next, { force: true }).catch(() => undefined); }
    return true;
  } catch { return false; }
}

/** Re-read Prism's instance setting without enumerating every instance on each publication. */
export async function prismInstanceRoot(host: LauncherEnvironment): Promise<string | null> {
  const data = (await findLauncher('prism', host))?.data;
  return data ? (await prismFolders(data))('InstanceDir', 'instances') : null;
}

/** The game folder of every instance a launcher has on this PC. */
export async function instanceFolders(id: LauncherId, host: LauncherEnvironment): Promise<string[]> {
  const { env, home } = host, bases: Array<{ base: string; game?: string[] }> = [];
  if (id === 'modrinth') {
    for (const app of ['ModrinthApp', 'com.modrinth.theseus']) {
      const base = host.platform === 'win32' ? under(env.APPDATA, app, 'profiles') : path.join(env.XDG_DATA_HOME || path.join(home, '.local/share'), app, 'profiles');
      if (base) bases.push({ base });
      if (host.platform !== 'win32') bases.push({ base: path.join(home, '.var/app/com.modrinth.ModrinthApp/data', app, 'profiles') });
    }
  } else if (id === 'curseforge') bases.push({ base: path.join(home, 'curseforge', 'minecraft', 'Instances') }, { base: path.join(home, 'Documents', 'curseforge', 'minecraft', 'Instances') });
  else if (id === 'prism') {
    const base = await prismInstanceRoot(host);
    if (base) bases.push({ base, game: ['minecraft', '.minecraft'] });
  } else {
    const data = (await findLauncher(id, host))?.data;
    if (data) bases.push({ base: path.join(data, 'seedhost') });
  }
  const found: string[] = [];
  for (const { base, game } of bases) for (const entry of await readdir(base, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw new Error('The launcher profiles could not be read. Close the launcher to retry.', { cause: error });
  })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (!game) { found.push(path.join(base, entry.name)); continue; }
    for (const name of game) if (await isFolder(path.join(base, entry.name, name))) found.push(path.join(base, entry.name, name));
  }
  return found;
}

const PROFILE_URLS: Partial<Record<ModLoader, (game: string, loader: string) => string>> = {
  fabric: (game, loader) => `https://meta.fabricmc.net/v2/versions/loader/${game}/${loader}/profile/json`,
  quilt: (game, loader) => `https://meta.quiltmc.org/v3/versions/loader/${game}/${loader}/profile/json`,
};

async function addToMinecraft(data: string, pack: LauncherPack, host: LauncherEnvironment, register?: RegisterPack): Promise<string> {
  const url = PROFILE_URLS[pack.loader];
  if (!url) throw new Error('The Minecraft Launcher can’t take Forge or NeoForge packs. Use Modrinth App or Prism Launcher.');
  // It writes its profiles when it closes, which would drop the new one.
  const running = () => host.isRunning(['MinecraftLauncher.exe', 'Minecraft.exe', 'minecraft-launcher', 'minecraft-launc']);
  if (await running()) throw new Error('Close the Minecraft Launcher first, then press it again here.');
  const [file] = await profileFiles(data);
  if (!file || !(await lstat(file)).isFile()) throw new Error('Open the Minecraft Launcher once, then close it and try again.');
  const profileRevision = await fileRevision(file);
  const original = await readFile(file, 'utf8');
  const checkProfile = async () => {
    if (await running() || (await profileFiles(data))[0] !== file || await fileRevision(file) !== profileRevision || await readFile(file, 'utf8') !== original) {
      throw new Error('The launcher or its profiles changed. Close the launcher and try again.');
    }
  };
  const value = JSON.parse(original) as { profiles?: Record<string, { name?: unknown }> };
  if (!value?.profiles || typeof value.profiles !== 'object' || Array.isArray(value.profiles)) throw new Error('The Minecraft Launcher’s profile list can’t be read, so it was left alone.');
  let version: { id?: unknown };
  try { version = await host.fetchJson(url(encodeURIComponent(pack.gameVersion), encodeURIComponent(pack.loaderVersion))) as { id?: unknown }; }
  catch (error) { throw new Error('Couldn’t reach the mod loader’s website. Check your internet connection and try again.', { cause: error }); }
  if (typeof version?.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,120}$/.test(version.id)) throw new Error('The mod loader’s website sent an unexpected answer. Nothing was added.');
  const games = path.join(data, 'seedhost');
  await mkdir(games, { recursive: true });
  const name = freeName(instanceName(pack.name), [...await readdir(games), ...Object.values(value.profiles).map(profile => String(profile?.name ?? ''))]);
  const folder = path.join(games, name), java = packJava(pack, host);
  const copied = new Map<string, string>();
  const sameGames = await watchDirectory(games);
  await register?.(name);
  await checkProfile();
  if (!await sameGames()) throw new Error('The launcher folder changed. Try again.');
  await mkdir(folder);
  const sameFolder = await watchDirectory(folder);
  try {
    await copyInto(folder, pack, copied);
    const versionDir = path.join(data, 'versions', version.id);
    await mkdir(versionDir, { recursive: true });
    if (!await isFile(path.join(versionDir, `${version.id}.json`))) await writeFile(path.join(versionDir, `${version.id}.json`), JSON.stringify(version), { flag: 'wx' });
    const now = new Date().toISOString();
    const profile = { name, type: 'custom', created: now, lastUsed: now, icon: pack.icon ? `data:image/png;base64,${pack.icon.toString('base64')}` : 'Grass', lastVersionId: version.id, gameDir: folder, javaArgs: [`-Xmx${java.memoryMiB}M`, ...java.args].join(' ') };
    const next = `${file}.seedhost-${randomUUID()}.tmp`;
    try {
      await writeFile(next, JSON.stringify({ ...value, profiles: { ...value.profiles, [randomUUID().replace(/-/g, '')]: profile } }, null, 2), { flag: 'wx', mode: 0o600 });
      const publish = await prepareLauncherRename(next, file);
      await verifyCopies(copied);
      if (!await sameFolder()) throw new Error('The launcher folder changed. Try again.');
      await checkProfile();
      await publish();
    } finally { await rm(next, { force: true }).catch(() => undefined); }
  } catch (error) { if (await sameFolder()) await undoCopies(folder, copied); throw error; }
  return name;
}

/** The zip CurseForge imports. The mods travel inside it, so it works for ones CurseForge doesn't have. */
export async function writeCurseForgePack(pack: LauncherPack, destination: string): Promise<void> {
  const manifest = { minecraft: { version: pack.gameVersion, modLoaders: [{ id: `${pack.loader}-${pack.loaderVersion}`, primary: true }] }, manifestType: 'minecraftModpack', manifestVersion: 1,
    name: instanceName(pack.name), version: new Date().toISOString().slice(0, 10), author: 'SeedHost', files: [], overrides: 'overrides' };
  await writeZip(destination, [{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) }, ...pack.files.map((file) => ({ name: `overrides/${file.name}`, file: file.path })), ...(pack.extra ?? []).map((file) => ({ name: `overrides/${file.name}`, data: file.data }))]);
}

export async function addPackToLauncher(id: LauncherId, pack: LauncherPack, options: {
  /** Write the same pack as an `.mrpack` (Modrinth App downloads the mods itself, so they stay updatable there). */
  writeMrpack: (destination: string, name: string) => Promise<unknown>;
  /** SeedHost's folder for packs being handed over, and the person's Downloads folder. */
  handoverDir: string;
  downloadsDir: string;
  register?: RegisterPack;
}, host = launcherEnvironment()): Promise<LauncherResult> {
  if (!isGameVersion(pack.gameVersion) || !isLoaderVersion(pack.loaderVersion)) throw new Error('SeedHost can’t tell which Minecraft or mod loader version this world uses.');
  const found = await findLauncher(id, host), launcherName = LAUNCHER_NAMES[id];
  if (!found) throw new Error(`${launcherName} isn’t on this PC.`);
  const refused = canTake(id, pack.loader);
  if (refused) throw new Error(`${launcherName}: ${refused}. Use Modrinth App or Prism Launcher.`);
  const open = async (...args: string[]) => {
    if (!found.command) return false;
    return host.open(found.command, [...found.args, ...args]).then(() => true, () => false);
  };
  const result = (instance: string, state: LauncherResult['state'], opened: boolean, file: string | null = null): LauncherResult => ({ launcher: id, launcherName, instance, state, opened, file });
  if (id === 'prism') return result(await addToPrism(found.data!, pack, host, options.register), 'done', await open());
  if (id === 'minecraft') return result(await addToMinecraft(found.data!, pack, host, options.register), 'done', await open());
  const name = instanceName(pack.name);
  if (id === 'modrinth') {
    // One folder per hand-over: the launcher may still be reading the last one.
    const folder = path.join(found.data ?? options.handoverDir, 'seedhost-packs');
    await mkdir(folder, { recursive: true });
    const sameCache = await watchDirectory(folder);
    for (const old of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      if (!old.isDirectory() || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(old.name)) continue;
      const dir = path.join(folder, old.name), stat = await lstat(dir).catch(() => null);
      if (!stat?.isDirectory() || Date.now() - stat.mtimeMs <= 24 * 60 * 60 * 1000) continue;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      const [archive] = entries;
      if (entries.length === 1 && archive?.isFile() && archive.name.endsWith(' (SeedHost).mrpack')) {
        const file = path.join(dir, archive.name), info = await lstat(file).catch(() => null);
        if (info?.isFile() && info.nlink === 1 && Date.now() - info.mtimeMs > 24 * 60 * 60 * 1000 && await sameCache()) await rm(file).catch(() => undefined);
      }
      if (await sameCache()) await rmdir(dir).catch(() => undefined); // Never sweep other content, even in a UUID folder.
    }
    if (!await sameCache()) throw new Error('The Modrinth pack folder changed. Try again.');
    const file = path.join(folder, randomUUID(), `${name}.mrpack`);
    await mkdir(path.dirname(file), { recursive: true });
    let revision: string | undefined;
    try {
      await options.writeMrpack(file, name);
      revision = await fileRevision(file);
      await options.register?.(name);
      if (await fileRevision(file) !== revision) throw new Error('The pack changed before Modrinth App opened. Try again.');
      if (!await open(file)) throw new Error('Modrinth App didn’t open. Start it once, then try again.');
    } catch (error) {
      if (revision && await fileRevision(file).catch(() => null) === revision) await rm(file).catch(() => undefined);
      await rmdir(path.dirname(file)).catch(() => undefined);
      throw error;
    }
    return result(name, 'handed', true);
  }
  await mkdir(options.downloadsDir, { recursive: true });
  // Downloads itself may be redirected. Follow the original destination, never a replacement.
  const sameDownloads = await watchDirectory(options.downloadsDir, true);
  const file = path.join(options.downloadsDir, freeName(`${name} for CurseForge`, (await readdir(options.downloadsDir).catch(() => [])).map((entry) => entry.replace(/\.zip$/i, ''))) + '.zip');
  await options.register?.(name);
  // The Downloads name was selected before registration and compression; it may no longer be free.
  const staged = path.join(options.downloadsDir, `.seedhost-${randomUUID()}.tmp`);
  try {
    if (!await sameDownloads()) throw new Error('The Downloads folder changed. Try again.');
    await writeCurseForgePack(pack, staged);
    if (!await sameDownloads()) throw new Error('The Downloads folder changed. Try again.');
    await publishNewLauncherFile(staged, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Another file used that name in Downloads. Try again.');
    throw error;
  } finally { if (await sameDownloads()) await rm(staged, { force: true }).catch(() => undefined); }
  return result(name, 'pick', await open(), file);
}

// The experimental 26.3 addon intermittently crashed during native renderer startup on Windows.
// Keep the workaround local to new instances of this build, not the launcher or other worlds.
function packJava(pack: LauncherPack, host: LauncherEnvironment) {
  const java = clientJava(pack.gameVersion, pack.files.filter(file => file.name.startsWith('mods/')).length, host);
  if (host.platform === 'win32' && pack.gameVersion === '26.3' && pack.files.some(file => file.name === 'mods/Voxy SeedGen 0.3.1 26.3 Fabric.jar')) {
    java.args = host.cores > 4 && ![host.env.JAVA_TOOL_OPTIONS,host.env._JAVA_OPTIONS,host.env.JDK_JAVA_OPTIONS].some(arg=>arg?.includes('ActiveProcessorCount=')) ? ['-XX:ActiveProcessorCount=4'] : [];
  }
  return java;
}
