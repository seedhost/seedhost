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
import { readModJar, clientIssues, type ModPlatform } from './mod-preflight.js';
import { copyFile, link, readdir, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { durableWriteJson, syncDirectory } from './atomic-fs.js';
import { publishNewLauncherFile, prepareLauncherRename, instanceFolders, prismInstanceRoot, isLauncherId, launcherEnvironment, LAUNCHER_NAMES, updatePrismVersion, type LauncherId } from './launchers.js';
import { playerSettings } from './mods.js';
import { shaderSettingsFiles } from './server-optimize.js';
import { withServer, withoutServer, readServerList } from './server-list-file.js';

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
  deletedAt?: number;
  ownsAddress?: boolean;
  importedEntry?: {name:string; address:string};
  /** What SeedHost put in the instance, by path in the game folder → SHA-1. */
  files: Record<string, string>;
  modIds?: Record<string, string>;
  removedModIds?: string[];
  /** Older profiles have no mod ID. Remember missing names while the host drops a mod too. */
  removedLegacyNames?: string[];
  disabledModIds?: string[];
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

export async function launcherModIds(files: readonly {name: string; path: string}[], loader: string) {
  const ids: Record<string, string> = {};
  if (['fabric','quilt','forge','neoforge'].includes(loader)) for (const file of files) {
    if (!/^mods\/[^/]+\.jar$/i.test(file.name)) continue;
    const meta = await readModJar(file.path, loader as ModPlatform).catch(() => null);
    if (meta) ids[file.name] = meta.id;
  }
  return ids;
}

// A launcher delivery can succeed just before both attempts to replace the registry fail.
// Keep its normal v1 registry under a name bound to the exact, unmodified prior file. A
// later write or external replacement invalidates this receipt, even after a restart.
async function pendingRegistry(root: string) {
  const stamp = await revision(path.join(root, STATE_FILE));
  return stamp && path.join(root, `${STATE_FILE}.${createHash('sha256').update(stamp).digest('hex')}.retry`);
}

function parsePacks(value: string, strict: boolean) {
  const raw = JSON.parse(value) as { version?: number; packs?: unknown };
  const packs = raw?.packs;
  if (!Array.isArray(packs) || (strict && raw.version !== 1)) throw new Error('Invalid launcher pack list');
  const parsed = packs.filter((pack): pack is SyncedPack => Boolean(pack) && text(pack.id, 64) && text(pack.serverId, 64) && isLauncherId(pack.launcher) && text(pack.instance, 200) && Number.isFinite(pack.addedAt)
    && (!pack.removedModIds || (Array.isArray(pack.removedModIds) && pack.removedModIds.every((id: unknown) => text(id, 256))))
    && (pack.removedLegacyNames === undefined || (Array.isArray(pack.removedLegacyNames) && pack.removedLegacyNames.every((name: unknown) => typeof name === 'string' && /^mods\/[^/]+\.jar$/i.test(name) && safeName(name))))
    && (!pack.disabledModIds || (Array.isArray(pack.disabledModIds) && pack.disabledModIds.every((id: unknown) => text(id, 256))))
    && (!pack.modIds || (typeof pack.modIds === 'object' && Object.entries(pack.modIds).every(([name, id]) => safeName(name) && text(id, 256))))
    && Boolean(pack.files) && typeof pack.files === 'object' && Object.entries(pack.files).every(([name, hash]) => safeName(name) && text(hash, 40))
    && text(pack.serverName, 200) && (pack.address === null || text(pack.address, 300)) && text(pack.gameVersion, 40) && text(pack.loader, 20) && text(pack.loaderVersion, 80)).slice(-MAX_PACKS);
  if (strict && parsed.length !== packs.length) throw new Error('Incomplete launcher pack list');
  return parsed;
}

export async function readLauncherPacks(root: string, strict = false): Promise<SyncedPack[]> {
  try {
    const pending = await pendingRegistry(root);
    const value = await readFile(path.join(root, STATE_FILE), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' && !pending) return null;
      throw error;
    });
    if (value === null) return [];
    const packs = parsePacks(value, strict);
    if (!pending) return packs;
    const retry = await readFile(pending, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (retry === null) return packs;
    const saved = parsePacks(retry, true);
    if (saved.length !== packs.length || saved.some((pack, i) => pack.id !== packs[i]?.id)
        || pending !== await pendingRegistry(root)) throw new Error('Launcher registrations changed');
    return saved;
  } catch (cause) {
    if (strict) throw new Error('Couldn’t read the launcher pack list. Check the drive and try again.', { cause });
    return [];
  }
}

/** Save only a delivery already made to an existing instance; never create registrations from a directory scan. */
export async function saveLauncherReceipt(root: string, original: SyncedPack, next: SyncedPack) {
  const pending = await pendingRegistry(root);
  const packs = await readLauncherPacks(root, true);
  const i = packs.findIndex(pack => pack.id === original.id);
  if (!pending || pending !== await pendingRegistry(root) || i < 0 || JSON.stringify(packs[i]) !== JSON.stringify(original)) {
    throw new Error('Launcher registrations changed');
  }
  packs[i] = next;
  await durableWriteJson(pending, { version: 1, packs }, { space: 1 });
}

export async function writeLauncherPacks(root: string, packs: readonly SyncedPack[]): Promise<void> {
  const pending = await pendingRegistry(root);
  // Retry brief Windows reader locks, including when rolling back a declined launcher handoff.
  await durableWriteJson(path.join(root, STATE_FILE), { version: 1, packs: packs.slice(-MAX_PACKS) }, { ensureDir: true, space: 1, dirSync: false });
  if (pending) await rm(pending, { force: true }).catch(() => undefined);
  // Once renamed the registration is visible. Do not report a failed handoff after that boundary.
  await syncDirectory(root).catch(() => undefined);
}

const hashes = new Map<string, string>();
const SYNC_CHANGED = 'Launcher files changed during sync. Your changes were kept. Try again.';
async function revision(file: string): Promise<string | null> {
  const info = await lstat(file, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  return info?.isFile() ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` : null;
}
/** Never use a digest read across two revisions as permission to overwrite or delete. */
export async function fileHash(file: string): Promise<string | null> {
  const before = await revision(file);
  if (before === null) return null;
  const key = `${file}\0${before}`, known = hashes.get(key);
  if (known) return known;
  const hash = createHash('sha1');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  if (await revision(file) !== before) throw new Error(SYNC_CHANGED);
  const value = hash.digest('hex');
  if (hashes.size > 5000) hashes.clear();
  hashes.set(key, value);
  return value;
}

async function assertManaged(folder: string, id: string): Promise<string> {
  const file = await checkedPath(folder, PACK_MARKER);
  const info = await lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
  const marker = info?.isFile() && info.size <= 4096n ? JSON.parse(await readFile(file, 'utf8')) : null;
  if (!info || marker?.seedhostPack !== 1 || marker.id !== id) throw new Error('Launcher sync stopped. This instance is no longer linked.');
  return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}`;
}

type Instance = { folder: string; check: () => Promise<void> };
/** The game folders on this PC that hold this pack. */
async function locate(pack: SyncedPack, host: ReturnType<typeof launcherEnvironment>): Promise<Instance[]> {
  const found: Instance[] = [];
  for (const folder of await instanceFolders(pack.launcher, host)) {
    try {
      const marker = await assertManaged(folder, pack.id);
      // A launcher can move its library or restore a copy with the very same
      // marker ID while a previous instance's files are still being staged.
      found.push({ folder, check: async () => {
        if (pack.launcher === 'prism' && await prismInstanceRoot(host) !== path.dirname(path.dirname(folder))) throw new Error(SYNC_CHANGED);
        if (await assertManaged(folder, pack.id) !== marker) throw new Error(SYNC_CHANGED);
      } });
    }
    catch (error) {
      // Missing, invalid and foreign markers do not opt in. An I/O failure is not proof of deletion.
      const code = (error as NodeJS.ErrnoException).code;
      if (code && code !== 'ENOENT' && code !== 'ENOTDIR') throw new Error('The launcher folder could not be read. Close the launcher to retry.', { cause: error });
    }
  }
  return found;
}

/** Whether the instance this pack went into is still on this PC. */
export const launcherPackThere = async (pack: SyncedPack, host = launcherEnvironment()): Promise<boolean> => (await locate(pack, host)).length > 0;

/** Modrinth can restore its original imported entry on game exit. Repair only
 * that exact stale row, never a new player entry or a player-deleted row. */
export async function reconcileLauncherList(pack:SyncedPack,host=launcherEnvironment()):Promise<boolean>{
  const folders=await locate(pack,host);
  if(folders.length!==1)return false;
  const old=pack.importedEntry, address=pack.address;
  if(pack.launcher==='modrinth' && old && address && pack.ownsAddress && typeof old.name==='string' && typeof old.address==='string'){
    await editList(folders[0]!,pack,bytes=>{
      if(!bytes)return null;
      const rows=readServerList(bytes);
      if(rows.filter(r=>r.ip===old.address).length!==1 || !rows.some(r=>r.ip===old.address && r.name===old.name))return null;
      if(address!==old.address && rows.some(r=>r.ip===address))return withoutServer(bytes,old.name,old.address);
      return withServer(bytes,{name:pack.serverName,address,oldName:old.name,oldAddress:old.address});
    });
  }
  return true;
}

/** Recheck ownership after staging, not just before a potentially slow copy. */
async function confirmTarget({ folder, check }: Instance, target: string, expected: string | null): Promise<void> {
  const name = path.relative(folder, target).split(path.sep).join('/');
  await check();
  if (await fileHash(await checkedPath(folder, name)) !== expected) throw new Error(SYNC_CHANGED);
}

async function place(source: string, target: string, hash: string, expected: string | null, check: () => Promise<void>): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${randomUUID().slice(0, 8)}.seedhost-tmp`;
  try {
    await copyFile(source, temp);
    if (await fileHash(temp) !== hash) throw new Error('The world’s mods changed while its launcher pack was being updated.');
    const publish = expected === null ? () => publishNewLauncherFile(temp, target) : await prepareLauncherRename(temp, target);
    await check();
    await publish();
  } finally { await rm(temp, { force: true }).catch(() => undefined); }
}

// Iris saves only non-default Photon options, sorted with a date header. Accept
// exactly the old SeedHost preset in that form, never a subset or custom edit.
async function unchangedPhoton(name: string, target: string, before: string | undefined, there: string | null, desired: string) {
  if (name !== 'shaderpacks/photon_v1.4.zip.txt' || !before || !there) return false;
  const preset = (far: boolean) => shaderSettingsFiles('photon_v1.4.zip', 'iris', far)[0]!.text;
  const sha = (text: string) => createHash('sha1').update(text).digest('hex');
  const original = preset(false);
  if (before !== sha(original) || desired !== sha(preset(true)) || (await lstat(target)).size > 4096) return false;
  const current = await readFile(target, 'utf8');
  const defaults = new Set(['SHADOW_PCF=true', 'BLOCK_ENTITY_SHADOWS=false', 'AIR_FOG_COLORED_LIGHT_SHAFTS=false', 'WATER_CAUSTICS=false', 'COLORED_LIGHTS=false']);
  const saved = original.trimEnd().split('\n').filter(line => !defaults.has(line)).sort().join('\n') + '\n';
  return sha(current) === there && current.replace(/\r\n/g, '\n').replace(/^#\w{3} \w{3} \d\d \d\d:\d\d:\d\d [^\n]+ \d{4}\n/, '') === saved;
}

async function syncFolder(instance: Instance, pack: SyncedPack, disabledUpdates:Set<string>, wanted: Map<string, { path: string; hash: string }>) {
  const { folder } = instance;
  let changed = 0;
  const owned = { ...pack.files }, busy: string[] = [];
  const retiring = new Map<string, string>();
  for (const name of Object.keys(pack.files)) {
    const id = pack.modIds?.[name];
    if (id && !wanted.has(name)) retiring.set(id, name);
  }
  let failure: string | null = null;
  const attempt = async (name: string, run: () => Promise<void>) => {
    try { await run(); changed++; }
    catch (error) { if (['EBUSY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) busy.push(name); else throw error; }
  };

  // Whatever was finished before an error is remembered, or the next try would take it for the player's own change.
  try {
  // Publish the zip before selecting it. Iris reserializes its config on launch;
  // merge only the proven SeedHost selection, never the player's shader toggle.
  const isShaderConfig=(name:string)=>/^config\/(iris|oculus)\.properties$/.test(name);
  for (const [name, { path: source, hash }] of [...wanted].sort(([a],[b])=>Number(isShaderConfig(a))-Number(isShaderConfig(b)))) {
    const before = pack.files[name];
    if (before === hash) continue;
    let target = await checkedPath(folder, name);
    let there = await fileHash(target);
    if (there === null && name.startsWith('mods/')) {
      const off = await checkedPath(folder, name + '.disabled');
      const disabled = await fileHash(off);
      if (disabled !== null || disabledUpdates.has(name)) { target = off; there = disabled; }
    }
    // A file not previously delivered by this pack stays the player's, even if its bytes match.
    if (there !== (before ?? null) && !(await unchangedPhoton(name, target, before, there, hash))) {
      if(isShaderConfig(name) && before && there && !busy.length && (await lstat(target)).size<65536 && (await lstat(source)).size<65536){
        const current=await readFile(target,'utf8'), desired=await readFile(source,'utf8');
        const old=current.match(/^shaderPack=(MakeUp[-_.a-z0-9]*\.zip)\r?$/im)?.[1];
        const next=desired.match(/^shaderPack=(photon[-_.a-z0-9]*\.zip)\r?$/im)?.[1];
        if(old && next && pack.files['shaderpacks/'+old] && createHash('sha1').update(`shaderPack=${old}\nenableShaders=true\n`).digest('hex')===before
          && wanted.has('shaderpacks/'+next) && await fileHash(await checkedPath(folder,'shaderpacks/'+next))===wanted.get('shaderpacks/'+next)!.hash){
          await attempt(name,async()=>{
            const temp=target+'.'+randomUUID()+'.tmp';
            try{
              await writeFile(temp,current.replace(/^shaderPack=[^\r\n]*/m,'shaderPack='+next),{flag:'wx'});
              const publish = await prepareLauncherRename(temp, target);
              await confirmTarget(instance, target, there);
              await publish(); owned[name]=hash;
            }finally{await rm(temp,{force:true}).catch(()=>undefined);}
          });
        }
      }
      continue;
    }
    await attempt(name, async () => {
      // A missing parent must not recreate an instance the player deleted while the source was read.
      if (there === null) await instance.check();
      const id = pack.modIds?.[name], prior = id && retiring.get(id);
      const old = prior && await checkedPath(folder, prior + (disabledUpdates.has(name) ? '.disabled' : ''));
      await place(source, target, hash, there, async () => {
        // A renamed update was planned from the previous filename. The player can still remove or
        // disable that file while the new one is being copied. Recompute their preference on retry.
        if (prior && old) await confirmTarget(instance, old, pack.files[prior]!);
        if (there === null && name.startsWith('mods/')) {
          const alternate = target.endsWith('.disabled') ? name : name + '.disabled';
          if (await fileHash(await checkedPath(folder, alternate)) !== null) throw new Error(SYNC_CHANGED);
        }
        await confirmTarget(instance, target, there);
      });
      owned[name] = hash;
      if (prior && old && there === null) {
        // Finish the rename as a pair. An unrelated busy file must not leave two active versions.
        // If the player just toggled the old file, retract only our own unchanged new copy.
        let removing = false;
        try {
          await confirmTarget(instance, target, hash);
          await confirmTarget(instance, old, pack.files[prior]!);
          removing = true;
          await rm(old);
          delete owned[prior];
        } catch (error) {
          // A lost removal reply must not take the last surviving version with it.
          if (!removing || await revision(old) !== null) {
            await confirmTarget(instance, target, hash);
            await rm(target);
            delete owned[name];
          }
          throw error;
        }
      }
    });
  }
  if (!busy.length) for (const [name, hash] of Object.entries(pack.files)) {
    // Forget old deliveries without deleting the player's options, even if unchanged.
    if (playerSettings(name)) { delete owned[name]; continue; }
    if (wanted.has(name) || !owned[name]) continue;
    const target = await checkedPath(folder, name);
    const remove = (file: string) => attempt(name, async () => {
      await confirmTarget(instance, file, hash);
      await rm(file);
    });
    if (await fileHash(target) === hash) await remove(target);
    else if (name.startsWith('mods/') && await fileHash(await checkedPath(folder, name + '.disabled')) === hash) await remove(target + '.disabled');
    if (!busy.includes(name)) delete owned[name];
  }
  } catch (error) { failure = String((error as Error)?.message ?? error).slice(0, 200); }
  return { changed, busy, owned, failure };
}

// Modrinth links the profile to a per-instance generated list. Replacing just one
// name breaks that link. Never edit a global list, an arbitrary link or the launcher DB.
async function editList({ folder, check }: Instance, { launcher }: Pick<SyncedPack, 'launcher' | 'id'>, edit: (bytes: Buffer | null) => Buffer | null,
  list: 'servers.dat' | 'servers.essential.dat' = 'servers.dat'): Promise<boolean> {
  const file = await checkedPath(folder, list);
  const info = await lstat(file, {bigint:true}).catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return null;throw e;});
  if (info && info.size > 8388608n) throw new Error('The server list is too large.');
  // A previous two-name publish may have lost its primary link when the launcher replaced it.
  // Its retained backup remains evidence even if servers.dat now has just one name, or none.
  if (launcher === 'modrinth' && (!info || info.nlink === 1n)) {
    const pending = (await readdir(folder)).find(name => /^servers\.dat\.[a-f0-9-]{36}\.tmp\.old$/i.test(name));
    if (pending) throw new Error('The launcher list could not be restored. The original is kept at ' + path.join(folder, pending));
  }
  const bytes = info ? await readFile(file) : null;
  const next = edit(bytes);
  if (!next) return false;
  let mirror: string | undefined;
  if (list === 'servers.dat' && info?.nlink === 2n && launcher==='modrinth' && path.basename(path.dirname(folder))==='profiles') {
    const base=path.dirname(path.dirname(folder));
    const generated=await checkedPath(base,'synced-options/servers/generated/.check');
    for(const entry of await readdir(path.dirname(generated),{withFileTypes:true})) {
      if(!entry.isDirectory() || !/^local_[a-f0-9-]{36}$/i.test(entry.name))continue;
      const candidate=await checkedPath(base,`synced-options/servers/generated/${entry.name}/servers.dat`);
      const s=await lstat(candidate,{bigint:true}).catch(()=>null);
      if(s && s.ino===info.ino && s.dev===info.dev && s.ino!==0n){mirror=candidate;break;}
    }
  }
  if(info && info.nlink>1n && !mirror)throw new Error('Unexpected shared server list. No changes made.');
  const temp=`${file}.${randomUUID()}.tmp`, twin=temp+'.link', backup=temp+'.old';
  let keepBackup = false;
  const linked = async (a: string, b: string) => {
    const [left, right] = await Promise.all([lstat(a, { bigint: true }), lstat(b, { bigint: true })]);
    return left.isFile() && right.isFile() && left.dev === right.dev && left.ino === right.ino && left.nlink === 2n;
  };
  try {
    await writeFile(temp,next,{flag:'wx'});
    const publish = bytes ? await prepareLauncherRename(temp, file) : () => publishNewLauncherFile(temp, file, false);
    await check();
    if(bytes && !(await readFile(file)).equals(bytes))throw new Error('Server list changed. Retrying later.');
    if(mirror){
      await link(temp,twin); await link(file,backup);
      const publishMirror = await prepareLauncherRename(twin, mirror);
      const current=await lstat(mirror,{bigint:true});
      if(current.ino!==info?.ino || current.nlink!==3n || !bytes || !(await readFile(file)).equals(bytes)) {
        throw new Error('Launcher changed the server list.');
      }
      await publishMirror();
    }
    try {
      if (mirror) {
        await check();
        if (!await linked(temp, mirror) || !await linked(file, backup) || !bytes || !(await readFile(file)).equals(bytes)) throw new Error('Server list changed. Retrying later.');
      }
      await publish();
    } catch (error) {
      if (mirror) {
        try {
          // A later player edit belongs to the launcher, even if publishing the primary list failed.
          const restore = await prepareLauncherRename(backup, mirror);
          if (!await linked(temp, mirror) || !await linked(file, backup) || !(await readFile(mirror)).equals(next)) throw new Error('Launcher changed the generated list.');
          await restore();
        }
        catch (restoreError) {
          // Retain the hard link: subsequent retries must not silently sync a disconnected list.
          keepBackup = true;
          throw new Error('The launcher list could not be restored. The original is kept at ' + backup, { cause: restoreError });
        }
      }
      throw error;
    }
    return true;
  } finally { for(const f of keepBackup ? [temp,twin] : [temp,twin,backup])await rm(f,{force:true}).catch(()=>undefined); }
}

export async function unlinkLauncherServer(pack: SyncedPack, host=launcherEnvironment()):Promise<boolean>{
  const old = pack.importedEntry;
  const current = pack.ownsAddress !== false && pack.address;
  if (!current && !old) return true;
  const folders = await locate(pack, host);
  if (folders.length !== 1) return false;
  const remove = (bytes: Buffer | null) => {
    if (!bytes) return null;
    const next = current ? withoutServer(bytes, pack.serverName, current) : null;
    return old && typeof old.name === 'string' && typeof old.address === 'string'
      ? withoutServer(next ?? bytes, old.name, old.address) ?? next : next;
  };
  await editList(folders[0]!, pack, remove);
  // Essential keeps its own copy. Never create it, touch servers.dat_old or
  // edit a shared list. Both operations are safe to retry after a game exit.
  await editList(folders[0]!, pack, remove, 'servers.essential.dat');
  return true;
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
  // The multiplayer list is independent of the loader and mod compatibility.
  let listChanged=false, listFailure:string|null=null;
  if(want.address && (want.address!==pack.address || want.serverName!==pack.serverName || !pack.found)){
    try {
      listChanged=await editList(folders[0]!,pack,bytes=>withServer(bytes,{
        name:want.serverName,address:want.address!,oldName:pack.serverName,oldAddress:pack.ownsAddress===false?null:pack.address
      }));
      const importedEntry=pack.importedEntry ?? (pack.address && pack.ownsAddress!==false ? {name:pack.serverName,address:pack.address}:undefined);
      pack={...pack,importedEntry,serverName:want.serverName,address:want.address,ownsAddress:listChanged || (want.address===pack.address && pack.ownsAddress!==false)};
    }catch(error){
      listFailure = error instanceof Error && error.message.startsWith('The launcher list could not be restored.')
        ? error.message : 'The game’s server list can’t be read or updated. Close the game to retry.';
    }
  }
  const disabledUpdates=new Set<string>();
  const skipped = new Set<string>();
  // Check the resulting instance, including mods installed independently by the player, before writing anything.
  if (['fabric','quilt','forge','neoforge'].includes(want.loader)) {
    const { folder } = folders[0]!;
    const proposed = new Map(want.files.filter(f => /^mods\/[^/]+\.jar$/i.test(f.name)).map(f => [f.name, f.path]));
    const dir = path.dirname(await checkedPath(folder, 'mods/.seedhost-check'));
    const local: string[] = await readdir(dir).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return []; throw e; });
    const present = new Set(local.map(name => `mods/${name}`));
    const ids = await launcherModIds(want.files, want.loader);
    const removed = new Set(pack.removedModIds ?? []);
    // A host can remove a mod for a while, then re-add it under another name. Keep the
    // player's choice by loader ID even while no copy of the mod is installed.
    const disabled = new Set(pack.disabledModIds ?? []);
    // Keep this separate from pack.files: a restored copy belongs to the player, not SeedHost.
    const unknown = new Set(pack.removedLegacyNames ?? []);
    for (const name of unknown) {
      if (present.has(name) || present.has(name + '.disabled')) unknown.delete(name);
      else if (ids[name]) { removed.add(ids[name]); unknown.delete(name); }
    }
    for (const name of Object.keys(pack.files)) {
      if (!/^mods\/[^/]+\.jar$/i.test(name)) continue;
      const id = pack.modIds?.[name] ?? (proposed.has(name) ? ids[name] : undefined);
      if (present.has(name)) {
        if (id) { removed.delete(id); disabled.delete(id); }
      } else if (present.has(name + '.disabled')) {
        const off = await checkedPath(folder, name + '.disabled');
        const offId = id ?? (await readModJar(off, want.loader as ModPlatform))?.id;
        if (offId) { removed.delete(offId); disabled.add(offId); }
      } else if (id) { removed.add(id); disabled.delete(id); }
      else if (!proposed.has(name)) unknown.add(name);
    }
    // Old packs only stored hashes. Never guess whether a new filename replaces a deleted mod.
    if (unknown.size && [...proposed.keys()].some(key => !pack.files[key] && !present.has(key))) {
      const problem = 'Launcher sync paused: a removed mod may have been renamed. Restore the removed file or add a fresh instance.';
      return { pack: { ...pack, found: true, signature: null, problem }, changed: problem !== pack.problem };
    }
    for (const [key, id] of Object.entries(ids)) {
      if (present.has(key)) { removed.delete(id); disabled.delete(id); }
      else if (present.has(key + '.disabled')) { removed.delete(id); disabled.add(id); }
      else if (removed.has(id)) { skipped.add(key); proposed.delete(key); }
      else if (disabled.has(id)) { disabledUpdates.add(key); proposed.delete(key); }
    }
    pack = { ...pack, modIds: { ...pack.modIds, ...ids }, removedModIds: [...removed], disabledModIds: [...disabled], removedLegacyNames: [...unknown] };
    for (const key of proposed.keys()) if (pack.files[key] && !present.has(key)) proposed.delete(key);
    for (const name of local) {
      if (!/\.jar(?:\.disabled)?$/i.test(name)) continue;
      const key = `mods/${name}`, file = await checkedPath(folder, key);
      if (name.endsWith('.disabled')) { if (!local.includes(name.slice(0,-9))) proposed.delete(key.slice(0,-9)); continue; }
      if (!pack.files[key] || await fileHash(file) !== pack.files[key]) proposed.set(key, file);
    }
    const [issue] = await clientIssues([...proposed].map(([name,filePath]) => ({ name, filePath })), want.loader as ModPlatform, want.gameVersion, want.loaderVersion).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('The mod files changed during sync. Try again.');
      throw error;
    });
    if (issue) {
      const problem = `Launcher update paused. ${issue}`;
      return { pack: { ...pack, problem, signature: null, found: true }, changed: problem !== pack.problem };
    }
  }
  const wanted = new Map<string, { path: string; hash: string }>();
  for (const file of want.files) {
    if (!safeName(file.name) || playerSettings(file.name) || skipped.has(file.name)) continue;
    const hash = await fileHash(file.path);
    if (hash === null) throw new Error('The world’s mods changed while its launcher pack was being updated.');
    wanted.set(file.name, { path: file.path, hash });
  }
  // Validate all sources and destinations before changing Prism’s game or loader version.
  for (const name of new Set([...Object.keys(pack.files), ...wanted.keys()])) {
    if (!safeName(name)) throw new Error('Invalid managed file name.');
    await checkedPath(folders[0]!.folder, name);
  }
  const versionChanged = pack.gameVersion !== want.gameVersion || pack.loader !== want.loader || pack.loaderVersion !== want.loaderVersion;
  if (versionChanged) {
    const updated = pack.launcher === 'prism' && await updatePrismVersion(path.dirname(folders[0]!.folder), want, pack, folders[0]!.check);
    // Mods for another version, or for a newer loader, could stop the instance from starting.
    if (!updated) {
      const problem = pack.launcher === 'prism'
        ? 'Prism update paused. Check the instance versions or add the pack to Prism Launcher again.'
        : `The world now uses ${pack.gameVersion !== want.gameVersion ? `Minecraft ${want.gameVersion}` : `another mod loader version (${want.loaderVersion})`}. Add the pack to ${LAUNCHER_NAMES[pack.launcher]} again.`;
      return { pack: { ...pack, found: true, signature: listFailure || pack.launcher === 'prism' ? null : signature, problem }, changed: pack.problem !== problem };
    }
  }
  let owned = pack.files;
  let changed = listChanged || (versionChanged && pack.launcher === 'prism');
  const busy = new Set<string>();
  let failure: string | null = listFailure;
  for (const folder of folders) {
    const result = await syncFolder(folder, pack, disabledUpdates, wanted);
    owned = result.owned;
    changed ||= result.changed > 0;
    result.busy.forEach((name) => busy.add(name));
    failure ??= result.failure;

  }
  if (failure) return { pack: { ...pack, found: true, files: owned, signature: null, problem: failure,
    ...(versionChanged ? { gameVersion: want.gameVersion, loader: want.loader, loaderVersion: want.loaderVersion } : {}) }, changed: changed || pack.problem !== failure };
  if (busy.size) {
    // The game is open and holds its mods: remember only what is really there, and try again later.
    const files = owned;
    const problem = 'Close the game to finish updating it.';
    return { pack: { ...pack, found: true, files, signature: null, problem }, changed: changed || pack.problem !== problem };
  }
  return { pack: { ...pack, found: true, files: owned, serverName: want.serverName, address: want.address ?? pack.address,
    gameVersion: want.gameVersion, loader: want.loader, loaderVersion: want.loaderVersion, signature, syncedAt: Date.now(), problem: null }, changed: changed || pack.problem !== null };
}
